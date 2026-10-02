/**
 * 统一 LLM 调用层 —— 同时支持 Anthropic Messages API 和 OpenAI Chat Completions API
 *
 * 通过 LLM_MODE 环境变量控制：
 *   - "anthropic" (默认): 使用 Anthropic /v1/messages
 *   - "openai":           使用 OpenAI /v1/chat/completions（适配本地 proxy 如 openclaw）
 */
import http from 'node:http';
import https from 'node:https';
import chalk from 'chalk';

// ─── 配置 ─────────────────────────────────────────────────────────────────────

export interface LLMConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  mode: 'anthropic' | 'openai';
}

export function loadLLMConfig(): LLMConfig {
  const mode = (process.env.LLM_MODE || 'anthropic') as 'anthropic' | 'openai';
  return {
    baseURL: process.env.LLM_BASE_URL || process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
    apiKey: process.env.LLM_API_KEY || process.env.ANTHROPIC_API_KEY || '',
    model: process.env.LLM_MODEL || process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5',
    mode,
  };
}

// ─── Raw HTTP fetch（绕过 undici gzip 解压问题）────────────────────────────────

interface RawResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

function rawFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;

    const req = transport.request(parsed, {
      method: init.method || 'POST',
      headers: {
        ...init.headers,
        'Accept-Encoding': 'identity',
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf-8');
        const statusCode = res.statusCode!;
        resolve({
          ok: statusCode >= 200 && statusCode < 300,
          status: statusCode,
          text: async () => bodyText,
          json: async () => JSON.parse(bodyText),
        });
      });
      res.on('error', reject);
    });

    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

// ─── 统一调用入口 ──────────────────────────────────────────────────────────────

export interface LLMMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface LLMCallOptions {
  system?: string;
  messages: LLMMessage[];
  maxTokens?: number;
}

/**
 * 调用 LLM 并返回文本结果。
 * 根据 config.mode 自动切换 Anthropic / OpenAI 格式。
 */
export async function callLLM(config: LLMConfig, options: LLMCallOptions): Promise<string> {
  if (config.mode === 'openai') {
    return callOpenAI(config, options);
  }
  return callAnthropic(config, options);
}

// ─── Anthropic Messages API ─────────────────────────────────────────────────

async function callAnthropic(config: LLMConfig, options: LLMCallOptions): Promise<string> {
  const url = `${config.baseURL.replace(/\/$/, '')}/v1/messages`;

  // Anthropic 不支持 system role in messages，需要提到顶层
  const messages = options.messages
    .filter(m => m.role !== 'system')
    .map(m => ({ role: m.role as 'user' | 'assistant', content: m.content }));

  const body: Record<string, unknown> = {
    model: config.model,
    max_tokens: options.maxTokens || 4096,
    messages,
  };

  if (options.system) {
    body.system = options.system;
  }

  const response = await rawFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Anthropic API returned ${response.status}: ${errText}`);
  }

  const json = await response.json() as { content: Array<{ type: string; text?: string }> };
  const text = json.content
    .filter((block: { type: string; text?: string }) => block.type === 'text' && block.text)
    .map((block: { type: string; text?: string }) => block.text)
    .join('');

  if (!text) throw new Error('Anthropic LLM returned empty content');
  return text;
}

// ─── OpenAI Chat Completions API ────────────────────────────────────────────

async function callOpenAI(config: LLMConfig, options: LLMCallOptions): Promise<string> {
  const url = `${config.baseURL.replace(/\/$/, '')}/v1/chat/completions`;

  // OpenAI 格式：system 放在 messages 数组头部
  const messages: Array<{ role: string; content: string }> = [];
  if (options.system) {
    messages.push({ role: 'system', content: options.system });
  }
  for (const msg of options.messages) {
    messages.push({ role: msg.role, content: msg.content });
  }

  const body = JSON.stringify({
    model: config.model,
    max_tokens: options.maxTokens || 4096,
    messages,
  });

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }

  const response = await rawFetch(url, {
    method: 'POST',
    headers,
    body,
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`OpenAI API returned ${response.status}: ${errText}`);
  }

  const json = await response.json() as {
    choices: Array<{ message: { content: string } }>;
  };

  const text = json.choices?.[0]?.message?.content || '';
  if (!text) throw new Error('OpenAI LLM returned empty content');
  return text;
}

// ─── 兼容 Anthropic SDK 的 FetchLikeResponse（供 createClient 使用）──────────

export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: {
    entries(): IterableIterator<[string, string]>;
    get(name: string): string | null;
  };
  text(): Promise<string>;
  json(): Promise<unknown>;
  body: null;
}

/**
 * 原生 HTTP fetch，供 Anthropic SDK 的 custom fetch 使用。
 * 仅在 mode=anthropic 时需要。
 */
export function rawFetchForSDK(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }): Promise<FetchLikeResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;

    const req = transport.request(parsed, {
      method: init.method || 'POST',
      headers: {
        ...init.headers,
        'Accept-Encoding': 'identity',
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf-8');
        const statusCode = res.statusCode!;

        const rawHeaders = res.headers;
        const headerMap = new Map<string, string>();
        for (const [key, val] of Object.entries(rawHeaders)) {
          if (val) headerMap.set(key.toLowerCase(), Array.isArray(val) ? val.join(', ') : val);
        }

        resolve({
          ok: statusCode >= 200 && statusCode < 300,
          status: statusCode,
          url,
          headers: {
            entries: () => headerMap.entries(),
            get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
          },
          text: async () => bodyText,
          json: async () => JSON.parse(bodyText),
          body: null,
        });
      });
      res.on('error', reject);
    });

    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

/**
 * 日志打印当前 LLM 配置
 */
export function logLLMConfig(config: LLMConfig): void {
  console.log(chalk.gray(`  LLM: ${config.mode} mode | ${config.baseURL} | model: ${config.model}`));
}
