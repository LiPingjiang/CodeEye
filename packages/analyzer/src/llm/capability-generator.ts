import Anthropic from '@anthropic-ai/sdk';
import chalk from 'chalk';
import type { ProjectSkeleton, CapabilityMap, CodeGraph, CodeEdge } from '../types.js';
import { skeletonToText } from '../parser/project-scanner.js';
import { parseCapabilityMapOutput } from './output-resilience.js';
import { loadLLMConfig, callLLM, rawFetchForSDK, logLLMConfig } from './llm-client.js';
import type { LLMConfig } from './llm-client.js';

// ─── Anthropic 客户端初始化（仅 mode=anthropic 时使用）────────────────────────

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
      return rawFetchForSDK(String(url), {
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
  const config = loadLLMConfig();

  console.log(chalk.cyan(`\n🤖 正在生成功能地图...`));
  logLLMConfig(config);

  // 压缩骨架
  const compressed = compressSkeleton(skeleton);

  // 语义分批：按功能域分组
  const batches = splitIntoSemanticBatches(compressed);
  console.log(chalk.gray(`  输入骨架: ${compressed.totalClasses} 个类，分为 ${batches.length} 批`));

  if (batches.length === 1) {
    // 单批直接发送
    return generateSingleBatch(config, batches[0], skeleton.projectName);
  }

  // 多批模式：逐批生成后合并
  console.log(chalk.cyan(`  📦 大型项目，采用语义分批策略 (${batches.length} 批)`));
  const batchResults: CapabilityMap[] = [];

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    console.log(chalk.gray(`  [${i + 1}/${batches.length}] 域: ${batch.domainHint} (${batch.classCount} 个类)`));

    try {
      const result = await generateSingleBatch(config, batch, skeleton.projectName, {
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
 * 支持 Anthropic SDK 模式和 OpenAI 兼容模式。
 */
async function generateSingleBatch(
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
    let content: string;

    if (config.mode === 'openai') {
      // OpenAI 兼容模式：直接用 callLLM
      content = await callLLM(config, {
        messages: [{ role: 'user', content: prompt }],
      });
    } else {
      // Anthropic SDK 模式
      const client = createClient(config);
      const response = await client.messages.create({
        model: config.model,
        max_tokens: 4096,
        messages: [{ role: 'user', content: prompt }],
      });

      content = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === 'text')
        .map(block => block.text)
        .join('');
    }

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
    console.log(chalk.gray('    提示: 请检查 .env 中的 LLM_MODE / LLM_BASE_URL / LLM_API_KEY 配置'));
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
  referenceEdges?: string,
): string {
  const refSection = referenceEdges
    ? `\n\n以下是静态分析出的该模块内部确定性依赖关系（import、方法调用、依赖注入、接口实现、继承）：\n\n\`\`\`\n${referenceEdges}\n\`\`\`\n\n请务必参考这些确定性关系来生成节点之间的 edges。如果 A 包中的类依赖注入了 B 包中的类，则对应节点之间应有 depends/uses 关系；如果 A 调用了 B，则有 triggers/uses 关系。`
    : '';

  return `你是一位资深软件架构师。现在需要对一个功能模块进行更细粒度的分解。

该模块名称：${parentCapability.name}
模块描述：${parentCapability.description}
实现思路：${parentCapability.implHint}

以下是该模块包含的具体代码骨架（类名、注解、方法签名）：

\`\`\`
${skeletonText}
\`\`\`
${refSection}

请将该模块进一步分解为 2-5 个子功能（Sub-Capability），每个子功能代表一个有意义的内部分工。

要求：
1. 子功能命名必须使用业务语义的自然语言（如"对话会话管理"、"AI模型路由"），禁止直接使用 Java 包路径或类名作为节点名
2. 描述每个子功能做什么，以及对应哪些包/类
3. 必须根据代码中的真实依赖关系生成 edges（调用关系→uses/triggers, 依赖注入→depends, 数据流→sequence）。如果存在静态分析的依赖关系数据，edges 不能为空

请严格按如下 JSON 格式输出，不要有任何额外文字：

{
  "systemName": "${parentCapability.name}",
  "systemDescription": "${parentCapability.description}",
  "nodes": [
    {
      "id": "sub_1",
      "name": "子功能名称（业务语义）",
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
/**
 * Extract relevant CodeGraph edges for a set of packages, and format as text.
 */
function extractRelevantEdges(codeGraph: CodeGraph, relatedPackages: string[]): { text: string; edges: CodeEdge[] } {
  // Find all CodeGraph node IDs that belong to the relevant packages
  const relevantNodeIds = new Set<string>();
  for (const node of codeGraph.nodes) {
    if (relatedPackages.some(pkg => node.fqn.startsWith(pkg) || node.fqn === pkg)) {
      relevantNodeIds.add(node.id);
    }
  }

  // Filter edges where both source and target are in the relevant set
  // (or at least one is, for cross-boundary edges)
  const relevantEdges = codeGraph.edges.filter(
    e => relevantNodeIds.has(e.source) || relevantNodeIds.has(e.target),
  );

  // Build readable text (limit to avoid token explosion)
  const edgeTypeLabel: Record<string, string> = {
    extends: '继承',
    implements: '实现',
    calls: '调用',
    imports: '导入',
    injects: '注入',
    contains: '包含',
  };

  const nodeMap = new Map(codeGraph.nodes.map(n => [n.id, n]));
  const lines: string[] = [];
  const maxLines = 80; // Cap to avoid exceeding context window

  for (const edge of relevantEdges) {
    if (lines.length >= maxLines) break;
    // Skip 'contains' edges (package→class) as they're less useful for relationship inference
    if (edge.type === 'contains') continue;
    const src = nodeMap.get(edge.source);
    const tgt = nodeMap.get(edge.target);
    if (src && tgt) {
      lines.push(`${src.fqn} --[${edgeTypeLabel[edge.type] || edge.type}]--> ${tgt.fqn}`);
    }
  }

  return { text: lines.join('\n'), edges: relevantEdges };
}

/**
 * Infer capability edges from CodeGraph edges in fallback mode.
 * Maps class-level edges to package-level node relationships.
 */
function inferEdgesFromCodeGraph(
  codeGraph: CodeGraph,
  nodes: Array<{ id: string; relatedPackages: string[] }>,
): CapabilityMap['edges'] {
  const edges: CapabilityMap['edges'] = [];
  const edgeSet = new Set<string>(); // dedup

  const nodeMap = new Map(codeGraph.nodes.map(n => [n.id, n]));

  // Build a lookup: package prefix → capability node id
  const pkgToNodeId = new Map<string, string>();
  for (const node of nodes) {
    for (const pkg of node.relatedPackages) {
      pkgToNodeId.set(pkg, node.id);
    }
  }

  // Helper to find which capability node a FQN belongs to
  function findOwnerNode(fqn: string): string | null {
    for (const [pkg, nodeId] of pkgToNodeId.entries()) {
      if (fqn.startsWith(pkg)) return nodeId;
    }
    return null;
  }

  const edgeTypeToRelation: Record<string, string> = {
    calls: 'uses',
    injects: 'depends',
    imports: 'depends',
    extends: 'depends',
    implements: 'depends',
  };

  for (const codeEdge of codeGraph.edges) {
    if (codeEdge.type === 'contains') continue;
    const src = nodeMap.get(codeEdge.source);
    const tgt = nodeMap.get(codeEdge.target);
    if (!src || !tgt) continue;

    const srcNodeId = findOwnerNode(src.fqn);
    const tgtNodeId = findOwnerNode(tgt.fqn);

    if (srcNodeId && tgtNodeId && srcNodeId !== tgtNodeId) {
      const key = `${srcNodeId}->${tgtNodeId}`;
      if (!edgeSet.has(key)) {
        edgeSet.add(key);
        edges.push({
          source: srcNodeId,
          target: tgtNodeId,
          relation: (edgeTypeToRelation[codeEdge.type] || 'uses') as CapabilityMap['edges'][0]['relation'],
          label: codeEdge.type === 'calls' ? '方法调用'
            : codeEdge.type === 'injects' ? '依赖注入'
            : codeEdge.type === 'imports' ? '引用'
            : codeEdge.type === 'extends' ? '继承'
            : codeEdge.type === 'implements' ? '接口实现'
            : '关联',
        });
      }
    }
  }

  return edges;
}

export async function generateSubCapabilityMap(
  parentCapability: { name: string; description: string; implHint: string; relatedPackages: string[] },
  skeleton: ProjectSkeleton,
  codeGraph?: CodeGraph | null,
): Promise<CapabilityMap> {
  const config = loadLLMConfig();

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

  // Extract relevant static reference edges
  let referenceEdgesText: string | undefined;
  if (codeGraph && codeGraph.edges.length > 0) {
    const { text } = extractRelevantEdges(codeGraph, parentCapability.relatedPackages);
    if (text) {
      referenceEdgesText = text;
      console.log(chalk.gray(`  静态引用: ${text.split('\n').length} 条相关边`));
    }
  }

  const prompt = buildDrillPrompt(parentCapability, skeletonText, referenceEdgesText);

  try {
    let content: string;

    if (config.mode === 'openai') {
      content = await callLLM(config, {
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 3000,
      });
    } else {
      const client = createClient(config);
      const response = await client.messages.create({
        model: config.model,
        max_tokens: 3000,
        messages: [{ role: 'user', content: prompt }],
      });

      content = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === 'text')
        .map(block => block.text)
        .join('');
    }

    if (!content) throw new Error('LLM 返回空内容');

    const { data: raw } = parseCapabilityMapOutput(content);

    const nodes = raw.nodes.map(n => ({
      id: n.id,
      name: n.name,
      description: n.description,
      implHint: n.implHint,
      relatedPackages: n.relatedPackages,
    }));

    let edges = raw.edges.map(e => ({
      source: e.source,
      target: e.target,
      relation: e.relation as CapabilityMap['edges'][0]['relation'],
      label: e.label,
    }));

    // Safety net: if LLM returned no edges but we have static data, infer from CodeGraph
    if (edges.length === 0 && codeGraph) {
      console.log(chalk.yellow(`  ⚠️  LLM 未生成 edges，使用静态引用图推断`));
      edges = inferEdgesFromCodeGraph(codeGraph, nodes);
      console.log(chalk.gray(`  推断出 ${edges.length} 条边`));
    }

    const subMap: CapabilityMap = {
      systemName: raw.systemName || parentCapability.name,
      systemDescription: raw.systemDescription || parentCapability.description,
      nodes,
      edges,
      generatedAt: new Date().toISOString(),
    };

    console.log(chalk.green(`  ✓ L1 子层生成完成: ${subMap.nodes.length} 个子功能, ${subMap.edges.length} 条边`));
    return subMap;
  } catch (err) {
    console.log(chalk.yellow(`  ⚠️  L1 LLM 失败，使用包结构降级`));
    console.log(chalk.gray(`  错误: ${(err as Error).message}`));
    // Fallback: 用 relatedPackages 生成简单子图
    const fallbackNodes = relevantPackages.map((pkg, i) => ({
      id: `sub_${i + 1}`,
      name: pkg.name.split('.').slice(-2).join('.'),
      description: `包 ${pkg.name} 的功能实现（${pkg.classes.length} 个类）`,
      implHint: `包含 ${pkg.classes.map(c => c.name).slice(0, 5).join(', ')}${pkg.classes.length > 5 ? ' 等' : ''}`,
      relatedPackages: [pkg.name],
    }));

    // Infer edges from CodeGraph even in fallback mode
    const fallbackEdges = codeGraph
      ? inferEdgesFromCodeGraph(codeGraph, fallbackNodes)
      : [];

    if (fallbackEdges.length > 0) {
      console.log(chalk.gray(`  降级模式推断出 ${fallbackEdges.length} 条边`));
    }

    return {
      systemName: parentCapability.name,
      systemDescription: parentCapability.description,
      nodes: fallbackNodes,
      edges: fallbackEdges,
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
