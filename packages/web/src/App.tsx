import { useState, useEffect, useCallback } from 'react';
import { analyzeProject, drillCapability } from './api/client.js';
import { CapabilityGraph } from './graph/CapabilityGraph.js';
import { NodeDetail } from './components/NodeDetail.js';
import { EntityFlowView } from './views/EntityFlowView.js';
import type { CapabilityMap, CapabilityNode, CapabilityEdge, CapabilityCommunityMapping } from './types.js';

type Status = 'idle' | 'loading' | 'success' | 'error';
type ViewMode = 'capability-map' | 'entity-trace';

// ─── 层级钻取：从一个 node 生成子图 ────────────────────────────────────────
interface BreadcrumbItem {
  label: string;
  capMap: CapabilityMap;
}

function buildSubMap(node: CapabilityNode, fullMap: CapabilityMap): CapabilityMap | null {
  // 找到与该节点有关的所有边
  const relatedEdges = fullMap.edges.filter(
    e => e.source === node.id || e.target === node.id
  );

  if (node.relatedPackages.length === 0) return null;

  // 用 relatedPackages 生成子节点（模拟下钻）
  const subNodes: CapabilityNode[] = node.relatedPackages.map((pkg, i) => ({
    id: `sub_${i}`,
    name: pkg.split('.').slice(-2).join('.'),
    description: `包 ${pkg} 的功能实现`,
    implHint: `详细实现在 ${pkg} 包中`,
    relatedPackages: [pkg],
  }));

  // 根据包的命名层级关系生成子边
  const subEdges: CapabilityEdge[] = [];
  for (let i = 0; i < subNodes.length - 1; i++) {
    // 相邻包之间建立关联
    const srcPkg = node.relatedPackages[i];
    const tgtPkg = node.relatedPackages[i + 1];
    // 如果有父子包关系，用 depends
    if (tgtPkg.startsWith(srcPkg) || srcPkg.startsWith(tgtPkg)) {
      subEdges.push({
        source: subNodes[i].id,
        target: subNodes[i + 1].id,
        relation: 'depends',
        label: '包含',
      });
    }
  }

  // 另外把上游/下游关系标注出来
  for (const edge of relatedEdges) {
    const peerNodeId = edge.source === node.id ? edge.target : edge.source;
    const peerNode = fullMap.nodes.find(n => n.id === peerNodeId);
    if (peerNode) {
      // 给第一个子节点标记外部依赖（简化表示）
      subEdges.push({
        source: subNodes[0].id,
        target: subNodes[subNodes.length - 1].id,
        relation: edge.relation,
        label: `↔ ${peerNode.name}`,
      });
      break; // 只加一条外部关系示意
    }
  }

  return {
    systemName: node.name,
    systemDescription: node.description,
    nodes: subNodes,
    edges: subEdges,
    generatedAt: fullMap.generatedAt,
    meta: fullMap.meta,
  };
}

// ─── 按类型统计边 ────────────────────────────────────────────────────────────
function countEdgesByType(edges: CapabilityEdge[]) {
  const counts: Record<string, number> = {};
  for (const e of edges) {
    counts[e.relation] = (counts[e.relation] || 0) + 1;
  }
  return counts;
}

const EDGE_TYPE_LABELS: Record<string, { label: string; color: string }> = {
  triggers: { label: '触发', color: '#4a9eff' },
  depends: { label: '依赖', color: '#f97316' },
  sequence: { label: '顺序', color: '#4a9eff' },
  parallel: { label: '并行', color: '#a855f7' },
  uses: { label: '调用', color: '#22c55e' },
};

export default function App() {
  const [projectPath, setProjectPath] = useState('');
  const [capMap, setCapMap] = useState<CapabilityMap | null>(null);
  const [communities, setCommunities] = useState<CapabilityCommunityMapping | null>(null);
  const [selectedNode, setSelectedNode] = useState<CapabilityNode | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [errorMsg, setErrorMsg] = useState('');
  const [viewMode, setViewMode] = useState<ViewMode>('capability-map');

  // 层级导航
  const [breadcrumbs, setBreadcrumbs] = useState<BreadcrumbItem[]>([]);
  const [currentMap, setCurrentMap] = useState<CapabilityMap | null>(null);

  // 从 URL query 参数里自动读取 path（方便 CLI 直接打开）
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const p = params.get('path');
    if (p) setProjectPath(p);
  }, []);

  const handleAnalyze = useCallback(async () => {
    if (!projectPath.trim()) return;
    setStatus('loading');
    setCapMap(null);
    setCommunities(null);
    setCurrentMap(null);
    setSelectedNode(null);
    setErrorMsg('');
    setBreadcrumbs([]);
    try {
      const result = await analyzeProject(projectPath.trim());
      setCapMap(result.capabilityMap);
      setCommunities(result.capabilityCommunities || null);
      setCurrentMap(result.capabilityMap);
      setBreadcrumbs([{ label: result.capabilityMap.systemName || '系统概览', capMap: result.capabilityMap }]);
      setStatus('success');
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
      setStatus('error');
    }
  }, [projectPath]);

  // 钻取：双击节点进入下一层（调用 LLM API 生成 L1 子层）
  const [drillLoading, setDrillLoading] = useState(false);
  const handleDrillDown = useCallback(async (node: CapabilityNode) => {
    if (!currentMap || !capMap) return;
    setDrillLoading(true);
    try {
      const subMap = await drillCapability(node.id);
      if (!subMap || subMap.nodes.length === 0) {
        // Fallback to local buildSubMap
        const localSub = buildSubMap(node, capMap);
        if (!localSub || localSub.nodes.length === 0) {
          setDrillLoading(false);
          return;
        }
        setBreadcrumbs(prev => [...prev, { label: node.name, capMap: localSub }]);
        setCurrentMap(localSub);
      } else {
        setBreadcrumbs(prev => [...prev, { label: node.name, capMap: subMap }]);
        setCurrentMap(subMap);
      }
      setSelectedNode(null);
    } catch {
      // On error, fallback to local buildSubMap
      const localSub = buildSubMap(node, capMap);
      if (localSub && localSub.nodes.length > 0) {
        setBreadcrumbs(prev => [...prev, { label: node.name, capMap: localSub }]);
        setCurrentMap(localSub);
        setSelectedNode(null);
      }
    } finally {
      setDrillLoading(false);
    }
  }, [currentMap, capMap]);

  // 面包屑跳转
  const handleBreadcrumbClick = useCallback((index: number) => {
    setBreadcrumbs(prev => {
      const next = prev.slice(0, index + 1);
      setCurrentMap(next[next.length - 1].capMap);
      setSelectedNode(null);
      return next;
    });
  }, []);

  // 按 Enter 触发
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') handleAnalyze();
  };

  const displayMap = currentMap;
  const edgeCounts = displayMap ? countEdgesByType(displayMap.edges) : {};

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      height: '100vh',
      background: '#0d1117',
      color: '#e6edf3',
      fontFamily: 'system-ui, -apple-system, sans-serif',
    }}>
      {/* ── 顶栏 ── */}
      <header style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '12px 20px',
        background: '#161b22',
        borderBottom: '1px solid #30363d',
        flexShrink: 0,
      }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: '#4a9eff', letterSpacing: '-0.3px' }}>
          ⬡ CodeVisualizer
        </div>
        <div style={{ color: '#30363d', fontSize: 20 }}>|</div>

        {/* 视图切换标签 */}
        <div style={{ display: 'flex', gap: 4, background: '#0d1117', borderRadius: 8, padding: 3 }}>
          <button
            onClick={() => setViewMode('capability-map')}
            style={{
              padding: '5px 12px',
              fontSize: 12,
              fontWeight: 500,
              border: 'none',
              borderRadius: 6,
              cursor: 'pointer',
              background: viewMode === 'capability-map' ? '#1a6ed4' : 'transparent',
              color: viewMode === 'capability-map' ? '#fff' : '#8b949e',
              transition: 'all 0.2s',
            }}
          >
            ⬡ 功能地图
          </button>
          <button
            onClick={() => setViewMode('entity-trace')}
            style={{
              padding: '5px 12px',
              fontSize: 12,
              fontWeight: 500,
              border: 'none',
              borderRadius: 6,
              cursor: 'pointer',
              background: viewMode === 'entity-trace' ? '#1a6ed4' : 'transparent',
              color: viewMode === 'entity-trace' ? '#fff' : '#8b949e',
              transition: 'all 0.2s',
            }}
          >
            🔎 实体追踪
          </button>
        </div>

        <div style={{ flex: 1 }} />

        {/* 路径输入 */}
        <input
          value={projectPath}
          onChange={e => setProjectPath(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="/path/to/your/java/project"
          style={{
            width: 360,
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
          onClick={handleAnalyze}
          disabled={status === 'loading' || !projectPath.trim()}
          style={{
            padding: '7px 18px',
            background: status === 'loading' ? '#1c3a5f' : '#1a6ed4',
            border: 'none',
            borderRadius: 8,
            color: '#fff',
            fontSize: 13,
            fontWeight: 600,
            cursor: status === 'loading' ? 'wait' : 'pointer',
            opacity: !projectPath.trim() ? 0.5 : 1,
            transition: 'background 0.2s',
          }}
        >
          {status === 'loading' ? '解析中…' : '分析'}
        </button>
      </header>

      {/* ── 主内容区 ── */}
      <main style={{ flex: 1, position: 'relative', overflow: 'hidden' }}>

        {/* 实体追踪视图 */}
        {viewMode === 'entity-trace' && (
          <EntityFlowView
            projectPath={projectPath}
            capabilityMap={capMap}
            onBack={() => setViewMode('capability-map')}
            onNavigateToModule={(moduleId) => {
              // 跳转到功能地图并选中对应模块
              setViewMode('capability-map');
              if (capMap) {
                const targetNode = capMap.nodes.find(n => n.id === moduleId);
                if (targetNode) setSelectedNode(targetNode);
              }
            }}
          />
        )}

        {/* 功能地图视图 */}
        {viewMode === 'capability-map' && status === 'idle' && (
          <div style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            gap: 16,
            color: '#484f58',
          }}>
            <div style={{ fontSize: 64 }}>⬡</div>
            <div style={{ fontSize: 18, fontWeight: 600 }}>输入 Java 项目路径，开始探索</div>
            <div style={{ fontSize: 13 }}>支持 Maven/Gradle 多模块项目 · 由 tree-sitter 解析 · LLM 生成功能地图</div>
          </div>
        )}

        {/* Loading */}
        {viewMode === 'capability-map' && status === 'loading' && (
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
            <div style={{ fontSize: 15 }}>正在扫描代码结构并生成功能地图…</div>
            <div style={{ fontSize: 12, color: '#484f58' }}>大型项目可能需要 10~30 秒</div>
          </div>
        )}

        {/* 错误 */}
        {viewMode === 'capability-map' && status === 'error' && (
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
            <div style={{ fontSize: 15 }}>分析失败</div>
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
              {errorMsg}
            </div>
            <button
              onClick={() => setStatus('idle')}
              style={{
                marginTop: 8,
                padding: '6px 16px',
                background: 'transparent',
                border: '1px solid #30363d',
                borderRadius: 8,
                color: '#8b949e',
                cursor: 'pointer',
                fontSize: 13,
              }}
            >
              重试
            </button>
          </div>
        )}

        {/* 图 */}
        {viewMode === 'capability-map' && status === 'success' && displayMap && (
          <>
            {/* 面包屑 + 统计 */}
            <div style={{
              position: 'absolute',
              top: 12,
              left: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              zIndex: 10,
            }}>
              {/* 面包屑导航 */}
              {breadcrumbs.length > 1 && (
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '6px 12px',
                  background: '#161b22cc',
                  border: '1px solid #30363d',
                  borderRadius: 8,
                  backdropFilter: 'blur(8px)',
                }}>
                  {breadcrumbs.map((crumb, i) => (
                    <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      {i > 0 && <span style={{ color: '#484f58', fontSize: 12 }}>›</span>}
                      <button
                        onClick={() => handleBreadcrumbClick(i)}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: i === breadcrumbs.length - 1 ? '#e6edf3' : '#4a9eff',
                          fontSize: 12,
                          fontWeight: i === breadcrumbs.length - 1 ? 600 : 400,
                          cursor: i === breadcrumbs.length - 1 ? 'default' : 'pointer',
                          padding: '2px 4px',
                          borderRadius: 4,
                          textDecoration: i < breadcrumbs.length - 1 ? 'underline' : 'none',
                        }}
                      >
                        {crumb.label}
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {/* 统计标签 */}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Pill color="#4a9eff">{displayMap.nodes.length} 功能模块</Pill>
                {Object.entries(edgeCounts).map(([type, count]) => {
                  const info = EDGE_TYPE_LABELS[type] || { label: type, color: '#8b949e' };
                  return (
                    <Pill key={type} color={info.color}>
                      {count} {info.label}
                    </Pill>
                  );
                })}
                {displayMap.edges.length > 0 && (
                  <Pill color="#8b949e">{displayMap.edges.length} 条连接</Pill>
                )}
              </div>

              {/* 操作提示 */}
              <div style={{
                fontSize: 11,
                color: '#484f58',
                paddingLeft: 4,
              }}>
                双击节点进入下一层 · 单击查看详情 · 滚轮缩放 · 拖拽移动
              </div>
            </div>

            {/* Drill loading overlay */}
            {drillLoading && (
              <div style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'rgba(13, 17, 23, 0.7)',
                zIndex: 20,
                backdropFilter: 'blur(2px)',
              }}>
                <div style={{ color: '#4a9eff', fontSize: 15, fontWeight: 500 }}>
                  ⚙ 正在生成子层分解…
                </div>
              </div>
            )}

            {/* G6 画布 */}
            <CapabilityGraph
              capabilityMap={displayMap}
              communities={communities}
              onNodeClick={(node) => setSelectedNode(node)}
              onNodeDblClick={handleDrillDown}
            />

            {/* 节点详情面板 */}
            <NodeDetail
              node={selectedNode}
              onClose={() => setSelectedNode(null)}
              onDrillDown={handleDrillDown}
            />

            {/* 图例 */}
            <Legend />
          </>
        )}
      </main>

      <style>{`
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        * { box-sizing: border-box; }
        body { margin: 0; }
        input:focus { border-color: #4a9eff !important; }
      `}</style>
    </div>
  );
}

// ── 小工具组件 ──────────────────────────────────────────────────────────────

function Pill({ color, children }: { color: string; children: React.ReactNode }) {
  return (
    <span style={{
      fontSize: 12,
      padding: '4px 10px',
      background: '#161b22cc',
      border: `1px solid ${color}44`,
      borderRadius: 20,
      color: color,
      backdropFilter: 'blur(8px)',
      fontWeight: 500,
    }}>
      {children}
    </span>
  );
}

function Legend() {
  const items = [
    { color: '#4a9eff', label: '触发 / 顺序' },
    { color: '#f97316', label: '依赖' },
    { color: '#a855f7', label: '并行' },
    { color: '#22c55e', label: '调用' },
  ];

  return (
    <div style={{
      position: 'absolute',
      bottom: 16,
      left: 16,
      display: 'flex',
      gap: 14,
      padding: '8px 14px',
      background: '#161b22cc',
      border: '1px solid #30363d',
      borderRadius: 8,
      backdropFilter: 'blur(8px)',
      zIndex: 10,
    }}>
      {items.map(({ color, label }) => (
        <div key={label} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div style={{ width: 24, height: 2, background: color, borderRadius: 1 }} />
          <span style={{ fontSize: 11, color: '#8b949e' }}>{label}</span>
        </div>
      ))}
    </div>
  );
}
