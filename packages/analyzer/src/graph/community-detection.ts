/**
 * community-detection.ts
 *
 * Louvain community detection for Java code graphs.
 * Uses graphology + graphology-communities-louvain to identify cohesive
 * clusters of classes, providing pre-grouping hints before LLM-based
 * capability map generation.
 */

import GraphLib from 'graphology';
import louvainDefault from 'graphology-communities-louvain';
import type { DetailedLouvainOutput } from 'graphology-communities-louvain';
import type {
  CodeGraph,
  CodeNode,
  CodeEdge,
  ProjectSkeleton,
  ClassSkeleton,
} from '../types.js';

// Workaround: graphology's type declarations don't align perfectly with NodeNext
// module resolution. The default export is the Graph class at runtime.
const Graph = GraphLib as unknown as typeof GraphLib.default;
type GraphInstance = InstanceType<typeof Graph>;

// Workaround: graphology-communities-louvain is CJS with `module.exports = fn`
// Under NodeNext, the default import resolves to the module namespace, not ILouvain.
// At runtime `louvainDefault` IS the function with `.detailed` property; cast for TS.
const louvain = louvainDefault as unknown as {
  (graph: GraphInstance, options?: { resolution?: number }): Record<string, number>;
  assign(graph: GraphInstance, options?: { resolution?: number }): void;
  detailed(graph: GraphInstance, options?: { resolution?: number }): DetailedLouvainOutput;
};

// ─── Exported Types ──────────────────────────────────────────────────────────

export interface CommunityMember {
  fqn: string;
  name: string;
  annotations: string[];
  packageName: string;
}

export interface CommunityGroup {
  communityId: number;
  /** Suggested name based on common package prefix or dominant annotation */
  suggestedName: string;
  /** Classes in this community */
  members: CommunityMember[];
  /** The dominant Spring layer in this community */
  dominantLayer: 'controller' | 'service' | 'repository' | 'config' | 'mixed';
  /** Internal cohesion score (0-1): how connected are members to each other vs outside */
  cohesion: number;
}

export interface CommunityAnalysis {
  totalCommunities: number;
  modularity: number;
  groups: CommunityGroup[];
}

// ─── Edge Weight Configuration ───────────────────────────────────────────────

const EDGE_WEIGHTS: Record<string, number> = {
  injects: 3.0,
  extends: 2.5,
  calls: 2.0,
  implements: 2.0,
  imports: 1.0,
};

// ─── Spring Annotation Classification ────────────────────────────────────────

const LAYER_ANNOTATIONS: Record<string, 'controller' | 'service' | 'repository' | 'config'> = {
  '@RestController': 'controller',
  '@Controller': 'controller',
  '@Service': 'service',
  '@Repository': 'repository',
  '@Configuration': 'config',
  '@Component': 'service', // treat generic components as service layer
};

// ─── Main Public API ─────────────────────────────────────────────────────────

/**
 * Detect communities in the code graph using Louvain algorithm.
 * Provides pre-grouping of classes for capability map generation.
 *
 * @param codeGraph - The CodeGraph produced by reference-resolver
 * @param skeleton - The ProjectSkeleton for additional metadata
 * @returns CommunityAnalysis with detected groups and modularity score
 */
export function detectCommunities(codeGraph: CodeGraph, skeleton: ProjectSkeleton): CommunityAnalysis {
  // Build class lookup from skeleton for metadata
  const classLookup = buildClassLookup(skeleton);

  // Filter to class-level nodes only (skip packages and methods)
  const classNodes = codeGraph.nodes.filter(
    n => n.type === 'class' || n.type === 'interface' || n.type === 'enum',
  );

  // Edge case: too few classes — skip community detection
  if (classNodes.length < 5) {
    return buildSingleGroupResult(classNodes, classLookup, codeGraph);
  }

  // Build weighted undirected graphology graph
  const graph = buildGraphologyGraph(classNodes, codeGraph.edges);

  // Handle edge case: graph has no edges
  if (graph.size === 0) {
    return buildSingleGroupResult(classNodes, classLookup, codeGraph);
  }

  // Run Louvain community detection (detailed mode gives us modularity)
  const result = louvain.detailed(graph, { resolution: 1.0 });
  const communities = result.communities;
  const modularity = result.modularity;

  // Group nodes by community
  const communityMap = new Map<number, string[]>();
  for (const [nodeId, communityId] of Object.entries(communities)) {
    const id = communityId as number;
    if (!communityMap.has(id)) {
      communityMap.set(id, []);
    }
    communityMap.get(id)!.push(nodeId);
  }

  // Build CommunityGroup for each detected community
  const groups: CommunityGroup[] = [];
  for (const [communityId, memberFqns] of communityMap.entries()) {
    const members = buildMembers(memberFqns, classNodes, classLookup);
    const dominantLayer = detectDominantLayer(members);
    const suggestedName = suggestGroupName(members);
    const cohesion = computeCohesion(memberFqns, graph);

    groups.push({
      communityId,
      suggestedName,
      members,
      dominantLayer,
      cohesion,
    });
  }

  // Sort groups by size descending for readability
  groups.sort((a, b) => b.members.length - a.members.length);

  return {
    totalCommunities: groups.length,
    modularity,
    groups,
  };
}

// ─── Graph Construction ──────────────────────────────────────────────────────

/**
 * Build a weighted undirected graphology graph from class nodes and edges.
 * Only includes edges between class-level nodes with configured weights.
 */
function buildGraphologyGraph(classNodes: CodeNode[], edges: CodeEdge[]): GraphInstance {
  const graph = new Graph({ type: 'undirected' });

  // Build a set of class-level node IDs for fast lookup
  const classNodeIds = new Set(classNodes.map(n => n.id));

  // Add all class nodes
  for (const node of classNodes) {
    graph.addNode(node.id, {
      name: node.name,
      fqn: node.fqn,
      annotations: node.annotations,
    });
  }

  // Add weighted edges (only between class-level nodes, skip 'contains')
  for (const edge of edges) {
    const weight = EDGE_WEIGHTS[edge.type];
    if (weight === undefined) continue; // skip 'contains' and unknown types

    // Only include edges where both endpoints are class-level nodes
    if (!classNodeIds.has(edge.source) || !classNodeIds.has(edge.target)) continue;

    // Skip self-loops
    if (edge.source === edge.target) continue;

    // Use mergeEdge to handle multiple relationships between same pair:
    // accumulate weights for stronger coupling signal
    if (graph.hasEdge(edge.source, edge.target)) {
      const existingWeight = graph.getEdgeAttribute(edge.source, edge.target, 'weight') as number;
      graph.setEdgeAttribute(edge.source, edge.target, 'weight', existingWeight + weight);
    } else {
      graph.addEdge(edge.source, edge.target, { weight });
    }
  }

  return graph;
}

// ─── Member Building ─────────────────────────────────────────────────────────

function buildMembers(
  memberFqns: string[],
  classNodes: CodeNode[],
  classLookup: Map<string, ClassSkeleton>,
): CommunityMember[] {
  const members: CommunityMember[] = [];

  for (const fqn of memberFqns) {
    const codeNode = classNodes.find(n => n.id === fqn);
    const classSkeleton = classLookup.get(fqn);

    if (codeNode) {
      members.push({
        fqn: codeNode.fqn,
        name: codeNode.name,
        annotations: codeNode.annotations,
        packageName: classSkeleton?.packageName ?? extractPackageName(codeNode.fqn),
      });
    }
  }

  return members;
}

// ─── Layer Detection ─────────────────────────────────────────────────────────

/**
 * Determine the dominant Spring layer for a community based on annotation counts.
 */
function detectDominantLayer(members: CommunityMember[]): CommunityGroup['dominantLayer'] {
  const layerCounts: Record<string, number> = {
    controller: 0,
    service: 0,
    repository: 0,
    config: 0,
  };

  for (const member of members) {
    for (const annotation of member.annotations) {
      const layer = LAYER_ANNOTATIONS[annotation];
      if (layer) {
        layerCounts[layer]++;
      }
    }
  }

  const totalAnnotated = Object.values(layerCounts).reduce((sum, c) => sum + c, 0);

  // If no Spring annotations found, classify as mixed
  if (totalAnnotated === 0) return 'mixed';

  // Find the dominant layer
  let maxLayer: CommunityGroup['dominantLayer'] = 'mixed';
  let maxCount = 0;

  for (const [layer, count] of Object.entries(layerCounts)) {
    if (count > maxCount) {
      maxCount = count;
      maxLayer = layer as CommunityGroup['dominantLayer'];
    }
  }

  // If the dominant layer doesn't represent a majority (>50%), classify as mixed
  if (maxCount / totalAnnotated <= 0.5) return 'mixed';

  return maxLayer;
}

// ─── Name Suggestion ─────────────────────────────────────────────────────────

/**
 * Suggest a group name based on the longest common package suffix among members,
 * or fall back to the most common annotation pattern.
 */
function suggestGroupName(members: CommunityMember[]): string {
  if (members.length === 0) return 'Unknown';
  if (members.length === 1) return members[0].name;

  // Strategy 1: Find longest common package prefix and extract meaningful suffix
  const packageNames = members.map(m => m.packageName);
  const commonPrefix = longestCommonPrefix(packageNames);

  if (commonPrefix) {
    // Extract the last meaningful segment from the common prefix
    const segments = commonPrefix.replace(/\.$/, '').split('.');
    // Skip generic prefixes like 'com', 'org', 'example'
    const meaningfulSegments = segments.filter(
      s => !['com', 'org', 'net', 'io', 'cn', 'example', 'main', 'java'].includes(s),
    );

    if (meaningfulSegments.length > 0) {
      const lastSegment = meaningfulSegments[meaningfulSegments.length - 1];
      return capitalize(lastSegment);
    }
  }

  // Strategy 2: Find the most common non-generic package segment
  const segmentCounts = new Map<string, number>();
  for (const member of members) {
    const segments = member.packageName.split('.');
    for (const segment of segments) {
      if (['com', 'org', 'net', 'io', 'cn', 'example', 'main', 'java'].includes(segment)) continue;
      segmentCounts.set(segment, (segmentCounts.get(segment) || 0) + 1);
    }
  }

  // Find the segment that appears in the most members (but not all — that's too generic)
  let bestSegment = '';
  let bestCount = 0;
  for (const [segment, count] of segmentCounts.entries()) {
    if (count > bestCount && count <= members.length) {
      bestCount = count;
      bestSegment = segment;
    }
  }

  if (bestSegment) {
    return capitalize(bestSegment);
  }

  // Strategy 3: Fall back to dominant annotation
  const layerName = detectDominantLayer(members);
  if (layerName !== 'mixed') {
    return capitalize(layerName) + ' Layer';
  }

  // Final fallback: use the first member's simple class name prefix
  return members[0].name.replace(/(Service|Controller|Repository|Impl|Config)$/, '') || 'Group';
}

// ─── Cohesion Computation ────────────────────────────────────────────────────

/**
 * Compute cohesion as the ratio of internal edges to total edges (internal + external)
 * for a given set of community members.
 *
 * cohesion = internalEdges / (internalEdges + externalEdges)
 * where externalEdges counts edges that cross the community boundary.
 */
function computeCohesion(memberFqns: string[], graph: GraphInstance): number {
  const memberSet = new Set(memberFqns);
  let internalEdges = 0;
  let externalEdges = 0;

  for (const nodeId of memberFqns) {
    if (!graph.hasNode(nodeId)) continue;

    graph.forEachEdge(
      nodeId,
      (edge: string, attributes: Record<string, unknown>, source: string, target: string) => {
        void edge;
        void attributes;
        const neighbor = source === nodeId ? target : source;
        if (memberSet.has(neighbor)) {
          // Internal edge (will be counted twice — once from each endpoint)
          internalEdges++;
        } else {
          externalEdges++;
        }
      },
    );
  }

  // Each internal edge was counted twice (once from each endpoint)
  internalEdges = Math.floor(internalEdges / 2);

  const totalEdges = internalEdges + externalEdges;
  if (totalEdges === 0) return 1.0; // isolated community has perfect cohesion

  return internalEdges / totalEdges;
}

// ─── Single Group Fallback ───────────────────────────────────────────────────

/**
 * When the project is too small (< 5 classes) or has no edges,
 * return a single community containing all classes.
 */
function buildSingleGroupResult(
  classNodes: CodeNode[],
  classLookup: Map<string, ClassSkeleton>,
  _codeGraph: CodeGraph,
): CommunityAnalysis {
  const members: CommunityMember[] = classNodes.map(node => {
    const skeleton = classLookup.get(node.fqn);
    return {
      fqn: node.fqn,
      name: node.name,
      annotations: node.annotations,
      packageName: skeleton?.packageName ?? extractPackageName(node.fqn),
    };
  });

  const dominantLayer = detectDominantLayer(members);
  const suggestedName = suggestGroupName(members);

  return {
    totalCommunities: 1,
    modularity: 0,
    groups: [
      {
        communityId: 0,
        suggestedName,
        members,
        dominantLayer,
        cohesion: 1.0,
      },
    ],
  };
}

// ─── Utility Functions ───────────────────────────────────────────────────────

/**
 * Build a lookup map from FQN to ClassSkeleton for quick metadata access.
 */
function buildClassLookup(skeleton: ProjectSkeleton): Map<string, ClassSkeleton> {
  const lookup = new Map<string, ClassSkeleton>();
  for (const pkg of skeleton.packages) {
    for (const cls of pkg.classes) {
      lookup.set(cls.fqn, cls);
    }
  }
  return lookup;
}

/**
 * Extract package name from a fully-qualified class name.
 * e.g., "com.example.order.OrderService" → "com.example.order"
 */
function extractPackageName(fqn: string): string {
  const lastDot = fqn.lastIndexOf('.');
  return lastDot > 0 ? fqn.substring(0, lastDot) : '';
}

/**
 * Find the longest common prefix among a list of strings.
 * Operates on dot-separated segments for package names.
 */
function longestCommonPrefix(strings: string[]): string {
  if (strings.length === 0) return '';
  if (strings.length === 1) return strings[0];

  const segmented = strings.map(s => s.split('.'));
  const minLength = Math.min(...segmented.map(s => s.length));

  const commonSegments: string[] = [];
  for (let i = 0; i < minLength; i++) {
    const segment = segmented[0][i];
    if (segmented.every(s => s[i] === segment)) {
      commonSegments.push(segment);
    } else {
      break;
    }
  }

  return commonSegments.join('.');
}

/**
 * Capitalize the first letter of a string.
 */
function capitalize(s: string): string {
  if (!s) return s;
  return s.charAt(0).toUpperCase() + s.slice(1);
}
