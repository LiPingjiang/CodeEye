import { useState, useRef, useEffect, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { vscDarkPlus } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { sendChatMessage } from '../api/client.js';
import type { ChatMessage } from '../api/client.js';
import type { CapabilityMap, CapabilityNode, CapabilityEdge, EntityFlowGraph } from '../types.js';

// ─── Sprite Sheet 配置 ───────────────────────────────────────────────────────
const SPRITE_COLS = 5;
const SPRITE_ROWS = 5;
const TOTAL_FRAMES = 25;
const DISPLAY_SIZE = 72;

const FRAME_DURATION = 250;
const TRANSITION_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)';

// ─── CodeEye 上下文：完整页面状态感知 ────────────────────────────────────────

export interface CodeEyePageContext {
  // 当前视图模式
  viewMode: 'capability-map' | 'entity-trace';
  // 项目路径
  projectPath: string;
  // 当前层的能力地图（钻取后可能是子图）
  currentMap: CapabilityMap | null;
  // 顶层完整能力地图
  fullMap: CapabilityMap | null;
  // 层级面包屑（表示钻取深度）
  breadcrumbs: Array<{ label: string }>;
  // 当前选中的节点
  selectedNode: CapabilityNode | null;
  // 当前选中的边
  selectedEdge: { edge: CapabilityEdge; sourceNode?: CapabilityNode; targetNode?: CapabilityNode } | null;
  // 实体追踪数据
  entityFlow: EntityFlowGraph | null;
  // 分析状态
  status: 'idle' | 'loading' | 'success' | 'error';
}

// ─── CodeEye 可以发出的指令 ──────────────────────────────────────────────────

export type CodeEyeCommand =
  | { type: 'switch-view'; viewMode: 'capability-map' | 'entity-trace' }
  | { type: 'select-node'; nodeId: string }
  | { type: 'deselect' }
  | { type: 'drill-down'; nodeId: string }
  | { type: 'navigate-breadcrumb'; index: number }
  | { type: 'regenerate' }  // 重新生成当前层
  | { type: 'regenerate-force' }  // 强制重新分析整个项目
  | { type: 'trace-entity'; entity: string; keywords?: string[] }
  | { type: 'apply-map-update'; data: CapabilityMap };

// ─── Props ────────────────────────────────────────────────────────────────────

export interface CodeEyeProps {
  pageContext: CodeEyePageContext;
  onCommand: (cmd: CodeEyeCommand) => void;
}

// ─── Markdown 渲染组件 ─────────────────────────────────────────────────────────

function MarkdownContent({ content }: { content: string }) {
  return (
    <ReactMarkdown
      components={{
        code({ className, children, ...props }) {
          const match = /language-(\w+)/.exec(className || '');
          const codeStr = String(children).replace(/\n$/, '');
          if (!match) {
            return (
              <code
                style={{
                  background: '#1c2128',
                  padding: '2px 5px',
                  borderRadius: 4,
                  fontSize: 11,
                  color: '#79c0ff',
                  fontFamily: 'Menlo, Monaco, monospace',
                }}
                {...props}
              >
                {children}
              </code>
            );
          }
          return (
            <SyntaxHighlighter
              style={vscDarkPlus}
              language={match[1]}
              PreTag="div"
              customStyle={{
                margin: '6px 0',
                borderRadius: 6,
                fontSize: 11,
                padding: '8px 10px',
                maxHeight: 200,
                overflow: 'auto',
              }}
            >
              {codeStr}
            </SyntaxHighlighter>
          );
        },
        p({ children }) {
          return <p style={{ margin: '4px 0', lineHeight: 1.6 }}>{children}</p>;
        },
        ul({ children }) {
          return <ul style={{ margin: '4px 0', paddingLeft: 18 }}>{children}</ul>;
        },
        ol({ children }) {
          return <ol style={{ margin: '4px 0', paddingLeft: 18 }}>{children}</ol>;
        },
        li({ children }) {
          return <li style={{ margin: '2px 0', lineHeight: 1.5 }}>{children}</li>;
        },
        h1({ children }) {
          return <h1 style={{ fontSize: 15, fontWeight: 700, margin: '8px 0 4px', color: '#e6edf3' }}>{children}</h1>;
        },
        h2({ children }) {
          return <h2 style={{ fontSize: 14, fontWeight: 600, margin: '6px 0 3px', color: '#e6edf3' }}>{children}</h2>;
        },
        h3({ children }) {
          return <h3 style={{ fontSize: 13, fontWeight: 600, margin: '4px 0 2px', color: '#e6edf3' }}>{children}</h3>;
        },
        blockquote({ children }) {
          return (
            <blockquote style={{
              borderLeft: '3px solid #4a9eff',
              margin: '6px 0',
              paddingLeft: 10,
              color: '#8b949e',
              fontStyle: 'italic',
            }}>
              {children}
            </blockquote>
          );
        },
        strong({ children }) {
          return <strong style={{ color: '#e6edf3', fontWeight: 600 }}>{children}</strong>;
        },
      }}
    >
      {content}
    </ReactMarkdown>
  );
}

// ─── 构建后端 system prompt 需要的页面摘要 ──────────────────────────────────────

function buildPageSummary(ctx: CodeEyePageContext): string {
  const parts: string[] = [];
  parts.push(`当前视图: ${ctx.viewMode === 'capability-map' ? '功能地图' : '实体追踪'}`);
  parts.push(`项目路径: ${ctx.projectPath || '(未设置)'}`);
  parts.push(`分析状态: ${ctx.status}`);

  if (ctx.viewMode === 'capability-map' && ctx.currentMap) {
    parts.push(`当前层: "${ctx.currentMap.systemName}" (${ctx.currentMap.nodes.length} 节点, ${ctx.currentMap.edges.length} 边)`);
    if (ctx.breadcrumbs.length > 1) {
      parts.push(`层级路径: ${ctx.breadcrumbs.map(b => b.label).join(' › ')}`);
    }
    if (ctx.selectedNode) {
      parts.push(`选中节点: "${ctx.selectedNode.name}" — ${ctx.selectedNode.description}`);
      parts.push(`  关联包: ${ctx.selectedNode.relatedPackages.join(', ')}`);
    }
    if (ctx.selectedEdge) {
      const e = ctx.selectedEdge;
      parts.push(`选中边: ${e.sourceNode?.name || e.edge.source} —[${e.edge.relation}: ${e.edge.label}]→ ${e.targetNode?.name || e.edge.target}`);
    }
    // 简要节点列表
    parts.push(`\n所有节点:`);
    for (const n of ctx.currentMap.nodes) {
      parts.push(`  • ${n.id}: ${n.name} — ${n.description}`);
    }
  }

  if (ctx.viewMode === 'entity-trace' && ctx.entityFlow) {
    parts.push(`追踪实体: "${ctx.entityFlow.entityName}"`);
    parts.push(`命中数: ${ctx.entityFlow.totalHits}`);
    parts.push(`流向节点: ${ctx.entityFlow.nodes.length}, 流向边: ${ctx.entityFlow.edges.length}`);
    if (ctx.entityFlow.summary) {
      parts.push(`摘要: ${ctx.entityFlow.summary}`);
    }
  }

  return parts.join('\n');
}

// ─── 从 LLM 回复中解析指令 ─────────────────────────────────────────────────────

function parseCommands(text: string): { cleanText: string; commands: CodeEyeCommand[] } {
  const commandRegex = /```json:command\s*\n([\s\S]*?)\n```/g;
  const commands: CodeEyeCommand[] = [];
  let cleanText = text;

  let match: RegExpExecArray | null;
  while ((match = commandRegex.exec(text)) !== null) {
    try {
      const cmd = JSON.parse(match[1]) as CodeEyeCommand;
      commands.push(cmd);
    } catch { /* skip invalid */ }
  }

  cleanText = text.replace(commandRegex, '').trim();
  return { cleanText, commands };
}

// ─── Component ────────────────────────────────────────────────────────────────

export function CodeEye({ pageContext, onCommand }: CodeEyeProps) {
  // ── 对话面板状态 ──
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // ── 停止功能 ──
  const abortControllerRef = useRef<AbortController | null>(null);

  // ── Sprite 帧动画状态 ──
  const [currentFrame, setCurrentFrame] = useState(0);
  const [animationSpeed, setAnimationSpeed] = useState(FRAME_DURATION);
  const animRef = useRef<number | null>(null);
  const lastFrameTime = useRef(0);

  // ── 拖拽状态 ──
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const dragOffset = useRef({ x: 0, y: 0 });
  const eyeRef = useRef<HTMLDivElement>(null);
  const hasMoved = useRef(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // ── requestAnimationFrame 动画 ──
  useEffect(() => {
    const animate = (timestamp: number) => {
      if (timestamp - lastFrameTime.current >= animationSpeed) {
        setCurrentFrame(prev => (prev + 1) % TOTAL_FRAMES);
        lastFrameTime.current = timestamp;
      }
      animRef.current = requestAnimationFrame(animate);
    };
    animRef.current = requestAnimationFrame(animate);
    return () => { if (animRef.current) cancelAnimationFrame(animRef.current); };
  }, [animationSpeed]);

  useEffect(() => {
    setAnimationSpeed(loading ? 150 : FRAME_DURATION);
  }, [loading]);

  const getBackgroundPosition = useCallback((frame: number) => {
    const col = frame % SPRITE_COLS;
    const row = Math.floor(frame / SPRITE_COLS);
    const x = col * (100 / (SPRITE_COLS - 1));
    const y = row * (100 / (SPRITE_ROWS - 1));
    return `${x}% ${y}%`;
  }, []);

  // ── Auto-scroll ──
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, loading]);

  // ── Auto-resize textarea ──
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 120) + 'px';
    }
  }, [input]);

  // ── 拖拽逻辑 ──
  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    setIsDragging(true);
    hasMoved.current = false;
    dragOffset.current = { x: e.clientX - position.x, y: e.clientY - position.y };
  };

  useEffect(() => {
    if (!isDragging) return;
    const handleMouseMove = (e: MouseEvent) => {
      hasMoved.current = true;
      setPosition({ x: e.clientX - dragOffset.current.x, y: e.clientY - dragOffset.current.y });
    };
    const handleMouseUp = () => { setIsDragging(false); };
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDragging]);

  const handleClick = () => {
    if (hasMoved.current) return;
    setIsOpen(prev => !prev);
  };

  // ── 对话逻辑 ──
  const contextLabel = pageContext.viewMode === 'capability-map' ? '功能地图' : '实体追踪';
  const depthLabel = pageContext.breadcrumbs.length > 1
    ? `L${pageContext.breadcrumbs.length - 1}`
    : '顶层';

  const quickActions = [
    { label: '解释当前页面', prompt: '请解释当前页面展示的内容，包括各个模块的职责和它们之间的关系' },
    { label: '优化建议', prompt: '请分析当前可视化图表中模块划分是否合理，有哪些优化建议' },
    { label: '🔄 重新生成', prompt: '__CMD:regenerate__' },
  ];

  // ── 停止 ──
  const handleStop = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setLoading(false);
  }, []);

  // ── 发送消息 ──
  const handleSend = useCallback(async (text?: string) => {
    const messageText = text || input.trim();
    if (!messageText || loading) return;

    // 内建指令快捷方式
    if (messageText === '__CMD:regenerate__') {
      onCommand({ type: 'regenerate-force' });
      const sysMsg: ChatMessage = { role: 'assistant', content: '已触发图表重新生成（force），请稍候…' };
      setMessages(prev => [...prev, sysMsg]);
      return;
    }

    const userMessage: ChatMessage = { role: 'user', content: messageText };
    setMessages(prev => [...prev, userMessage]);
    setInput('');
    setError('');
    setLoading(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      // 构建带完整页面上下文的请求
      const pageSummary = buildPageSummary(pageContext);
      const result = await sendChatMessage(
        messageText,
        {
          type: pageContext.viewMode === 'capability-map' ? 'capability-map' : 'entity-flow',
          capabilityMap: pageContext.currentMap,
          entityFlow: pageContext.entityFlow,
          selectedNodeId: pageContext.selectedNode?.id,
          // 扩展字段：后端 system prompt 会利用
          pageSummary,
          projectPath: pageContext.projectPath,
          breadcrumbDepth: pageContext.breadcrumbs.length,
        } as any,
        [...messages, userMessage],
        controller.signal,
      );

      // 解析 LLM 回复中的指令
      const { cleanText, commands } = parseCommands(result.reply);

      const assistantMessage: ChatMessage = {
        role: 'assistant',
        content: cleanText,
        updates: result.updates,
      };
      setMessages(prev => [...prev, assistantMessage]);

      // 执行 LLM 返回的指令
      for (const cmd of commands) {
        onCommand(cmd);
      }

      // 传统 updates 兼容（直接应用到图表）
      if (result.updates?.type === 'update-capability-map' && result.updates.data) {
        onCommand({ type: 'apply-map-update', data: result.updates.data });
      }
    } catch (e) {
      if ((e as Error).name === 'AbortError') {
        const abortMsg: ChatMessage = { role: 'assistant', content: '⏹ 已停止生成' };
        setMessages(prev => [...prev, abortMsg]);
      } else {
        setError(e instanceof Error ? e.message : '发送失败，请重试');
      }
    } finally {
      setLoading(false);
      abortControllerRef.current = null;
    }
  }, [input, loading, pageContext, messages, onCommand]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  // ─── 渲染 ─────────────────────────────────────────────────────────────────────

  return (
    <>
      {/* ── 吉祥物 ── */}
      <div
        ref={eyeRef}
        onMouseDown={handleMouseDown}
        onClick={handleClick}
        className="codeeye-mascot"
        style={{
          position: 'fixed',
          right: 24 - position.x,
          bottom: 220 - position.y,
          width: DISPLAY_SIZE,
          height: DISPLAY_SIZE,
          borderRadius: 8,
          cursor: isDragging ? 'grabbing' : 'grab',
          zIndex: 1100,
          transition: isDragging ? 'none' : `filter 0.3s ${TRANSITION_EASE}, transform 0.3s ${TRANSITION_EASE}`,
          transform: isOpen ? 'scale(1.1)' : 'scale(1)',
          userSelect: 'none',
          backgroundImage: 'url(/codeeye/sprite-sheet.png)',
          backgroundSize: `${SPRITE_COLS * 100}% ${SPRITE_ROWS * 100}%`,
          backgroundPosition: getBackgroundPosition(currentFrame),
          boxShadow: isOpen
            ? '0 0 20px 4px rgba(74, 158, 255, 0.6), 0 0 40px 8px rgba(74, 158, 255, 0.2)'
            : '0 0 12px 2px rgba(74, 158, 255, 0.4), 0 0 24px 4px rgba(74, 158, 255, 0.1)',
        }}
        title="点击打开 CodeEye 对话"
      />

      {/* ── 对话面板 ── */}
      {isOpen && (
        <div
          className="codeeye-panel"
          style={{
            position: 'fixed',
            right: 24 - position.x,
            bottom: 304 - position.y,
            width: 420,
            maxHeight: 'calc(100vh - 140px)',
            background: '#0d1117',
            border: '1px solid #30363d',
            borderRadius: 16,
            display: 'flex',
            flexDirection: 'column',
            zIndex: 1050,
            boxShadow: '0 8px 32px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(74, 158, 255, 0.1)',
            overflow: 'hidden',
            animation: 'codeEyePanelIn 0.25s ease-out',
          }}
        >
          {/* Header */}
          <div style={{
            padding: '10px 16px',
            background: '#161b22',
            borderBottom: '1px solid #30363d',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexShrink: 0,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{
                width: 22, height: 22, borderRadius: 4,
                backgroundImage: 'url(/codeeye/sprite-sheet.png)',
                backgroundSize: `${SPRITE_COLS * 100}% ${SPRITE_ROWS * 100}%`,
                backgroundPosition: '0% 0%',
              }} />
              <span style={{ fontSize: 14, fontWeight: 600, color: '#e6edf3' }}>CodeEye</span>
              <span style={{
                fontSize: 10, padding: '2px 7px',
                background: '#4a9eff22', border: '1px solid #4a9eff44',
                borderRadius: 10, color: '#4a9eff', fontWeight: 500,
              }}>
                {contextLabel} · {depthLabel}
              </span>
            </div>
            <button
              onClick={() => setIsOpen(false)}
              style={{
                background: 'none', border: 'none', color: '#8b949e',
                fontSize: 16, cursor: 'pointer', padding: '2px 6px', borderRadius: 4, lineHeight: 1,
              }}
            >✕</button>
          </div>

          {/* 页面状态指示器 */}
          <div style={{
            padding: '6px 12px',
            borderBottom: '1px solid #21262d',
            fontSize: 11,
            color: '#484f58',
            display: 'flex',
            gap: 8,
            flexWrap: 'wrap',
            alignItems: 'center',
            flexShrink: 0,
          }}>
            {pageContext.selectedNode && (
              <span style={{ color: '#4a9eff' }}>📌 {pageContext.selectedNode.name}</span>
            )}
            {pageContext.selectedEdge && (
              <span style={{ color: '#a855f7' }}>
                🔗 {pageContext.selectedEdge.sourceNode?.name} → {pageContext.selectedEdge.targetNode?.name}
              </span>
            )}
            {!pageContext.selectedNode && !pageContext.selectedEdge && pageContext.currentMap && (
              <span>📊 {pageContext.currentMap.systemName} ({pageContext.currentMap.nodes.length} 模块)</span>
            )}
            {pageContext.status === 'loading' && (
              <span style={{ color: '#f97316' }}>⏳ 分析中</span>
            )}
          </div>

          {/* Quick Actions */}
          <div style={{
            padding: '8px 12px',
            borderBottom: '1px solid #30363d',
            display: 'flex',
            gap: 6,
            flexWrap: 'wrap',
            flexShrink: 0,
          }}>
            {quickActions.map(action => (
              <button
                key={action.label}
                onClick={() => handleSend(action.prompt)}
                disabled={loading}
                style={{
                  padding: '4px 10px',
                  fontSize: 11,
                  background: action.prompt.startsWith('__CMD:') ? '#f9731622' : '#161b22',
                  border: `1px solid ${action.prompt.startsWith('__CMD:') ? '#f9731644' : '#30363d'}`,
                  borderRadius: 12,
                  color: action.prompt.startsWith('__CMD:') ? '#f97316' : '#8b949e',
                  cursor: loading ? 'not-allowed' : 'pointer',
                  transition: 'all 0.15s',
                  opacity: loading ? 0.5 : 1,
                }}
              >
                {action.label}
              </button>
            ))}
          </div>

          {/* Messages */}
          <div style={{
            flex: 1,
            overflowY: 'auto',
            padding: '12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            minHeight: 200,
            maxHeight: 380,
          }}>
            {messages.length === 0 && !loading && (
              <div style={{ textAlign: 'center', color: '#484f58', fontSize: 12, marginTop: 30 }}>
                <div style={{
                  width: 48, height: 48, margin: '0 auto 10px', borderRadius: 6,
                  backgroundImage: 'url(/codeeye/sprite-sheet.png)',
                  backgroundSize: `${SPRITE_COLS * 100}% ${SPRITE_ROWS * 100}%`,
                  backgroundPosition: '0% 0%', opacity: 0.6,
                }} />
                <div>我了解当前页面的所有信息</div>
                <div style={{ fontSize: 11, marginTop: 4, color: '#30363d' }}>
                  可以帮你分析、调整图表、检索项目任意部分
                </div>
              </div>
            )}

            {messages.map((msg, i) => (
              <div
                key={i}
                style={{
                  display: 'flex', flexDirection: 'column',
                  alignItems: msg.role === 'user' ? 'flex-end' : 'flex-start',
                }}
              >
                <div
                  className={msg.role === 'assistant' ? 'codeeye-md' : ''}
                  style={{
                    maxWidth: '90%',
                    padding: '8px 12px',
                    borderRadius: msg.role === 'user' ? '12px 12px 4px 12px' : '12px 12px 12px 4px',
                    background: msg.role === 'user' ? '#1a6ed4' : '#161b22',
                    border: msg.role === 'user' ? 'none' : '1px solid #30363d',
                    color: '#e6edf3',
                    fontSize: 12,
                    lineHeight: 1.6,
                    wordBreak: 'break-word',
                    overflow: 'hidden',
                  }}
                >
                  {msg.role === 'assistant' ? (
                    <MarkdownContent content={msg.content} />
                  ) : (
                    <span style={{ whiteSpace: 'pre-wrap' }}>{msg.content}</span>
                  )}
                </div>

                {msg.role === 'assistant' && msg.updates && (
                  <button
                    onClick={() => {
                      if (msg.updates?.type === 'update-capability-map' && msg.updates.data) {
                        onCommand({ type: 'apply-map-update', data: msg.updates.data });
                      }
                    }}
                    style={{
                      marginTop: 4, padding: '4px 10px', fontSize: 10, fontWeight: 600,
                      background: '#22c55e22', border: '1px solid #22c55e55', borderRadius: 8,
                      color: '#22c55e', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4,
                    }}
                  >
                    ✦ 应用修改到图表
                  </button>
                )}
              </div>
            ))}

            {loading && (
              <div style={{ display: 'flex', alignItems: 'flex-start' }}>
                <div style={{
                  padding: '8px 12px', borderRadius: '12px 12px 12px 4px',
                  background: '#161b22', border: '1px solid #30363d', color: '#8b949e', fontSize: 12,
                }}>
                  <span className="codeeye-thinking">正在分析…</span>
                </div>
              </div>
            )}

            {error && (
              <div style={{
                padding: '6px 10px', background: '#f8514922', border: '1px solid #f8514944',
                borderRadius: 8, color: '#f85149', fontSize: 11, textAlign: 'center',
              }}>
                {error}
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          {/* Input Area */}
          <div style={{
            padding: '10px 12px',
            borderTop: '1px solid #30363d',
            background: '#161b22',
            flexShrink: 0,
          }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
              <textarea
                ref={textareaRef}
                value={input}
                onChange={e => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="问关于当前页面的问题，或指挥我调整图表…"
                rows={1}
                style={{
                  flex: 1, padding: '7px 10px', background: '#0d1117',
                  border: '1px solid #30363d', borderRadius: 8, color: '#e6edf3',
                  fontSize: 12, lineHeight: 1.5, resize: 'none', outline: 'none',
                  maxHeight: 100, fontFamily: 'inherit',
                }}
              />
              {loading ? (
                <button
                  onClick={handleStop}
                  style={{
                    padding: '7px 12px', background: '#f8514933', border: '1px solid #f8514966',
                    borderRadius: 8, color: '#f85149', fontSize: 12, fontWeight: 600,
                    cursor: 'pointer', transition: 'all 0.15s', flexShrink: 0,
                  }}
                  title="停止生成"
                >
                  ⏹ 停止
                </button>
              ) : (
                <button
                  onClick={() => handleSend()}
                  disabled={!input.trim()}
                  style={{
                    padding: '7px 12px',
                    background: !input.trim() ? '#1c3a5f' : '#1a6ed4',
                    border: 'none', borderRadius: 8, color: '#fff', fontSize: 12,
                    fontWeight: 600, cursor: !input.trim() ? 'not-allowed' : 'pointer',
                    opacity: !input.trim() ? 0.5 : 1, transition: 'all 0.15s', flexShrink: 0,
                  }}
                >
                  发送
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── CSS Animations ── */}
      <style>{`
        .codeeye-mascot:hover {
          box-shadow: 0 0 24px 6px rgba(74, 158, 255, 0.7), 0 0 48px 10px rgba(74, 158, 255, 0.3) !important;
        }
        @keyframes codeEyePanelIn {
          from { opacity: 0; transform: translateY(12px) scale(0.95); }
          to { opacity: 1; transform: translateY(0) scale(1); }
        }
        .codeeye-thinking {
          display: inline-block;
          animation: pulse 1.2s ease-in-out infinite;
        }
        @keyframes pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.4; }
        }
        /* Markdown 样式适配暗色主题 */
        .codeeye-md p:first-child { margin-top: 0; }
        .codeeye-md p:last-child { margin-bottom: 0; }
        .codeeye-md pre { margin: 6px 0; border-radius: 6px; }
        .codeeye-md a { color: #4a9eff; text-decoration: underline; }
        .codeeye-md hr { border: none; border-top: 1px solid #30363d; margin: 8px 0; }
        .codeeye-md table { border-collapse: collapse; width: 100%; margin: 6px 0; font-size: 11px; }
        .codeeye-md th, .codeeye-md td { border: 1px solid #30363d; padding: 4px 8px; text-align: left; }
        .codeeye-md th { background: #161b22; font-weight: 600; }
      `}</style>
    </>
  );
}
