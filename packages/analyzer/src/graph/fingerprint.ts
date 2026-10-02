/**
 * fingerprint.ts
 *
 * Structural fingerprint system for incremental analysis.
 * Generates content hashes and structural hashes for Java files so that
 * only files with actual structural changes need to be re-analyzed (LLM calls).
 *
 * Three change levels:
 *  - NONE:       File content is identical — skip entirely
 *  - COSMETIC:   Content changed but structure didn't (e.g. method body edit) — no re-analysis needed
 *  - STRUCTURAL: Structure changed (method/annotation/dependency/signature change) — must re-analyze
 */

import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import { createHash } from 'crypto';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { resolve, join } from 'path';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface FileFingerprint {
  filePath: string;
  contentHash: string;        // MD5 of raw file content
  structuralHash: string;     // MD5 of structural elements only
  lastAnalyzed: string;       // ISO timestamp
}

export interface FingerprintBaseline {
  projectPath: string;
  generatedAt: string;
  fingerprints: Record<string, FileFingerprint>;  // filePath → fingerprint
}

export type ChangeLevel = 'NONE' | 'COSMETIC' | 'STRUCTURAL';

export interface FileChange {
  filePath: string;
  changeLevel: ChangeLevel;
  oldFingerprint?: FileFingerprint;
  newFingerprint: FileFingerprint;
}

export interface ChangeReport {
  totalFiles: number;
  unchanged: number;
  cosmetic: number;
  structural: number;
  added: number;
  removed: number;
  changes: FileChange[];
  removedFiles: string[];
}

// ─── Parser Setup ─────────────────────────────────────────────────────────────

const parser = new Parser();
parser.setLanguage(Java as Parameters<typeof parser.setLanguage>[0]);

// ─── Cache Directory（持久化到用户目录）─────────────────────────────────────────

import { homedir } from 'node:os';
const CACHE_DIR = resolve(homedir(), '.codeeye', 'cache');
const FINGERPRINT_FILE = 'fingerprints.json';

function ensureCacheDir(): void {
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
}

// ─── Tree-sitter Helpers ──────────────────────────────────────────────────────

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
  function walk(n: Parser.SyntaxNode) {
    if (n.type === type) result.push(n);
    for (const child of n.children) walk(child);
  }
  walk(node);
  return result;
}

// ─── Annotation Extraction ────────────────────────────────────────────────────

function extractAnnotations(node: Parser.SyntaxNode, source: string): string[] {
  const annotations: string[] = [];
  const modifiers = node.children.find(c => c.type === 'modifiers');
  if (!modifiers) return annotations;
  for (const child of modifiers.children) {
    if (child.type === 'marker_annotation' || child.type === 'annotation') {
      const nameNode = child.children.find(c => c.type === 'identifier');
      if (nameNode) annotations.push('@' + getText(nameNode, source));
    }
  }
  return annotations.sort();
}

// ─── Method Signature Extraction ──────────────────────────────────────────────

interface MethodSignature {
  name: string;
  returnType: string;
  params: string[];
  annotations: string[];
}

function extractMethodSignature(methodNode: Parser.SyntaxNode, source: string): MethodSignature | null {
  // Check if public
  const modifiers = findFirstChild(methodNode, 'modifiers');
  const isPublic = modifiers ? getText(modifiers, source).includes('public') : false;
  if (!isPublic) return null;

  const annotations = extractAnnotations(methodNode, source);

  const nameNode = findFirstChild(methodNode, 'identifier');
  const name = nameNode ? getText(nameNode, source) : 'unknown';

  const returnTypeNode = methodNode.children.find(c =>
    ['type_identifier', 'void_type', 'generic_type', 'array_type', 'integral_type', 'floating_point_type'].includes(c.type)
  );
  const returnType = returnTypeNode ? getText(returnTypeNode, source) : 'void';

  const paramsNode = methodNode.children.find(c => c.type === 'formal_parameters');
  const params: string[] = [];
  if (paramsNode) {
    for (const param of paramsNode.children) {
      if (param.type === 'formal_parameter') {
        const typeNode = param.children.find(c =>
          ['type_identifier', 'generic_type', 'array_type', 'integral_type', 'floating_point_type'].includes(c.type)
        );
        if (typeNode) params.push(getText(typeNode, source));
      }
    }
  }

  return { name, returnType, params, annotations };
}

// ─── Structural Canonical String Builder ──────────────────────────────────────

interface ClassStructure {
  packageName: string;
  className: string;
  classAnnotations: string[];
  superClass: string | null;
  interfaces: string[];
  dependencies: string[];
  methods: MethodSignature[];
}

function extractClassStructure(
  classNode: Parser.SyntaxNode,
  source: string,
  packageName: string,
): ClassStructure {
  const classAnnotations = extractAnnotations(classNode, source);

  const nameNode = findFirstChild(classNode, 'identifier');
  const className = nameNode ? getText(nameNode, source) : 'Unknown';

  // Super class
  const superclassNode = classNode.children.find(c => c.type === 'superclass');
  const superClass = superclassNode
    ? (() => {
        const typeId = superclassNode.children.find(c => c.type === 'type_identifier');
        return typeId ? getText(typeId, source) : null;
      })()
    : null;

  // Interfaces
  const interfacesNode = classNode.children.find(c => c.type === 'super_interfaces' || c.type === 'extends_interfaces');
  const interfaces: string[] = [];
  if (interfacesNode) {
    for (const typeNode of findDescendants(interfacesNode, 'type_identifier')) {
      interfaces.push(getText(typeNode, source));
    }
  }
  interfaces.sort();

  // Dependencies (@Autowired/@Inject/@Resource fields)
  const dependencies: string[] = [];
  const bodyNode = classNode.children.find(c => c.type === 'class_body' || c.type === 'interface_body');

  if (bodyNode) {
    for (const member of bodyNode.children) {
      if (member.type === 'field_declaration') {
        const fieldAnnotations = extractAnnotations(member, source);
        if (fieldAnnotations.some(a => ['@Autowired', '@Inject', '@Resource'].includes(a))) {
          const typeNode = member.children.find(c =>
            ['type_identifier', 'generic_type'].includes(c.type)
          );
          if (typeNode) {
            const innerType = findFirstChild(typeNode, 'type_identifier');
            dependencies.push(getText(innerType || typeNode, source));
          }
        }
      }
    }
  }
  dependencies.sort();

  // Public methods
  const methods: MethodSignature[] = [];
  if (bodyNode) {
    for (const member of bodyNode.children) {
      if (member.type === 'method_declaration') {
        const sig = extractMethodSignature(member, source);
        if (sig) methods.push(sig);
      }
    }
  }
  // Sort methods alphabetically for determinism
  methods.sort((a, b) => a.name.localeCompare(b.name));

  return { packageName, className, classAnnotations, superClass, interfaces, dependencies, methods };
}

function buildCanonicalString(structures: ClassStructure[]): string {
  const lines: string[] = [];

  for (const s of structures) {
    lines.push(`package:${s.packageName}`);

    const classLine = `class:${s.className}|${s.classAnnotations.join(',')}`;
    lines.push(classLine);

    if (s.superClass) {
      lines.push(`  extends:${s.superClass}`);
    }
    if (s.interfaces.length > 0) {
      lines.push(`  implements:${s.interfaces.join(',')}`);
    }
    if (s.dependencies.length > 0) {
      lines.push(`  deps:${s.dependencies.join(',')}`);
    }
    for (const m of s.methods) {
      const annotationStr = m.annotations.length > 0 ? `|${m.annotations.join(',')}` : '';
      lines.push(`  method:${m.name}(${m.params.join(',')}):${m.returnType}${annotationStr}`);
    }
  }

  return lines.join('\n');
}

// ─── Hash Utilities ───────────────────────────────────────────────────────────

function md5(content: string | Buffer): string {
  return createHash('md5').update(content).digest('hex');
}

// ─── Core API ─────────────────────────────────────────────────────────────────

/**
 * Generate fingerprint for a single Java file.
 * Reads the file, computes content hash, parses structure, and computes structural hash.
 */
export function generateFingerprint(filePath: string): FileFingerprint {
  const rawContent = readFileSync(filePath);
  const contentHash = md5(rawContent);

  const source = rawContent.toString('utf-8');
  const tree = parser.parse(source);
  const root = tree.rootNode;

  // Extract package name
  const packageDecl = findDescendants(root, 'package_declaration')[0];
  const packageName = packageDecl
    ? getText(packageDecl, source)
        .replace(/^package\s+/, '')
        .replace(/\s*;$/, '')
        .trim()
    : '';

  // Extract all top-level class/interface/enum structures
  const structures: ClassStructure[] = [];
  for (const node of root.children) {
    if (
      node.type === 'class_declaration' ||
      node.type === 'interface_declaration' ||
      node.type === 'enum_declaration' ||
      node.type === 'annotation_type_declaration'
    ) {
      structures.push(extractClassStructure(node, source, packageName));
    }
  }

  // Sort structures by class name for determinism (multiple classes in one file)
  structures.sort((a, b) => a.className.localeCompare(b.className));

  const canonicalString = buildCanonicalString(structures);
  const structuralHash = md5(canonicalString);

  return {
    filePath,
    contentHash,
    structuralHash,
    lastAnalyzed: new Date().toISOString(),
  };
}

/**
 * Generate a baseline of fingerprints for all given Java files in a project.
 */
export function generateBaseline(projectPath: string, javaFiles: string[]): FingerprintBaseline {
  const fingerprints: Record<string, FileFingerprint> = {};

  for (const filePath of javaFiles) {
    if (!existsSync(filePath)) continue;
    fingerprints[filePath] = generateFingerprint(filePath);
  }

  return {
    projectPath,
    generatedAt: new Date().toISOString(),
    fingerprints,
  };
}

/**
 * Compare current files against a saved baseline and produce a change report.
 * Files with identical contentHash are skipped entirely (NONE).
 * Files with changed content but same structuralHash are COSMETIC.
 * Files with changed structuralHash are STRUCTURAL.
 * New files (not in baseline) are STRUCTURAL (added).
 * Missing files (in baseline but not on disk) are tracked as removed.
 */
export function compareWithBaseline(
  currentFiles: string[],
  baseline: FingerprintBaseline,
): ChangeReport {
  const changes: FileChange[] = [];
  const removedFiles: string[] = [];
  let unchanged = 0;
  let cosmetic = 0;
  let structural = 0;
  let added = 0;

  const currentFileSet = new Set(currentFiles);
  const baselineFileSet = new Set(Object.keys(baseline.fingerprints));

  for (const filePath of currentFiles) {
    if (!existsSync(filePath)) continue;

    const oldFp = baseline.fingerprints[filePath];

    if (!oldFp) {
      // New file — not in baseline
      const newFp = generateFingerprint(filePath);
      changes.push({
        filePath,
        changeLevel: 'STRUCTURAL',
        newFingerprint: newFp,
      });
      added++;
      continue;
    }

    // Quick check: compute content hash first without full parse
    const rawContent = readFileSync(filePath);
    const currentContentHash = md5(rawContent);

    if (currentContentHash === oldFp.contentHash) {
      // Nothing changed at all
      unchanged++;
      continue;
    }

    // Content changed — need to determine if structural or cosmetic
    const newFp = generateFingerprint(filePath);

    if (newFp.structuralHash === oldFp.structuralHash) {
      // Structure is the same — only implementation changed
      changes.push({
        filePath,
        changeLevel: 'COSMETIC',
        oldFingerprint: oldFp,
        newFingerprint: newFp,
      });
      cosmetic++;
    } else {
      // Structure changed — must re-analyze
      changes.push({
        filePath,
        changeLevel: 'STRUCTURAL',
        oldFingerprint: oldFp,
        newFingerprint: newFp,
      });
      structural++;
    }
  }

  // Detect removed files
  for (const baselinePath of baselineFileSet) {
    if (!currentFileSet.has(baselinePath)) {
      removedFiles.push(baselinePath);
    }
  }

  return {
    totalFiles: currentFiles.length,
    unchanged,
    cosmetic,
    structural,
    added,
    removed: removedFiles.length,
    changes,
    removedFiles,
  };
}

/**
 * Load a previously saved fingerprint baseline from disk.
 * Returns null if the file does not exist.
 */
export function loadBaseline(projectPath: string): FingerprintBaseline | null {
  ensureCacheDir();
  const filePath = join(CACHE_DIR, FINGERPRINT_FILE);
  if (!existsSync(filePath)) return null;

  try {
    const raw = readFileSync(filePath, 'utf-8');
    const baseline = JSON.parse(raw) as FingerprintBaseline;
    // Validate it's for the same project
    if (baseline.projectPath !== projectPath) return null;
    return baseline;
  } catch {
    return null;
  }
}

/**
 * Save a fingerprint baseline to disk for future comparisons.
 */
export function saveBaseline(baseline: FingerprintBaseline): void {
  ensureCacheDir();
  const filePath = join(CACHE_DIR, FINGERPRINT_FILE);
  writeFileSync(filePath, JSON.stringify(baseline, null, 2), 'utf-8');
}
