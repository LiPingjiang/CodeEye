import Fastify from 'fastify';
import { existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, unlinkSync, statSync } from 'fs';
import { resolve, join } from 'path';
import { createHash } from 'crypto';
import { glob } from 'glob';
import { config } from 'dotenv';
import { scanProject } from '../parser/project-scanner.js';
import { generateCapabilityMap, generateSubCapabilityMap } from '../llm/capability-generator.js';
import { searchEntity } from '../tracer/entity-tracer.js';
import { generateEntityFlow } from '../tracer/entity-flow-generator.js';
import { buildCodeGraph, resolveReferences } from '../graph/reference-resolver.js';
import { detectCommunities } from '../graph/community-detection.js';
import type { CommunityAnalysis } from '../graph/community-detection.js';
import { analyzeDiffImpact, quickImpactSummary } from '../graph/diff-impact.js';
import type { DiffMode } from '../graph/diff-impact.js';
import { FileWatcher } from '../watcher/file-watcher.js';
import type { BatchChangeEvent } from '../watcher/file-watcher.js';
import type { CapabilityMap, ProjectSkeleton, CodeGraph } from '../types.js';
import type { EntityFlowGraph } from '../tracer/entity-tracer.js';
import { loadLLMConfig, callLLM } from '../llm/llm-client.js';

config();

// ─── 文件缓存工具（持久化到用户目录，重启不丢失）──────────────────────────────
import { homedir } from 'node:os';
const CACHE_DIR = resolve(homedir(), '.codeeye', 'cache');

function ensureCacheDir() {
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
}

function cacheKey(parts: string[]): string {
  return createHash('md5').update(parts.join('|')).digest('hex');
}

function getCached<T>(key: string): T | null {
  ensureCacheDir();
  const file = join(CACHE_DIR, `${key}.json`);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf-8')) as T;
  } catch { return null; }
}

function setCache(key: string, data: unknown): void {
  ensureCacheDir();
  const file = join(CACHE_DIR, `${key}.json`);
  writeFileSync(file, JSON.stringify(data), 'utf-8');
}

function listCache(): Array<{ key: string; file: string; size: number; mtime: string }> {
  ensureCacheDir();
  return readdirSync(CACHE_DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => {
      const stat = statSync(join(CACHE_DIR, f));
      return { key: f.replace('.json', ''), file: f, size: stat.size, mtime: stat.mtime.toISOString() };
    });
}

function clearCache(key?: string): number {
  ensureCacheDir();
  if (key) {
    const file = join(CACHE_DIR, `${key}.json`);
    if (existsSync(file)) { unlinkSync(file); return 1; }
    return 0;
  }
  const files = readdirSync(CACHE_DIR).filter(f => f.endsWith('.json') && f !== '_projects.json');
  for (const f of files) unlinkSync(join(CACHE_DIR, f));
  return files.length;
}

// ─── 项目历史记录（持久化在 ~/.codeeye/cache/_projects.json）─────────────────

interface ProjectRecord {
  path: string;
  name: string;
  lastAnalyzed: string;
  cacheKey: string;
}

function getProjectsFile(): string {
  ensureCacheDir();
  return join(CACHE_DIR, '_projects.json');
}

function loadProjectHistory(): ProjectRecord[] {
  const file = getProjectsFile();
  if (!existsSync(file)) return [];
  try {
    return JSON.parse(readFileSync(file, 'utf-8')) as ProjectRecord[];
  } catch { return []; }
}

function saveProjectHistory(records: ProjectRecord[]): void {
  writeFileSync(getProjectsFile(), JSON.stringify(records, null, 2), 'utf-8');
}

function recordProject(projectPath: string, ck: string): void {
  const records = loadProjectHistory();
  const name = projectPath.split('/').filter(Boolean).pop() || projectPath;
  const existing = records.findIndex(r => r.path === projectPath);
  const entry: ProjectRecord = { path: projectPath, name, lastAnalyzed: new Date().toISOString(), cacheKey: ck };
  if (existing >= 0) {
    records[existing] = entry;
  } else {
    records.unshift(entry);
  }
  // 保留最近 20 个
  saveProjectHistory(records.slice(0, 20));
}

const app = Fastify({ logger: false });

// ─── CORS（供前端开发服务器访问）───────────────────────────────────────────
app.addHook('onSend', (_req, reply, _payload, done) => {
  reply.header('Access-Control-Allow-Origin', '*');
  reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  reply.header('Access-Control-Allow-Headers', 'Content-Type');
  done();
});

app.options('*', (_req, reply) => { reply.send(); });

// ─── 内存缓存 ────────────────────────────────────────────────────────────────
let cachedSkeleton: ProjectSkeleton | null = null;
let cachedCapabilityMap: CapabilityMap | null = null;
let cachedCodeGraph: CodeGraph | null = null;
let cachedCommunities: CommunityAnalysis | null = null;
let lastProjectPath = '';

// ─── File Watcher ─────────────────────────────────────────────────────────────
let fileWatcher: FileWatcher | null = null;
const sseClients: Set<{ send: (event: string, data: unknown) => void; close: () => void }> = new Set();

// ─── 路由 ────────────────────────────────────────────────────────────────────

// 健康检查
app.get('/health', async () => ({ ok: true, version: '0.1.0' }));

// 分析项目（核心接口）
app.post<{ Body: { projectPath: string; force?: boolean } }>('/api/analyze', async (req, reply) => {
  const { projectPath, force = false } = req.body;
  if (!projectPath) return reply.status(400).send({ error: 'projectPath is required' });

  const resolved = resolve(projectPath);
  if (!existsSync(resolved)) return reply.status(400).send({ error: `Path not found: ${resolved}` });

  // 有缓存且路径相同则复用
  if (!force && cachedCapabilityMap && lastProjectPath === resolved) {
    const capabilityCommunities = cachedCommunities
      ? mapCommunitiesToCapabilities(cachedCapabilityMap, cachedCommunities)
      : undefined;
    return { cached: true, capabilityMap: cachedCapabilityMap, capabilityCommunities };
  }

  try {
    const skeleton = await scanProject(resolved);
    cachedSkeleton = skeleton;
    lastProjectPath = resolved;

    // 构建确定性静态代码图（import、调用、Spring 链路）
    const codeGraph = buildCodeGraph(skeleton);
    cachedCodeGraph = codeGraph;
    console.log(`  ✓ 静态图: ${codeGraph.nodes.length} 节点, ${codeGraph.edges.length} 边`);

    // 社区检测（Louvain 算法）
    const communities = detectCommunities(codeGraph, skeleton);
    cachedCommunities = communities;
    console.log(`  ✓ 社区检测: ${communities.totalCommunities} 个社区, modularity=${communities.modularity.toFixed(3)}`);

    const capabilityMap = await generateCapabilityMap(skeleton);
    cachedCapabilityMap = capabilityMap;

    // 将社区信息映射到能力节点（基于 relatedPackages 交集）
    const capabilityCommunities = mapCommunitiesToCapabilities(capabilityMap, communities);

    // 记录项目到历史
    const projectCacheKey = cacheKey(['project', resolved]);
    recordProject(resolved, projectCacheKey);
    setCache(projectCacheKey, capabilityMap);

    // 启动 File Watcher（如果未运行或监控路径变化）
    await startFileWatcher(resolved);

    return {
      cached: false,
      capabilityMap,
      capabilityCommunities,
      communityAnalysis: communities,
      codeGraphStats: { nodes: codeGraph.nodes.length, edges: codeGraph.edges.length },
    };
  } catch (err) {
    return reply.status(500).send({ error: (err as Error).message });
  }
});

// 读取本地已生成的 capability-map.json（快速启动用）
app.get('/api/capability-map', async (_req, reply) => {
  // 优先内存缓存
  if (cachedCapabilityMap) return { capabilityMap: cachedCapabilityMap };

  // 尝试读本地文件
  const localPath = resolve('output/capability-map.json');
  if (existsSync(localPath)) {
    const raw = JSON.parse(readFileSync(localPath, 'utf-8')) as CapabilityMap;
    cachedCapabilityMap = raw;
    return { capabilityMap: raw };
  }

  return reply.status(404).send({ error: '暂无数据，请先 POST /api/analyze' });
});

// 获取项目骨架（调试用）
app.get('/api/skeleton', async (_req, reply) => {
  if (cachedSkeleton) return { skeleton: cachedSkeleton };

  const localPath = resolve('output/skeleton.json');
  if (existsSync(localPath)) {
    return { skeleton: JSON.parse(readFileSync(localPath, 'utf-8')) };
  }

  return reply.status(404).send({ error: '暂无骨架数据' });
});

// ─── L1 子层钻取（LLM 生成子功能分解）──────────────────────────────────────

app.post<{ Body: { capabilityId: string; force?: boolean } }>('/api/capability-drill', async (req, reply) => {
  const { capabilityId, force = false } = req.body;
  if (!capabilityId) return reply.status(400).send({ error: 'capabilityId is required' });
  if (!cachedCapabilityMap) return reply.status(400).send({ error: '需要先 POST /api/analyze' });
  if (!cachedSkeleton) return reply.status(400).send({ error: '需要先 POST /api/analyze（无骨架数据）' });

  const node = cachedCapabilityMap.nodes.find(n => n.id === capabilityId);
  if (!node) return reply.status(404).send({ error: `Capability "${capabilityId}" not found` });

  // Cache key for drill result
  const ck = cacheKey(['drill', lastProjectPath, capabilityId]);
  if (!force) {
    const cached = getCached<CapabilityMap>(ck);
    if (cached) {
      console.log(`  ✓ 命中钻取缓存 [${ck.slice(0, 8)}] for "${node.name}"`);
      return { subCapabilityMap: cached, _cached: true };
    }
  }

  try {
    const subMap = await generateSubCapabilityMap(
      { name: node.name, description: node.description, implHint: node.implHint, relatedPackages: node.relatedPackages },
      cachedSkeleton,
      cachedCodeGraph,
    );
    setCache(ck, subMap);
    return { subCapabilityMap: subMap };
  } catch (err) {
    return reply.status(500).send({ error: (err as Error).message });
  }
});

// ─── Capability → Source Files 映射 ──────────────────────────────────────────

app.get<{ Params: { capabilityId: string } }>('/api/capability/:capabilityId/files', async (req, reply) => {
  const { capabilityId } = req.params;
  if (!cachedCapabilityMap) return reply.status(400).send({ error: '需要先 POST /api/analyze' });
  if (!cachedSkeleton) return reply.status(400).send({ error: '需要先 POST /api/analyze（无骨架数据）' });

  const node = cachedCapabilityMap.nodes.find(n => n.id === capabilityId);
  if (!node) return reply.status(404).send({ error: `Capability "${capabilityId}" not found` });

  // 方式1: 如果有 CodeGraph 且节点已归因，使用 capabilityId 直接查
  if (cachedCodeGraph) {
    const codeNodes = cachedCodeGraph.nodes.filter(cn =>
      cn.capabilityId === capabilityId && cn.type !== 'package' && cn.type !== 'method'
    );
    if (codeNodes.length > 0) {
      return {
        capabilityId,
        capabilityName: node.name,
        files: codeNodes.map(cn => ({
          filePath: cn.filePath,
          className: cn.name,
          fqn: cn.fqn,
          type: cn.type,
          annotations: cn.annotations,
        })),
      };
    }
  }

  // 方式2: 回退到 relatedPackages 包名匹配
  const matchedFiles: Array<{ filePath: string; className: string; fqn: string; type: string; annotations: string[] }> = [];
  for (const pkg of cachedSkeleton.packages) {
    const matches = node.relatedPackages.some(rp =>
      pkg.name === rp || pkg.name.startsWith(rp + '.') || rp.startsWith(pkg.name)
    );
    if (matches) {
      for (const cls of pkg.classes) {
        matchedFiles.push({
          filePath: cls.filePath,
          className: cls.name,
          fqn: cls.fqn,
          type: cls.type,
          annotations: cls.annotations,
        });
      }
    }
  }

  return {
    capabilityId,
    capabilityName: node.name,
    files: matchedFiles,
  };
});

// ─── 代码片段获取 ─────────────────────────────────────────────────────────────

app.post<{ Body: { filePath: string; startLine?: number; endLine?: number } }>('/api/source-snippet', async (req, reply) => {
  const { filePath, startLine = 1, endLine } = req.body;
  if (!filePath) return reply.status(400).send({ error: 'filePath is required' });

  const resolvedPath = resolve(filePath);
  if (!existsSync(resolvedPath)) {
    return reply.status(404).send({ error: `File not found: ${resolvedPath}` });
  }

  try {
    const content = readFileSync(resolvedPath, 'utf-8');
    const lines = content.split('\n');
    const end = endLine || Math.min(startLine + 50, lines.length);
    const snippet = lines.slice(startLine - 1, end).join('\n');

    return {
      filePath: resolvedPath,
      startLine,
      endLine: end,
      totalLines: lines.length,
      snippet,
      language: resolvedPath.endsWith('.java') ? 'java' : resolvedPath.endsWith('.ts') ? 'typescript' : 'text',
    };
  } catch (err) {
    return reply.status(500).send({ error: (err as Error).message });
  }
});

// ─── 静态代码图 ──────────────────────────────────────────────────────────────

// 获取完整代码图（确定性，无 LLM）
app.get('/api/code-graph', async (_req, reply) => {
  if (cachedCodeGraph) {
    return { codeGraph: cachedCodeGraph };
  }

  // 如果有骨架，可以重新构建
  if (cachedSkeleton) {
    const codeGraph = buildCodeGraph(cachedSkeleton);
    cachedCodeGraph = codeGraph;
    return { codeGraph };
  }

  return reply.status(404).send({ error: '暂无数据，请先 POST /api/analyze' });
});

// 获取 Spring 链路（Controller → Service → Repository）
app.get('/api/spring-chains', async (_req, reply) => {
  if (!cachedSkeleton) {
    return reply.status(404).send({ error: '暂无数据，请先 POST /api/analyze' });
  }

  const { springChains } = resolveReferences(cachedSkeleton);
  return { springChains };
});

// ─── Diff Impact 分析 ─────────────────────────────────────────────────────────

// 完整 diff impact 分析
app.post<{ Body: { projectPath?: string; mode?: DiffMode; targetBranch?: string; sourceBranch?: string; maxDepth?: number } }>(
  '/api/diff-impact',
  async (req, reply) => {
    const { projectPath, mode = 'working', targetBranch = 'main', sourceBranch, maxDepth = 3 } = req.body || {};

    const projPath = projectPath ? resolve(projectPath) : lastProjectPath;
    if (!projPath) {
      return reply.status(400).send({ error: 'projectPath is required (no previous analysis found)' });
    }

    // Need a code graph for impact analysis
    if (!cachedCodeGraph) {
      if (!cachedSkeleton) {
        return reply.status(400).send({ error: '需要先 POST /api/analyze 生成代码图' });
      }
      cachedCodeGraph = buildCodeGraph(cachedSkeleton);
    }

    try {
      const impact = analyzeDiffImpact(cachedCodeGraph, {
        projectPath: projPath,
        mode,
        targetBranch,
        sourceBranch,
        maxDepth,
      });

      return impact;
    } catch (err) {
      return reply.status(500).send({ error: (err as Error).message });
    }
  },
);

// 快速 impact 摘要（无完整 BFS，用于实时反馈）
app.post<{ Body: { filePaths: string[] } }>(
  '/api/diff-impact/quick',
  async (req, reply) => {
    const { filePaths } = req.body || {};
    if (!filePaths || filePaths.length === 0) {
      return reply.status(400).send({ error: 'filePaths is required' });
    }

    if (!cachedCodeGraph) {
      if (!cachedSkeleton) {
        return reply.status(400).send({ error: '需要先 POST /api/analyze 生成代码图' });
      }
      cachedCodeGraph = buildCodeGraph(cachedSkeleton);
    }

    const summary = quickImpactSummary(filePaths, cachedCodeGraph);
    return summary;
  },
);

// ─── 实体追踪 ────────────────────────────────────────────────────────────────

// 实体搜索 + 流向分析
app.post<{ Body: { projectPath?: string; entity: string; keywords?: string[] } }>(
  '/api/entity-trace',
  async (req, reply) => {
    const { projectPath, entity, keywords } = req.body;
    if (!entity) return reply.status(400).send({ error: 'entity is required' });

    // 确定项目路径
    const projPath = projectPath ? resolve(projectPath) : lastProjectPath;
    if (!projPath) {
      return reply.status(400).send({ error: 'projectPath is required (no previous analysis found)' });
    }
    if (!existsSync(projPath)) {
      return reply.status(400).send({ error: `Path not found: ${projPath}` });
    }

    // 构建搜索关键词（实体名本身 + 用户额外提供的关键词）
    const searchKeywords = [entity, ...(keywords || [])];

    // 缓存 key: projectPath + entity + keywords
    const ck = cacheKey([projPath, entity, ...(keywords || []).sort()]);
    const cached = getCached<EntityFlowGraph>(ck);
    if (cached) {
      console.log(`  ✓ 命中缓存 [${ck.slice(0, 8)}] for "${entity}"`);
      return { ...cached, _cached: true, _cacheKey: ck };
    }

    try {
      // Step 1: 用 tree-sitter 搜索实体命中点
      const hits = await searchEntity(projPath, searchKeywords, cachedCapabilityMap || undefined);

      if (hits.length === 0) {
        return { entityName: entity, totalHits: 0, nodes: [], edges: [], hitsByCapability: {}, nodeHitsMap: {}, summary: `未找到 "${entity}" 的任何出现` };
      }

      // Step 2: 用 LLM 分析流向
      const flowGraph: EntityFlowGraph = await generateEntityFlow(entity, hits, cachedCapabilityMap || undefined);

      // 写入缓存
      setCache(ck, flowGraph);
      console.log(`  ✓ 已缓存结果 [${ck.slice(0, 8)}] for "${entity}"`);

      return { ...flowGraph, _cacheKey: ck };
    } catch (err) {
      return reply.status(500).send({ error: (err as Error).message });
    }
  },
);

// 仅搜索（不做 LLM 流向分析，快速模式）
app.post<{ Body: { projectPath?: string; entity: string; keywords?: string[] } }>(
  '/api/entity-search',
  async (req, reply) => {
    const { projectPath, entity, keywords } = req.body;
    if (!entity) return reply.status(400).send({ error: 'entity is required' });

    const projPath = projectPath ? resolve(projectPath) : lastProjectPath;
    if (!projPath) {
      return reply.status(400).send({ error: 'projectPath is required' });
    }

    const searchKeywords = [entity, ...(keywords || [])];

    try {
      const hits = await searchEntity(projPath, searchKeywords, cachedCapabilityMap || undefined);

      // 按模块分组返回
      const hitsByCapability: Record<string, typeof hits> = {};
      for (const hit of hits) {
        const key = hit.capabilityName || '未归类';
        if (!hitsByCapability[key]) hitsByCapability[key] = [];
        hitsByCapability[key].push(hit);
      }

      return {
        entityName: entity,
        totalHits: hits.length,
        hitsByCapability,
        modules: Object.entries(hitsByCapability).map(([name, moduleHits]) => ({
          name,
          hitCount: moduleHits.length,
          contextTypes: [...new Set(moduleHits.map(h => h.contextType))],
        })),
      };
    } catch (err) {
      return reply.status(500).send({ error: (err as Error).message });
    }
  },
);

// ─── 缓存管理 ────────────────────────────────────────────────────────────────

// 列出所有缓存
app.get('/api/cache', async () => {
  const items = listCache();
  return { cacheDir: CACHE_DIR, count: items.length, items };
});

// 删除缓存（单条或全部）
app.delete<{ Querystring: { key?: string } }>('/api/cache', async (req) => {
  const { key } = req.query;
  const deleted = clearCache(key);
  return { deleted, key: key || '(all)' };
});

// ─── 项目历史 API ─────────────────────────────────────────────────────────────

app.get('/api/projects', async () => {
  const projects = loadProjectHistory();
  return { projects };
});

app.delete<{ Querystring: { path?: string } }>('/api/projects', async (req) => {
  const { path: targetPath } = req.query;
  if (targetPath) {
    const records = loadProjectHistory().filter(r => r.path !== targetPath);
    saveProjectHistory(records);
    return { deleted: 1 };
  }
  saveProjectHistory([]);
  return { deleted: 'all' };
});

// ─── Enhanced Cache Info & Invalidation ───────────────────────────────────────

interface CacheEntryMeta {
  key: string;
  file: string;
  size: number;
  mtime: string;
  projectPath?: string;
  capabilityId?: string;
  entityName?: string;
  type: 'capability-map' | 'entity-flow' | 'drill' | 'unknown';
}

/**
 * Inspect a cache entry's JSON to determine what project/module it belongs to.
 */
function inspectCacheEntry(key: string): CacheEntryMeta {
  const file = join(CACHE_DIR, `${key}.json`);
  const stat = statSync(file);
  const base: CacheEntryMeta = {
    key,
    file: `${key}.json`,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    type: 'unknown',
  };

  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    if (raw.systemName && raw.nodes && raw.edges) {
      base.type = raw.systemDescription ? 'capability-map' : 'drill';
      base.projectPath = lastProjectPath || undefined;
      if (base.type === 'drill') {
        base.capabilityId = raw.systemName;
      }
    } else if (raw.entityName && raw.totalHits !== undefined) {
      base.type = 'entity-flow';
      base.entityName = raw.entityName;
      base.projectPath = lastProjectPath || undefined;
    }
  } catch { /* ignore parse errors */ }

  return base;
}

// Cache info endpoint — returns metadata about each cache entry
app.get('/api/cache/info', async () => {
  ensureCacheDir();
  const files = readdirSync(CACHE_DIR).filter(f => f.endsWith('.json'));
  const entries: CacheEntryMeta[] = files.map(f => inspectCacheEntry(f.replace('.json', '')));
  return {
    cacheDir: CACHE_DIR,
    count: entries.length,
    entries,
    currentProject: lastProjectPath || null,
  };
});

// Cache invalidation endpoint — invalidate by project path or capability/entity ID
app.post<{ Body: { projectPath?: string; capabilityId?: string; entityName?: string } }>(
  '/api/cache/invalidate',
  async (req, reply) => {
    const { projectPath, capabilityId, entityName } = req.body || {};
    if (!projectPath && !capabilityId && !entityName) {
      return reply.status(400).send({ error: 'At least one of projectPath, capabilityId, or entityName is required' });
    }

    ensureCacheDir();
    const files = readdirSync(CACHE_DIR).filter(f => f.endsWith('.json'));
    let invalidated = 0;

    for (const f of files) {
      const key = f.replace('.json', '');
      const meta = inspectCacheEntry(key);
      let shouldInvalidate = false;

      if (projectPath && meta.projectPath === resolve(projectPath)) {
        shouldInvalidate = true;
      }
      if (capabilityId && meta.capabilityId === capabilityId) {
        shouldInvalidate = true;
      }
      if (entityName && meta.entityName === entityName) {
        shouldInvalidate = true;
      }

      if (shouldInvalidate) {
        unlinkSync(join(CACHE_DIR, f));
        invalidated++;
      }
    }

    // Also clear in-memory caches if project path matches
    if (projectPath && resolve(projectPath) === lastProjectPath) {
      cachedCapabilityMap = null;
      cachedSkeleton = null;
      cachedCodeGraph = null;
      cachedCommunities = null;
    }

    return { invalidated, filters: { projectPath, capabilityId, entityName } };
  },
);

// ─── Chat / Conversation API ──────────────────────────────────────────────────

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatContext {
  type: 'capability-map' | 'entity-flow';
  capabilityMap?: CapabilityMap;
  entityFlow?: EntityFlowGraph;
  selectedNodeId?: string;
  pageSummary?: string;
  projectPath?: string;
  breadcrumbDepth?: number;
}

interface ChatRequest {
  message: string;
  context: ChatContext;
  history?: ChatMessage[];
}

interface ChatUpdate {
  type: 'update-capability-map' | 'update-entity-flow';
  data: unknown;
}

interface ChatResponse {
  reply: string;
  updates?: ChatUpdate;
}

function buildChatSystemPrompt(context: ChatContext): string {
  const contextData = context.type === 'capability-map'
    ? JSON.stringify(context.capabilityMap, null, 2)
    : JSON.stringify(context.entityFlow, null, 2);

  const selectedInfo = context.selectedNodeId
    ? `\n\n当前用户选中的节点 ID 为: "${context.selectedNodeId}"`
    : '';

  // 页面上下文摘要（如果前端传了）
  const pageSummaryBlock = context.pageSummary
    ? `\n\n=== 当前页面状态 ===\n${context.pageSummary}\n=== 页面状态结束 ===`
    : '';

  return `你是 CodeEye，一个智能代码架构助手。你能感知用户当前打开的页面状态，能回答架构问题，也能发出指令控制前端 UI。
${pageSummaryBlock}

当前分析类型: ${context.type === 'capability-map' ? '功能地图（Capability Map）' : '实体流向图（Entity Flow Graph）'}
${selectedInfo}

当前分析数据:
\`\`\`json
${contextData}
\`\`\`

## 你的职责

1. 回答用户关于代码架构、功能划分、实体流向的问题
2. 解释分析结果中各个节点和边的含义
3. 主动利用页面状态上下文来给出更精准的回答
4. 当用户要求你操控页面（切换视图、选中节点、钻取、重新生成等），你应在回复中附上指令块

## 指令系统

当你需要控制前端 UI 时，在回复末尾附上一个或多个指令块，格式为：

\`\`\`json:command
{ "type": "<command-type>", ...params }
\`\`\`

可用指令类型：
- \`switch-view\`: 切换视图。参数: { "viewMode": "capability-map" | "entity-trace" }
- \`select-node\`: 选中某个节点。参数: { "nodeId": "<id>" }
- \`deselect\`: 取消选中。无参数。
- \`drill-down\`: 钻入某个节点查看下一层。参数: { "nodeId": "<id>" }
- \`navigate-breadcrumb\`: 面包屑跳转。参数: { "index": <number> }（0 = 顶层）
- \`regenerate\`: 重新生成当前层的分析（使用缓存）。无额外参数。
- \`regenerate-force\`: 强制重新分析整个项目（跳过缓存）。无额外参数。
- \`trace-entity\`: 追踪某实体的流向。参数: { "entity": "<名称>", "keywords": ["..."] }
- \`apply-map-update\`: 直接用新的地图数据替换当前视图。参数: { "data": <CapabilityMap> }

指令使用规则：
- 每个 \`\`\`json:command 块只包含一条指令
- 可以在一条回复中发出多条指令（多个 command 块）
- 先用自然语言解释你要做什么，再附上指令块
- 只有用户明确要求操作时才发指令，纯问答不需要

## 数据修改（旧模式，仍支持）

如果用户要求修正/修改分析结果（如重命名节点、合并能力、修改关系），在回复末尾附上：

\`\`\`json:updates
{
  "type": "${context.type === 'capability-map' ? 'update-capability-map' : 'update-entity-flow'}",
  "data": { ... 完整的修改后数据 ... }
}
\`\`\`

修改规则：
- 对于 capability-map: data 字段应包含完整的 CapabilityMap（systemName, systemDescription, nodes, edges, generatedAt）
- 对于 entity-flow: data 字段应包含完整的 EntityFlowGraph（entityName, totalHits, nodes, edges, hitsByCapability, nodeHitsMap, summary）
- updates 中的 data 必须是完整数据（不是增量 patch），方便直接替换

如果用户只是提问，正常回答即可，不需要返回 updates 块或 command 块。`;
}

function parseChatResponse(rawText: string): ChatResponse {
  // Try to extract a ```json:updates block from the response
  const updatesRegex = /```json:updates\s*\n([\s\S]*?)\n```/;
  const match = rawText.match(updatesRegex);

  let reply = rawText;
  let updates: ChatUpdate | undefined;

  if (match) {
    // Remove the updates block from the reply text
    reply = rawText.replace(updatesRegex, '').trim();
    try {
      updates = JSON.parse(match[1]) as ChatUpdate;
    } catch {
      // If JSON parsing fails, just return the full text without updates
    }
  }

  return { reply, updates };
}

app.post<{ Body: ChatRequest }>('/api/chat', async (req, reply) => {
  const { message, context, history } = req.body;
  if (!message) return reply.status(400).send({ error: 'message is required' });
  if (!context || !context.type) return reply.status(400).send({ error: 'context with type is required' });

  // Load LLM config (shared module)
  const llmConfig = loadLLMConfig();
  if (!llmConfig.apiKey) {
    return reply.status(500).send({ error: 'LLM_API_KEY / ANTHROPIC_API_KEY not configured' });
  }

  const systemPrompt = buildChatSystemPrompt(context);

  // Build messages array
  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  if (history) {
    for (const h of history) {
      messages.push({ role: h.role, content: h.content });
    }
  }
  messages.push({ role: 'user', content: message });

  try {
    const responseText = await callLLM(llmConfig, {
      system: systemPrompt,
      messages: messages.map(m => ({ ...m, role: m.role as 'user' | 'assistant' | 'system' })),
    });
    const parsed = parseChatResponse(responseText);

    // If there are updates, persist to cache
    if (parsed.updates) {
      const updateCacheKey = context.type === 'capability-map'
        ? cacheKey(['chat-update', 'capability-map', lastProjectPath || 'unknown'])
        : cacheKey(['chat-update', 'entity-flow', lastProjectPath || 'unknown', context.entityFlow?.entityName || '']);
      setCache(updateCacheKey, parsed.updates.data);
      console.log(`  ✓ Chat update cached [${updateCacheKey.slice(0, 8)}]`);

      // Also update in-memory caches
      if (parsed.updates.type === 'update-capability-map' && parsed.updates.data) {
        cachedCapabilityMap = parsed.updates.data as CapabilityMap;
      }
    }

    return parsed;
  } catch (err) {
    return reply.status(500).send({ error: `Chat LLM error: ${(err as Error).message}` });
  }
});

// ─── Apply Corrections API ────────────────────────────────────────────────────

interface ApplyCorrectionRequest {
  type: 'capability-map' | 'entity-flow';
  patch: unknown;
  cacheKey?: string;
}

app.post<{ Body: ApplyCorrectionRequest }>('/api/apply-correction', async (req, reply) => {
  const { type, patch, cacheKey: userCacheKey } = req.body;
  if (!type) return reply.status(400).send({ error: 'type is required' });
  if (!patch) return reply.status(400).send({ error: 'patch is required' });

  try {
    if (type === 'capability-map') {
      const corrected = patch as CapabilityMap;
      // Validate basic structure
      if (!corrected.nodes || !corrected.edges) {
        return reply.status(400).send({ error: 'Invalid capability-map patch: missing nodes or edges' });
      }
      // Update in-memory cache
      cachedCapabilityMap = corrected;
      // Persist to file cache
      const ck = userCacheKey || cacheKey(['corrected', 'capability-map', lastProjectPath || 'unknown']);
      setCache(ck, corrected);
      console.log(`  ✓ Capability map correction applied and cached [${ck.slice(0, 8)}]`);
      return { type, data: corrected, cacheKey: ck };
    }

    if (type === 'entity-flow') {
      const corrected = patch as EntityFlowGraph;
      // Validate basic structure
      if (!corrected.entityName || !corrected.nodes) {
        return reply.status(400).send({ error: 'Invalid entity-flow patch: missing entityName or nodes' });
      }
      // Persist to file cache
      const ck = userCacheKey || cacheKey(['corrected', 'entity-flow', corrected.entityName, lastProjectPath || 'unknown']);
      setCache(ck, corrected);
      console.log(`  ✓ Entity flow correction applied and cached [${ck.slice(0, 8)}]`);
      return { type, data: corrected, cacheKey: ck };
    }

    return reply.status(400).send({ error: `Unknown type: ${type}` });
  } catch (err) {
    return reply.status(500).send({ error: `Apply correction failed: ${(err as Error).message}` });
  }
});

// ─── Chat LLM 已迁移至 ../llm/llm-client.ts ────────────────────────────────

// ─── File Watcher 路由 ────────────────────────────────────────────────────────

// 获取 watcher 状态
app.get('/api/watcher/status', async () => {
  if (!fileWatcher) {
    return { status: 'idle', message: '未启动文件监控（需要先 POST /api/analyze）' };
  }
  return fileWatcher.getState();
});

// 手动启动 watcher
app.post<{ Body: { projectPath?: string } }>('/api/watcher/start', async (req, reply) => {
  const projectPath = req.body?.projectPath ? resolve(req.body.projectPath) : lastProjectPath;
  if (!projectPath) {
    return reply.status(400).send({ error: 'projectPath is required (no previous analysis found)' });
  }
  if (!existsSync(projectPath)) {
    return reply.status(400).send({ error: `Path not found: ${projectPath}` });
  }

  await startFileWatcher(projectPath);
  return { status: 'watching', projectPath };
});

// 停止 watcher
app.post('/api/watcher/stop', async () => {
  if (fileWatcher) {
    await fileWatcher.stop();
    fileWatcher = null;
  }
  return { status: 'stopped' };
});

// SSE 端点 — 实时推送文件变更事件
app.get('/api/watcher/events', async (req, reply) => {
  // Hijack the response — Fastify will no longer manage it
  reply.hijack();

  // Set SSE headers
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });

  // Send initial connection message
  reply.raw.write(`event: connected\ndata: ${JSON.stringify({ timestamp: new Date().toISOString(), watcherStatus: fileWatcher?.getState().status ?? 'idle' })}\n\n`);

  // Register client
  const client = {
    send: (event: string, data: unknown) => {
      try {
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        // Client disconnected — will be cleaned up below
      }
    },
    close: () => {
      try { reply.raw.end(); } catch { /* already closed */ }
    },
  };
  sseClients.add(client);

  // Keep-alive ping every 30s
  const keepAlive = setInterval(() => {
    try {
      reply.raw.write(`:ping\n\n`);
    } catch {
      clearInterval(keepAlive);
      sseClients.delete(client);
    }
  }, 30000);

  // Clean up on disconnect
  req.raw.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(client);
  });
});

// ─── 社区→能力节点映射 ─────────────────────────────────────────────────────────

export interface CapabilityCommunityMapping {
  /** capabilityNodeId → communityId */
  nodeToCluster: Record<string, number>;
  /** communityId → cluster metadata */
  clusters: Array<{
    id: number;
    name: string;
    layer: string;
    cohesion: number;
    memberCount: number;
    capabilityNodeIds: string[];
  }>;
}

/**
 * Map Louvain communities to capability nodes based on package overlap.
 * For each capability node, find which community has the most overlap with its relatedPackages.
 */
function mapCommunitiesToCapabilities(
  capMap: CapabilityMap,
  communityAnalysis: CommunityAnalysis,
): CapabilityCommunityMapping {
  const nodeToCluster: Record<string, number> = {};

  // Build a lookup: packagePrefix → communityId (by member's packageName)
  const pkgToCommunity = new Map<string, number>();
  for (const group of communityAnalysis.groups) {
    for (const member of group.members) {
      pkgToCommunity.set(member.packageName, group.communityId);
      // Also index by FQN prefix (without class name)
      pkgToCommunity.set(member.fqn, group.communityId);
    }
  }

  // For each capability node, count community overlaps via relatedPackages
  for (const node of capMap.nodes) {
    const communityCounts = new Map<number, number>();

    for (const pkg of node.relatedPackages) {
      // Try exact match first, then prefix match
      let matched = pkgToCommunity.get(pkg);
      if (matched === undefined) {
        // Find the community whose members' packages best match this relatedPackage
        for (const [key, cId] of pkgToCommunity.entries()) {
          if (key.startsWith(pkg) || pkg.startsWith(key)) {
            matched = cId;
            break;
          }
        }
      }
      if (matched !== undefined) {
        communityCounts.set(matched, (communityCounts.get(matched) || 0) + 1);
      }
    }

    // Assign to the community with the highest overlap
    let bestCommunity = 0;
    let bestCount = 0;
    for (const [cId, count] of communityCounts.entries()) {
      if (count > bestCount) {
        bestCount = count;
        bestCommunity = cId;
      }
    }

    if (bestCount > 0) {
      nodeToCluster[node.id] = bestCommunity;
    }
  }

  // Build cluster summaries
  const clusterMap = new Map<number, string[]>();
  for (const [nodeId, clusterId] of Object.entries(nodeToCluster)) {
    if (!clusterMap.has(clusterId)) clusterMap.set(clusterId, []);
    clusterMap.get(clusterId)!.push(nodeId);
  }

  const clusters = communityAnalysis.groups
    .filter(g => clusterMap.has(g.communityId))
    .map(g => ({
      id: g.communityId,
      name: g.suggestedName,
      layer: g.dominantLayer,
      cohesion: g.cohesion,
      memberCount: g.members.length,
      capabilityNodeIds: clusterMap.get(g.communityId) || [],
    }));

  return { nodeToCluster, clusters };
}

// ─── File Watcher 辅助函数 ────────────────────────────────────────────────────

async function startFileWatcher(projectPath: string): Promise<void> {
  // If already watching the same path, do nothing
  if (fileWatcher && fileWatcher.getState().projectPath === projectPath && fileWatcher.getState().status === 'watching') {
    return;
  }

  // Stop existing watcher if watching a different path
  if (fileWatcher) {
    await fileWatcher.stop();
  }

  fileWatcher = new FileWatcher({
    projectPath,
    debounceMs: 1000,
    reportCosmetic: true, // Report all changes for UI visibility
  });

  // Generate baseline from current Java files if not already existing
  const javaFiles = await glob('**/*.java', {
    cwd: projectPath,
    absolute: true,
    ignore: ['**/test/**', '**/Test*.java', '**/*Test.java', '**/target/**', '**/build/**', '**/.git/**'],
  });

  if (!fileWatcher.getBaseline()) {
    fileWatcher.rebaseline(javaFiles);
    console.log(`  ✓ 指纹基线已生成: ${javaFiles.length} 个文件`);
  }

  // Wire up events → SSE broadcast
  fileWatcher.on('batch', (batch: BatchChangeEvent) => {
    console.log(`  📝 变更批次 [${batch.batchId}]: ${batch.changes.length} 文件 (${batch.summary.structural} structural)`);

    // Broadcast to all SSE clients
    for (const client of sseClients) {
      client.send('file-change', batch);
    }

    // If structural changes detected, trigger incremental re-analysis
    if (batch.requiresReanalysis) {
      void triggerIncrementalAnalysis(batch);
    }
  });

  fileWatcher.on('error', (err: Error) => {
    console.error('  ⚠ Watcher error:', err.message);
    for (const client of sseClients) {
      client.send('error', { message: err.message, timestamp: new Date().toISOString() });
    }
  });

  await fileWatcher.start();
}

/**
 * Incremental re-analysis triggered by structural file changes.
 * Only re-scans the project skeleton and rebuilds the code graph.
 * Does NOT re-run LLM capability map generation (too expensive for auto-trigger).
 * Also computes quick impact summary for the changed files.
 */
async function triggerIncrementalAnalysis(batch: BatchChangeEvent): Promise<void> {
  if (!lastProjectPath) return;

  try {
    console.log(`  🔄 增量分析中 (${batch.summary.structural} structural changes)...`);

    // Compute quick impact before re-scan (using current graph)
    let impact = null;
    if (cachedCodeGraph) {
      const changedPaths = batch.changes
        .filter(c => c.changeLevel === 'STRUCTURAL')
        .map(c => c.filePath);
      if (changedPaths.length > 0) {
        impact = quickImpactSummary(changedPaths, cachedCodeGraph);
      }
    }

    // Re-scan project structure
    const skeleton = await scanProject(lastProjectPath);
    cachedSkeleton = skeleton;

    // Rebuild code graph (deterministic, fast)
    const codeGraph = buildCodeGraph(skeleton);
    cachedCodeGraph = codeGraph;

    console.log(`  ✓ 增量分析完成: ${codeGraph.nodes.length} 节点, ${codeGraph.edges.length} 边`);

    // Notify SSE clients of updated analysis
    const updateEvent = {
      type: 'analysis-updated',
      timestamp: new Date().toISOString(),
      trigger: batch.batchId,
      stats: {
        nodes: codeGraph.nodes.length,
        edges: codeGraph.edges.length,
        totalClasses: skeleton.totalClasses,
      },
      impact,
    };

    for (const client of sseClients) {
      client.send('analysis-updated', updateEvent);
    }
  } catch (err) {
    console.error('  ⚠ 增量分析失败:', (err as Error).message);
    for (const client of sseClients) {
      client.send('error', { message: `增量分析失败: ${(err as Error).message}`, timestamp: new Date().toISOString() });
    }
  }
}

// ─── 启动 ────────────────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT) || 3001;

try {
  await app.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`\n🚀 Analyzer API 已启动: http://localhost:${PORT}`);
  console.log(`   POST /api/analyze        { "projectPath": "/path/to/project" }`);
  console.log(`   GET  /api/capability-map`);
  console.log(`   GET  /api/code-graph     (确定性静态图: import/调用/注入/继承)`);
  console.log(`   GET  /api/spring-chains  (Spring Controller→Service→Repo 链路)`);
  console.log(`   GET  /api/skeleton`);
  console.log(`   POST /api/diff-impact     { "mode": "branch", "targetBranch": "main" }`);
  console.log(`   POST /api/diff-impact/quick { "filePaths": [...] }  (快速摘要)`);
  console.log(`   POST /api/entity-trace   { "entity": "ssoid", "keywords": ["cookie"] }`);
  console.log(`   POST /api/entity-search  { "entity": "ssoid" }  (快速模式，无LLM)`);
  console.log(`   GET  /api/cache/info      (缓存元数据)`);
  console.log(`   POST /api/cache/invalidate { "projectPath": "..." }  (按条件清缓存)`);
  console.log(`   POST /api/chat           { "message": "...", "context": {...} }  (对话)`);
  console.log(`   POST /api/apply-correction { "type": "...", "patch": {...} }  (应用修正)`);
  console.log(`   GET  /api/watcher/status  (文件监控状态)`);
  console.log(`   POST /api/watcher/start   (启动文件监控)`);
  console.log(`   POST /api/watcher/stop    (停止文件监控)`);
  console.log(`   GET  /api/watcher/events  (SSE 实时变更推送)`);
} catch (err) {
  console.error('启动失败:', err);
  process.exit(1);
}
