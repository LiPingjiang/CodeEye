import { useRef, useEffect, useState } from 'react';
import { Graph } from '@antv/g6';
import type { EntityFlowGraph as FlowData, EntityHit, CapabilityMap } from '../types.js';

interface Props {
  data: FlowData;
  capabilityMap?: CapabilityMap | null;
  onNavigateToModule?: (moduleId: string) => void;
}

const FLOW_COLORS: Record<string, string> = {
  pass_through: '#4a9eff',
  transform: '#a855f7',
  consume: '#f97316',
  produce: '#22c55e',
  store: '#f59e0b',
};

const FLOW_LABELS: Record<string, string> = {
  pass_through: '透传',
  transform: '转换',
  consume: '消费',
  produce: '生产',
  store: '存储',
};

/**
 * 实体流向可视化：泳道式布局
 * - 每个节点代表实体经过的一个步骤
 * - 边代表实体的流动方向和方式
 * - 右侧面板显示命中详情
 */
export function EntityFlowGraph({ data, capabilityMap, onNavigateToModule }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<Graph | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  useEffect(() => {
    if (!containerRef.current || data.nodes.length === 0) return;

    const container = containerRef.current;
    let destroyed = false;
    let graph: Graph | null = null;
    let ro: ResizeObserver | null = null;
    let rafId: number | null = null;

    // 清理之前残留的图和 DOM
    if (graphRef.current) {
      graphRef.current.destroy();
      graphRef.current = null;
    }
    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }

    // 延迟到下一帧，确保 container 完成 layout 有实际尺寸
    rafId = requestAnimationFrame(() => {
      if (destroyed) return;

      const w = container.clientWidth || 800;
      const h = container.clientHeight || 600;

      const nodes = data.nodes.map((node, index) => ({
        id: node.id,
        data: { ...node, index },
      }));

      const edges = data.edges.map((edge, i) => ({
        id: `edge_${i}`,
        source: edge.source,
        target: edge.target,
        data: { label: edge.label, flowType: edge.flowType },
      }));

      graph = new Graph({
        container,
        width: w,
        height: h,
        autoFit: 'view',
        padding: [60, 60, 60, 60],
        data: { nodes, edges },
        node: {
          type: 'rect',
          style: {
            size: (d: any) => {
              const name = d.data?.name || '';
              const width = Math.max(160, name.length * 16 + 40);
              return [width, 64];
            },
            radius: 12,
            fill: '#161b22',
            stroke: (d: any) => {
              const layer = d.data?.layer || '';
              const colors = ['#4a9eff', '#22c55e', '#a855f7', '#f97316', '#f59e0b', '#ec4899'];
              const layerIndex = data.nodes.findIndex(n => n.layer === layer);
              return colors[layerIndex % colors.length] || '#4a9eff';
            },
            lineWidth: 2,
            labelText: (d: any) => d.data?.name || '',
            labelFill: '#e6edf3',
            labelFontSize: 13,
            labelFontWeight: 600,
            labelPlacement: 'center',
            badgeFontSize: 11,
            badgeFill: '#8b949e',
          },
        },
        edge: {
          type: 'cubic-vertical',
          style: {
            stroke: (d: any) => FLOW_COLORS[d.data?.flowType] || '#4a9eff',
            lineWidth: 2,
            endArrow: true,
            endArrowSize: 8,
            labelText: (d: any) => d.data?.label || '',
            labelFill: '#8b949e',
            labelFontSize: 11,
            labelBackground: true,
            labelBackgroundFill: '#0d1117',
            labelBackgroundRadius: 4,
            labelAutoRotate: false,
          },
        },
        layout: {
          type: 'dagre',
          rankdir: 'TB',
          nodesep: 60,
          ranksep: 100,
        },
        behaviors: ['zoom-canvas', 'drag-canvas', 'drag-element'],
      });

      // G6 v5: node:click → e.target 是 Node Element，e.target.id 为 data id
      graph.on('node:click', (e: any) => {
        if (destroyed) return;
        const nodeId = e.target?.id;
        if (nodeId) {
          setSelectedNodeId(nodeId);
        }
      });

      graph.render();
      graphRef.current = graph;

      // 响应容器尺寸变化
      ro = new ResizeObserver(() => {
        if (destroyed || !graphRef.current) return;
        graphRef.current.setSize(container.clientWidth, container.clientHeight);
        graphRef.current.fitView();
      });
      ro.observe(container);
    });

    return () => {
      destroyed = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
      if (graphRef.current) {
        graphRef.current.destroy();
        graphRef.current = null;
      }
    };
  }, [data]);

  // 优先使用 nodeHitsMap 精确匹配，fallback 到 hitsByCapability
  const selectedNode = selectedNodeId ? data.nodes.find(n => n.id === selectedNodeId) : null;
  const selectedHits = selectedNodeId
    ? (data.nodeHitsMap?.[selectedNodeId] || (selectedNode?.layer ? data.hitsByCapability[selectedNode.layer] : null) || [])
    : null;

  return (
    <div style={{ display: 'flex', height: '100%' }}>
      {/* 左侧：流向图 */}
      <div style={{ flex: 1, position: 'relative' }}>
        {/* 摘要信息 */}
        <div style={{
          position: 'absolute',
          top: 12,
          left: 12,
          zIndex: 10,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          pointerEvents: 'none',
        }}>
          {/* 实体名 + 统计 */}
          <div style={{
            display: 'flex',
            gap: 8,
            alignItems: 'center',
          }}>
            <span style={{
              fontSize: 12,
              padding: '4px 10px',
              background: '#161b22cc',
              border: '1px solid #4a9eff44',
              borderRadius: 20,
              color: '#4a9eff',
              backdropFilter: 'blur(8px)',
              fontWeight: 600,
            }}>
              🔎 {data.entityName}
            </span>
            <span style={{
              fontSize: 12,
              padding: '4px 10px',
              background: '#161b22cc',
              border: '1px solid #22c55e44',
              borderRadius: 20,
              color: '#22c55e',
              backdropFilter: 'blur(8px)',
            }}>
              {data.totalHits} 命中
            </span>
            <span style={{
              fontSize: 12,
              padding: '4px 10px',
              background: '#161b22cc',
              border: '1px solid #a855f744',
              borderRadius: 20,
              color: '#a855f7',
              backdropFilter: 'blur(8px)',
            }}>
              {data.nodes.length} 步骤 · {data.edges.length} 流向
            </span>
          </div>

          {/* 摘要文字 */}
          {data.summary && (
            <div style={{
              fontSize: 12,
              padding: '8px 12px',
              background: '#161b22cc',
              border: '1px solid #30363d',
              borderRadius: 8,
              color: '#8b949e',
              maxWidth: 400,
              backdropFilter: 'blur(8px)',
              lineHeight: 1.5,
            }}>
              {data.summary}
            </div>
          )}
        </div>

        {/* 流向类型图例 */}
        <div style={{
          position: 'absolute',
          bottom: 12,
          left: 12,
          display: 'flex',
          gap: 12,
          padding: '8px 14px',
          background: '#161b22cc',
          border: '1px solid #30363d',
          borderRadius: 8,
          backdropFilter: 'blur(8px)',
          zIndex: 10,
          pointerEvents: 'none',
        }}>
          {Object.entries(FLOW_COLORS).map(([type, color]) => (
            <div key={type} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              <div style={{ width: 20, height: 2, background: color, borderRadius: 1 }} />
              <span style={{ fontSize: 11, color: '#8b949e' }}>{FLOW_LABELS[type]}</span>
            </div>
          ))}
        </div>

        {/* 空态 */}
        {data.nodes.length === 0 && (
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            color: '#484f58',
            fontSize: 15,
          }}>
            未找到该实体的流动路径
          </div>
        )}

        {/* G6 画布 */}
        <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
      </div>

      {/* 右侧：命中详情面板 */}
      {selectedHits && (
        <div style={{
          width: 360,
          borderLeft: '1px solid #30363d',
          background: '#161b22',
          overflow: 'auto',
          flexShrink: 0,
        }}>
          <div style={{
            padding: '12px 16px',
            borderBottom: '1px solid #30363d',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: '#e6edf3' }}>
              {selectedNode?.name || selectedNodeId} ({selectedHits.length}处)
            </span>
            <button
              onClick={() => setSelectedNodeId(null)}
              style={{
                background: 'none',
                border: 'none',
                color: '#8b949e',
                cursor: 'pointer',
                fontSize: 16,
              }}
            >
              ×
            </button>
          </div>
          {/* 跳转到功能地图模块 */}
          {selectedNode && capabilityMap && onNavigateToModule && (() => {
            // 用 layer 模糊匹配功能地图中的模块
            const matchedModule = capabilityMap.nodes.find(n =>
              n.relatedPackages.some(pkg => selectedNode.layer.includes(pkg) || pkg.includes(selectedNode.layer))
              || n.name === selectedNode.layer
              || selectedNode.layer.includes(n.name)
            );
            if (!matchedModule) return null;
            return (
              <div style={{
                padding: '8px 16px',
                borderBottom: '1px solid #21262d',
              }}>
                <button
                  onClick={() => onNavigateToModule(matchedModule.id)}
                  style={{
                    width: '100%',
                    padding: '6px 12px',
                    background: '#0d1117',
                    border: '1px solid #4a9eff44',
                    borderRadius: 6,
                    color: '#4a9eff',
                    fontSize: 12,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <span>⬡</span>
                  <span>在功能地图中查看: {matchedModule.name}</span>
                </button>
              </div>
            );
          })()}
          <div style={{ padding: '8px 0' }}>
            {selectedHits.map((hit, i) => (
              <HitItem key={i} hit={hit} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── 单个命中项 ─────────────────────────────────────────────────────────────

function HitItem({ hit }: { hit: EntityHit }) {
  const [expanded, setExpanded] = useState(false);

  const contextLabel: Record<string, string> = {
    field: '字段',
    parameter: '参数',
    local_variable: '局部变量',
    method_call: '方法调用',
    string_literal: '字符串',
    comment: '注释',
    annotation_value: '注解',
    return_value: '返回值',
  };

  // vscode:// URL 打开编辑器（本地开发时可用）
  const openInEditor = () => {
    window.open(`vscode://file/${hit.filePath}:${hit.line}`, '_blank');
  };

  return (
    <div
      style={{
        padding: '8px 16px',
        borderBottom: '1px solid #21262d',
        cursor: 'pointer',
      }}
      onClick={() => setExpanded(!expanded)}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{
          fontSize: 10,
          padding: '2px 6px',
          background: '#0d1117',
          border: '1px solid #30363d',
          borderRadius: 4,
          color: '#8b949e',
        }}>
          {contextLabel[hit.contextType] || hit.contextType}
        </span>
        <span style={{ fontSize: 12, color: '#e6edf3', fontWeight: 500 }}>
          {hit.className}.{hit.methodName || '(field)'}
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
        <span style={{ fontSize: 11, color: '#484f58' }}>
          {hit.filePath}:{hit.line}
        </span>
        <button
          onClick={(e) => { e.stopPropagation(); openInEditor(); }}
          style={{
            fontSize: 10,
            padding: '2px 8px',
            background: '#21262d',
            border: '1px solid #30363d',
            borderRadius: 4,
            color: '#58a6ff',
            cursor: 'pointer',
          }}
          title="在 VS Code 中打开"
        >
          ↗ 打开
        </button>
      </div>
      {expanded && (
        <pre style={{
          marginTop: 8,
          padding: 8,
          background: '#0d1117',
          borderRadius: 6,
          fontSize: 11,
          color: '#8b949e',
          overflow: 'auto',
          whiteSpace: 'pre-wrap',
          border: '1px solid #21262d',
        }}>
          {hit.codeSnippet}
        </pre>
      )}
    </div>
  );
}
