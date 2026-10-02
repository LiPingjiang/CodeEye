import type { CapabilityMap, CapabilityCommunityMapping, EntityFlowGraph, EntitySearchResult } from '../types.js';

const BASE = '/api';

/**
 * Safe JSON parse from Response.
 * Guards against empty body / non-JSON responses (e.g. proxy errors).
 */
async function safeJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (!text) {
    throw new Error(`Empty response body (HTTP ${res.status})`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Invalid JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
}

export async function fetchCapabilityMap(): Promise<CapabilityMap> {
  const res = await fetch(`${BASE}/capability-map`);
  if (!res.ok) {
    const err = await safeJson<{ error: string }>(res);
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  const data = await safeJson<{ capabilityMap: CapabilityMap }>(res);
  return data.capabilityMap;
}

export interface AnalyzeResult {
  capabilityMap: CapabilityMap;
  capabilityCommunities?: CapabilityCommunityMapping;
}

export async function analyzeProject(projectPath: string, force = false): Promise<AnalyzeResult> {
  const res = await fetch(`${BASE}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectPath, force }),
  });
  if (!res.ok) {
    const err = await safeJson<{ error: string }>(res);
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  const data = await safeJson<{ capabilityMap: CapabilityMap; capabilityCommunities?: CapabilityCommunityMapping }>(res);
  return {
    capabilityMap: data.capabilityMap,
    capabilityCommunities: data.capabilityCommunities,
  };
}

// ─── L1 钻取 API ─────────────────────────────────────────────────────────────

export async function drillCapability(capabilityId: string): Promise<CapabilityMap> {
  const res = await fetch(`${BASE}/capability-drill`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ capabilityId }),
  });
  if (!res.ok) {
    const err = await safeJson<{ error: string }>(res);
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  const data = await safeJson<{ subCapabilityMap: CapabilityMap }>(res);
  return data.subCapabilityMap;
}

// ─── 实体追踪 API ────────────────────────────────────────────────────────────

export async function traceEntity(
  entity: string,
  options?: { projectPath?: string; keywords?: string[] },
): Promise<EntityFlowGraph> {
  const res = await fetch(`${BASE}/entity-trace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entity, ...options }),
  });
  if (!res.ok) {
    const err = await safeJson<{ error: string }>(res);
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return await safeJson<EntityFlowGraph>(res);
}

export async function searchEntityOnly(
  entity: string,
  options?: { projectPath?: string; keywords?: string[] },
): Promise<EntitySearchResult> {
  const res = await fetch(`${BASE}/entity-search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entity, ...options }),
  });
  if (!res.ok) {
    const err = await safeJson<{ error: string }>(res);
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return await safeJson<EntitySearchResult>(res);
}

// ─── Source Files API（实体追踪 — 能力→代码关联）────────────────────────────

export interface SourceFileInfo {
  filePath: string;
  className: string;
  fqn: string;
  type: 'class' | 'interface' | 'enum' | 'method';
  annotations: string[];
}

export interface CapabilityFilesResult {
  capabilityId: string;
  capabilityName: string;
  files: SourceFileInfo[];
}

export async function fetchCapabilityFiles(capabilityId: string): Promise<CapabilityFilesResult> {
  const res = await fetch(`${BASE}/capability/${encodeURIComponent(capabilityId)}/files`);
  if (!res.ok) {
    const err = await safeJson<{ error: string }>(res);
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return await safeJson<CapabilityFilesResult>(res);
}

export interface SourceSnippetResult {
  filePath: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  snippet: string;
  language: string;
}

export async function fetchSourceSnippet(
  filePath: string,
  startLine = 1,
  endLine?: number,
): Promise<SourceSnippetResult> {
  const res = await fetch(`${BASE}/source-snippet`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filePath, startLine, endLine }),
  });
  if (!res.ok) {
    const err = await safeJson<{ error: string }>(res);
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return await safeJson<SourceSnippetResult>(res);
}

// ─── Chat API ─────────────────────────────────────────────────────────────────

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  updates?: { type: string; data: any };
}

export async function sendChatMessage(
  message: string,
  context: { type: 'capability-map' | 'entity-trace' | 'entity-flow'; capabilityMap?: any; entityFlow?: any; selectedNodeId?: string },
  history?: ChatMessage[],
  signal?: AbortSignal,
): Promise<{ reply: string; updates?: { type: string; data: any } }> {
  const res = await fetch(`${BASE}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, context, history }),
    signal,
  });
  if (!res.ok) {
    const err = await safeJson<{ error: string }>(res);
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return await safeJson<{ reply: string; updates?: { type: string; data: any } }>(res);
}

// ─── 项目历史 API ─────────────────────────────────────────────────────────────

export interface ProjectRecord {
  path: string;
  name: string;
  lastAnalyzed: string;
  cacheKey: string;
}

export async function fetchProjectHistory(): Promise<ProjectRecord[]> {
  const res = await fetch(`${BASE}/projects`);
  if (!res.ok) return [];
  const data = await safeJson<{ projects: ProjectRecord[] }>(res);
  return data.projects;
}

// ─── 缓存管理 API ────────────────────────────────────────────────────────────

export interface CacheItem {
  key: string;
  file: string;
  size: number;
  mtime: string;
}

export async function listCaches(): Promise<{ cacheDir: string; count: number; items: CacheItem[] }> {
  const res = await fetch(`${BASE}/cache`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await safeJson<{ cacheDir: string; count: number; items: CacheItem[] }>(res);
}

export async function deleteCache(key?: string): Promise<{ deleted: number }> {
  const url = key ? `${BASE}/cache?key=${encodeURIComponent(key)}` : `${BASE}/cache`;
  const res = await fetch(url, { method: 'DELETE' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await safeJson<{ deleted: number }>(res);
}
