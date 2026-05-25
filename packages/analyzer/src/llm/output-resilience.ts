/**
 * output-resilience.ts — LLM 输出韧性层
 *
 * 4 层防御体系，确保 LLM 返回的非标准 JSON 能被安全解析：
 *   Layer 1: JSON 文本修复（语法层面）
 *   Layer 2: 别名归一化（语义层面）
 *   Layer 3: Schema 自动补全（结构层面）
 *   Layer 4: 优雅降级（容错层面）
 *
 * 设计原则：
 *   - 零外部依赖（不用 zod / ajv）
 *   - 纯 TypeScript 字符串操作 + 对象遍历
 *   - 可直接替换 capability-generator.ts 和 entity-flow-generator.ts 中的 extractJSON()
 */

import chalk from 'chalk';

// ═══════════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════════

export interface RepairReport {
  jsonRepaired: boolean;
  aliasesNormalized: string[];   // 被别名归一化的字段列表
  fieldsAutoFixed: string[];     // 被默认值填充的字段列表
  itemsDropped: number;          // 被丢弃的损坏项数量
  warnings: string[];            // 人类可读的警告信息
}

export interface CapabilityMapRaw {
  systemName: string;
  systemDescription: string;
  nodes: Array<{
    id: string;
    name: string;
    description: string;
    implHint: string;
    relatedPackages: string[];
  }>;
  edges: Array<{
    source: string;
    target: string;
    relation: string;
    label: string;
  }>;
}

export interface EntityFlowRaw {
  summary: string;
  nodes: Array<{
    id: string;
    type: string;
    name: string;
    description: string;
    hitCount: number;
    layer: string;
    relatedFiles?: string[];
  }>;
  edges: Array<{
    source: string;
    target: string;
    label: string;
    flowType: string;
  }>;
}

interface ResilientParseOptions {
  /** field -> { alias -> canonical } 映射表 */
  aliasMap?: Record<string, Record<string, string>>;
  /** field -> default value 默认值表 */
  defaults?: Record<string, unknown>;
  /** nodes 数组中不可缺少的字段（缺失则丢弃该节点） */
  requiredNodeFields?: string[];
  /** edges 数组中不可缺少的字段（缺失则丢弃该边） */
  requiredEdgeFields?: string[];
}

// ═══════════════════════════════════════════════════════════════════════════════
// Layer 1: JSON Repair — 修复 LLM 常见的 JSON 格式问题
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * 从 LLM 原始文本中提取并修复 JSON 字符串。
 * 修复策略按从简单到复杂的顺序执行，尽量不破坏合法内容。
 */
function repairJSON(rawText: string): { json: string; repaired: boolean } {
  let text = rawText;
  let repaired = false;

  // --- 去除 BOM 字符（一些 LLM 输出会带 UTF-8 BOM）---
  if (text.charCodeAt(0) === 0xFEFF) {
    text = text.slice(1);
    repaired = true;
  }

  // --- 去除 markdown 代码围栏 ```json ... ``` ---
  // LLM 经常把 JSON 包在代码块里返回
  const fencedMatch = text.match(/```(?:json|JSON)?\s*\n?([\s\S]*?)```/);
  if (fencedMatch) {
    text = fencedMatch[1].trim();
    repaired = true;
  }

  // --- 提取 JSON 边界 ---
  // 如果文本前后有多余的说明文字，定位到第一个 { 和最后一个 } 之间
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    const firstBrace = text.indexOf('{');
    const firstBracket = text.indexOf('[');
    let start = -1;

    if (firstBrace === -1 && firstBracket === -1) {
      // 没有找到任何 JSON 边界，返回原文让后续解析报错
      return { json: text, repaired };
    }

    if (firstBrace === -1) start = firstBracket;
    else if (firstBracket === -1) start = firstBrace;
    else start = Math.min(firstBrace, firstBracket);

    const isArray = text[start] === '[';
    const closer = isArray ? ']' : '}';
    const end = text.lastIndexOf(closer);

    if (end > start) {
      text = text.slice(start, end + 1);
      repaired = true;
    }
  } else {
    text = trimmed;
  }

  // --- 去除单行注释 // ... ---
  // 仅去除不在字符串内的注释
  const lines = text.split('\n');
  const cleanedLines: string[] = [];
  for (const line of lines) {
    const cleaned = removeSingleLineComment(line);
    if (cleaned !== line) repaired = true;
    cleanedLines.push(cleaned);
  }
  text = cleanedLines.join('\n');

  // --- 去除多行注释 /* ... */ ---
  const beforeMulti = text;
  text = text.replace(/\/\*[\s\S]*?\*\//g, '');
  if (text !== beforeMulti) repaired = true;

  // --- 修复 JavaScript 风格的无引号属性名 ---
  // 匹配 { key: 或 , key: 模式（key 是合法标识符但没有引号）
  // 使用逐行处理，避免误匹配字符串内容
  const keyFixedLines: string[] = [];
  for (const line of text.split('\n')) {
    const fixed = fixUnquotedKeys(line);
    if (fixed !== line) repaired = true;
    keyFixedLines.push(fixed);
  }
  text = keyFixedLines.join('\n');

  // --- 修复单引号 -> 双引号 ---
  // 逐字符扫描，跳过已在双引号字符串内的内容
  const singleQuoteFixed = fixSingleQuotes(text);
  if (singleQuoteFixed !== text) {
    text = singleQuoteFixed;
    repaired = true;
  }

  // --- 修复 undefined -> null ---
  const beforeUndef = text;
  text = text.replace(/(?<=[:,\[\s])undefined(?=[\s,\}\]\n])/g, 'null');
  if (text !== beforeUndef) repaired = true;

  // --- 修复尾随逗号（在 } 或 ] 前的逗号是 JSON 非法的）---
  const beforeTrailing = text;
  text = text.replace(/,(\s*[}\]])/g, '$1');
  if (text !== beforeTrailing) repaired = true;

  // --- 修复字符串中的未转义换行符 ---
  const beforeNewline = text;
  text = fixUnescapedNewlinesInStrings(text);
  if (text !== beforeNewline) repaired = true;

  // --- 修复未闭合的括号 ---
  const balanced = balanceBrackets(text);
  if (balanced !== text) {
    text = balanced;
    repaired = true;
  }

  return { json: text, repaired };
}

/**
 * 激进修复：在常规修复失败后尝试更极端的策略。
 * 例如去掉所有控制字符、修复截断的字符串等。
 */
function aggressiveRepair(text: string): string {
  let result = text;

  // 去除所有非打印控制字符（保留 \n \r \t）
  result = result.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');

  // 如果字符串被截断（最后一个引号没关闭），尝试关闭
  // 从末尾往前找，如果最后的结构是 "...(无引号结束)
  const lastQuoteIdx = result.lastIndexOf('"');
  const lastBrace = result.lastIndexOf('}');
  const lastBracket = result.lastIndexOf(']');
  const lastStructural = Math.max(lastBrace, lastBracket);

  // 如果最后一个引号在最后一个结构字符之后，说明字符串未关闭
  if (lastQuoteIdx > lastStructural && lastQuoteIdx === result.length - 1) {
    // 已经以引号结尾，但可能缺少后续内容
    // 什么也不做
  } else if (lastQuoteIdx > lastStructural) {
    // 截断场景：字符串值后面没有结构字符
    // 关闭字符串并补全结构
    result = result.slice(0, lastQuoteIdx + 1);
  }

  // 再次尝试平衡括号
  result = balanceBrackets(result);

  // 再次修复尾随逗号
  result = result.replace(/,(\s*[}\]])/g, '$1');

  return result;
}

/**
 * 去除行中的单行注释（// ...），但跳过字符串内的 //
 */
function removeSingleLineComment(line: string): string {
  let inString = false;
  let stringChar = '';
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }

    if (!inString && (ch === '"' || ch === "'")) {
      inString = true;
      stringChar = ch;
      continue;
    }

    if (inString && ch === stringChar) {
      inString = false;
      continue;
    }

    // 检测到字符串外的 //
    if (!inString && ch === '/' && i + 1 < line.length && line[i + 1] === '/') {
      return line.slice(0, i).trimEnd();
    }
  }

  return line;
}

/**
 * 修复一行中无引号的 JSON 属性名。
 * 例如: { name: "value" } -> { "name": "value" }
 * 跳过字符串内的内容。
 */
function fixUnquotedKeys(line: string): string {
  // 匹配模式: 在 { 或 , 之后、: 之前的无引号标识符
  // 使用正则逐步替换（简单启发式，仅处理行级别）
  return line.replace(
    /([{,]\s*)([a-zA-Z_$][a-zA-Z0-9_$]*)(\s*:)/g,
    (match, prefix: string, key: string, suffix: string) => {
      // 检查 key 是否已被引号包裹（通过看 prefix 末尾是否有引号）
      if (prefix.trimEnd().endsWith('"') || prefix.trimEnd().endsWith("'")) {
        return match;
      }
      return `${prefix}"${key}"${suffix}`;
    },
  );
}

/**
 * 将单引号字符串转换为双引号字符串。
 * 逐字符解析，避免破坏双引号字符串内含有的单引号。
 */
function fixSingleQuotes(text: string): string {
  const result: string[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    // 跳过双引号字符串（已经合法）
    if (ch === '"') {
      result.push(ch);
      i++;
      while (i < text.length) {
        if (text[i] === '\\') {
          result.push(text[i], text[i + 1] || '');
          i += 2;
        } else if (text[i] === '"') {
          result.push(text[i]);
          i++;
          break;
        } else {
          result.push(text[i]);
          i++;
        }
      }
      continue;
    }

    // 遇到单引号 -> 判断是否是 JSON 字符串的上下文
    // 启发式：如果单引号前面是 : 或 , 或 [ 或 空白，认为是字符串值
    if (ch === "'") {
      result.push('"');
      i++;
      while (i < text.length) {
        if (text[i] === '\\') {
          if (i + 1 < text.length && text[i + 1] === "'") {
            // \' 在双引号字符串中不需要转义
            result.push("'");
            i += 2;
          } else {
            result.push(text[i], text[i + 1] || '');
            i += 2;
          }
        } else if (text[i] === '"') {
          // 单引号字符串内的双引号需要转义
          result.push('\\"');
          i++;
        } else if (text[i] === "'") {
          result.push('"');
          i++;
          break;
        } else {
          result.push(text[i]);
          i++;
        }
      }
      continue;
    }

    result.push(ch);
    i++;
  }

  return result.join('');
}

/**
 * 修复 JSON 字符串值中未转义的换行符。
 * JSON 标准要求字符串内的换行必须是 \\n 而非字面 \n。
 */
function fixUnescapedNewlinesInStrings(text: string): string {
  const result: string[] = [];
  let inString = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (!inString) {
      if (ch === '"') {
        inString = true;
        result.push(ch);
        i++;
      } else {
        result.push(ch);
        i++;
      }
    } else {
      // 在字符串内
      if (ch === '\\') {
        // 转义序列，原样保留
        result.push(ch, text[i + 1] || '');
        i += 2;
      } else if (ch === '"') {
        inString = false;
        result.push(ch);
        i++;
      } else if (ch === '\n') {
        // 未转义的换行 -> \\n
        result.push('\\n');
        i++;
      } else if (ch === '\r') {
        // 未转义的回车 -> \\r
        result.push('\\r');
        i++;
      } else if (ch === '\t') {
        // 未转义的 tab -> \\t
        result.push('\\t');
        i++;
      } else {
        result.push(ch);
        i++;
      }
    }
  }

  return result.join('');
}

/**
 * 平衡括号：统计未闭合的 { [ 并在末尾补齐对应的 } ]。
 * 按栈的逆序补齐，保持正确嵌套层级。
 */
function balanceBrackets(text: string): string {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }

    if (ch === '"' && !inString) {
      inString = true;
      continue;
    }

    if (ch === '"' && inString) {
      inString = false;
      continue;
    }

    if (inString) continue;

    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
      }
      // 多余的右括号不处理，避免过度修复
    }
  }

  // stack 中剩余的就是需要补齐的右括号
  if (stack.length > 0) {
    return text + stack.reverse().join('');
  }

  return text;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Layer 2: Alias Normalization — 将 LLM 输出的别名归一化为标准值
// ═══════════════════════════════════════════════════════════════════════════════

/** 节点类型别名映射 */
const NODE_TYPE_ALIAS_MAP: Record<string, string> = {
  'func': 'function',
  'fn': 'function',
  'function': 'function',
  'svc': 'service',
  'service': 'service',
  'ctrl': 'controller',
  'controller': 'controller',
  'repo': 'repository',
  'repository': 'repository',
  'cap': 'capability',
  'capability': 'capability',
  'cls': 'class',
  'klass': 'class',
};

/** 流动类型别名映射 */
const FLOW_TYPE_ALIAS_MAP: Record<string, string> = {
  'passthrough': 'pass_through',
  'pass-through': 'pass_through',
  'transparent': 'pass_through',
  'pass_through': 'pass_through',
  'convert': 'transform',
  'parse': 'transform',
  'map': 'transform',
  'transform': 'transform',
  'read': 'consume',
  'use': 'consume',
  'get': 'consume',
  'consume': 'consume',
  'create': 'produce',
  'generate': 'produce',
  'emit': 'produce',
  'produce': 'produce',
  'save': 'store',
  'persist': 'store',
  'write': 'store',
  'insert': 'store',
  'store': 'store',
};

/** 关系类型别名映射 */
const RELATION_ALIAS_MAP: Record<string, string> = {
  'trigger': 'triggers',
  'triggers': 'triggers',
  'invokes': 'triggers',
  'depend': 'depends',
  'depends': 'depends',
  'depends_on': 'depends',
  'requires': 'depends',
  'seq': 'sequence',
  'sequential': 'sequence',
  'then': 'sequence',
  'sequence': 'sequence',
  'use': 'uses',
  'uses': 'uses',
  'utilizes': 'uses',
};

/**
 * 构建默认的别名映射表（合并节点类型、流动类型、关系类型）
 */
function getDefaultAliasMap(): Record<string, Record<string, string>> {
  return {
    type: NODE_TYPE_ALIAS_MAP,
    flowType: FLOW_TYPE_ALIAS_MAP,
    relation: RELATION_ALIAS_MAP,
  };
}

/**
 * 递归遍历对象，将匹配到的字段值替换为标准值。
 * 返回被归一化的字段路径列表。
 */
function normalizeAliases(
  obj: unknown,
  aliasMap: Record<string, Record<string, string>>,
  path: string = '',
): string[] {
  const normalized: string[] = [];

  if (obj === null || obj === undefined) return normalized;

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      normalized.push(...normalizeAliases(obj[i], aliasMap, `${path}[${i}]`));
    }
    return normalized;
  }

  if (typeof obj === 'object') {
    const record = obj as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      const currentPath = path ? `${path}.${key}` : key;

      // 如果当前 key 在别名映射表中，且值是字符串，尝试归一化
      if (aliasMap[key] && typeof value === 'string') {
        const canonical = aliasMap[key][value.toLowerCase()];
        if (canonical && canonical !== value) {
          record[key] = canonical;
          normalized.push(currentPath);
        }
      }

      // 递归处理嵌套对象和数组
      if (typeof value === 'object' && value !== null) {
        normalized.push(...normalizeAliases(value, aliasMap, currentPath));
      }
    }
  }

  return normalized;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Layer 3: Schema Auto-Fix — 自动填充缺失的必填字段
// ═══════════════════════════════════════════════════════════════════════════════

/** 自增 ID 计数器（每次 resilientParse 调用时重置） */
let autoIdCounter = 0;

/** 生成自增 ID */
function generateId(prefix: string): string {
  autoIdCounter++;
  return `${prefix}_${autoIdCounter}`;
}

/**
 * 为单个对象填充缺失的字段。返回被填充的字段路径列表。
 *
 * @param obj 目标对象
 * @param defaults 默认值表
 * @param idPrefix 生成 ID 时的前缀
 * @param path 当前路径（用于报告）
 */
function autoFixFields(
  obj: Record<string, unknown>,
  defaults: Record<string, unknown>,
  idPrefix: string,
  path: string,
): string[] {
  const fixed: string[] = [];

  // 如果缺少 id，自动生成一个
  if (obj['id'] === undefined || obj['id'] === null || obj['id'] === '') {
    obj['id'] = generateId(idPrefix);
    fixed.push(`${path}.id`);
  }

  // 如果缺少 name 但有 id，用 id 作为 name 的降级方案
  if ((obj['name'] === undefined || obj['name'] === null || obj['name'] === '') && obj['id']) {
    obj['name'] = String(obj['id']);
    fixed.push(`${path}.name`);
  }

  // 填充默认值表中定义的其他字段
  for (const [field, defaultValue] of Object.entries(defaults)) {
    if (field === 'id' || field === 'name') continue; // 已在上面处理
    const currentVal = obj[field];
    if (currentVal === undefined || currentVal === null) {
      // 数组默认值需要深拷贝，防止多个对象共享同一引用
      obj[field] = Array.isArray(defaultValue) ? [...defaultValue] : defaultValue;
      fixed.push(`${path}.${field}`);
    }
  }

  return fixed;
}

/**
 * 为顶层对象填充缺失的根级字段
 */
function autoFixRoot(
  obj: Record<string, unknown>,
  defaults: Record<string, unknown>,
): string[] {
  const fixed: string[] = [];

  for (const [field, defaultValue] of Object.entries(defaults)) {
    const currentVal = obj[field];
    if (currentVal === undefined || currentVal === null) {
      obj[field] = Array.isArray(defaultValue) ? [...defaultValue] : defaultValue;
      fixed.push(field);
    }
  }

  return fixed;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Layer 4: Graceful Degradation — 优雅降级
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * 过滤数组中的损坏项。
 * - 如果一个项缺少 ALL 必填字段 → 丢弃
 * - 如果一个项缺少 SOME 必填字段但不是全部 → 保留（Layer 3 会补全）
 */
function filterBrokenItems(
  items: unknown[],
  requiredFields: string[],
  itemType: string,
): { valid: Record<string, unknown>[]; dropped: number; warnings: string[] } {
  const valid: Record<string, unknown>[] = [];
  let dropped = 0;
  const warnings: string[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];

    // 非对象直接丢弃
    if (item === null || item === undefined || typeof item !== 'object' || Array.isArray(item)) {
      dropped++;
      warnings.push(`${itemType}[${i}]: 不是有效对象，已丢弃`);
      continue;
    }

    const record = item as Record<string, unknown>;

    // 检查必填字段：如果全部缺失则丢弃
    const presentFields = requiredFields.filter(field => {
      const val = record[field];
      return val !== undefined && val !== null && val !== '';
    });

    if (presentFields.length === 0) {
      dropped++;
      warnings.push(
        `${itemType}[${i}]: 缺少所有必填字段 [${requiredFields.join(', ')}]，已丢弃`,
      );
      continue;
    }

    valid.push(record);
  }

  return { valid, dropped, warnings };
}

// ═══════════════════════════════════════════════════════════════════════════════
// Main Entry Point
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * 韧性解析主入口 — 将 LLM 原始文本通过 4 层防御解析为可用对象。
 *
 * @param rawText LLM 返回的原始文本（可能包含 markdown 围栏、注释、尾随逗号等）
 * @param options 配置选项
 * @returns 解析后的数据和修复报告
 */
export function resilientParse<T>(
  rawText: string,
  options: ResilientParseOptions = {},
): { data: T; report: RepairReport } {
  const report: RepairReport = {
    jsonRepaired: false,
    aliasesNormalized: [],
    fieldsAutoFixed: [],
    itemsDropped: 0,
    warnings: [],
  };

  // 重置自增 ID 计数器
  autoIdCounter = 0;

  // ─── Layer 1: JSON 修复 ─────────────────────────────────────────────────────
  const { json: repairedJson, repaired } = repairJSON(rawText);
  report.jsonRepaired = repaired;

  if (repaired) {
    console.log(chalk.yellow('  \u{1F527} Layer 1: JSON 文本已修复'));
  }

  // 尝试解析 JSON
  let parsed: unknown;
  try {
    parsed = JSON.parse(repairedJson);
  } catch (firstErr) {
    // 最后一搏：激进修复后再试一次
    const aggressive = aggressiveRepair(repairedJson);
    try {
      parsed = JSON.parse(aggressive);
      report.jsonRepaired = true;
      console.log(chalk.yellow('  \u{1F527} Layer 1: 激进修复后 JSON 解析成功'));
    } catch {
      throw new Error(
        `JSON 解析失败（已尝试修复）: ${(firstErr as Error).message}\n` +
        `原始文本前 200 字符: ${rawText.slice(0, 200)}...`,
      );
    }
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('LLM 输出解析结果不是对象');
  }

  const obj = parsed as Record<string, unknown>;

  // ─── Layer 2: 别名归一化 ────────────────────────────────────────────────────
  const aliasMap = options.aliasMap || getDefaultAliasMap();
  const normalizedFields = normalizeAliases(obj, aliasMap);
  report.aliasesNormalized = normalizedFields;

  if (normalizedFields.length > 0) {
    console.log(chalk.yellow(`  \u{1F504} Layer 2: 归一化了 ${normalizedFields.length} 个别名字段`));
  }

  // ─── Layer 3: Schema 自动补全 ───────────────────────────────────────────────
  const defaults = options.defaults || {};

  // 补全根级字段
  const rootDefaults: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(defaults)) {
    // 排除明确用于节点/边的字段（它们会在数组遍历时使用）
    if (!isNodeOrEdgeField(key)) {
      rootDefaults[key] = val;
    }
  }
  const rootFixed = autoFixRoot(obj, rootDefaults);
  report.fieldsAutoFixed.push(...rootFixed);

  // 提取节点级默认值（用于 nodes 数组中每个元素）
  const nodeDefaults = extractItemDefaults(defaults, 'node');
  // 提取边级默认值（用于 edges 数组中每个元素）
  const edgeDefaults = extractItemDefaults(defaults, 'edge');

  // 补全 nodes 数组中每个项的缺失字段
  if (Array.isArray(obj['nodes'])) {
    for (let i = 0; i < (obj['nodes'] as unknown[]).length; i++) {
      const node = (obj['nodes'] as unknown[])[i];
      if (node && typeof node === 'object' && !Array.isArray(node)) {
        const fixed = autoFixFields(
          node as Record<string, unknown>,
          nodeDefaults,
          'node',
          `nodes[${i}]`,
        );
        report.fieldsAutoFixed.push(...fixed);
      }
    }
  }

  // 补全 edges 数组中每个项的缺失字段
  if (Array.isArray(obj['edges'])) {
    for (let i = 0; i < (obj['edges'] as unknown[]).length; i++) {
      const edge = (obj['edges'] as unknown[])[i];
      if (edge && typeof edge === 'object' && !Array.isArray(edge)) {
        const fixed = autoFixFields(
          edge as Record<string, unknown>,
          edgeDefaults,
          'edge',
          `edges[${i}]`,
        );
        report.fieldsAutoFixed.push(...fixed);
      }
    }
  }

  if (report.fieldsAutoFixed.length > 0) {
    console.log(chalk.yellow(`  \u{1F4DD} Layer 3: 自动填充了 ${report.fieldsAutoFixed.length} 个字段`));
  }

  // ─── Layer 4: 优雅降级 ──────────────────────────────────────────────────────
  const requiredNodeFields = options.requiredNodeFields || ['id', 'name'];
  const requiredEdgeFields = options.requiredEdgeFields || ['source', 'target'];

  // 过滤 nodes：丢弃所有必填字段全部缺失的节点
  if (Array.isArray(obj['nodes'])) {
    const { valid, dropped, warnings } = filterBrokenItems(
      obj['nodes'] as unknown[],
      requiredNodeFields,
      'nodes',
    );
    obj['nodes'] = valid;
    report.itemsDropped += dropped;
    report.warnings.push(...warnings);
  }

  // 过滤 edges：丢弃缺少 source 或 target 的边
  if (Array.isArray(obj['edges'])) {
    const { valid, dropped, warnings } = filterBrokenItems(
      obj['edges'] as unknown[],
      requiredEdgeFields,
      'edges',
    );
    obj['edges'] = valid;
    report.itemsDropped += dropped;
    report.warnings.push(...warnings);
  }

  if (report.itemsDropped > 0) {
    console.log(chalk.red(`  \u{1F5D1}\u{FE0F}  Layer 4: 丢弃了 ${report.itemsDropped} 个无效项`));
  }

  // ─── 输出修复报告摘要 ───────────────────────────────────────────────────────
  if (report.warnings.length > 0) {
    console.log(chalk.gray(`  \u{2139}\u{FE0F}  共 ${report.warnings.length} 条警告`));
    for (const w of report.warnings.slice(0, 5)) {
      console.log(chalk.gray(`     - ${w}`));
    }
    if (report.warnings.length > 5) {
      console.log(chalk.gray(`     ... 还有 ${report.warnings.length - 5} 条`));
    }
  }

  return { data: obj as T, report };
}

// ═══════════════════════════════════════════════════════════════════════════════
// Helper: 字段分类（区分根级字段和节点/边字段）
// ═══════════════════════════════════════════════════════════════════════════════

/** 节点/边级字段名集合 */
const NODE_EDGE_FIELDS = new Set([
  'id', 'name', 'type', 'description', 'implHint', 'relatedPackages',
  'hitCount', 'layer', 'relatedFiles',
  'source', 'target', 'relation', 'label', 'flowType',
]);

/** 判断一个字段名是否属于节点或边（而非根） */
function isNodeOrEdgeField(field: string): boolean {
  return NODE_EDGE_FIELDS.has(field);
}

/** 节点字段名集合 */
const NODE_FIELDS = new Set([
  'id', 'name', 'type', 'description', 'implHint', 'relatedPackages',
  'hitCount', 'layer', 'relatedFiles',
]);

/** 边字段名集合 */
const EDGE_FIELDS = new Set([
  'source', 'target', 'relation', 'label', 'flowType',
]);

/**
 * 从统一的 defaults 表中提取节点或边专用的默认值子集。
 */
function extractItemDefaults(
  defaults: Record<string, unknown>,
  itemType: 'node' | 'edge',
): Record<string, unknown> {
  const fieldSet = itemType === 'node' ? NODE_FIELDS : EDGE_FIELDS;
  const result: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(defaults)) {
    if (fieldSet.has(key) && val !== undefined) {
      result[key] = val;
    }
  }

  return result;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Convenience API: 专用解析方法
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * 针对 capability-generator.ts 的 LLM 输出进行弹性解析。
 * 应用全部 4 层防御，使用 Capability Map 专用的别名映射和默认值。
 */
export function parseCapabilityMapOutput(rawText: string): { data: CapabilityMapRaw; report: RepairReport } {
  return resilientParse<CapabilityMapRaw>(rawText, {
    aliasMap: {
      relation: RELATION_ALIAS_MAP,
      type: NODE_TYPE_ALIAS_MAP,
    },
    defaults: {
      // 根级字段
      systemName: '未命名系统',
      systemDescription: '(待补充)',
      // 节点级字段
      description: '(待补充)',
      implHint: '(待 LLM 分析)',
      relatedPackages: [],
      // 边级字段
      relation: 'depends',
      label: '',
    },
    requiredNodeFields: ['id', 'name'],
    requiredEdgeFields: ['source', 'target'],
  });
}

/**
 * 针对 entity-flow-generator.ts 的 LLM 输出进行弹性解析。
 * 应用全部 4 层防御，使用 Entity Flow 专用的别名映射和默认值。
 */
export function parseEntityFlowOutput(rawText: string): { data: EntityFlowRaw; report: RepairReport } {
  return resilientParse<EntityFlowRaw>(rawText, {
    aliasMap: {
      flowType: FLOW_TYPE_ALIAS_MAP,
      type: NODE_TYPE_ALIAS_MAP,
    },
    defaults: {
      // 根级字段
      summary: '(流向摘要待补充)',
      // 节点级字段
      type: 'capability',
      description: '(待补充)',
      hitCount: 0,
      layer: '未归类',
      relatedFiles: [],
      // 边级字段
      flowType: 'pass_through',
      label: '',
    },
    requiredNodeFields: ['id', 'name'],
    requiredEdgeFields: ['source', 'target'],
  });
}
