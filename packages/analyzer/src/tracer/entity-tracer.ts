import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import { readFileSync } from 'fs';
import { glob } from 'glob';
import { relative } from 'path';
import chalk from 'chalk';
import type { CapabilityMap } from '../types.js';

const parser = new Parser();
parser.setLanguage(Java as Parameters<typeof parser.setLanguage>[0]);

// ─── 实体命中点 ────────────────────────────────────────────────────────────

export interface EntityHit {
  /** 实体在代码中的具体形式（如 ssoid、cookieHeader、yun_portal_ssoid） */
  matchedText: string;
  /** 文件相对路径 */
  filePath: string;
  /** 行号（1-based） */
  line: number;
  /** 所在的 Java 包名 */
  packageName: string;
  /** 所在的类名 */
  className: string;
  /** 所在的方法名（如在字段声明则为 null） */
  methodName: string | null;
  /** 上下文类型：这个实体在这里扮演什么角色 */
  contextType: 'field' | 'parameter' | 'local_variable' | 'method_call' | 'string_literal' | 'comment' | 'annotation_value' | 'return_value';
  /** 代码上下文（前后几行） */
  codeSnippet: string;
  /** 归属的 L0 模块名（映射后填入） */
  capabilityName?: string;
  /** 归属的 L0 模块 ID */
  capabilityId?: string;
}

// ─── 实体流向图 ────────────────────────────────────────────────────────────

export interface EntityFlowNode {
  id: string;
  /** 节点类型：模块级或代码级 */
  type: 'capability' | 'class' | 'method';
  name: string;
  description: string;
  /** 该节点中的命中点数 */
  hitCount: number;
  /** 层级（对应 L0 功能模块） */
  layer: string;
  /** 代表性代码片段 */
  snippet?: string;
}

export interface EntityFlowEdge {
  source: string;
  target: string;
  /** 流向说明 */
  label: string;
  /** 流向类型 */
  flowType: 'pass_through' | 'transform' | 'consume' | 'produce' | 'store';
}

export interface EntityFlowGraph {
  entityName: string;
  totalHits: number;
  nodes: EntityFlowNode[];
  edges: EntityFlowEdge[];
  /** 按 L0 模块分组的命中详情 */
  hitsByCapability: Record<string, EntityHit[]>;
  /** 每个流向节点精确关联的代码命中点 */
  nodeHitsMap: Record<string, EntityHit[]>;
  /** LLM 生成的流向总结 */
  summary?: string;
}

// ─── 搜索引擎 ────────────────────────────────────────────────────────────────

/**
 * 在项目中搜索实体的所有出现位置，提供结构化上下文
 */
export async function searchEntity(
  rootPath: string,
  entityKeywords: string[],
  capabilityMap?: CapabilityMap,
): Promise<EntityHit[]> {
  console.log(chalk.cyan(`\n🔎 搜索实体: ${entityKeywords.join(', ')}`));

  // 建立关键词的正则模式（大小写不敏感）
  const patterns = entityKeywords.map(k => new RegExp(k, 'i'));

  // 找所有 Java 文件
  const javaFiles = await glob('**/*.java', {
    cwd: rootPath,
    absolute: true,
    ignore: ['**/test/**', '**/Test*.java', '**/*Test.java', '**/target/**', '**/build/**', '**/.git/**'],
  });

  console.log(chalk.gray(`  扫描 ${javaFiles.length} 个文件...`));

  const hits: EntityHit[] = [];

  for (const file of javaFiles) {
    let source: string;
    try {
      source = readFileSync(file, 'utf-8');
    } catch { continue; }

    // 快速预筛：文件内容是否包含任何关键词
    if (!patterns.some(p => p.test(source))) continue;

    const tree = parser.parse(source);
    const root = tree.rootNode;
    const lines = source.split('\n');

    // 提取包名
    const packageDecl = root.children.find(c => c.type === 'package_declaration');
    const packageName = packageDecl
      ? source.slice(packageDecl.startIndex, packageDecl.endIndex)
          .replace(/^package\s+/, '').replace(/\s*;$/, '').trim()
      : '';

    // 遍历语法树，找到匹配的标识符/字符串
    const fileRelPath = relative(rootPath, file);
    findEntityHits(root, source, lines, patterns, packageName, fileRelPath, hits);
  }

  console.log(chalk.green(`  ✓ 找到 ${hits.length} 个命中点`));

  // 映射到 L0 功能模块
  if (capabilityMap) {
    mapHitsToCapabilities(hits, capabilityMap);
  }

  return hits;
}

// ─── 语法树遍历：精确提取命中点上下文 ─────────────────────────────────────

function findEntityHits(
  root: Parser.SyntaxNode,
  source: string,
  lines: string[],
  patterns: RegExp[],
  packageName: string,
  filePath: string,
  hits: EntityHit[],
): void {
  // 先找到文件中所有的类声明
  const classNodes = findAllByType(root, ['class_declaration', 'interface_declaration', 'enum_declaration']);

  for (const classNode of classNodes) {
    const classNameNode = classNode.children.find(c => c.type === 'identifier');
    const className = classNameNode ? source.slice(classNameNode.startIndex, classNameNode.endIndex) : 'Unknown';
    const bodyNode = classNode.children.find(c => c.type === 'class_body' || c.type === 'interface_body');
    if (!bodyNode) continue;

    // 搜索类体内的所有匹配
    searchInNode(bodyNode, source, lines, patterns, packageName, className, null, filePath, hits);
  }

  // 还要搜索文件级注释
  for (const child of root.children) {
    if (child.type === 'line_comment' || child.type === 'block_comment') {
      const text = source.slice(child.startIndex, child.endIndex);
      for (const pattern of patterns) {
        if (pattern.test(text)) {
          hits.push({
            matchedText: text.match(pattern)?.[0] || '',
            filePath, line: child.startPosition.row + 1,
            packageName, className: '(file-level)', methodName: null,
            contextType: 'comment',
            codeSnippet: getSnippet(lines, child.startPosition.row),
          });
          break;
        }
      }
    }
  }
}

function searchInNode(
  node: Parser.SyntaxNode,
  source: string,
  lines: string[],
  patterns: RegExp[],
  packageName: string,
  className: string,
  methodName: string | null,
  filePath: string,
  hits: EntityHit[],
): void {
  for (const child of node.children) {
    // 进入方法体时更新 methodName
    if (child.type === 'method_declaration' || child.type === 'constructor_declaration') {
      const nameNode = child.children.find(c => c.type === 'identifier');
      const mName = nameNode ? source.slice(nameNode.startIndex, nameNode.endIndex) : null;
      searchInNode(child, source, lines, patterns, packageName, className, mName, filePath, hits);
      continue;
    }

    // 检查标识符
    if (child.type === 'identifier' || child.type === 'field_access') {
      const text = source.slice(child.startIndex, child.endIndex);
      for (const pattern of patterns) {
        if (pattern.test(text)) {
          hits.push({
            matchedText: text.match(pattern)?.[0] || text,
            filePath, line: child.startPosition.row + 1,
            packageName, className, methodName,
            contextType: inferContextType(child, node),
            codeSnippet: getSnippet(lines, child.startPosition.row),
          });
          break;
        }
      }
    }

    // 检查字符串字面量
    if (child.type === 'string_literal' || child.type === 'string_fragment') {
      const text = source.slice(child.startIndex, child.endIndex);
      for (const pattern of patterns) {
        if (pattern.test(text)) {
          hits.push({
            matchedText: text.match(pattern)?.[0] || text,
            filePath, line: child.startPosition.row + 1,
            packageName, className, methodName,
            contextType: 'string_literal',
            codeSnippet: getSnippet(lines, child.startPosition.row),
          });
          break;
        }
      }
    }

    // 检查注释
    if (child.type === 'line_comment' || child.type === 'block_comment') {
      const text = source.slice(child.startIndex, child.endIndex);
      for (const pattern of patterns) {
        if (pattern.test(text)) {
          hits.push({
            matchedText: text.match(pattern)?.[0] || text,
            filePath, line: child.startPosition.row + 1,
            packageName, className, methodName,
            contextType: 'comment',
            codeSnippet: getSnippet(lines, child.startPosition.row),
          });
          break;
        }
      }
    }

    // 递归（跳过已处理的方法）
    if (child.type !== 'method_declaration' && child.type !== 'constructor_declaration') {
      searchInNode(child, source, lines, patterns, packageName, className, methodName, filePath, hits);
    }
  }
}

// ─── 推断上下文类型 ──────────────────────────────────────────────────────

function inferContextType(node: Parser.SyntaxNode, _parent: Parser.SyntaxNode): EntityHit['contextType'] {
  // 向上找父节点判断语境
  let current: Parser.SyntaxNode | null = node;
  for (let depth = 0; depth < 10; depth++) {
    if (!current) break;
    const p: Parser.SyntaxNode | null = current.parent;
    if (!p) break;
    if (p.type === 'field_declaration') return 'field';
    if (p.type === 'formal_parameter') return 'parameter';
    if (p.type === 'local_variable_declaration') return 'local_variable';
    if (p.type === 'method_invocation') return 'method_call';
    if (p.type === 'return_statement') return 'return_value';
    if (p.type === 'annotation') return 'annotation_value';
    current = p;
  }
  return 'method_call'; // default
}

// ─── 映射到 L0 功能模块 ─────────────────────────────────────────────────

function mapHitsToCapabilities(hits: EntityHit[], capMap: CapabilityMap): void {
  for (const hit of hits) {
    for (const cap of capMap.nodes) {
      // 检查 hit 的包名是否属于某个 capability 的 relatedPackages
      if (cap.relatedPackages?.some(pkg => hit.packageName.startsWith(pkg) || pkg.startsWith(hit.packageName))) {
        hit.capabilityId = cap.id;
        hit.capabilityName = cap.name;
        break;
      }
      // 也检查文件路径是否匹配
      if (cap.relatedPackages?.some(pkg => {
        const pkgPath = pkg.replace(/\./g, '/');
        return hit.filePath.includes(pkgPath);
      })) {
        hit.capabilityId = cap.id;
        hit.capabilityName = cap.name;
        break;
      }
    }
  }
}

// ─── 工具函数 ────────────────────────────────────────────────────────────────

function findAllByType(node: Parser.SyntaxNode, types: string[]): Parser.SyntaxNode[] {
  const result: Parser.SyntaxNode[] = [];
  function walk(n: Parser.SyntaxNode) {
    if (types.includes(n.type)) result.push(n);
    for (const child of n.children) walk(child);
  }
  walk(node);
  return result;
}

function getSnippet(lines: string[], row: number, context = 2): string {
  const start = Math.max(0, row - context);
  const end = Math.min(lines.length - 1, row + context);
  return lines.slice(start, end + 1)
    .map((line, i) => `${start + i + 1}${i + start === row ? '>' : ' '} ${line}`)
    .join('\n');
}
