import Anthropic from '@anthropic-ai/sdk';
import http from 'node:http';
import https from 'node:https';
import chalk from 'chalk';
import type { EntityHit, EntityFlowGraph, EntityFlowNode, EntityFlowEdge } from './entity-tracer.js';
import type { CapabilityMap } from '../types.js';
import { parseEntityFlowOutput } from '../llm/output-resilience.js';

// ─── LLM 配置（复用 capability-generator 的相同方式） ───────────────────────

interface LLMConfig {
  baseURL: string;
  apiKey: string;
  model: string;
}

function loadConfig(): LLMConfig {
  return {
    baseURL: process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
    apiKey: process.env.ANTHROPIC_API_KEY || '',
    model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5',
  };
}

// ─── rawFetch（和 capability-generator 一致）─────────────────────────────────

interface FetchLikeResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: {
    entries(): IterableIterator<[string, string]>;
    get(name: string): string | null;
  };
  text(): Promise<string>;
  json(): Promise<unknown>;
  body: null;
}

function rawFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }): Promise<FetchLikeResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;

    const req = transport.request(parsed, {
      method: init.method || 'POST',
      headers: {
        ...init.headers,
        'Accept-Encoding': 'identity',
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf-8');
        const statusCode = res.statusCode!;

        const rawHeaders = res.headers;
        const headerMap = new Map<string, string>();
        for (const [key, val] of Object.entries(rawHeaders)) {
          if (val) headerMap.set(key.toLowerCase(), Array.isArray(val) ? val.join(', ') : val);
        }

        resolve({
          ok: statusCode >= 200 && statusCode < 300,
          status: statusCode,
          url,
          headers: {
            entries: () => headerMap.entries(),
            get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
          },
          text: async () => bodyText,
          json: async () => JSON.parse(bodyText),
          body: null,
        });
      });
      res.on('error', reject);
    });

    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

function createClient(config: LLMConfig): Anthropic {
  return new Anthropic({
    baseURL: config.baseURL,
    apiKey: config.apiKey,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fetch: (async (url: any, init?: any) => {
      let headers: Record<string, string> = {};
      if (init?.headers) {
        if (typeof init.headers.entries === 'function') {
          headers = Object.fromEntries(init.headers.entries());
        } else if (typeof init.headers === 'object') {
          headers = { ...init.headers };
        }
      }
      return rawFetch(String(url), {
        method: init?.method,
        headers,
        body: init?.body,
      });
    }) as any,
  });
}

// ─── Prompt 构建 ─────────────────────────────────────────────────────────────

function buildEntityFlowPrompt(
  entityName: string,
  hits: EntityHit[],
  capabilityMap?: CapabilityMap,
): string {
  // 按模块分组呈现命中点
  const hitsByModule: Record<string, EntityHit[]> = {};
  for (const hit of hits) {
    const module = hit.capabilityName || hit.packageName.split('.').slice(0, 4).join('.');
    if (!hitsByModule[module]) hitsByModule[module] = [];
    hitsByModule[module].push(hit);
  }

  const hitsText = Object.entries(hitsByModule).map(([module, moduleHits]) => {
    const hitDetails = moduleHits.slice(0, 8).map(h => // 每个模块最多8个命中点
      `  - [${h.contextType}] ${h.className}.${h.methodName || '(field)'} (${h.filePath}:${h.line})\n    代码: ${h.codeSnippet.split('\n').find(l => l.includes('>'))?.trim() || ''}`
    ).join('\n');
    return `## 模块: ${module} (${moduleHits.length}处命中)\n${hitDetails}`;
  }).join('\n\n');

  const systemContext = capabilityMap
    ? `\n系统 "${capabilityMap.systemName}" 的功能模块:\n${capabilityMap.nodes.map(n => `- ${n.name}: ${n.description}`).join('\n')}`
    : '';

  return `你是一位资深架构师，正在追踪一个业务实体在系统中的流动路径。

## 目标
分析实体 "${entityName}" 在系统各模块中的流向：它从哪里进入系统，经过哪些处理步骤，最终被如何使用或存储。
${systemContext}

## 实体在代码中的出现位置

${hitsText}

## 要求

请分析实体 "${entityName}" 的完整流向，输出 JSON 格式：

\`\`\`json
{
  "summary": "一段话总结这个实体的流动路径（不超过100字）",
  "nodes": [
    {
      "id": "node_1",
      "type": "capability",
      "name": "节点名称（中文，如：SSO Cookie 接收）",
      "description": "这个节点对实体做了什么（1句话）",
      "hitCount": 3,
      "layer": "所属功能模块名",
      "relatedFiles": ["data-agent-api/src/.../Controller.java:58", "..."]
    }
  ],
  "edges": [
    {
      "source": "node_1",
      "target": "node_2",
      "label": "传递方式描述（如：通过方法参数传入）",
      "flowType": "pass_through"
    }
  ]
}
\`\`\`

重要规则：
- 节点应该代表实体经过的关键处理步骤（5-10个），按从入口到出口排列
- relatedFiles: 必填！从上面的命中位置中引用该节点涉及的文件路径和行号（格式: filePath:line），用于追溯到源代码
- layer: 必须严格使用上面列出的模块名称之一（如果无法归类则填"未归类"）

flowType 类型：
- pass_through: 透传，不做修改
- transform: 对实体进行转换/解析
- consume: 消费/使用实体的值
- produce: 生产/创建该实体
- store: 持久化存储

请严格输出 JSON，不要有多余文字。`;
}

// ─── JSON 提取（已由 output-resilience.ts 取代）───────────────────────────────

// ─── 主函数：生成实体流向图 ────────────────────────────────────────────────

export async function generateEntityFlow(
  entityName: string,
  hits: EntityHit[],
  capabilityMap?: CapabilityMap,
): Promise<EntityFlowGraph> {
  const config = loadConfig();
  const client = createClient(config);

  console.log(chalk.cyan(`\n🔀 用 LLM 分析 "${entityName}" 的流向...`));
  console.log(chalk.gray(`  ${hits.length} 个命中点 → 分析流动路径`));

  // 按 L0 模块分组
  const hitsByCapability: Record<string, EntityHit[]> = {};
  for (const hit of hits) {
    const key = hit.capabilityName || '未归类';
    if (!hitsByCapability[key]) hitsByCapability[key] = [];
    hitsByCapability[key].push(hit);
  }

  const prompt = buildEntityFlowPrompt(entityName, hits, capabilityMap);

  try {
    const response = await client.messages.create({
      model: config.model,
      max_tokens: 4096,
      messages: [{ role: 'user', content: prompt }],
    });

    const content = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map(block => block.text)
      .join('');

    if (!content) throw new Error('LLM 返回空内容');

    // 使用 4 层容错解析 LLM 输出
    const { data: rawParsed, report } = parseEntityFlowOutput(content);

    if (report.itemsDropped > 0) {
      console.log(chalk.yellow(`  ⚠️  丢弃了 ${report.itemsDropped} 个无效项`));
    }

    const raw = rawParsed as {
      summary: string;
      nodes: (EntityFlowNode & { relatedFiles?: string[] })[];
      edges: EntityFlowEdge[];
    };

    // 构建 nodeHitsMap：将 LLM 返回的 relatedFiles 映射到真实的 EntityHit
    const nodeHitsMap: Record<string, EntityHit[]> = {};
    for (const node of raw.nodes) {
      const nodeHits: EntityHit[] = [];
      if (node.relatedFiles && node.relatedFiles.length > 0) {
        for (const ref of node.relatedFiles) {
          // ref 格式: "filePath:lineNumber" 或部分路径
          const [refPath, refLine] = ref.split(/(?::)(?=\d+$)/);
          const lineNum = refLine ? parseInt(refLine, 10) : 0;
          // 模糊匹配：找到文件路径包含 refPath 的 hit
          const matched = hits.filter(h => {
            if (lineNum && h.line === lineNum && h.filePath.includes(refPath.replace(/\.\.\.\//g, ''))) return true;
            if (h.filePath.includes(refPath.replace(/\.\.\.\//g, ''))) return true;
            // 取 refPath 的最后两段路径匹配
            const parts = refPath.split('/').filter(Boolean);
            const tail = parts.slice(-2).join('/');
            return h.filePath.includes(tail);
          });
          for (const m of matched) {
            if (!nodeHits.some(existing => existing.filePath === m.filePath && existing.line === m.line)) {
              nodeHits.push(m);
            }
          }
        }
      }
      // fallback: 如果 relatedFiles 匹配不到，用 layer 从 hitsByCapability 中取
      if (nodeHits.length === 0 && node.layer && hitsByCapability[node.layer]) {
        nodeHits.push(...hitsByCapability[node.layer].slice(0, 5));
      }
      nodeHitsMap[node.id] = nodeHits;
    }

    const flowGraph: EntityFlowGraph = {
      entityName,
      totalHits: hits.length,
      nodes: raw.nodes,
      edges: raw.edges,
      hitsByCapability,
      nodeHitsMap,
      summary: raw.summary,
    };

    console.log(chalk.green(`  ✓ 流向分析完成：${flowGraph.nodes.length} 步骤，${flowGraph.edges.length} 条连接`));

    return flowGraph;

  } catch (err) {
    console.log(chalk.yellow('  ⚠️  LLM 调用失败，使用基于位置的 mock 流向'));
    console.log(chalk.gray(`  错误: ${(err as Error).message}`));

    return generateMockFlow(entityName, hits, hitsByCapability);
  }
}

// ─── Mock：无 LLM 时基于命中位置生成简易流向 ────────────────────────────────

function generateMockFlow(
  entityName: string,
  hits: EntityHit[],
  hitsByCapability: Record<string, EntityHit[]>,
): EntityFlowGraph {
  // 按模块分组，每个模块一个节点
  const modules = Object.entries(hitsByCapability);
  const nodes: EntityFlowNode[] = modules.map(([module, moduleHits], i) => ({
    id: `node_${i + 1}`,
    type: 'capability' as const,
    name: module,
    description: `${entityName} 在此模块出现 ${moduleHits.length} 次（待 LLM 分析具体行为）`,
    hitCount: moduleHits.length,
    layer: module,
    snippet: moduleHits[0]?.codeSnippet,
  }));

  // 简单地按序连边
  const edges: EntityFlowEdge[] = [];
  for (let i = 0; i < nodes.length - 1; i++) {
    edges.push({
      source: nodes[i].id,
      target: nodes[i + 1].id,
      label: '推测流向（需 LLM 确认）',
      flowType: 'pass_through',
    });
  }

  // fallback 时 nodeHitsMap 直接用 hitsByCapability 按 layer 映射
  const nodeHitsMap: Record<string, EntityHit[]> = {};
  for (const node of nodes) {
    nodeHitsMap[node.id] = hitsByCapability[node.layer]?.slice(0, 5) || [];
  }

  return {
    entityName,
    totalHits: hits.length,
    nodes,
    edges,
    hitsByCapability,
    nodeHitsMap,
    summary: `实体 "${entityName}" 在 ${modules.length} 个模块中出现，共 ${hits.length} 次（LLM 不可用，显示推测流向）`,
  };
}
