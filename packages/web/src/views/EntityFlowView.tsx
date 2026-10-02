import { useState, useCallback } from 'react';
import { traceEntity, deleteCache } from '../api/client.js';
import { EntityFlowGraph } from './EntityFlowGraph.js';
import type { EntityFlowGraph as FlowGraphData, CapabilityMap } from '../types.js';

interface Props {
  projectPath: string;
  capabilityMap: CapabilityMap | null;
  onBack: () => void;
  onNavigateToModule?: (moduleId: string) => void;
  onFlowDataChange?: (data: FlowGraphData | null) => void;
}

type TraceStatus = 'idle' | 'searching' | 'analyzing' | 'done' | 'error';

/**
 * 实体追踪视图：搜索框 + 流向图 + 命中详情
 */
export function EntityFlowView({ projectPath, capabilityMap, onBack, onNavigateToModule, onFlowDataChange }: Props) {
  const [entity, setEntity] = useState('');
  const [keywords, setKeywords] = useState('');
  const [status, setStatus] = useState<TraceStatus>('idle');
  const [flowGraph, setFlowGraph] = useState<FlowGraphData | null>(null);
  const [error, setError] = useState('');
  const [cacheKey, setCacheKey] = useState<string | null>(null);
  const [isCached, setIsCached] = useState(false);

  const handleTrace = useCallback(async () => {
    if (!entity.trim()) return;
    setStatus('searching');
    setFlowGraph(null);
    setError('');

    try {
      setStatus('analyzing');
      const extraKeywords = keywords.trim()
        ? keywords.split(/[,，\s]+/).filter(Boolean)
        : undefined;
      const result = await traceEntity(entity.trim(), {
        projectPath,
        keywords: extraKeywords,
      }) as FlowGraphData & { _cached?: boolean; _cacheKey?: string };
      setCacheKey(result._cacheKey || null);
      setIsCached(!!result._cached);
      setFlowGraph(result);
      onFlowDataChange?.(result);
      setStatus('done');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus('error');
    }
  }, [entity, keywords, projectPath]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') handleTrace();
  };

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      background: '#0d1117',
    }}>
      {/* 搜索头 */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '12px 20px',
        background: '#161b22',
        borderBottom: '1px solid #30363d',
        flexShrink: 0,
      }}>
        <button
          onClick={onBack}
          style={{
            background: 'none',
            border: '1px solid #30363d',
            borderRadius: 6,
            color: '#8b949e',
            padding: '5px 10px',
            cursor: 'pointer',
            fontSize: 13,
          }}
        >
          ← 功能地图
        </button>

        <div style={{ color: '#30363d', fontSize: 20 }}>|</div>
        <span style={{ fontSize: 13, color: '#4a9eff', fontWeight: 600 }}>🔎 实体追踪</span>

        <input
          value={entity}
          onChange={e => setEntity(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="输入实体名（如 ssoid、userId、token）"
          style={{
            width: 240,
            padding: '7px 12px',
            background: '#0d1117',
            border: '1px solid #30363d',
            borderRadius: 8,
            color: '#e6edf3',
            fontSize: 13,
            outline: 'none',
          }}
        />

        <input
          value={keywords}
          onChange={e => setKeywords(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="额外关键词（可选，逗号分隔）"
          style={{
            width: 200,
            padding: '7px 12px',
            background: '#0d1117',
            border: '1px solid #30363d',
            borderRadius: 8,
            color: '#e6edf3',
            fontSize: 13,
            outline: 'none',
          }}
        />

        <button
          onClick={handleTrace}
          disabled={status === 'searching' || status === 'analyzing' || !entity.trim()}
          style={{
            padding: '7px 18px',
            background: (status === 'searching' || status === 'analyzing') ? '#1c3a5f' : '#1a6ed4',
            border: 'none',
            borderRadius: 8,
            color: '#fff',
            fontSize: 13,
            fontWeight: 600,
            cursor: (status === 'searching' || status === 'analyzing') ? 'wait' : 'pointer',
            opacity: !entity.trim() ? 0.5 : 1,
          }}
        >
          {status === 'searching' ? '搜索中…' : status === 'analyzing' ? '分析流向…' : '追踪'}
        </button>

        {/* 缓存状态 & 删除按钮 */}
        {isCached && cacheKey && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{
              fontSize: 11,
              padding: '3px 8px',
              background: '#0d1117',
              border: '1px solid #f59e0b44',
              borderRadius: 12,
              color: '#f59e0b',
            }}>
              ✓ 缓存
            </span>
            <button
              onClick={async () => {
                await deleteCache(cacheKey);
                setCacheKey(null);
                setIsCached(false);
                // 重新追踪
                handleTrace();
              }}
              style={{
                fontSize: 11,
                padding: '3px 8px',
                background: 'transparent',
                border: '1px solid #f8514944',
                borderRadius: 12,
                color: '#f85149',
                cursor: 'pointer',
              }}
              title="删除缓存并重新分析"
            >
              × 刷新
            </button>
          </div>
        )}
      </div>

      {/* 主内容 */}
      <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
        {/* 空态 */}
        {status === 'idle' && (
          <div style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            gap: 16,
            color: '#484f58',
          }}>
            <div style={{ fontSize: 48 }}>🔎</div>
            <div style={{ fontSize: 16, fontWeight: 600 }}>追踪业务实体的流向</div>
            <div style={{ fontSize: 13, maxWidth: 400, textAlign: 'center', lineHeight: 1.6 }}>
              输入一个业务实体（如 ssoid、cookie、userId），系统会用 tree-sitter 定位它在代码中的所有出现位置，然后由 LLM 分析其在各模块间的流动路径。
            </div>
            <div style={{ fontSize: 12, color: '#30363d', marginTop: 8 }}>
              支持中英文混合搜索 · 自动匹配变量名、字符串、注释
            </div>
          </div>
        )}

        {/* Loading */}
        {(status === 'searching' || status === 'analyzing') && (
          <div style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            gap: 12,
            color: '#8b949e',
          }}>
            <div style={{ fontSize: 32, animation: 'spin 1.5s linear infinite' }}>⚙</div>
            <div style={{ fontSize: 15 }}>
              {status === 'searching' ? `正在扫描代码中 "${entity}" 的出现位置…` : '正在用 LLM 分析实体流向…'}
            </div>
            <div style={{ fontSize: 12, color: '#484f58' }}>
              {status === 'searching' ? 'tree-sitter 解析 + 模式匹配' : '提取流动路径 + 生成有向图'}
            </div>
          </div>
        )}

        {/* 错误 */}
        {status === 'error' && (
          <div style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            gap: 12,
            color: '#f85149',
          }}>
            <div style={{ fontSize: 40 }}>✕</div>
            <div style={{ fontSize: 15 }}>追踪失败</div>
            <div style={{
              fontSize: 13,
              color: '#8b949e',
              maxWidth: 480,
              textAlign: 'center',
              padding: '10px 16px',
              background: '#161b22',
              borderRadius: 8,
              border: '1px solid #30363d',
            }}>
              {error}
            </div>
          </div>
        )}

        {/* 流向图结果 */}
        {status === 'done' && flowGraph && (
          <EntityFlowGraph
            data={flowGraph}
            capabilityMap={capabilityMap}
            onNavigateToModule={onNavigateToModule}
          />
        )}
      </div>
    </div>
  );
}
