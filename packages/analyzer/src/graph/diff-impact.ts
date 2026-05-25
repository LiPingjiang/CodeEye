/**
 * diff-impact.ts
 *
 * Git Diff → Impact Analysis.
 * Parses git diff output to identify changed Java files, then traverses
 * the CodeGraph to compute the transitive "blast radius" of those changes.
 *
 * Key capabilities:
 *  - Parse git diff (working tree, staged, branch comparison)
 *  - Classify changed files using fingerprint system (STRUCTURAL vs COSMETIC)
 *  - BFS traversal on CodeGraph edges to find impacted classes
 *  - Configurable depth limit (default 3 hops)
 *  - Weighted impact scoring (closer = higher impact)
 *  - Returns a structured ImpactGraph for frontend visualization
 */

import { execSync } from 'child_process';
import { resolve, relative } from 'path';
import { existsSync } from 'fs';
import { generateFingerprint, loadBaseline } from './fingerprint.js';
import type { ChangeLevel } from './fingerprint.js';
import type { CodeGraph, CodeNode, CodeEdge } from '../types.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type DiffMode = 'working' | 'staged' | 'branch';

export interface DiffOptions {
  /** Project root path */
  projectPath: string;
  /** Diff mode: working tree, staged, or branch comparison */
  mode: DiffMode;
  /** Target branch for branch comparison mode (default: 'main') */
  targetBranch?: string;
  /** Source branch for branch comparison (default: current HEAD) */
  sourceBranch?: string;
  /** Max BFS traversal depth for impact analysis (default: 3) */
  maxDepth?: number;
  /** Minimum impact score threshold to include in results (default: 0.1) */
  minImpactScore?: number;
}

export interface DiffFile {
  /** Relative file path */
  filePath: string;
  /** Absolute file path */
  absolutePath: string;
  /** Git diff status: added, modified, deleted, renamed */
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  /** Structural change level (from fingerprint comparison) */
  changeLevel: ChangeLevel;
  /** Number of lines added */
  additions: number;
  /** Number of lines deleted */
  deletions: number;
}

export interface ImpactNode {
  /** Fully qualified name (used as ID) */
  fqn: string;
  /** Simple class name */
  name: string;
  /** File path */
  filePath: string;
  /** Annotations on this class */
  annotations: string[];
  /** Impact depth: 0 = directly changed, 1 = first-degree dependency, etc. */
  depth: number;
  /** Impact score: 1.0 for directly changed, decays with distance */
  impactScore: number;
  /** How this node is impacted */
  impactType: 'direct' | 'upstream' | 'downstream';
  /** If directly changed, the change level */
  changeLevel?: ChangeLevel;
}

export interface ImpactEdge {
  source: string;
  target: string;
  type: string;
  /** Whether this edge is on the critical path (connects changed → impacted) */
  onImpactPath: boolean;
}

export interface ImpactAnalysis {
  /** Diff summary */
  diff: {
    mode: DiffMode;
    targetBranch?: string;
    totalFiles: number;
    javaFiles: number;
    structural: number;
    cosmetic: number;
  };
  /** Changed files detail */
  changedFiles: DiffFile[];
  /** Impact graph nodes (changed + transitively impacted) */
  impactNodes: ImpactNode[];
  /** Impact graph edges (subset of CodeGraph edges relevant to impact) */
  impactEdges: ImpactEdge[];
  /** Statistics */
  stats: {
    directlyChanged: number;
    upstreamImpacted: number;
    downstreamImpacted: number;
    totalImpacted: number;
    maxDepthReached: number;
  };
  /** Generated timestamp */
  generatedAt: string;
}

// ─── Edge Propagation Weights ─────────────────────────────────────────────────
// How much impact decays when traversing different edge types

const PROPAGATION_WEIGHTS: Record<string, number> = {
  injects: 0.9,      // Strong coupling: if injected dependency changes, impact is high
  calls: 0.8,        // Direct method calls propagate most of the impact
  extends: 0.85,     // Inheritance: parent change strongly affects children
  implements: 0.7,   // Interface change affects implementors
  imports: 0.5,      // Import doesn't necessarily mean usage
};

// ─── Git Diff Parsing ─────────────────────────────────────────────────────────

/**
 * Execute git diff and parse the output to identify changed files.
 */
function getGitDiffFiles(projectPath: string, options: DiffOptions): DiffFile[] {
  const { mode, targetBranch = 'main', sourceBranch } = options;

  let diffCommand: string;
  switch (mode) {
    case 'working':
      diffCommand = 'git diff --numstat';
      break;
    case 'staged':
      diffCommand = 'git diff --cached --numstat';
      break;
    case 'branch': {
      const source = sourceBranch || 'HEAD';
      diffCommand = `git diff --numstat ${targetBranch}...${source}`;
      break;
    }
  }

  let diffOutput: string;
  try {
    diffOutput = execSync(diffCommand, {
      cwd: projectPath,
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024, // 10MB buffer for large diffs
    }).trim();
  } catch {
    // If git command fails (e.g., not a git repo), return empty
    return [];
  }

  if (!diffOutput) return [];

  // Also get file status (A/M/D/R) for richer info
  let statusOutput = '';
  try {
    const statusCommand = diffCommand.replace('--numstat', '--name-status');
    statusOutput = execSync(statusCommand, {
      cwd: projectPath,
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
    }).trim();
  } catch {
    // Fallback: just use numstat
  }

  // Parse --name-status into a map
  const statusMap = new Map<string, 'added' | 'modified' | 'deleted' | 'renamed'>();
  if (statusOutput) {
    for (const line of statusOutput.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const statusChar = parts[0]?.charAt(0);
      const filePath = parts[parts.length - 1]; // Last part handles renames
      if (filePath) {
        switch (statusChar) {
          case 'A': statusMap.set(filePath, 'added'); break;
          case 'D': statusMap.set(filePath, 'deleted'); break;
          case 'R': statusMap.set(filePath, 'renamed'); break;
          default: statusMap.set(filePath, 'modified');
        }
      }
    }
  }

  // Parse --numstat output
  const files: DiffFile[] = [];
  for (const line of diffOutput.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;

    const additions = parts[0] === '-' ? 0 : parseInt(parts[0], 10);
    const deletions = parts[1] === '-' ? 0 : parseInt(parts[1], 10);
    const filePath = parts[2];

    // Only include Java files
    if (!filePath.endsWith('.java')) continue;

    // Skip test files
    if (filePath.includes('/test/') || filePath.includes('Test.java')) continue;

    const absolutePath = resolve(projectPath, filePath);
    const status = statusMap.get(filePath) || 'modified';

    files.push({
      filePath,
      absolutePath,
      status,
      changeLevel: 'STRUCTURAL', // Will be refined below
      additions,
      deletions,
    });
  }

  return files;
}

/**
 * Refine change levels using the fingerprint system.
 * Compares current file state against stored baseline.
 */
function classifyChangeLevels(files: DiffFile[], projectPath: string): DiffFile[] {
  const baseline = loadBaseline(projectPath);

  return files.map(file => {
    if (file.status === 'deleted' || file.status === 'added') {
      // Deleted and added files are always structural
      return { ...file, changeLevel: 'STRUCTURAL' as ChangeLevel };
    }

    if (!existsSync(file.absolutePath)) {
      return { ...file, changeLevel: 'STRUCTURAL' as ChangeLevel };
    }

    if (!baseline) {
      // No baseline available — assume structural
      return { ...file, changeLevel: 'STRUCTURAL' as ChangeLevel };
    }

    const oldFp = baseline.fingerprints[file.absolutePath];
    if (!oldFp) {
      // Not in baseline — treat as new (structural)
      return { ...file, changeLevel: 'STRUCTURAL' as ChangeLevel };
    }

    const newFp = generateFingerprint(file.absolutePath);

    if (newFp.contentHash === oldFp.contentHash) {
      return { ...file, changeLevel: 'NONE' as ChangeLevel };
    } else if (newFp.structuralHash === oldFp.structuralHash) {
      return { ...file, changeLevel: 'COSMETIC' as ChangeLevel };
    } else {
      return { ...file, changeLevel: 'STRUCTURAL' as ChangeLevel };
    }
  });
}

// ─── Impact Traversal ─────────────────────────────────────────────────────────

/**
 * Build adjacency maps (both directions) from CodeGraph edges.
 * Returns { downstream, upstream } adjacency lists.
 *
 * downstream[A] = classes that A depends on / calls / injects
 * upstream[A] = classes that depend on / call / inject A
 */
function buildAdjacencyMaps(edges: CodeEdge[]): {
  downstream: Map<string, Array<{ target: string; type: string; weight: number }>>;
  upstream: Map<string, Array<{ target: string; type: string; weight: number }>>;
} {
  const downstream = new Map<string, Array<{ target: string; type: string; weight: number }>>();
  const upstream = new Map<string, Array<{ target: string; type: string; weight: number }>>();

  for (const edge of edges) {
    // Skip 'contains' edges (package → class hierarchy, not dependency)
    if (edge.type === 'contains') continue;

    const weight = PROPAGATION_WEIGHTS[edge.type] ?? 0.3;

    // source → target is a forward/downstream dependency
    if (!downstream.has(edge.source)) downstream.set(edge.source, []);
    downstream.get(edge.source)!.push({ target: edge.target, type: edge.type, weight });

    // target ← source: target is upstream of source
    if (!upstream.has(edge.target)) upstream.set(edge.target, []);
    upstream.get(edge.target)!.push({ target: edge.source, type: edge.type, weight });
  }

  return { downstream, upstream };
}

/**
 * BFS traversal from changed nodes to find impacted classes.
 * Propagates in both directions (upstream and downstream) with decaying impact scores.
 */
function computeImpact(
  changedNodeIds: Set<string>,
  codeGraph: CodeGraph,
  maxDepth: number,
  minImpactScore: number,
): { impactNodes: Map<string, ImpactNode>; traversedEdges: Set<string> } {
  const nodeMap = new Map<string, CodeNode>();
  for (const node of codeGraph.nodes) {
    nodeMap.set(node.id, node);
  }

  const { downstream, upstream } = buildAdjacencyMaps(codeGraph.edges);

  const impactNodes = new Map<string, ImpactNode>();
  const traversedEdges = new Set<string>();

  // Initialize directly changed nodes
  for (const nodeId of changedNodeIds) {
    const node = nodeMap.get(nodeId);
    if (!node) continue;

    impactNodes.set(nodeId, {
      fqn: node.fqn,
      name: node.name,
      filePath: node.filePath,
      annotations: node.annotations,
      depth: 0,
      impactScore: 1.0,
      impactType: 'direct',
    });
  }

  // BFS: propagate downstream (classes that depend on changed classes)
  // If A changed and B injects A, then B is downstream-impacted
  bfsPropagate(
    changedNodeIds,
    upstream, // reverse: find who depends on the changed node
    nodeMap,
    impactNodes,
    traversedEdges,
    maxDepth,
    minImpactScore,
    'downstream',
  );

  // BFS: propagate upstream (classes that the changed class depends on)
  // Less common but useful: if A changed, and A calls B, the caller might be affected
  bfsPropagate(
    changedNodeIds,
    downstream, // forward: find what the changed node depends on
    nodeMap,
    impactNodes,
    traversedEdges,
    maxDepth,
    minImpactScore,
    'upstream',
  );

  return { impactNodes, traversedEdges };
}

function bfsPropagate(
  seeds: Set<string>,
  adjacency: Map<string, Array<{ target: string; type: string; weight: number }>>,
  nodeMap: Map<string, CodeNode>,
  impactNodes: Map<string, ImpactNode>,
  traversedEdges: Set<string>,
  maxDepth: number,
  minImpactScore: number,
  direction: 'upstream' | 'downstream',
): void {
  // BFS queue: [nodeId, currentDepth, currentScore]
  const queue: Array<[string, number, number]> = [];

  for (const seed of seeds) {
    queue.push([seed, 0, 1.0]);
  }

  while (queue.length > 0) {
    const [currentId, depth, score] = queue.shift()!;

    if (depth >= maxDepth) continue;

    const neighbors = adjacency.get(currentId) || [];

    for (const { target, type, weight } of neighbors) {
      const newScore = score * weight;

      // Skip if below threshold
      if (newScore < minImpactScore) continue;

      // Skip if this is a directly changed node (don't overwrite)
      if (seeds.has(target) && impactNodes.get(target)?.impactType === 'direct') continue;

      const newDepth = depth + 1;

      // Track edge traversal
      traversedEdges.add(`${currentId}→${target}|${type}`);

      const existing = impactNodes.get(target);
      if (existing) {
        // Update if we found a higher-impact path
        if (newScore > existing.impactScore) {
          existing.impactScore = newScore;
          existing.depth = Math.min(existing.depth, newDepth);
        }
      } else {
        const node = nodeMap.get(target);
        if (node) {
          impactNodes.set(target, {
            fqn: node.fqn,
            name: node.name,
            filePath: node.filePath,
            annotations: node.annotations,
            depth: newDepth,
            impactScore: newScore,
            impactType: direction,
          });
          // Continue BFS from this node
          queue.push([target, newDepth, newScore]);
        }
      }
    }
  }
}

// ─── FQN Resolution ───────────────────────────────────────────────────────────

/**
 * Map changed file paths to CodeGraph node IDs (FQNs).
 * A single file might contain multiple classes.
 */
function resolveFileToNodeIds(filePath: string, codeGraph: CodeGraph): string[] {
  return codeGraph.nodes
    .filter(n => n.filePath === filePath && (n.type === 'class' || n.type === 'interface' || n.type === 'enum'))
    .map(n => n.id);
}

// ─── Main Public API ──────────────────────────────────────────────────────────

/**
 * Analyze the impact of git diff changes on the codebase.
 *
 * @param codeGraph - Pre-built CodeGraph from reference-resolver
 * @param options - Diff and analysis options
 * @returns ImpactAnalysis with full blast radius visualization data
 */
export function analyzeDiffImpact(codeGraph: CodeGraph, options: DiffOptions): ImpactAnalysis {
  const { projectPath, maxDepth = 3, minImpactScore = 0.1 } = options;
  const resolvedPath = resolve(projectPath);

  // Step 1: Get git diff files
  let diffFiles = getGitDiffFiles(resolvedPath, options);

  // Step 2: Classify change levels with fingerprint system
  diffFiles = classifyChangeLevels(diffFiles, resolvedPath);

  // Step 3: Map changed files to CodeGraph node IDs
  const changedNodeIds = new Set<string>();
  const changeLevelMap = new Map<string, ChangeLevel>();

  for (const file of diffFiles) {
    if (file.changeLevel === 'NONE') continue; // Skip unchanged files

    const nodeIds = resolveFileToNodeIds(file.absolutePath, codeGraph);
    for (const nodeId of nodeIds) {
      changedNodeIds.add(nodeId);
      changeLevelMap.set(nodeId, file.changeLevel);
    }
  }

  // Step 4: BFS impact propagation
  const { impactNodes, traversedEdges } = computeImpact(
    changedNodeIds,
    codeGraph,
    maxDepth,
    minImpactScore,
  );

  // Annotate directly changed nodes with their change level
  for (const [nodeId, level] of changeLevelMap) {
    const node = impactNodes.get(nodeId);
    if (node) {
      node.changeLevel = level;
    }
  }

  // Step 5: Build impact edges (subset of CodeGraph edges that are relevant)
  const impactEdges: ImpactEdge[] = [];
  const impactNodeIds = new Set(impactNodes.keys());

  for (const edge of codeGraph.edges) {
    if (edge.type === 'contains') continue;

    // Include edges where at least one endpoint is in the impact set
    if (impactNodeIds.has(edge.source) && impactNodeIds.has(edge.target)) {
      const edgeKey = `${edge.source}→${edge.target}|${edge.type}`;
      impactEdges.push({
        source: edge.source,
        target: edge.target,
        type: edge.type,
        onImpactPath: traversedEdges.has(edgeKey),
      });
    }
  }

  // Step 6: Compute statistics
  const nodesArray = Array.from(impactNodes.values());
  const directlyChanged = nodesArray.filter(n => n.impactType === 'direct').length;
  const upstreamImpacted = nodesArray.filter(n => n.impactType === 'upstream').length;
  const downstreamImpacted = nodesArray.filter(n => n.impactType === 'downstream').length;
  const maxDepthReached = Math.max(0, ...nodesArray.map(n => n.depth));

  // Count structural vs cosmetic in diff
  const structuralFiles = diffFiles.filter(f => f.changeLevel === 'STRUCTURAL').length;
  const cosmeticFiles = diffFiles.filter(f => f.changeLevel === 'COSMETIC').length;

  return {
    diff: {
      mode: options.mode,
      targetBranch: options.targetBranch,
      totalFiles: diffFiles.length,
      javaFiles: diffFiles.length,
      structural: structuralFiles,
      cosmetic: cosmeticFiles,
    },
    changedFiles: diffFiles,
    impactNodes: nodesArray.sort((a, b) => b.impactScore - a.impactScore),
    impactEdges,
    stats: {
      directlyChanged,
      upstreamImpacted,
      downstreamImpacted,
      totalImpacted: nodesArray.length,
      maxDepthReached,
    },
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Quick impact summary without full graph traversal.
 * Useful for real-time feedback during development.
 */
export function quickImpactSummary(
  changedFilePaths: string[],
  codeGraph: CodeGraph,
): { directClasses: string[]; firstDegreeImpact: string[]; totalEstimate: number } {
  const changedNodeIds = new Set<string>();

  for (const filePath of changedFilePaths) {
    const nodeIds = resolveFileToNodeIds(filePath, codeGraph);
    for (const id of nodeIds) changedNodeIds.add(id);
  }

  // Only look at first-degree connections
  const firstDegree = new Set<string>();
  const { downstream, upstream } = buildAdjacencyMaps(codeGraph.edges);

  for (const nodeId of changedNodeIds) {
    // Who depends on this node?
    const dependents = upstream.get(nodeId) || [];
    for (const { target } of dependents) {
      if (!changedNodeIds.has(target)) {
        firstDegree.add(target);
      }
    }
  }

  // Rough estimate: first degree * 2 for transitive
  const totalEstimate = changedNodeIds.size + firstDegree.size + Math.floor(firstDegree.size * 0.5);

  return {
    directClasses: Array.from(changedNodeIds),
    firstDegreeImpact: Array.from(firstDegree),
    totalEstimate,
  };
}
