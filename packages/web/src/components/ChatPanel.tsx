import { useState, useRef, useEffect, useCallback } from 'react';
import { sendChatMessage } from '../api/client.js';
import type { ChatMessage } from '../api/client.js';
import type { CapabilityMap, EntityFlowGraph } from '../types.js';

// ─── Props ────────────────────────────────────────────────────────────────────

export interface ChatPanelProps {
  context: {
    type: 'capability-map' | 'entity-trace' | 'entity-flow';
    capabilityMap?: CapabilityMap | null;
    entityFlow?: EntityFlowGraph | null;
    selectedNodeId?: string | null;
  };
  onApplyUpdate?: (update: { type: string; data: any }) => void;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function ChatPanel({ context, onApplyUpdate }: ChatPanelProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Auto-scroll to bottom when new messages arrive
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, loading]);

  // Auto-resize textarea
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 120) + 'px';
    }
  }, [input]);

  const contextLabel = context.type === 'capability-map' ? '功能地图' : '实体追踪';

  const quickActions = [
    { label: '解释当前架构', prompt: '请解释当前系统的整体架构设计和模块职责划分' },
    { label: '优化模块划分', prompt: '请分析当前模块划分是否合理，有哪些优化建议' },
    { label: '查找问题', prompt: '请检查当前架构中可能存在的设计问题或风险点' },
  ];

  const handleSend = useCallback(async (text?: string) => {
    const messageText = text || input.trim();
    if (!messageText || loading) return;

    const userMessage: ChatMessage = { role: 'user', content: messageText };
    setMessages(prev => [...prev, userMessage]);
    setInput('');
    setError('');
    setLoading(true);

    try {
      const result = await sendChatMessage(
        messageText,
        {
          type: context.type,
          capabilityMap: context.capabilityMap,
          entityFlow: context.entityFlow,
          selectedNodeId: context.selectedNodeId ?? undefined,
        },
        [...messages, userMessage],
      );

      const assistantMessage: ChatMessage = {
        role: 'assistant',
        content: result.reply,
        updates: result.updates,
      };
      setMessages(prev => [...prev, assistantMessage]);
    } catch (e) {
      setError(e instanceof Error ? e.message : '发送失败，请重试');
    } finally {
      setLoading(false);
    }
  }, [input, loading, context, messages]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleApplyUpdate = (update: { type: string; data: any }) => {
    onApplyUpdate?.(update);
  };

  // ── Closed state: floating pill button ──
  if (!isOpen) {
    return (
      <button
        onClick={() => setIsOpen(true)}
        style={{
          position: 'fixed',
          right: 20,
          top: '50%',
          transform: 'translateY(-50%)',
          padding: '10px 16px',
          background: '#1a6ed4',
          border: 'none',
          borderRadius: 20,
          color: '#fff',
          fontSize: 13,
          fontWeight: 600,
          cursor: 'pointer',
          boxShadow: '0 4px 16px rgba(74, 158, 255, 0.3)',
          zIndex: 1000,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          transition: 'all 0.2s',
        }}
      >
        <span style={{ fontSize: 16 }}>💬</span>
        AI 助手
      </button>
    );
  }

  // ── Open state: full chat panel ──
  return (
    <div style={{
      position: 'fixed',
      right: 0,
      top: 0,
      bottom: 0,
      width: 380,
      background: '#0d1117',
      borderLeft: '1px solid #30363d',
      display: 'flex',
      flexDirection: 'column',
      zIndex: 1000,
      boxShadow: '-4px 0 24px rgba(0, 0, 0, 0.4)',
    }}>
      {/* ── Header ── */}
      <div style={{
        padding: '12px 16px',
        background: '#161b22',
        borderBottom: '1px solid #30363d',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexShrink: 0,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 15, fontWeight: 600, color: '#e6edf3' }}>AI 助手</span>
          <span style={{
            fontSize: 11,
            padding: '2px 8px',
            background: '#4a9eff22',
            border: '1px solid #4a9eff44',
            borderRadius: 10,
            color: '#4a9eff',
            fontWeight: 500,
          }}>
            {contextLabel}
          </span>
        </div>
        <button
          onClick={() => setIsOpen(false)}
          style={{
            background: 'none',
            border: 'none',
            color: '#8b949e',
            fontSize: 18,
            cursor: 'pointer',
            padding: '2px 6px',
            borderRadius: 4,
            lineHeight: 1,
          }}
        >
          ✕
        </button>
      </div>

      {/* ── Quick Actions ── */}
      <div style={{
        padding: '10px 16px',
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
              padding: '5px 10px',
              fontSize: 11,
              background: '#161b22',
              border: '1px solid #30363d',
              borderRadius: 14,
              color: '#8b949e',
              cursor: loading ? 'not-allowed' : 'pointer',
              transition: 'all 0.15s',
              opacity: loading ? 0.5 : 1,
            }}
          >
            {action.label}
          </button>
        ))}
      </div>

      {/* ── Messages ── */}
      <div style={{
        flex: 1,
        overflowY: 'auto',
        padding: '16px',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}>
        {messages.length === 0 && !loading && (
          <div style={{
            textAlign: 'center',
            color: '#484f58',
            fontSize: 13,
            marginTop: 40,
          }}>
            <div style={{ fontSize: 32, marginBottom: 12 }}>💬</div>
            <div>有什么可以帮你的？</div>
            <div style={{ fontSize: 11, marginTop: 6 }}>
              可以询问架构设计、模块关系、代码优化等问题
            </div>
          </div>
        )}

        {messages.map((msg, i) => (
          <div
            key={i}
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: msg.role === 'user' ? 'flex-end' : 'flex-start',
            }}
          >
            <div style={{
              maxWidth: '85%',
              padding: '10px 14px',
              borderRadius: msg.role === 'user' ? '14px 14px 4px 14px' : '14px 14px 14px 4px',
              background: msg.role === 'user' ? '#1a6ed4' : '#161b22',
              border: msg.role === 'user' ? 'none' : '1px solid #30363d',
              color: '#e6edf3',
              fontSize: 13,
              lineHeight: 1.6,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}>
              {msg.content}
            </div>

            {/* Updates button */}
            {msg.role === 'assistant' && msg.updates && (
              <button
                onClick={() => handleApplyUpdate(msg.updates!)}
                style={{
                  marginTop: 6,
                  padding: '6px 12px',
                  fontSize: 11,
                  fontWeight: 600,
                  background: '#22c55e22',
                  border: '1px solid #22c55e55',
                  borderRadius: 8,
                  color: '#22c55e',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  transition: 'all 0.15s',
                }}
              >
                ✦ 应用修改
              </button>
            )}
          </div>
        ))}

        {/* Loading indicator */}
        {loading && (
          <div style={{
            display: 'flex',
            alignItems: 'flex-start',
          }}>
            <div style={{
              padding: '10px 14px',
              borderRadius: '14px 14px 14px 4px',
              background: '#161b22',
              border: '1px solid #30363d',
              color: '#8b949e',
              fontSize: 13,
            }}>
              <span style={{ display: 'inline-block', animation: 'pulse 1.2s ease-in-out infinite' }}>
                正在思考…
              </span>
            </div>
          </div>
        )}

        {/* Error message */}
        {error && (
          <div style={{
            padding: '8px 12px',
            background: '#f8514922',
            border: '1px solid #f8514944',
            borderRadius: 8,
            color: '#f85149',
            fontSize: 12,
            textAlign: 'center',
          }}>
            {error}
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* ── Input Area ── */}
      <div style={{
        padding: '12px 16px',
        borderTop: '1px solid #30363d',
        background: '#161b22',
        flexShrink: 0,
      }}>
        <div style={{
          display: 'flex',
          gap: 8,
          alignItems: 'flex-end',
        }}>
          <textarea
            ref={textareaRef}
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="输入问题… (Shift+Enter 换行)"
            rows={1}
            style={{
              flex: 1,
              padding: '8px 12px',
              background: '#0d1117',
              border: '1px solid #30363d',
              borderRadius: 8,
              color: '#e6edf3',
              fontSize: 13,
              lineHeight: 1.5,
              resize: 'none',
              outline: 'none',
              maxHeight: 120,
              fontFamily: 'inherit',
            }}
          />
          <button
            onClick={() => handleSend()}
            disabled={!input.trim() || loading}
            style={{
              padding: '8px 14px',
              background: !input.trim() || loading ? '#1c3a5f' : '#1a6ed4',
              border: 'none',
              borderRadius: 8,
              color: '#fff',
              fontSize: 13,
              fontWeight: 600,
              cursor: !input.trim() || loading ? 'not-allowed' : 'pointer',
              opacity: !input.trim() ? 0.5 : 1,
              transition: 'all 0.15s',
              flexShrink: 0,
            }}
          >
            发送
          </button>
        </div>
      </div>

      <style>{`
        @keyframes pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.4; }
        }
      `}</style>
    </div>
  );
}
