/**
 * reference-resolver.ts
 *
 * Deterministic static reference resolver for Java projects.
 * Extracts import relationships, method call graphs, and Spring framework
 * routing chains from tree-sitter ASTs and ClassSkeleton data.
 *
 * All analysis is purely static — no LLM, no heuristics that vary between runs.
 */

import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import { readFileSync } from 'fs';
import type {
  ProjectSkeleton,
  ClassSkeleton,
  CodeGraph,
  CodeNode,
  CodeEdge,
  NodeType,
} from '../types.js';

// ─── Exported Types ──────────────────────────────────────────────────────────

/** Maps a fully-qualified class name → set of imported fully-qualified class names */
export type ImportMap = Map<string, Set<string>>;

/** A single method call edge */
export interface MethodCallEdge {
  callerClass: string;   // FQN of caller class
  callerMethod: string;  // method name
  calleeClass: string;   // FQN of callee class (resolved)
  calleeMethod: string;  // method name being called
}

/** The full call graph: all resolved method call edges */
export type CallGraph = MethodCallEdge[];

/** A Spring layer chain entry */
export interface SpringChain {
  controllerFqn: string;
  serviceFqn: string;
  repositoryFqn?: string;
  endpoints: string[];   // e.g. ["GET /api/users", "POST /api/users"]
}

/** Result of resolveReferences */
export interface ResolvedReferences {
  importMap: ImportMap;
  callGraph: CallGraph;
  springChains: SpringChain[];
  eventChains: EventChain[];
  interfaceImplMap: Map<string, string[]>;
  mapperBindings: MapperBinding[];
}

// ─── Internal Types ──────────────────────────────────────────────────────────

interface TypeRegistry {
  simpleNameToFqn: Map<string, string>;
  classMethods: Map<string, Set<string>>;
  allClasses: Map<string, ClassSkeleton>;
}

interface FieldInfo {
  fieldName: string;
  typeName: string;
}

interface ParsedFile {
  source: string;
  tree: Parser.Tree;
  packageName: string;
  imports: string[];
}

// ─── Parser Setup ────────────────────────────────────────────────────────────

const parser = new Parser();
parser.setLanguage(Java as Parameters<typeof parser.setLanguage>[0]);

// ─── Utility Functions ───────────────────────────────────────────────────────

function getText(node: Parser.SyntaxNode, source: string): string {
  return source.slice(node.startIndex, node.endIndex);
}

function findFirstChild(node: Parser.SyntaxNode, type: string): Parser.SyntaxNode | null {
  for (const child of node.children) {
    if (child.type === type) return child;
  }
  return null;
}

function findDescendants(node: Parser.SyntaxNode, type: string): Parser.SyntaxNode[] {
  const result: Parser.SyntaxNode[] = [];
  function walk(n: Parser.SyntaxNode): void {
    if (n.type === type) result.push(n);
    for (const child of n.children) walk(child);
  }
  walk(node);
  return result;
}

// ─── Type Registry ───────────────────────────────────────────────────────────

function buildTypeRegistry(skeleton: ProjectSkeleton): TypeRegistry {
  const simpleNameToFqn = new Map<string, string>();
  const classMethods = new Map<string, Set<string>>();
  const allClasses = new Map<string, ClassSkeleton>();

  for (const pkg of skeleton.packages) {
    for (const cls of pkg.classes) {
      simpleNameToFqn.set(cls.name, cls.fqn);
      allClasses.set(cls.fqn, cls);

      const methods = new Set<string>();
      for (const m of cls.methods) {
        methods.add(m.name);
      }
      classMethods.set(cls.fqn, methods);
    }
  }

  return { simpleNameToFqn, classMethods, allClasses };
}

// ─── Flat Class List Helper ──────────────────────────────────────────────────

function flattenClasses(skeleton: ProjectSkeleton): ClassSkeleton[] {
  const result: ClassSkeleton[] = [];
  for (const pkg of skeleton.packages) {
    for (const cls of pkg.classes) {
      result.push(cls);
    }
  }
  return result;
}

// ─── Field Type Extraction from AST ──────────────────────────────────────────

function extractFieldsFromAST(
  classNode: Parser.SyntaxNode,
  source: string,
): FieldInfo[] {
  const fields: FieldInfo[] = [];
  const bodyNode = classNode.children.find(
    c => c.type === 'class_body' || c.type === 'interface_body',
  );
  if (!bodyNode) return fields;

  for (const member of bodyNode.children) {
    if (member.type !== 'field_declaration') continue;

    const modifiers = findFirstChild(member, 'modifiers');
    if (!modifiers) continue;

    const hasInjection = modifiers.children.some(c => {
      if (c.type !== 'marker_annotation' && c.type !== 'annotation') return false;
      const nameNode = c.children.find(n => n.type === 'identifier');
      if (!nameNode) return false;
      const name = getText(nameNode, source);
      return name === 'Autowired' || name === 'Inject' || name === 'Resource';
    });

    if (!hasInjection) continue;

    const typeNode = member.children.find(c =>
      ['type_identifier', 'generic_type'].includes(c.type),
    );
    if (!typeNode) continue;

    const typeName = typeNode.type === 'generic_type'
      ? getText(findFirstChild(typeNode, 'type_identifier') || typeNode, source)
      : getText(typeNode, source);

    const declarator = member.children.find(c => c.type === 'variable_declarator');
    if (!declarator) continue;
    const nameNode = findFirstChild(declarator, 'identifier');
    if (!nameNode) continue;

    fields.push({ fieldName: getText(nameNode, source), typeName });
  }

  return fields;
}

// ─── Import Extraction ───────────────────────────────────────────────────────

function extractImportsFromFile(filePath: string): string[] {
  let source: string;
  try {
    source = readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }

  const tree = parser.parse(source);
  const root = tree.rootNode;
  const imports: string[] = [];

  for (const node of root.children) {
    if (node.type === 'import_declaration') {
      const importText = getText(node, source)
        .replace(/^import\s+/, '')
        .replace(/\s*;$/, '')
        .replace(/^static\s+/, '')
        .trim();
      imports.push(importText);
    }
  }

  return imports;
}

function buildImportMap(skeleton: ProjectSkeleton): ImportMap {
  const importMap: ImportMap = new Map();

  for (const pkg of skeleton.packages) {
    for (const cls of pkg.classes) {
      const imports = extractImportsFromFile(cls.filePath);
      importMap.set(cls.fqn, new Set(imports));
    }
  }

  return importMap;
}

// ─── Type Resolution ─────────────────────────────────────────────────────────

function resolveTypeName(
  simpleName: string,
  imports: string[],
  currentPackage: string,
  registry: TypeRegistry,
): string | null {
  // 1. Check direct imports
  for (const imp of imports) {
    if (imp.endsWith('.' + simpleName)) {
      return imp;
    }
  }

  // 2. Check wildcard imports
  for (const imp of imports) {
    if (imp.endsWith('.*')) {
      const pkg = imp.slice(0, -2);
      const candidate = `${pkg}.${simpleName}`;
      if (registry.allClasses.has(candidate)) {
        return candidate;
      }
    }
  }

  // 3. Same package
  const samePackageFqn = currentPackage ? `${currentPackage}.${simpleName}` : simpleName;
  if (registry.allClasses.has(samePackageFqn)) {
    return samePackageFqn;
  }

  // 4. Fallback: check type registry by simple name
  const registryFqn = registry.simpleNameToFqn.get(simpleName);
  if (registryFqn) {
    return registryFqn;
  }

  return null;
}

// ─── File Parsing ────────────────────────────────────────────────────────────

function parseFile(filePath: string): ParsedFile | null {
  let source: string;
  try {
    source = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }

  const tree = parser.parse(source);
  const root = tree.rootNode;

  const packageDecl = findDescendants(root, 'package_declaration')[0];
  const packageName = packageDecl
    ? getText(packageDecl, source)
        .replace(/^package\s+/, '')
        .replace(/\s*;$/, '')
        .trim()
    : '';

  const imports: string[] = [];
  for (const node of root.children) {
    if (node.type === 'import_declaration') {
      const importText = getText(node, source)
        .replace(/^import\s+/, '')
        .replace(/\s*;$/, '')
        .replace(/^static\s+/, '')
        .trim();
      imports.push(importText);
    }
  }

  return { source, tree, packageName, imports };
}

// ─── Method Call Extraction ──────────────────────────────────────────────────

function extractMethodCalls(
  classNode: Parser.SyntaxNode,
  classFqn: string,
  parsed: ParsedFile,
  registry: TypeRegistry,
): MethodCallEdge[] {
  const edges: MethodCallEdge[] = [];
  const { source, imports, packageName } = parsed;

  // Build field→type map for this class
  const fields = extractFieldsFromAST(classNode, source);
  const fieldTypeMap = new Map<string, string>();
  for (const field of fields) {
    const resolved = resolveTypeName(field.typeName, imports, packageName, registry);
    if (resolved) {
      fieldTypeMap.set(field.fieldName, resolved);
    }
  }

  // Find all method declarations in this class
  const bodyNode = classNode.children.find(
    c => c.type === 'class_body' || c.type === 'interface_body',
  );
  if (!bodyNode) return edges;

  for (const member of bodyNode.children) {
    if (member.type !== 'method_declaration') continue;

    const methodNameNode = findFirstChild(member, 'identifier');
    if (!methodNameNode) continue;
    const callerMethod = getText(methodNameNode, source);

    const methodBody = findFirstChild(member, 'block');
    if (!methodBody) continue;

    const invocations = findDescendants(methodBody, 'method_invocation');
    for (const invocation of invocations) {
      const edge = resolveMethodInvocation(
        invocation,
        classFqn,
        callerMethod,
        source,
        fieldTypeMap,
        imports,
        packageName,
        registry,
      );
      if (edge) {
        edges.push(edge);
      }
    }
  }

  return edges;
}

/**
 * Resolve a single method_invocation AST node to a MethodCallEdge.
 *
 * tree-sitter-java method_invocation has:
 *   - "object" field: the receiver (optional)
 *   - "name" field: the method name
 *   - "arguments" field: argument list
 */
function resolveMethodInvocation(
  node: Parser.SyntaxNode,
  callerClass: string,
  callerMethod: string,
  source: string,
  fieldTypeMap: Map<string, string>,
  imports: string[],
  currentPackage: string,
  registry: TypeRegistry,
): MethodCallEdge | null {
  const nameNode = node.childForFieldName('name');
  if (!nameNode) return null;
  const calleeMethod = getText(nameNode, source);

  const objectNode = node.childForFieldName('object');

  if (!objectNode) {
    // Unqualified call: same class method
    return { callerClass, callerMethod, calleeClass: callerClass, calleeMethod };
  }

  // Case 1: this.method()
  if (objectNode.type === 'this') {
    return { callerClass, callerMethod, calleeClass: callerClass, calleeMethod };
  }

  // Case 2: identifier — either field or static class reference
  if (objectNode.type === 'identifier') {
    const objectText = getText(objectNode, source);

    // Try field resolution first
    const resolvedType = fieldTypeMap.get(objectText);
    if (resolvedType) {
      return { callerClass, callerMethod, calleeClass: resolvedType, calleeMethod };
    }

    // Try class resolution (static call)
    const resolvedClass = resolveTypeName(objectText, imports, currentPackage, registry);
    if (resolvedClass) {
      return { callerClass, callerMethod, calleeClass: resolvedClass, calleeMethod };
    }
  }

  // Case 3: super.method()
  if (objectNode.type === 'super') {
    const cls = registry.allClasses.get(callerClass);
    if (cls?.superClass) {
      const superFqn = resolveTypeName(cls.superClass, imports, currentPackage, registry);
      if (superFqn) {
        return { callerClass, callerMethod, calleeClass: superFqn, calleeMethod };
      }
    }
  }

  // Case 4: this.field.method() via field_access
  if (objectNode.type === 'field_access') {
    const fieldObject = objectNode.childForFieldName('object');
    const fieldName = objectNode.childForFieldName('field');
    if (fieldObject && fieldName) {
      const fieldObjectText = getText(fieldObject, source);
      const fieldNameText = getText(fieldName, source);

      if (fieldObjectText === 'this') {
        const resolvedType = fieldTypeMap.get(fieldNameText);
        if (resolvedType) {
          return { callerClass, callerMethod, calleeClass: resolvedType, calleeMethod };
        }
      }
    }
  }

  // Cannot resolve deterministically — skip
  return null;
}

/**
 * Build the full call graph from all classes in the project.
 */
function buildCallGraph(skeleton: ProjectSkeleton, registry: TypeRegistry): CallGraph {
  const callGraph: CallGraph = [];

  // Group classes by file path to avoid re-parsing the same file
  const fileToClasses = new Map<string, ClassSkeleton[]>();
  for (const pkg of skeleton.packages) {
    for (const cls of pkg.classes) {
      const existing = fileToClasses.get(cls.filePath) || [];
      existing.push(cls);
      fileToClasses.set(cls.filePath, existing);
    }
  }

  for (const [filePath, classes] of fileToClasses) {
    const parsed = parseFile(filePath);
    if (!parsed) continue;

    const root = parsed.tree.rootNode;

    for (const topNode of root.children) {
      if (
        topNode.type !== 'class_declaration' &&
        topNode.type !== 'interface_declaration' &&
        topNode.type !== 'enum_declaration'
      ) {
        continue;
      }

      const nameNode = findFirstChild(topNode, 'identifier');
      if (!nameNode) continue;
      const className = getText(nameNode, parsed.source);

      const matchedClass = classes.find(c => c.name === className);
      if (!matchedClass) continue;

      const edges = extractMethodCalls(topNode, matchedClass.fqn, parsed, registry);
      callGraph.push(...edges);
    }
  }

  return callGraph;
}

// ─── Spring Framework Resolution ─────────────────────────────────────────────

const CONTROLLER_ANNOTATIONS = new Set([
  '@RestController',
  '@Controller',
]);

const SERVICE_ANNOTATIONS = new Set([
  '@Service',
]);

const REPOSITORY_ANNOTATIONS = new Set([
  '@Repository',
]);

const REQUEST_MAPPING_ANNOTATIONS = new Set([
  '@RequestMapping',
  '@GetMapping',
  '@PostMapping',
  '@PutMapping',
  '@DeleteMapping',
  '@PatchMapping',
]);

const MAPPING_TO_HTTP_METHOD: Record<string, string> = {
  '@GetMapping': 'GET',
  '@PostMapping': 'POST',
  '@PutMapping': 'PUT',
  '@DeleteMapping': 'DELETE',
  '@PatchMapping': 'PATCH',
  '@RequestMapping': 'REQUEST',
};

/**
 * Extract HTTP endpoints from a controller class.
 */
function extractEndpoints(cls: ClassSkeleton): string[] {
  const endpoints: string[] = [];

  // Class-level base path from @RequestMapping
  let basePath = '';
  const classMapping = extractMappingPathFromFile(cls.filePath, cls.name, true);
  if (classMapping) {
    basePath = classMapping;
  }

  for (const method of cls.methods) {
    for (const annotation of method.annotations) {
      const annotName = annotation.split('(')[0];
      if (REQUEST_MAPPING_ANNOTATIONS.has(annotName)) {
        const httpMethod = MAPPING_TO_HTTP_METHOD[annotName] || 'REQUEST';
        const methodPath = extractMethodMappingPathFromFile(cls.filePath, cls.name, method.name);
        const fullPath = normalizePath(basePath + (methodPath || ''));
        endpoints.push(`${httpMethod} ${fullPath}`);
      }
    }
  }

  return endpoints;
}

/**
 * Extract the path value from @RequestMapping at class level by parsing the AST.
 */
function extractMappingPathFromFile(filePath: string, className: string, isClassLevel: boolean): string {
  let source: string;
  try {
    source = readFileSync(filePath, 'utf-8');
  } catch {
    return '';
  }

  const tree = parser.parse(source);
  const root = tree.rootNode;

  for (const topNode of root.children) {
    if (
      topNode.type !== 'class_declaration' &&
      topNode.type !== 'interface_declaration'
    ) {
      continue;
    }

    const nameNode = findFirstChild(topNode, 'identifier');
    if (!nameNode || getText(nameNode, source) !== className) continue;

    if (isClassLevel) {
      const modifiers = findFirstChild(topNode, 'modifiers');
      if (!modifiers) return '';

      for (const child of modifiers.children) {
        if (child.type === 'annotation' || child.type === 'marker_annotation') {
          const path = extractPathFromAnnotationNode(child, source);
          if (path !== null) return path;
        }
      }
    }
  }

  return '';
}

/**
 * Extract the path value from a method-level mapping annotation.
 */
function extractMethodMappingPathFromFile(filePath: string, className: string, methodName: string): string {
  let source: string;
  try {
    source = readFileSync(filePath, 'utf-8');
  } catch {
    return '';
  }

  const tree = parser.parse(source);
  const root = tree.rootNode;

  for (const topNode of root.children) {
    if (
      topNode.type !== 'class_declaration' &&
      topNode.type !== 'interface_declaration'
    ) {
      continue;
    }

    const classNameNode = findFirstChild(topNode, 'identifier');
    if (!classNameNode || getText(classNameNode, source) !== className) continue;

    const bodyNode = topNode.children.find(
      c => c.type === 'class_body' || c.type === 'interface_body',
    );
    if (!bodyNode) return '';

    for (const member of bodyNode.children) {
      if (member.type !== 'method_declaration') continue;

      const mNameNode = findFirstChild(member, 'identifier');
      if (!mNameNode || getText(mNameNode, source) !== methodName) continue;

      const modifiers = findFirstChild(member, 'modifiers');
      if (!modifiers) return '';

      for (const child of modifiers.children) {
        if (child.type === 'annotation' || child.type === 'marker_annotation') {
          const annotNameNode = child.children.find(c => c.type === 'identifier');
          if (!annotNameNode) continue;
          const annotName = '@' + getText(annotNameNode, source);
          if (REQUEST_MAPPING_ANNOTATIONS.has(annotName)) {
            const path = extractPathFromAnnotationNode(child, source);
            return path || '';
          }
        }
      }
    }
  }

  return '';
}

/**
 * Extract the path string value from an annotation node.
 * Handles: @GetMapping("/path"), @RequestMapping(value="/path"), @GetMapping (marker)
 */
function extractPathFromAnnotationNode(annotNode: Parser.SyntaxNode, source: string): string | null {
  const nameNode = annotNode.children.find(c => c.type === 'identifier');
  if (!nameNode) return null;
  const annotName = '@' + getText(nameNode, source);

  if (!REQUEST_MAPPING_ANNOTATIONS.has(annotName)) return null;

  // Marker annotations have no arguments → path is ""
  if (annotNode.type === 'marker_annotation') return '';

  const argList = findFirstChild(annotNode, 'annotation_argument_list');
  if (!argList) return '';

  // Look for string literal directly or element_value_pair with key "value" or "path"
  for (const child of argList.children) {
    if (child.type === 'string_literal') {
      return stripQuotes(getText(child, source));
    }
    if (child.type === 'element_value_pair') {
      const key = findFirstChild(child, 'identifier');
      const value = child.children.find(c => c.type === 'string_literal');
      if (value) {
        const keyText = key ? getText(key, source) : 'value';
        if (keyText === 'value' || keyText === 'path') {
          return stripQuotes(getText(value, source));
        }
      }
    }
  }

  // Positional string in argument list
  const strings = findDescendants(argList, 'string_literal');
  if (strings.length > 0) {
    return stripQuotes(getText(strings[0], source));
  }

  return '';
}

function stripQuotes(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function normalizePath(p: string): string {
  if (!p) return '/';
  let result = p.startsWith('/') ? p : '/' + p;
  if (result.length > 1 && result.endsWith('/')) {
    result = result.slice(0, -1);
  }
  result = result.replace(/\/+/g, '/');
  return result;
}

/**
 * Detect Spring layer chains: Controller → Service → Repository
 */
function buildSpringChains(skeleton: ProjectSkeleton, registry: TypeRegistry): SpringChain[] {
  const chains: SpringChain[] = [];

  const controllers: ClassSkeleton[] = [];
  const services: ClassSkeleton[] = [];
  const repositories: ClassSkeleton[] = [];

  for (const pkg of skeleton.packages) {
    for (const cls of pkg.classes) {
      if (cls.annotations.some(a => CONTROLLER_ANNOTATIONS.has(a))) {
        controllers.push(cls);
      }
      if (cls.annotations.some(a => SERVICE_ANNOTATIONS.has(a))) {
        services.push(cls);
      }
      if (cls.annotations.some(a => REPOSITORY_ANNOTATIONS.has(a))) {
        repositories.push(cls);
      }
    }
  }

  const serviceFqnSet = new Set(services.map(s => s.fqn));
  const repositoryFqnSet = new Set(repositories.map(r => r.fqn));

  for (const controller of controllers) {
    const endpoints = extractEndpoints(controller);

    for (const depSimpleName of controller.dependencies) {
      const controllerImports = extractImportsFromFile(controller.filePath);
      const depFqn = resolveTypeName(
        depSimpleName,
        controllerImports,
        controller.packageName,
        registry,
      );

      if (!depFqn || !serviceFqnSet.has(depFqn)) continue;

      const service = registry.allClasses.get(depFqn);
      if (!service) continue;

      // Find Service → Repository links
      let repositoryFqn: string | undefined;
      const serviceImports = extractImportsFromFile(service.filePath);
      for (const svcDep of service.dependencies) {
        const svcDepFqn = resolveTypeName(
          svcDep,
          serviceImports,
          service.packageName,
          registry,
        );
        if (svcDepFqn && repositoryFqnSet.has(svcDepFqn)) {
          repositoryFqn = svcDepFqn;
          break;
        }
      }

      chains.push({
        controllerFqn: controller.fqn,
        serviceFqn: depFqn,
        repositoryFqn,
        endpoints,
      });
    }
  }

  return chains;
}

// ─── Interface → Implementation Resolution ───────────────────────────────────

/**
 * When a field is typed as an interface, resolve it to the concrete implementation.
 * This handles the common Spring pattern: @Autowired ServiceInterface → ServiceImpl
 */
function buildInterfaceImplMap(skeleton: ProjectSkeleton): Map<string, string[]> {
  const ifaceToImpls = new Map<string, string[]>();

  for (const pkg of skeleton.packages) {
    for (const cls of pkg.classes) {
      if (cls.type === 'class') {
        for (const iface of cls.interfaces) {
          // Resolve interface FQN
          const ifaceFqn = skeleton.packages
            .flatMap(p => p.classes)
            .find(c => c.name === iface && c.type === 'interface')?.fqn;
          if (ifaceFqn) {
            const impls = ifaceToImpls.get(ifaceFqn) || [];
            impls.push(cls.fqn);
            ifaceToImpls.set(ifaceFqn, impls);
          }
        }
      }
    }
  }

  return ifaceToImpls;
}

// ─── Event-Driven Chain Detection ─────────────────────────────────────────────

export interface EventChain {
  publisherClass: string;
  eventType: string;
  listenerClass: string;
  listenerMethod: string;
}

/**
 * Detect event-driven publish/subscribe relationships:
 * - Publisher: classes that inject ApplicationEventPublisher and call publishEvent()
 * - Listener: methods annotated with @EventListener or classes implementing ApplicationListener
 */
function detectEventChains(skeleton: ProjectSkeleton, registry: TypeRegistry): EventChain[] {
  const chains: EventChain[] = [];

  // Find all classes with @EventListener methods
  const listeners = new Map<string, { classFqn: string; method: string }[]>();
  for (const pkg of skeleton.packages) {
    for (const cls of pkg.classes) {
      for (const method of cls.methods) {
        if (method.annotations.some(a => a.startsWith('@EventListener'))) {
          // Event type is typically the first parameter
          const eventType = method.params[0] || 'Event';
          const entries = listeners.get(eventType) || [];
          entries.push({ classFqn: cls.fqn, method: method.name });
          listeners.set(eventType, entries);
        }
      }
      // Also check ApplicationListener<EventType> interface pattern
      for (const iface of cls.interfaces) {
        if (iface.startsWith('ApplicationListener')) {
          const match = iface.match(/ApplicationListener<(\w+)>/);
          if (match) {
            const eventType = match[1];
            const entries = listeners.get(eventType) || [];
            entries.push({ classFqn: cls.fqn, method: 'onApplicationEvent' });
            listeners.set(eventType, entries);
          }
        }
      }
    }
  }

  // Find classes that inject ApplicationEventPublisher
  for (const pkg of skeleton.packages) {
    for (const cls of pkg.classes) {
      const hasPublisher = cls.dependencies.some(
        d => d === 'ApplicationEventPublisher' || d.endsWith('EventPublisher'),
      );
      if (hasPublisher) {
        // This class can publish events — link to all known listeners
        for (const [eventType, eventListeners] of listeners) {
          for (const listener of eventListeners) {
            chains.push({
              publisherClass: cls.fqn,
              eventType,
              listenerClass: listener.classFqn,
              listenerMethod: listener.method,
            });
          }
        }
      }
    }
  }

  return chains;
}

// ─── MyBatis Mapper Detection ─────────────────────────────────────────────────

export interface MapperBinding {
  mapperInterface: string;  // FQN of the @Mapper interface
  methods: string[];        // method names defined
}

/**
 * Detect MyBatis @Mapper interfaces and their method definitions.
 * These act as the persistence layer, similar to @Repository.
 */
function detectMapperBindings(skeleton: ProjectSkeleton): MapperBinding[] {
  const bindings: MapperBinding[] = [];

  for (const pkg of skeleton.packages) {
    for (const cls of pkg.classes) {
      if (cls.type === 'interface' && cls.annotations.some(a => a === '@Mapper')) {
        bindings.push({
          mapperInterface: cls.fqn,
          methods: cls.methods.map(m => m.name),
        });
      }
    }
  }

  return bindings;
}

// ─── Public API: resolveReferences ───────────────────────────────────────────

/**
 * Resolve all static references in the project.
 * Returns import map, call graph, Spring framework chains, event chains,
 * interface-to-implementation mappings, and mapper bindings.
 */
export function resolveReferences(skeleton: ProjectSkeleton): ResolvedReferences {
  const registry = buildTypeRegistry(skeleton);
  const importMap = buildImportMap(skeleton);
  const callGraph = buildCallGraph(skeleton, registry);
  const springChains = buildSpringChains(skeleton, registry);
  const eventChains = detectEventChains(skeleton, registry);
  const interfaceImplMap = buildInterfaceImplMap(skeleton);
  const mapperBindings = detectMapperBindings(skeleton);

  return { importMap, callGraph, springChains, eventChains, interfaceImplMap, mapperBindings };
}

// ─── Public API: buildCodeGraph ──────────────────────────────────────────────

/**
 * Build the complete CodeGraph from a ProjectSkeleton.
 * Produces nodes for packages, classes, interfaces, enums, and methods,
 * and edges for extends, implements, calls, imports, injects, and contains.
 */
export function buildCodeGraph(skeleton: ProjectSkeleton): CodeGraph {
  const registry = buildTypeRegistry(skeleton);
  const { importMap, callGraph, eventChains, interfaceImplMap } = resolveReferences(skeleton);

  const nodes: CodeNode[] = [];
  const edges: CodeEdge[] = [];

  // Flatten all classes for iteration
  const allClasses = flattenClasses(skeleton);

  // Build FQN lookup for resolving simple names
  const fqnLookup = new Map<string, ClassSkeleton>();
  for (const cls of allClasses) {
    fqnLookup.set(cls.fqn, cls);
  }

  // ─── Package Nodes ─────────────────────────────────────────────────────────
  const addedPackages = new Set<string>();
  for (const pkg of skeleton.packages) {
    if (addedPackages.has(pkg.name)) continue;
    addedPackages.add(pkg.name);

    nodes.push({
      id: `package:${pkg.name}`,
      type: 'package',
      name: pkg.name.split('.').pop() || pkg.name,
      fqn: pkg.name,
      filePath: pkg.path,
      annotations: [],
    });
  }

  // ─── Class / Interface / Enum Nodes + Method Nodes ─────────────────────────
  for (const cls of allClasses) {
    const nodeType: NodeType = cls.type === 'annotation' ? 'class' : cls.type;

    nodes.push({
      id: cls.fqn,
      type: nodeType,
      name: cls.name,
      fqn: cls.fqn,
      filePath: cls.filePath,
      annotations: cls.annotations,
    });

    // Contains edge: package → class
    edges.push({
      id: `contains::${cls.packageName}::${cls.fqn}`,
      source: `package:${cls.packageName}`,
      target: cls.fqn,
      type: 'contains',
    });

    // Method nodes + contains edges
    for (const method of cls.methods) {
      const methodFqn = `${cls.fqn}#${method.name}(${method.params.join(',')})`;
      nodes.push({
        id: methodFqn,
        type: 'method',
        name: method.name,
        fqn: methodFqn,
        filePath: cls.filePath,
        annotations: method.annotations,
      });

      edges.push({
        id: `contains::${cls.fqn}::${methodFqn}`,
        source: cls.fqn,
        target: methodFqn,
        type: 'contains',
      });
    }
  }

  // ─── Extends / Implements Edges ────────────────────────────────────────────
  for (const cls of allClasses) {
    if (cls.superClass) {
      const targetFqn = resolveSimpleNameInContext(cls.superClass, cls, fqnLookup);
      if (targetFqn) {
        edges.push({
          id: `extends::${cls.fqn}::${targetFqn}`,
          source: cls.fqn,
          target: targetFqn,
          type: 'extends',
        });
      }
    }

    for (const iface of cls.interfaces) {
      const targetFqn = resolveSimpleNameInContext(iface, cls, fqnLookup);
      if (targetFqn) {
        edges.push({
          id: `implements::${cls.fqn}::${targetFqn}`,
          source: cls.fqn,
          target: targetFqn,
          type: 'implements',
        });
      }
    }
  }

  // ─── Injects Edges ─────────────────────────────────────────────────────────
  for (const cls of allClasses) {
    for (const dep of cls.dependencies) {
      const targetFqn = resolveSimpleNameInContext(dep, cls, fqnLookup);
      if (targetFqn) {
        edges.push({
          id: `injects::${cls.fqn}::${targetFqn}`,
          source: cls.fqn,
          target: targetFqn,
          type: 'injects',
        });
      }
    }
  }

  // ─── Import Edges (only for project-internal imports) ──────────────────────
  for (const [classFqn, imports] of importMap.entries()) {
    for (const imported of imports) {
      if (fqnLookup.has(imported)) {
        edges.push({
          id: `imports::${classFqn}::${imported}`,
          source: classFqn,
          target: imported,
          type: 'imports',
        });
      }
    }
  }

  // ─── Call Edges ────────────────────────────────────────────────────────────
  for (const call of callGraph) {
    const callerNodeId = findMethodNodeId(nodes, call.callerClass, call.callerMethod)
      || `${call.callerClass}#${call.callerMethod}`;
    const calleeNodeId = findMethodNodeId(nodes, call.calleeClass, call.calleeMethod)
      || call.calleeClass;

    edges.push({
      id: `calls::${callerNodeId}::${calleeNodeId}`,
      source: callerNodeId,
      target: calleeNodeId,
      type: 'calls',
    });
  }

  // ─── Event-Driven Edges ──────────────────────────────────────────────────
  for (const chain of eventChains) {
    if (fqnLookup.has(chain.publisherClass) && fqnLookup.has(chain.listenerClass)) {
      edges.push({
        id: `publishes::${chain.publisherClass}::${chain.listenerClass}::${chain.eventType}`,
        source: chain.publisherClass,
        target: chain.listenerClass,
        type: 'calls',  // Represented as a call-like relationship
        label: `event:${chain.eventType}`,
      });
    }
  }

  // ─── Interface → Implementation Inference for Injects Edges ──────────────
  for (const cls of allClasses) {
    for (const dep of cls.dependencies) {
      const depFqn = resolveSimpleNameInContext(dep, cls, fqnLookup);
      if (depFqn && interfaceImplMap.has(depFqn)) {
        const impls = interfaceImplMap.get(depFqn)!;
        for (const implFqn of impls) {
          if (fqnLookup.has(implFqn)) {
            edges.push({
              id: `injects_impl::${cls.fqn}::${implFqn}`,
              source: cls.fqn,
              target: implFqn,
              type: 'injects',
            });
          }
        }
      }
    }
  }

  // Deduplicate edges by id
  const uniqueEdges = new Map<string, CodeEdge>();
  for (const edge of edges) {
    uniqueEdges.set(edge.id, edge);
  }

  return {
    nodes,
    edges: Array.from(uniqueEdges.values()),
  };
}

// ─── Internal Helpers for buildCodeGraph ─────────────────────────────────────

function findMethodNodeId(nodes: CodeNode[], classFqn: string, methodName: string): string | undefined {
  return nodes.find(
    n => n.type === 'method' && n.fqn.startsWith(`${classFqn}#${methodName}(`),
  )?.id;
}

/**
 * Resolve a simple class name to FQN using the context of where it's referenced.
 */
function resolveSimpleNameInContext(
  simpleName: string,
  context: ClassSkeleton,
  fqnLookup: Map<string, ClassSkeleton>,
): string | undefined {
  // Already a known FQN
  if (fqnLookup.has(simpleName)) {
    return simpleName;
  }

  // Same package
  const samePackageFqn = context.packageName
    ? `${context.packageName}.${simpleName}`
    : simpleName;
  if (fqnLookup.has(samePackageFqn)) {
    return samePackageFqn;
  }

  // Search by simple name (first match — deterministic since map iteration order is stable)
  for (const [fqn, cls] of fqnLookup.entries()) {
    if (cls.name === simpleName) {
      return fqn;
    }
  }

  return undefined;
}
