// ─── 代码骨架（tree-sitter 解析输出，LLM 输入）───────────────────────────────

export interface ClassSkeleton {
  name: string;
  fqn: string;            // 全限定名 com.example.Foo
  filePath: string;
  packageName: string;
  type: 'class' | 'interface' | 'enum' | 'annotation';
  annotations: string[];  // @Service, @Controller 等
  superClass?: string;
  interfaces: string[];
  dependencies: string[]; // @Autowired/@Inject 字段类型
  methods: MethodSkeleton[];
}

export interface MethodSkeleton {
  name: string;
  returnType: string;
  params: string[];       // 只要类型名，不要参数名
  annotations: string[];
  isPublic: boolean;
}

export interface PackageSkeleton {
  name: string;           // com.example.domain.service
  path: string;           // 对应文件系统路径
  classes: ClassSkeleton[];
}

export interface ProjectSkeleton {
  projectName: string;
  rootPath: string;
  packages: PackageSkeleton[];
  totalClasses: number;
}

// ─── L0 功能地图（LLM 输出）────────────────────────────────────────────────

export type EdgeRelation = 'triggers' | 'depends' | 'sequence' | 'parallel' | 'uses';

export interface CapabilityNode {
  id: string;
  name: string;           // 功能名称（自然语言，如"意图识别"）
  description: string;    // 一两句话描述这个功能做什么
  implHint: string;       // 实现思路概要（不涉及类名）
  relatedPackages: string[]; // 对应的包路径，供 L1 下钻
}

export interface CapabilityEdge {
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
}

// ─── 代码图（静态分析构建的完整图）────────────────────────────────────────

export type NodeType = 'package' | 'class' | 'interface' | 'enum' | 'method';
export type EdgeType = 'extends' | 'implements' | 'calls' | 'imports' | 'injects' | 'contains';

export interface CodeNode {
  id: string;
  type: NodeType;
  name: string;
  fqn: string;
  filePath: string;
  annotations: string[];
  capabilityId?: string;  // 归因到 L0 的哪个能力
}

export interface CodeEdge {
  id: string;
  source: string;
  target: string;
  type: EdgeType;
  label?: string;  // Optional edge label (e.g. event type for event-driven edges)
}

export interface CodeGraph {
  nodes: CodeNode[];
  edges: CodeEdge[];
}
