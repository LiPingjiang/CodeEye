import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import { readFileSync } from 'fs';
import type { ClassSkeleton, MethodSkeleton } from '../types.js';

const parser = new Parser();
parser.setLanguage(Java as Parameters<typeof parser.setLanguage>[0]);

// ─── 工具函数 ───────────────────────────────────────────────────────────────

function getText(node: Parser.SyntaxNode, source: string): string {
  return source.slice(node.startIndex, node.endIndex);
}

function findChildren(node: Parser.SyntaxNode, type: string): Parser.SyntaxNode[] {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const result: Parser.SyntaxNode[] = [];
  for (const child of node.children) {
    if (child.type === type) result.push(child);
  }
  return result;
}

function findFirstChild(node: Parser.SyntaxNode, type: string): Parser.SyntaxNode | null {
  for (const child of node.children) {
    if (child.type === type) return child;
  }
  return null;
}

function findDescendants(node: Parser.SyntaxNode, type: string): Parser.SyntaxNode[] {
  const result: Parser.SyntaxNode[] = [];
  function walk(n: Parser.SyntaxNode) {
    if (n.type === type) result.push(n);
    for (const child of n.children) walk(child);
  }
  walk(node);
  return result;
}

// ─── 注解提取 ───────────────────────────────────────────────────────────────
// 注解在 tree-sitter-java 中嵌套在 modifiers 节点里

function extractAnnotationsFromModifiers(node: Parser.SyntaxNode, source: string): string[] {
  const annotations: string[] = [];
  // 先找 modifiers 节点
  const modifiers = node.children.find(c => c.type === 'modifiers');
  if (!modifiers) return annotations;
  // 在 modifiers 里找注解
  for (const child of modifiers.children) {
    if (child.type === 'marker_annotation' || child.type === 'annotation') {
      const nameNode = child.children.find(c => c.type === 'identifier');
      if (nameNode) annotations.push('@' + getText(nameNode, source));
    }
  }
  return annotations;
}

// ─── 方法提取 ───────────────────────────────────────────────────────────────

function extractMethod(methodNode: Parser.SyntaxNode, source: string): MethodSkeleton {
  const annotations = extractAnnotationsFromModifiers(methodNode, source);
  
  // 方法名
  const nameNode = findFirstChild(methodNode, 'identifier');
  const name = nameNode ? getText(nameNode, source) : 'unknown';

  // 返回类型
  // tree-sitter-java: method_declaration 里 type_identifier / void_type / generic_type 等
  const returnTypeNode = methodNode.children.find(c =>
    ['type_identifier', 'void_type', 'generic_type', 'array_type', 'integral_type', 'floating_point_type'].includes(c.type)
  );
  const returnType = returnTypeNode ? getText(returnTypeNode, source) : 'void';

  // 参数类型（只取类型名，去掉参数名）
  const paramsNode = methodNode.children.find(c => c.type === 'formal_parameters');
  const params: string[] = [];
  if (paramsNode) {
    for (const param of paramsNode.children) {
      if (param.type === 'formal_parameter') {
        const typeNode = param.children.find(c =>
          ['type_identifier', 'generic_type', 'array_type', 'integral_type'].includes(c.type)
        );
        if (typeNode) params.push(getText(typeNode, source));
      }
    }
  }

  // 是否 public
  const modifiers = findFirstChild(methodNode, 'modifiers');
  const isPublic = modifiers
    ? getText(modifiers, source).includes('public')
    : false;

  return { name, returnType, params, annotations, isPublic };
}

// ─── 类/接口提取 ────────────────────────────────────────────────────────────

function extractClassOrInterface(
  node: Parser.SyntaxNode,
  source: string,
  packageName: string,
  filePath: string,
): ClassSkeleton {
  const annotations = extractAnnotationsFromModifiers(node, source);

  // 类名
  const nameNode = findFirstChild(node, 'identifier');
  const name = nameNode ? getText(nameNode, source) : 'Unknown';
  const fqn = packageName ? `${packageName}.${name}` : name;

  // 类型
  let type: ClassSkeleton['type'] = 'class';
  if (node.type === 'interface_declaration') type = 'interface';
  else if (node.type === 'enum_declaration') type = 'enum';
  else if (node.type === 'annotation_type_declaration') type = 'annotation';

  // 父类
  const superclassNode = node.children.find(c => c.type === 'superclass');
  const superClass = superclassNode
    ? getText(superclassNode.children.find(c => c.type === 'type_identifier') || superclassNode, source)
    : undefined;

  // 实现的接口
  const interfacesNode = node.children.find(c => c.type === 'super_interfaces' || c.type === 'extends_interfaces');
  const interfaces: string[] = [];
  if (interfacesNode) {
    for (const typeNode of findDescendants(interfacesNode, 'type_identifier')) {
      interfaces.push(getText(typeNode, source));
    }
  }

  // @Autowired / @Inject 依赖
  const dependencies: string[] = [];
  const bodyNode = node.children.find(c => c.type === 'class_body' || c.type === 'interface_body');
  if (bodyNode) {
    for (const member of bodyNode.children) {
      if (member.type === 'field_declaration') {
        const fieldAnnotations = extractAnnotationsFromModifiers(member, source);
        if (fieldAnnotations.some(a => ['@Autowired', '@Inject', '@Resource'].includes(a))) {
          const typeNode = member.children.find(c =>
            ['type_identifier', 'generic_type'].includes(c.type)
          );
          if (typeNode) {
            // 取泛型的外层类型（如 List<UserService> → UserService 或直接 UserService）
            const innerType = findFirstChild(typeNode, 'type_identifier');
            dependencies.push(getText(innerType || typeNode, source));
          }
        }
      }
    }
  }

  // 方法
  const methods: MethodSkeleton[] = [];
  if (bodyNode) {
    for (const member of bodyNode.children) {
      if (member.type === 'method_declaration') {
        const method = extractMethod(member, source);
        if (method.isPublic) {
          // 只保留 public 方法，减少噪音
          methods.push(method);
        }
      }
    }
  }

  return { name, fqn, filePath, packageName, type, annotations, superClass, interfaces, dependencies, methods };
}

// ─── 解析单个 Java 文件 ─────────────────────────────────────────────────────

export function parseJavaFile(filePath: string): ClassSkeleton[] {
  let source: string;
  try {
    source = readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }

  const tree = parser.parse(source);
  const root = tree.rootNode;

  // 提取包名
  const packageDecl = findDescendants(root, 'package_declaration')[0];
  const packageName = packageDecl
    ? getText(packageDecl, source)
        .replace(/^package\s+/, '')
        .replace(/\s*;$/, '')
        .trim()
    : '';

  const classes: ClassSkeleton[] = [];

  // 顶层类、接口、枚举
  for (const node of root.children) {
    if (
      node.type === 'class_declaration' ||
      node.type === 'interface_declaration' ||
      node.type === 'enum_declaration' ||
      node.type === 'annotation_type_declaration'
    ) {
      classes.push(extractClassOrInterface(node, source, packageName, filePath));
    }
  }

  return classes;
}
