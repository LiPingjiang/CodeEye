import Anthropic from '@anthropic-ai/sdk';
import http from 'node:http';
import https from 'node:https';
import chalk from 'chalk';
import type { ProjectSkeleton, CapabilityMap } from '../types.js';
import { skeletonToText } from '../parser/project-scanner.js';
import { parseCapabilityMapOutput } from './output-resilience.js';

// ─── LLM 配置 ─────────────────────────────────────────────────────────────────
// 用户可通过 .env 或环境变量配置 LLM 提供商（默认 Anthropic API）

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

// ─── 原生 HTTP fetch（绕过 undici 自动 gzip 解压问题）─────────────────────────
// 某些代理会返回 Content-Encoding: gzip 但实际内容是明文 JSON，
// 导致 Node.js undici fetch 的 Gunzip 解压器报错。
// 用 node:http/https 直接发请求，不做自动解压。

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
        'Accept-Encoding': 'identity',  // 告诉 proxy 不压缩
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf-8');
        const statusCode = res.statusCode!;

        // 构造一个兼容 SDK 的 Headers 对象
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

// ─── Anthropic 客户端初始化 ────────────────────────────────────────────────────

function createClient(config: LLMConfig): Anthropic {
  return new Anthropic({
    baseURL: config.baseURL,
    apiKey: config.apiKey,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fetch: (async (url: any, init?: any) => {
      // 使用原生 http 绕过 undici gzip 问题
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

function buildPrompt(skeletonText: string, projectName: string): string {
  return `你是一位资深软件架构师，擅长从代码结构中提炼系统的业务能力（Capability）。

以下是 Java 项目 "${projectName}" 的代码骨架（类名、注解、依赖关系、方法签名）：

\`\`\`
${skeletonText}
\`\`\`

请分析上述代码结构，**从业务视角**（不是代码视角）总结这个系统的核心功能。

要求：
1. 识别 3-8 个核心业务能力（Capability），能力命名要用自然语言描述业务，不能直接用包名或类名
2. 描述每个能力做什么（1-2句话），以及大致实现思路（不要提具体类名）
3. 描述能力之间的协作关系（谁触发谁、谁依赖谁）
4. 指出每个能力对应哪些 Java 包（包名列表，用于下钻）

请严格按如下 JSON 格式输出，不要有任何额外文字：

{
  "systemName": "系统名称",
  "systemDescription": "一句话描述这个系统是什么",
  "nodes": [
    {
      "id": "capability_1",
      "name": "能力名称（中文，如：意图识别）",
      "description": "这个能力做什么（1-2句话）",
      "implHint": "实现思路概要（不提类名，如：基于规则引擎+LLM推理实现意图分类）",
      "relatedPackages": ["com.example.intent", "com.example.intent.service"]
    }
  ],
  "edges": [
    {
      "source": "capability_1",
      "target": "capability_2",
      "relation": "triggers",
      "label": "识别意图后触发路由"
    }
  ]
}

relation 类型说明：
- triggers: 一个能力触发另一个（顺序执行）
- depends: 一个能力依赖另一个提供的数据/服务
- sequence: 流程中的顺序关系
- parallel: 可以并行执行
- uses: 使用另一个能力作为工具`;
}

// ─── 压缩骨架（避免超出 token 限制）────────────────────────────────────────

function compressSkeleton(skeleton: ProjectSkeleton, maxClasses = 120): ProjectSkeleton {
  // 过滤掉纯 DTO / Model / DO 包（命名特征识别）
  const filteredPackages = skeleton.packages.filter(pkg => {
    const name = pkg.name.toLowerCase();
    // 保留有业务逻辑的包，跳过纯数据对象包
    const isDataOnly = (name.endsWith('.dto') || name.endsWith('.vo') || name.endsWith('.po') ||
      name.endsWith('.entity') || name.endsWith('.model') || name.endsWith('.domain.model')) &&
      pkg.classes.every(c => c.methods.length === 0 || c.annotations.every(a => !['@Service', '@Component', '@Controller', '@Repository'].includes(a)));
    return !isDataOnly;
  });

  // 如果类还是太多，按注解优先级裁剪
  let totalClasses = filteredPackages.reduce((sum, p) => sum + p.classes.length, 0);
  if (totalClasses <= maxClasses) {
    return { ...skeleton, packages: filteredPackages, totalClasses };
  }

  // 优先保留有 Spring 核心注解的类
  const priorityAnnotations = new Set(['@Service', '@Controller', '@RestController', '@Component', '@Repository', '@Configuration']);
  const compressed = filteredPackages.map(pkg => ({
    ...pkg,
    classes: pkg.classes.filter(cls =>
      cls.annotations.some(a => priorityAnnotations.has(a)) || pkg.classes.length <= 3
    ),
  })).filter(pkg => pkg.classes.length > 0);

  totalClasses = compressed.reduce((sum, p) => sum + p.classes.length, 0);
  return { ...skeleton, packages: compressed, totalClasses };
}

// ─── 语义分批策略 ──────────────────────────────────────────────────────────────
// 当项目过大需要多批发送给 LLM 时，按功能域分组而非随机截断，
// 确保每批包含完整的依赖链。

interface SemanticBatch {
  packages: ProjectSkeleton['packages'];
  classCount: number;
  domainHint: string;  // 用于 LLM 提示这批数据的领域
}

/**
 * Split a large skeleton into semantically coherent batches.
 * Uses package dependency proximity + naming conventions to group related packages.
 */
function splitIntoSemanticBatches(skeleton: ProjectSkeleton, maxClassesPerBatch = 100): SemanticBatch[] {
  const packages = skeleton.packages;
  
  if (packages.reduce((s, p) => s + p.classes.length, 0) <= maxClassesPerBatch) {
    return [{
      packages,
      classCount: packages.reduce((s, p) => s + p.classes.length, 0),
      domainHint: skeleton.projectName,
    }];
  }

  // Step 1: Group packages by functional domain (2nd-level package name after common prefix)
  const pkgNames = packages.map(p => p.name);
  const parts = pkgNames[0]?.split('.') || [];
  let prefixLen = parts.length;
  for (const pkg of pkgNames) {
    const pkgParts = pkg.split('.');
    let match = 0;
    for (let i = 0; i < Math.min(prefixLen, pkgParts.length); i++) {
      if (parts[i] === pkgParts[i]) match++;
      else break;
    }
    prefixLen = Math.min(prefixLen, match);
  }

  // Group by domain segment
  const domainGroups = new Map<string, typeof packages>();
  for (const pkg of packages) {
    const suffix = pkg.name.split('.').slice(prefixLen);
    const domain = suffix[0] || '_root';
    if (!domainGroups.has(domain)) domainGroups.set(domain, []);
    domainGroups.get(domain)!.push(pkg);
  }

  // Step 2: Merge small domains and split large ones to respect batch size
  const batches: SemanticBatch[] = [];
  let currentBatch: typeof packages = [];
  let currentCount = 0;
  let currentDomains: string[] = [];

  for (const [domain, domainPkgs] of domainGroups) {
    const domainClassCount = domainPkgs.reduce((s, p) => s + p.classes.length, 0);

    if (domainClassCount > maxClassesPerBatch) {
      // Flush current batch first
      if (currentBatch.length > 0) {
        batches.push({
          packages: currentBatch,
          classCount: currentCount,
          domainHint: currentDomains.join(', '),
        });
        currentBatch = [];
        currentCount = 0;
        currentDomains = [];
      }
      // Split large domain: prioritize annotated classes
      const priorityAnnotations = new Set(['@Service', '@Controller', '@RestController', '@Component', '@Repository', '@Configuration']);
      const prioritized = domainPkgs.map(pkg => ({
        ...pkg,
        classes: pkg.classes.filter(cls =>
          cls.annotations.some(a => priorityAnnotations.has(a)) || pkg.classes.length <= 3
        ),
      })).filter(pkg => pkg.classes.length > 0);
      
      batches.push({
        packages: prioritized,
        classCount: prioritized.reduce((s, p) => s + p.classes.length, 0),
        domainHint: domain,
      });
    } else if (currentCount + domainClassCount > maxClassesPerBatch) {
      // Flush current batch and start new one with this domain
      if (currentBatch.length > 0) {
        batches.push({
          packages: currentBatch,
          classCount: currentCount,
          domainHint: currentDomains.join(', '),
        });
      }
      currentBatch = [...domainPkgs];
      currentCount = domainClassCount;
      currentDomains = [domain];
    } else {
      // Add to current batch
      currentBatch.push(...domainPkgs);
      currentCount += domainClassCount;
      currentDomains.push(domain);
    }
  }

  // Flush remaining
  if (currentBatch.length > 0) {
    batches.push({
      packages: currentBatch,
      classCount: currentCount,
      domainHint: currentDomains.join(', '),
    });
  }

  return batches;
}

/**
 * Build prompt for a specific batch, indicating it's part of a larger analysis.
 */
function buildBatchPrompt(skeletonText: string, projectName: string, batchInfo: { index: number; total: number; domainHint: string }): string {
  const batchContext = batchInfo.total > 1
    ? `\n注意：这是大型项目的第 ${batchInfo.index + 1}/${batchInfo.total} 批代码，当前批次侧重于 "${batchInfo.domainHint}" 领域的代码。\n请只分析本批次出现的功能，不要猜测其他批次的内容。\n`
    : '';

  return `你是一位资深软件架构师，擅长从代码结构中提炼系统的业务能力（Capability）。

以下是 Java 项目 "${projectName}" 的代码骨架（类名、注解、依赖关系、方法签名）：
${batchContext}
\`\`\`
${skeletonText}
\`\`\`

请分析上述代码结构，**从业务视角**（不是代码视角）总结这个系统的核心功能。

要求：
1. 识别 2-6 个核心业务能力（Capability），能力命名要用自然语言描述业务，不能直接用包名或类名
2. 描述每个能力做什么（1-2句话），以及大致实现思路（不要提具体类名）
3. 描述能力之间的协作关系（谁触发谁、谁依赖谁）
4. 指出每个能力对应哪些 Java 包（包名列表，用于下钻）

请严格按如下 JSON 格式输出，不要有任何额外文字：

{
  "systemName": "系统名称",
  "systemDescription": "一句话描述这个系统是什么",
  "nodes": [
    {
      "id": "capability_1",
      "name": "能力名称（中文，如：意图识别）",
      "description": "这个能力做什么（1-2句话）",
      "implHint": "实现思路概要（不提类名，如：基于规则引擎+LLM推理实现意图分类）",
      "relatedPackages": ["com.example.intent", "com.example.intent.service"]
    }
  ],
  "edges": [
    {
      "source": "capability_1",
      "target": "capability_2",
      "relation": "triggers",
      "label": "识别意图后触发路由"
    }
  ]
}

relation 类型说明：
- triggers: 一个能力触发另一个（顺序执行）
- depends: 一个能力依赖另一个提供的数据/服务
- sequence: 流程中的顺序关系
- parallel: 可以并行执行
- uses: 使用另一个能力作为工具`;
}

// ─── 从 Anthropic 响应中提取 JSON（已由 output-resilience.ts 取代）───────────

// ─── 主函数：生成 L0 功能地图 ────────────────────────────────────────────────

export async function generateCapabilityMap(skeleton: ProjectSkeleton): Promise<CapabilityMap> {
  const config = loadConfig();
  const client = createClient(config);

  console.log(chalk.cyan(`\n🤖 正在用 Anthropic (${config.model}) 生成功能地图...`));
  console.log(chalk.gray(`  API: ${config.baseURL}`));

  // 压缩骨架
  const compressed = compressSkeleton(skeleton);

  // 语义分批：按功能域分组
  const batches = splitIntoSemanticBatches(compressed);
  console.log(chalk.gray(`  输入骨架: ${compressed.totalClasses} 个类，分为 ${batches.length} 批`));

  if (batches.length === 1) {
    // 单批直接发送（原有逻辑）
    return generateSingleBatch(client, config, batches[0], skeleton.projectName);
  }

  // 多批模式：逐批生成后合并
  console.log(chalk.cyan(`  📦 大型项目，采用语义分批策略 (${batches.length} 批)`));
  const batchResults: CapabilityMap[] = [];

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    console.log(chalk.gray(`  [${i + 1}/${batches.length}] 域: ${batch.domainHint} (${batch.classCount} 个类)`));

    try {
      const result = await generateSingleBatch(client, config, batch, skeleton.projectName, {
        index: i,
        total: batches.length,
        domainHint: batch.domainHint,
      });
      batchResults.push(result);
    } catch (err) {
      console.log(chalk.yellow(`  ⚠️  批次 ${i + 1} 失败: ${(err as Error).message}`));
    }
  }

  if (batchResults.length === 0) {
    console.log(chalk.yellow('  ⚠️  所有批次均失败，使用 mock 数据'));
    return generateMockCapabilityMap(skeleton);
  }

  // 合并多批结果
  const merged = mergeBatchResults(batchResults, skeleton.projectName);
  console.log(chalk.green(`  ✓ 合并完成：${merged.nodes.length} 个能力节点，${merged.edges.length} 条关系边`));
  return merged;
}

/**
 * Generate capability map from a single batch.
 */
async function generateSingleBatch(
  client: Anthropic,
  config: LLMConfig,
  batch: SemanticBatch,
  projectName: string,
  batchInfo?: { index: number; total: number; domainHint: string },
): Promise<CapabilityMap> {
  const batchSkeleton: ProjectSkeleton = {
    projectName,
    rootPath: '',
    packages: batch.packages,
    totalClasses: batch.classCount,
  };
  const skeletonText = skeletonToText(batchSkeleton);

  console.log(chalk.gray(`    约 ${Math.round(skeletonText.length / 4)} tokens`));

  const prompt = batchInfo
    ? buildBatchPrompt(skeletonText, projectName, batchInfo)
    : buildPrompt(skeletonText, projectName);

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

    const { data: raw, report } = parseCapabilityMapOutput(content);

    if (report.itemsDropped > 0) {
      console.log(chalk.yellow(`    ⚠️  丢弃了 ${report.itemsDropped} 个无效项`));
    }

    const capabilityMap: CapabilityMap = {
      systemName: raw.systemName,
      systemDescription: raw.systemDescription,
      nodes: raw.nodes.map(n => ({
        id: n.id,
        name: n.name,
        description: n.description,
        implHint: n.implHint,
        relatedPackages: n.relatedPackages,
      })),
      edges: raw.edges.map(e => ({
        source: e.source,
        target: e.target,
        relation: e.relation as CapabilityMap['edges'][0]['relation'],
        label: e.label,
      })),
      generatedAt: new Date().toISOString(),
    };

    console.log(chalk.green(`    ✓ ${capabilityMap.nodes.length} 个能力节点`));
    return capabilityMap;

  } catch (err) {
    console.log(chalk.yellow('    ⚠️  LLM 调用失败，使用 mock 数据'));
    console.log(chalk.gray(`    错误: ${(err as Error).message}`));
    console.log(chalk.gray('    提示: 请检查 .env 配置或设置 ANTHROPIC_API_KEY 环境变量'));
    return generateMockCapabilityMap({
      projectName,
      rootPath: '',
      packages: batch.packages,
      totalClasses: batch.classCount,
    });
  }
}

/**
 * Merge capability maps from multiple batches.
 * Deduplicates nodes with similar names and reconnects edges.
 */
function mergeBatchResults(results: CapabilityMap[], projectName: string): CapabilityMap {
  const allNodes: CapabilityMap['nodes'] = [];
  const allEdges: CapabilityMap['edges'] = [];
  const seenNodeNames = new Map<string, string>();  // normalized name → id

  let nodeCounter = 1;

  for (const result of results) {
    const idRemap = new Map<string, string>();  // old id → new unified id

    for (const node of result.nodes) {
      // Deduplicate by normalized name
      const normalizedName = node.name.toLowerCase().replace(/\s+/g, '');
      if (seenNodeNames.has(normalizedName)) {
        // Merge packages into existing node
        const existingId = seenNodeNames.get(normalizedName)!;
        const existingNode = allNodes.find(n => n.id === existingId);
        if (existingNode) {
          const merged = new Set([...existingNode.relatedPackages, ...node.relatedPackages]);
          existingNode.relatedPackages = Array.from(merged);
        }
        idRemap.set(node.id, existingId);
      } else {
        const newId = `capability_${nodeCounter++}`;
        seenNodeNames.set(normalizedName, newId);
        idRemap.set(node.id, newId);
        allNodes.push({ ...node, id: newId });
      }
    }

    for (const edge of result.edges) {
      const newSource = idRemap.get(edge.source) || edge.source;
      const newTarget = idRemap.get(edge.target) || edge.target;
      // Only add edge if both nodes exist
      if (allNodes.some(n => n.id === newSource) && allNodes.some(n => n.id === newTarget)) {
        allEdges.push({ ...edge, source: newSource, target: newTarget });
      }
    }
  }

  return {
    systemName: projectName,
    systemDescription: results[0]?.systemDescription || `${projectName} 系统功能分析`,
    nodes: allNodes,
    edges: allEdges,
    generatedAt: new Date().toISOString(),
  };
}

// ─── L1 子层：对单个 Capability 做深入分解 ────────────────────────────────────

function buildDrillPrompt(
  parentCapability: { name: string; description: string; implHint: string },
  skeletonText: string,
): string {
  return `你是一位资深软件架构师。现在需要对一个功能模块进行更细粒度的分解。

该模块名称：${parentCapability.name}
模块描述：${parentCapability.description}
实现思路：${parentCapability.implHint}

以下是该模块包含的具体代码骨架（类名、注解、方法签名）：

\`\`\`
${skeletonText}
\`\`\`

请将该模块进一步分解为 2-5 个子功能（Sub-Capability），每个子功能代表一个有意义的内部分工。

要求：
1. 子功能命名用自然语言描述业务/技术职责
2. 描述每个子功能做什么，以及对应哪些包/类
3. 描述子功能之间的协作关系

请严格按如下 JSON 格式输出，不要有任何额外文字：

{
  "systemName": "${parentCapability.name}",
  "systemDescription": "${parentCapability.description}",
  "nodes": [
    {
      "id": "sub_1",
      "name": "子功能名称",
      "description": "这个子功能做什么",
      "implHint": "实现思路",
      "relatedPackages": ["com.example.xxx"]
    }
  ],
  "edges": [
    {
      "source": "sub_1",
      "target": "sub_2",
      "relation": "triggers",
      "label": "触发描述"
    }
  ]
}

relation 类型：triggers | depends | sequence | parallel | uses`;
}

/**
 * Generate L1 sub-capability map for a specific capability node.
 * Extracts relevant classes from skeleton and asks LLM to decompose.
 */
export async function generateSubCapabilityMap(
  parentCapability: { name: string; description: string; implHint: string; relatedPackages: string[] },
  skeleton: ProjectSkeleton,
): Promise<CapabilityMap> {
  const config = loadConfig();
  const client = createClient(config);

  console.log(chalk.cyan(`\n🔍 正在用 LLM 生成 L1 子层: "${parentCapability.name}"...`));

  // Extract only packages relevant to this capability
  const relevantPackages = skeleton.packages.filter(pkg =>
    parentCapability.relatedPackages.some(rp => pkg.name === rp || pkg.name.startsWith(rp + '.') || rp.startsWith(pkg.name)),
  );

  if (relevantPackages.length === 0) {
    console.log(chalk.yellow('  ⚠️  未找到相关包，返回空子图'));
    return {
      systemName: parentCapability.name,
      systemDescription: parentCapability.description,
      nodes: [],
      edges: [],
      generatedAt: new Date().toISOString(),
    };
  }

  const subSkeleton: ProjectSkeleton = {
    projectName: parentCapability.name,
    rootPath: skeleton.rootPath,
    packages: relevantPackages,
    totalClasses: relevantPackages.reduce((sum, p) => sum + p.classes.length, 0),
  };

  const skeletonText = skeletonToText(subSkeleton);
  console.log(chalk.gray(`  子骨架: ${subSkeleton.totalClasses} 个类，约 ${Math.round(skeletonText.length / 4)} tokens`));

  const prompt = buildDrillPrompt(parentCapability, skeletonText);

  try {
    const response = await client.messages.create({
      model: config.model,
      max_tokens: 3000,
      messages: [{ role: 'user', content: prompt }],
    });

    const content = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map(block => block.text)
      .join('');

    if (!content) throw new Error('LLM 返回空内容');

    const { data: raw } = parseCapabilityMapOutput(content);

    const subMap: CapabilityMap = {
      systemName: raw.systemName || parentCapability.name,
      systemDescription: raw.systemDescription || parentCapability.description,
      nodes: raw.nodes.map(n => ({
        id: n.id,
        name: n.name,
        description: n.description,
        implHint: n.implHint,
        relatedPackages: n.relatedPackages,
      })),
      edges: raw.edges.map(e => ({
        source: e.source,
        target: e.target,
        relation: e.relation as CapabilityMap['edges'][0]['relation'],
        label: e.label,
      })),
      generatedAt: new Date().toISOString(),
    };

    console.log(chalk.green(`  ✓ L1 子层生成完成: ${subMap.nodes.length} 个子功能`));
    return subMap;
  } catch (err) {
    console.log(chalk.yellow(`  ⚠️  L1 LLM 失败，使用包结构降级`));
    console.log(chalk.gray(`  错误: ${(err as Error).message}`));
    // Fallback: 用 relatedPackages 生成简单子图
    return {
      systemName: parentCapability.name,
      systemDescription: parentCapability.description,
      nodes: relevantPackages.map((pkg, i) => ({
        id: `sub_${i + 1}`,
        name: pkg.name.split('.').slice(-2).join('.'),
        description: `包 ${pkg.name} 的功能实现（${pkg.classes.length} 个类）`,
        implHint: `包含 ${pkg.classes.map(c => c.name).slice(0, 5).join(', ')}${pkg.classes.length > 5 ? ' 等' : ''}`,
        relatedPackages: [pkg.name],
      })),
      edges: [],
      generatedAt: new Date().toISOString(),
    };
  }
}

// ─── Mock：从包结构推测功能地图（无 LLM 时的降级方案）─────────────────────

function generateMockCapabilityMap(skeleton: ProjectSkeleton): CapabilityMap {
  // 取顶层包（去掉公共前缀后的第一级）
  const pkgNames = skeleton.packages.map(p => p.name);

  // 找公共前缀
  const parts = pkgNames[0]?.split('.') || [];
  let prefixLen = parts.length;
  for (const pkg of pkgNames) {
    const pkgParts = pkg.split('.');
    let match = 0;
    for (let i = 0; i < Math.min(prefixLen, pkgParts.length); i++) {
      if (parts[i] === pkgParts[i]) match++;
      else break;
    }
    prefixLen = Math.min(prefixLen, match);
  }

  // 按第一级子包分组
  const groups = new Map<string, string[]>();
  for (const pkg of pkgNames) {
    const suffix = pkg.split('.').slice(prefixLen);
    if (suffix.length === 0) continue;
    const group = suffix[0];
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(pkg);
  }

  const nodes = Array.from(groups.entries()).map(([group, pkgs], i) => ({
    id: `capability_${i + 1}`,
    name: group,
    description: `${group} 相关功能（待 LLM 分析）`,
    implHint: '请设置 ANTHROPIC_API_KEY 环境变量后重试',
    relatedPackages: pkgs,
  }));

  return {
    systemName: skeleton.projectName,
    systemDescription: '（请配置 ANTHROPIC_API_KEY 环境变量获取 AI 生成的系统描述）',
    nodes,
    edges: [],
    generatedAt: new Date().toISOString(),
  };
}
