import { useEffect, useRef } from 'react';
import { Graph } from '@antv/g6';
import type { IElementEvent } from '@antv/g6';
import type { CapabilityMap, CapabilityNode, CapabilityEdge, CapabilityCommunityMapping } from '../types.js';

// ─── 配色方案（暗色主题）────────────────────────────────────────────────────
const COLORS = {
  node: {
    fill: '#1c2a3a',
    stroke: '#4a9eff',
    labelFill: '#e6edf3',
    descFill: '#8b949e',
  },
  edge: {
    triggers: '#4a9eff',
    depends: '#f97316',
    sequence: '#4a9eff',
    parallel: '#a855f7',
    uses: '#22c55e',
  },
  selected: {
    fill: '#1e3a5f',
    stroke: '#60b4ff',
  },
  // Combo colors for community clusters
  combo: [
    { fill: '#1a2a3a22', stroke: '#4a9eff55', labelFill: '#4a9eff99' },
    { fill: '#2a1a2a22', stroke: '#a855f755', labelFill: '#a855f799' },
    { fill: '#1a2a1a22', stroke: '#22c55e55', labelFill: '#22c55e99' },
    { fill: '#2a2a1a22', stroke: '#f9731655', labelFill: '#f9731699' },
    { fill: '#1a1a2a22', stroke: '#6366f155', labelFill: '#6366f199' },
    { fill: '#2a1a1a22', stroke: '#ef444455', labelFill: '#ef444499' },
  ],
};

// ─── 将 CapabilityMap + Communities 转为 G6 数据 ─────────────────────────────
function toG6Data(capMap: CapabilityMap, communities?: CapabilityCommunityMapping | null) {
  const nodes = capMap.nodes.map((n: CapabilityNode) => {
    const base: Record<string, unknown> = {
      id: n.id,
      style: {
        labelText: n.name,
        labelFill: COLORS.node.labelFill,
        labelFontSize: 13,
        labelFontWeight: 600,
        labelPlacement: 'center',
        fill: COLORS.node.fill,
        stroke: COLORS.node.stroke,
        lineWidth: 2,
        radius: 12,
        size: [200, 60] as [number, number],
      },
      data: { ...n },
    };
    if (communities?.nodeToCluster[n.id] !== undefined) {
      base.combo = `cluster_${communities.nodeToCluster[n.id]}`;
    }
    return base;
  });

  const edges = capMap.edges.map((e, i) => ({
    id: `edge_${i}`,
    source: e.source,
    target: e.target,
    style: {
      stroke: COLORS.edge[e.relation as keyof typeof COLORS.edge] || COLORS.edge.triggers,
      lineWidth: 1.5,
      endArrow: true,
      labelText: e.label.length > 8 ? e.label.slice(0, 8) + '…' : e.label,
      labelFill: '#8b949e',
      labelFontSize: 10,
      labelBackground: true,
      labelBackgroundFill: '#0d1117',
      labelBackgroundOpacity: 0.85,
      labelBackgroundRadius: 3,
      labelPadding: [2, 4],
      labelAutoRotate: false,
    },
    data: { ...e } as Record<string, unknown>,
  }));

  // Build combos from community clusters
  // Show combo if: cluster has multiple capability nodes OR has significant class membership (memberCount > 3)
  const combos: Array<{ id: string; style: Record<string, unknown>; data: Record<string, unknown> }> = [];
  if (communities && communities.clusters.length > 0) {
    for (const cluster of communities.clusters) {
      // Skip trivial clusters (single-class isolated nodes)
      if (cluster.capabilityNodeIds.length <= 1 && cluster.memberCount <= 3) continue;

      const colorIdx = cluster.id % COLORS.combo.length;
      const comboColor = COLORS.combo[colorIdx];
      combos.push({
        id: `cluster_${cluster.id}`,
        style: {
          fill: comboColor.fill,
          stroke: comboColor.stroke,
          lineWidth: 1.5,
          radius: 16,
          labelText: `${cluster.name} (${cluster.memberCount} classes)`,
          labelFill: comboColor.labelFill,
          labelFontSize: 11,
          labelFontWeight: 500,
          labelPlacement: 'top' as const,
          labelOffsetY: -4,
          padding: [30, 20, 20, 20],
          lineDash: [4, 4],
        },
        data: {
          clusterName: cluster.name,
          layer: cluster.layer,
          cohesion: cluster.cohesion,
          memberCount: cluster.memberCount,
        },
      });
    }
  }

  // Remove combo assignment for nodes whose combo wasn't created (single-node clusters)
  const comboIds = new Set(combos.map(c => c.id));
  for (const node of nodes) {
    if (node.combo && !comboIds.has(node.combo as string)) {
      delete node.combo;
    }
  }

  return { nodes, edges, combos };
}

// ─── 组件 ────────────────────────────────────────────────────────────────────

interface Props {
  capabilityMap: CapabilityMap;
  communities?: CapabilityCommunityMapping | null;
  onNodeClick?: (node: CapabilityNode) => void;
  onNodeDblClick?: (node: CapabilityNode) => void;
  onEdgeClick?: (edge: CapabilityEdge, sourceNode?: CapabilityNode, targetNode?: CapabilityNode) => void;
}

export function CapabilityGraph({ capabilityMap, communities, onNodeClick, onNodeDblClick, onEdgeClick }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<Graph | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;

    const g6Data = toG6Data(capabilityMap, communities);
    const hasCombos = g6Data.combos.length > 0;

    const graph = new Graph({
      container: containerRef.current,
      width: containerRef.current.clientWidth,
      height: containerRef.current.clientHeight,
      autoFit: 'view',
      padding: [60, 60, 60, 60],
      background: '#0d1117',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      data: g6Data as any,
      node: {
        type: 'rect',
        style: {
          size: [200, 60],
          radius: 12,
          fill: COLORS.node.fill,
          stroke: COLORS.node.stroke,
          lineWidth: 2,
          labelFontSize: 13,
          labelFontWeight: 600,
          labelFill: COLORS.node.labelFill,
          labelPlacement: 'center',
          labelWordWrap: true,
          labelMaxWidth: 180,
        },
        state: {
          active: {
            stroke: COLORS.selected.stroke,
            fill: COLORS.selected.fill,
            lineWidth: 3,
          },
        },
      },
      edge: {
        type: 'cubic-vertical',
        style: {
          lineWidth: 1.5,
          endArrow: true,
          labelFontSize: 10,
          labelFill: '#8b949e',
          labelBackground: true,
          labelBackgroundFill: '#0d1117',
          labelBackgroundOpacity: 0.85,
          labelAutoRotate: false,
        },
        state: {
          active: {
            lineWidth: 3,
            stroke: '#60b4ff',
            endArrow: true,
            shadowColor: 'rgba(74, 158, 255, 0.4)',
            shadowBlur: 8,
          },
        },
      },
      ...(hasCombos ? {
        combo: {
          type: 'rect',
          style: {
            radius: 16,
            lineDash: [4, 4],
            labelFontSize: 11,
            labelFontWeight: 500,
            labelPlacement: 'top',
          },
        },
      } : {}),
      layout: {
        type: 'dagre',
        rankdir: 'TB',
        nodesep: 80,
        ranksep: 140,
        ...(hasCombos ? { sortByCombo: true } : {}),
      },
      behaviors: [
        'drag-canvas',
        'zoom-canvas',
        'drag-element',
        ...(hasCombos ? ['collapse-expand'] : []),
      ],
      plugins: [
        {
          type: 'tooltip',
          getContent: (_e: Event, items: { id: string }[]) => {
            const itemId = items[0]?.id;
            if (!itemId) return '';

            // 检查是否是边（edge_开头）
            if (itemId.startsWith('edge_')) {
              const edgeIndex = parseInt(itemId.replace('edge_', ''), 10);
              const edge = capabilityMap.edges[edgeIndex];
              if (!edge) return '';
              const sourceNode = capabilityMap.nodes.find(n => n.id === edge.source);
              const targetNode = capabilityMap.nodes.find(n => n.id === edge.target);
              const relationLabels: Record<string, { label: string; color: string }> = {
                triggers: { label: '触发', color: '#4a9eff' },
                depends: { label: '依赖', color: '#f97316' },
                sequence: { label: '顺序', color: '#4a9eff' },
                parallel: { label: '并行', color: '#a855f7' },
                uses: { label: '调用', color: '#22c55e' },
              };
              const rel = relationLabels[edge.relation] || { label: edge.relation, color: '#8b949e' };
              return `
                <div style="max-width:320px;padding:12px 14px;background:#161b22;border:1px solid #30363d;border-radius:8px;color:#e6edf3;font-size:12px;line-height:1.6;box-shadow:0 8px 24px rgba(0,0,0,0.4)">
                  <div style="font-weight:700;font-size:13px;margin-bottom:6px;display:flex;align-items:center;gap:6px">
                    <span style="display:inline-block;width:10px;height:3px;background:${rel.color};border-radius:2px"></span>
                    <span style="color:${rel.color}">${rel.label}</span>
                    <span style="color:#484f58;font-weight:400">关系</span>
                  </div>
                  <div style="color:#e6edf3;margin-bottom:8px;font-size:13px">${edge.label}</div>
                  <div style="display:flex;align-items:center;gap:8px;padding-top:8px;border-top:1px solid #30363d">
                    <span style="color:#4a9eff;font-weight:500">${sourceNode?.name || edge.source}</span>
                    <span style="color:#484f58">→</span>
                    <span style="color:#22c55e;font-weight:500">${targetNode?.name || edge.target}</span>
                  </div>
                </div>
              `;
            }

            // 检查是否是社区 combo
            const cluster = communities?.clusters.find(c => `cluster_${c.id}` === itemId);
            if (cluster) {
              return `
                <div style="max-width:280px;padding:10px 12px;background:#161b22;border:1px solid #30363d;border-radius:8px;color:#e6edf3;font-size:12px;line-height:1.5;box-shadow:0 8px 24px rgba(0,0,0,0.4)">
                  <div style="font-weight:700;font-size:13px;margin-bottom:4px;color:#a855f7">社区: ${cluster.name}</div>
                  <div style="color:#8b949e">层级: ${cluster.layer} · 内聚度: ${(cluster.cohesion * 100).toFixed(0)}%</div>
                  <div style="color:#8b949e">${cluster.memberCount} 个类 · ${cluster.capabilityNodeIds.length} 个功能模块</div>
                </div>
              `;
            }

            // 节点 tooltip
            const node = capabilityMap.nodes.find(n => n.id === itemId);
            if (!node) return '';
            return `
              <div style="max-width:320px;padding:12px 14px;background:#161b22;border:1px solid #30363d;border-radius:8px;color:#e6edf3;font-size:13px;line-height:1.6;box-shadow:0 8px 24px rgba(0,0,0,0.4)">
                <div style="font-weight:700;font-size:14px;margin-bottom:6px;color:#4a9eff">${node.name}</div>
                <div style="color:#8b949e;margin-bottom:10px">${node.description}</div>
                <div style="border-top:1px solid #30363d;padding-top:8px;color:#7c8fa6;font-size:12px">
                  <span style="color:#f97316">实现思路：</span>${node.implHint}
                </div>
                <div style="margin-top:6px;color:#7c8fa6;font-size:11px">
                  📦 ${node.relatedPackages.length} 个相关包
                </div>
              </div>
            `;
          },
        },
        {
          type: 'minimap',
          size: [150, 100],
        },
      ],
    });

    // 点击节点回调
    graph.on('node:click', (e: IElementEvent) => {
      const nodeId = (e.target as unknown as { id?: string })?.id
        ?? e.target.getAttribute?.('id');
      const node = capabilityMap.nodes.find(n => n.id === nodeId);
      if (node && onNodeClick) onNodeClick(node);
    });

    // 双击节点：钻取到下一层
    graph.on('node:dblclick', (e: IElementEvent) => {
      const nodeId = (e.target as unknown as { id?: string })?.id
        ?? e.target.getAttribute?.('id');
      const node = capabilityMap.nodes.find(n => n.id === nodeId);
      if (node && onNodeDblClick) onNodeDblClick(node);
    });

    // 点击边回调
    graph.on('edge:click', (e: IElementEvent) => {
      const edgeId = (e.target as unknown as { id?: string })?.id
        ?? e.target.getAttribute?.('id');
      if (!edgeId) return;
      const edgeIndex = parseInt(edgeId.replace('edge_', ''), 10);
      const edge = capabilityMap.edges[edgeIndex];
      if (edge && onEdgeClick) {
        const sourceNode = capabilityMap.nodes.find(n => n.id === edge.source);
        const targetNode = capabilityMap.nodes.find(n => n.id === edge.target);
        onEdgeClick(edge, sourceNode, targetNode);
      }
    });

    // 边悬浮时高亮 + 指针变化
    graph.on('edge:mouseenter', (e: IElementEvent) => {
      const edgeId = (e.target as unknown as { id?: string })?.id
        ?? e.target.getAttribute?.('id');
      if (edgeId) {
        graph.setElementState(edgeId, 'active');
      }
      if (containerRef.current) {
        containerRef.current.style.cursor = 'pointer';
      }
    });

    graph.on('edge:mouseleave', (e: IElementEvent) => {
      const edgeId = (e.target as unknown as { id?: string })?.id
        ?? e.target.getAttribute?.('id');
      if (edgeId) {
        graph.setElementState(edgeId, []);
      }
      if (containerRef.current) {
        containerRef.current.style.cursor = 'default';
      }
    });

    // 节点悬浮时指针变化
    graph.on('node:mouseenter', () => {
      if (containerRef.current) {
        containerRef.current.style.cursor = 'pointer';
      }
    });

    graph.on('node:mouseleave', () => {
      if (containerRef.current) {
        containerRef.current.style.cursor = 'default';
      }
    });

    graph.render();
    graphRef.current = graph;

    // 自适应窗口大小
    const ro = new ResizeObserver(() => {
      if (containerRef.current && graphRef.current) {
        graph.setSize(containerRef.current.clientWidth, containerRef.current.clientHeight);
        graph.fitView();
      }
    });
    ro.observe(containerRef.current);

    return () => {
      ro.disconnect();
      graph.destroy();
      graphRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capabilityMap, communities]);

  return (
    <div
      ref={containerRef}
      style={{ width: '100%', height: '100%' }}
    />
  );
}
