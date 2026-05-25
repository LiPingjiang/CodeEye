import { useState, useEffect } from 'react';
import type { CapabilityNode } from '../types.js';
import { fetchCapabilityFiles, fetchSourceSnippet } from '../api/client.js';
import type { SourceFileInfo, SourceSnippetResult } from '../api/client.js';

interface Props {
  node: CapabilityNode | null;
  onClose: () => void;
  onDrillDown?: (node: CapabilityNode) => void;
}

// 根据注解推断角色标签
function getAnnotationBadge(annotations: string[]): { label: string; color: string } | null {
  if (annotations.some(a => a.includes('Controller'))) return { label: 'Controller', color: '#3b82f6' };
  if (annotations.some(a => a.includes('Service'))) return { label: 'Service', color: '#f59e0b' };
  if (annotations.some(a => a.includes('Repository') || a.includes('Mapper'))) return { label: 'Repository', color: '#10b981' };
  if (annotations.some(a => a.includes('Configuration') || a.includes('Component'))) return { label: 'Config', color: '#8b5cf6' };
  return null;
}

// 截取文件名
function shortPath(filePath: string): string {
  const parts = filePath.split('/');
  // 显示最后 3 段: .../service/impl/UserServiceImpl.java
  return parts.length > 3 ? '.../' + parts.slice(-3).join('/') : filePath;
}

export function NodeDetail({ node, onClose, onDrillDown }: Props) {
  const [sourceFiles, setSourceFiles] = useState<SourceFileInfo[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [expandedFile, setExpandedFile] = useState<string | null>(null);
  const [snippet, setSnippet] = useState<SourceSnippetResult | null>(null);
  const [snippetLoading, setSnippetLoading] = useState(false);
  const [showFiles, setShowFiles] = useState(false);

  // 当节点变化时重置状态
  useEffect(() => {
    setSourceFiles([]);
    setFilesError(null);
    setExpandedFile(null);
    setSnippet(null);
    setShowFiles(false);
  }, [node?.id]);

  // 加载源文件列表
  const loadSourceFiles = async () => {
    if (!node) return;
    setFilesLoading(true);
    setFilesError(null);
    setShowFiles(true);
    try {
      const result = await fetchCapabilityFiles(node.id);
      setSourceFiles(result.files);
    } catch (err) {
      setFilesError((err as Error).message);
    } finally {
      setFilesLoading(false);
    }
  };

  // 加载代码片段
  const loadSnippet = async (filePath: string) => {
    if (expandedFile === filePath) {
      setExpandedFile(null);
      setSnippet(null);
      return;
    }
    setExpandedFile(filePath);
    setSnippetLoading(true);
    try {
      const result = await fetchSourceSnippet(filePath, 1, 40);
      setSnippet(result);
    } catch {
      setSnippet(null);
    } finally {
      setSnippetLoading(false);
    }
  };

  if (!node) return null;

  return (
    <div style={{
      position: 'absolute',
      top: 20,
      right: 20,
      width: showFiles ? 420 : 320,
      maxHeight: 'calc(100vh - 60px)',
      overflow: 'auto',
      background: '#161b22',
      border: '1px solid #30363d',
      borderRadius: 12,
      padding: 20,
      color: '#e6edf3',
      fontFamily: 'system-ui, sans-serif',
      boxShadow: '0 8px 32px rgba(0,0,0,0.4)',
      zIndex: 100,
      transition: 'width 0.2s ease',
    }}>
      {/* 标题栏 */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700, color: '#4a9eff', marginBottom: 4 }}>{node.name}</div>
          <div style={{ fontSize: 11, color: '#8b949e', fontFamily: 'monospace' }}>ID: {node.id}</div>
        </div>
        <button
          onClick={onClose}
          style={{
            background: 'transparent',
            border: 'none',
            color: '#8b949e',
            cursor: 'pointer',
            fontSize: 18,
            lineHeight: 1,
            padding: '0 4px',
          }}
        >×</button>
      </div>

      {/* 描述 */}
      <div style={{
        fontSize: 13,
        color: '#c9d1d9',
        lineHeight: 1.7,
        marginBottom: 14,
        padding: '10px 12px',
        background: '#0d1117',
        borderRadius: 8,
        borderLeft: '3px solid #4a9eff',
      }}>
        {node.description}
      </div>

      {/* 实现思路 */}
      <div style={{ marginBottom: 14 }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: '#f97316', textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 6 }}>
          实现思路
        </div>
        <div style={{ fontSize: 12, color: '#8b949e', lineHeight: 1.6 }}>
          {node.implHint || '—'}
        </div>
      </div>

      {/* 相关包 */}
      {node.relatedPackages.length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: '#22c55e', textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 8 }}>
            相关包（{node.relatedPackages.length}）
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {node.relatedPackages.map((pkg) => (
              <span key={pkg} style={{
                fontSize: 11,
                padding: '3px 8px',
                background: '#0d1117',
                border: '1px solid #30363d',
                borderRadius: 4,
                color: '#7c8fa6',
                fontFamily: 'monospace',
              }}>
                {pkg}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* 关键类 */}
      {node.keyClasses && node.keyClasses.length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: '#a855f7', textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 8 }}>
            关键类（{node.keyClasses.length}）
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {node.keyClasses.map((cls) => (
              <div key={cls} style={{
                fontSize: 11,
                padding: '3px 8px',
                background: '#0d1117',
                border: '1px solid #30363d',
                borderRadius: 4,
                color: '#c9d1d9',
                fontFamily: 'monospace',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}>
                {cls}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 源文件关联 — 核心新功能 */}
      <div style={{ marginBottom: 14 }}>
        {!showFiles ? (
          <button
            onClick={loadSourceFiles}
            style={{
              width: '100%',
              padding: '8px 16px',
              background: '#1c2128',
              border: '1px solid #30363d',
              borderRadius: 8,
              color: '#58a6ff',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              transition: 'all 0.2s',
            }}
            onMouseEnter={e => { e.currentTarget.style.background = '#21262d'; e.currentTarget.style.borderColor = '#58a6ff'; }}
            onMouseLeave={e => { e.currentTarget.style.background = '#1c2128'; e.currentTarget.style.borderColor = '#30363d'; }}
          >
            <span style={{ fontSize: 14 }}>📂</span> 查看关联代码
          </button>
        ) : (
          <div>
            <div style={{ fontSize: 11, fontWeight: 600, color: '#58a6ff', textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
              <span>关联源文件</span>
              {sourceFiles.length > 0 && <span style={{ color: '#8b949e', fontWeight: 400 }}>（{sourceFiles.length} 个类）</span>}
            </div>

            {filesLoading && (
              <div style={{ fontSize: 12, color: '#8b949e', padding: '8px 0' }}>加载中...</div>
            )}

            {filesError && (
              <div style={{ fontSize: 12, color: '#f85149', padding: '8px 0' }}>错误: {filesError}</div>
            )}

            {!filesLoading && sourceFiles.length === 0 && !filesError && (
              <div style={{ fontSize: 12, color: '#8b949e', padding: '8px 0' }}>未找到关联代码文件</div>
            )}

            {sourceFiles.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 300, overflowY: 'auto' }}>
                {sourceFiles.map((file) => {
                  const badge = getAnnotationBadge(file.annotations);
                  const isExpanded = expandedFile === file.filePath;

                  return (
                    <div key={file.fqn}>
                      <div
                        onClick={() => loadSnippet(file.filePath)}
                        style={{
                          fontSize: 11,
                          padding: '6px 10px',
                          background: isExpanded ? '#1c2128' : '#0d1117',
                          border: `1px solid ${isExpanded ? '#58a6ff' : '#21262d'}`,
                          borderRadius: 6,
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          transition: 'all 0.15s',
                        }}
                      >
                        {/* 类型图标 */}
                        <span style={{ fontSize: 12, opacity: 0.7 }}>
                          {file.type === 'interface' ? '◇' : file.type === 'enum' ? '▣' : '◈'}
                        </span>

                        {/* 类名 + 路径 */}
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ color: '#e6edf3', fontFamily: 'monospace', fontWeight: 500 }}>
                            {file.className}
                          </div>
                          <div style={{ color: '#484f58', fontSize: 10, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {shortPath(file.filePath)}
                          </div>
                        </div>

                        {/* 角色标签 */}
                        {badge && (
                          <span style={{
                            fontSize: 9,
                            padding: '2px 6px',
                            background: badge.color + '20',
                            color: badge.color,
                            borderRadius: 3,
                            fontWeight: 600,
                            whiteSpace: 'nowrap',
                          }}>
                            {badge.label}
                          </span>
                        )}

                        {/* 展开指示 */}
                        <span style={{ color: '#484f58', fontSize: 10, transform: isExpanded ? 'rotate(90deg)' : '', transition: 'transform 0.15s' }}>▶</span>
                      </div>

                      {/* 代码预览 */}
                      {isExpanded && (
                        <div style={{
                          marginTop: 4,
                          padding: '8px 12px',
                          background: '#0d1117',
                          border: '1px solid #21262d',
                          borderRadius: 6,
                          maxHeight: 200,
                          overflowY: 'auto',
                        }}>
                          {snippetLoading ? (
                            <div style={{ fontSize: 11, color: '#8b949e' }}>加载代码...</div>
                          ) : snippet ? (
                            <pre style={{
                              fontSize: 11,
                              lineHeight: 1.5,
                              color: '#c9d1d9',
                              fontFamily: 'JetBrains Mono, Menlo, monospace',
                              margin: 0,
                              whiteSpace: 'pre-wrap',
                              wordBreak: 'break-all',
                            }}>
                              {snippet.snippet}
                            </pre>
                          ) : (
                            <div style={{ fontSize: 11, color: '#f85149' }}>无法加载代码片段</div>
                          )}
                          {snippet && (
                            <div style={{ marginTop: 6, fontSize: 10, color: '#484f58', borderTop: '1px solid #21262d', paddingTop: 4 }}>
                              {snippet.language} · {snippet.totalLines} 行 · 显示第 {snippet.startLine}-{snippet.endLine} 行
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 进入下一层按钮 */}
      {onDrillDown && node.relatedPackages.length > 0 && (
        <button
          onClick={() => onDrillDown(node)}
          style={{
            marginTop: 4,
            width: '100%',
            padding: '8px 16px',
            background: '#1a6ed4',
            border: 'none',
            borderRadius: 8,
            color: '#fff',
            fontSize: 13,
            fontWeight: 600,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            transition: 'background 0.2s',
          }}
          onMouseEnter={e => (e.currentTarget.style.background = '#2580e8')}
          onMouseLeave={e => (e.currentTarget.style.background = '#1a6ed4')}
        >
          进入下一层 →
        </button>
      )}
    </div>
  );
}
