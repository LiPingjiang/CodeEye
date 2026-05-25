// 与 analyzer 共享的类型定义（前端侧）

export type EdgeRelation = 'triggers' | 'depends' | 'sequence' | 'parallel' | 'uses';

export interface SourceFile {
  filePath: string;       // 绝对路径或相对路径
  className: string;      // 类名
  fqn: string;            // 全限定名
  type: 'class' | 'interface' | 'enum' | 'method';
  annotations: string[];  // Spring 注解等
}

export interface CapabilityNode extends Record<string, unknown> {
  id: string;
  name: string;
  description: string;
  implHint: string;
  relatedPackages: string[];
  keyClasses?: string[];
  sourceFiles?: SourceFile[];  // 关联的代码文件列表
}

export interface CapabilityEdge extends Record<string, unknown> {
  source: string;
  target: string;
  relation: EdgeRelation;
  label: string;
}

export interface CapabilityMap {
  systemName: string;
  systemDescription: string;
  nodes: CapabilityNode[];
  edges: CapabilityEdge[];
  generatedAt: string;
  meta?: {
    projectName?: string;
    totalClasses?: number;
    totalPackages?: number;
  };
}

// ─── 社区检测（Louvain 聚类）────────────────────────────────────────────────

export interface CommunityCluster {
  id: number;
  name: string;
  layer: string; // 'controller' | 'service' | 'repository' | 'config' | 'mixed'
  cohesion: number;
  memberCount: number;
  capabilityNodeIds: string[];
}

export interface CapabilityCommunityMapping {
  /** capabilityNodeId → communityId */
  nodeToCluster: Record<string, number>;
  /** communityId → cluster metadata */
  clusters: CommunityCluster[];
}

// ─── 实体追踪相关类型 ────────────────────────────────────────────────────────

export type EntityContextType = 'field' | 'parameter' | 'local_variable' | 'method_call' | 'string_literal' | 'comment' | 'annotation_value' | 'return_value';
export type FlowType = 'pass_through' | 'transform' | 'consume' | 'produce' | 'store';

export interface EntityHit {
  matchedText: string;
  filePath: string;
  line: number;
  packageName: string;
  className: string;
  methodName: string | null;
  contextType: EntityContextType;
  codeSnippet: string;
  capabilityName?: string;
  capabilityId?: string;
}

export interface EntityFlowNode {
  id: string;
  type: 'capability' | 'class' | 'method';
  name: string;
  description: string;
  hitCount: number;
  layer: string;
  snippet?: string;
}

export interface EntityFlowEdge {
  source: string;
  target: string;
  label: string;
  flowType: FlowType;
}

export interface EntityFlowGraph {
  entityName: string;
  totalHits: number;
  nodes: EntityFlowNode[];
  edges: EntityFlowEdge[];
  hitsByCapability: Record<string, EntityHit[]>;
  /** 每个流向节点精确关联的代码命中点 */
  nodeHitsMap: Record<string, EntityHit[]>;
  summary?: string;
}

export interface EntitySearchResult {
  entityName: string;
  totalHits: number;
  hitsByCapability: Record<string, EntityHit[]>;
  modules: Array<{
    name: string;
    hitCount: number;
    contextTypes: EntityContextType[];
  }>;
}
