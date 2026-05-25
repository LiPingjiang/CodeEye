/**
 * file-watcher.ts
 *
 * File system watcher for incremental analysis.
 * Monitors Java files in a project directory, uses the fingerprint system
 * to determine change significance, and triggers re-analysis only for
 * structural changes.
 *
 * Key design:
 *  - chokidar watches *.java files (excludes test/build/target/.git)
 *  - Debounced: batches changes within a configurable window (default 1s)
 *  - Uses fingerprint comparison to classify changes (NONE/COSMETIC/STRUCTURAL)
 *  - Emits events via EventEmitter for server integration (SSE push)
 *  - Supports graceful start/stop lifecycle
 */

import { watch } from 'chokidar';
import type { FSWatcher } from 'chokidar';
import { EventEmitter } from 'events';
import { existsSync } from 'fs';
import { resolve, relative } from 'path';
import {
  generateFingerprint,
  loadBaseline,
  saveBaseline,
  generateBaseline,
} from '../graph/fingerprint.js';
import type {
  FingerprintBaseline,
  ChangeLevel,
} from '../graph/fingerprint.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface WatcherConfig {
  /** Project root path to monitor */
  projectPath: string;
  /** Debounce window in milliseconds (default: 1000) */
  debounceMs?: number;
  /** Glob patterns to ignore (in addition to defaults) */
  extraIgnore?: string[];
  /** Whether to emit events for cosmetic changes too (default: false) */
  reportCosmetic?: boolean;
}

export interface FileChangeEvent {
  type: 'change' | 'add' | 'unlink';
  filePath: string;
  relativePath: string;
  changeLevel: ChangeLevel;
  timestamp: string;
}

export interface BatchChangeEvent {
  /** Unique batch ID for deduplication */
  batchId: string;
  /** When this batch was assembled */
  timestamp: string;
  /** Project being watched */
  projectPath: string;
  /** Individual file changes in this batch */
  changes: FileChangeEvent[];
  /** Summary counts */
  summary: {
    structural: number;
    cosmetic: number;
    added: number;
    removed: number;
  };
  /** Whether this batch requires re-analysis (has structural changes) */
  requiresReanalysis: boolean;
}

export type WatcherStatus = 'idle' | 'watching' | 'processing' | 'stopped';

export interface WatcherState {
  status: WatcherStatus;
  projectPath: string;
  watchingSince: string | null;
  totalEventsEmitted: number;
  lastBatchAt: string | null;
  pendingChanges: number;
}

// ─── Default Ignore Patterns ──────────────────────────────────────────────────

const DEFAULT_IGNORE = [
  '**/test/**',
  '**/tests/**',
  '**/*Test.java',
  '**/Test*.java',
  '**/target/**',
  '**/build/**',
  '**/.git/**',
  '**/.idea/**',
  '**/node_modules/**',
  '**/.gradle/**',
];

// ─── FileWatcher Class ────────────────────────────────────────────────────────

export class FileWatcher extends EventEmitter {
  private config: Required<WatcherConfig>;
  private watcher: FSWatcher | null = null;
  private _status: WatcherStatus = 'idle';
  private baseline: FingerprintBaseline | null = null;
  private pendingChanges: Map<string, 'change' | 'add' | 'unlink'> = new Map();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private watchingSince: string | null = null;
  private totalEventsEmitted = 0;
  private lastBatchAt: string | null = null;
  private batchCounter = 0;

  constructor(config: WatcherConfig) {
    super();
    this.config = {
      projectPath: resolve(config.projectPath),
      debounceMs: config.debounceMs ?? 1000,
      extraIgnore: config.extraIgnore ?? [],
      reportCosmetic: config.reportCosmetic ?? false,
    };
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * Start watching the project directory.
   * Loads or generates a fingerprint baseline for comparison.
   */
  async start(): Promise<void> {
    if (this._status === 'watching') {
      throw new Error('Watcher is already running');
    }

    const { projectPath, extraIgnore } = this.config;

    if (!existsSync(projectPath)) {
      throw new Error(`Project path does not exist: ${projectPath}`);
    }

    // Load existing baseline or indicate first-run
    this.baseline = loadBaseline(projectPath);
    if (!this.baseline) {
      console.log('  ℹ No existing fingerprint baseline found. Will generate on first change batch.');
    }

    const ignorePatterns = [...DEFAULT_IGNORE, ...extraIgnore];

    this.watcher = watch('**/*.java', {
      cwd: projectPath,
      ignored: ignorePatterns,
      persistent: true,
      ignoreInitial: true,
      awaitWriteFinish: {
        stabilityThreshold: 300,
        pollInterval: 100,
      },
    });

    this.watcher
      .on('change', (path) => this.handleFileEvent('change', path as string))
      .on('add', (path) => this.handleFileEvent('add', path as string))
      .on('unlink', (path) => this.handleFileEvent('unlink', path as string))
      .on('error', (err) => this.emit('error', err));

    this._status = 'watching';
    this.watchingSince = new Date().toISOString();

    this.emit('started', { projectPath, timestamp: this.watchingSince });
    console.log(`  👁 File watcher started: ${projectPath}`);
  }

  /**
   * Stop the watcher and clean up resources.
   */
  async stop(): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    // Flush any pending changes before stopping
    if (this.pendingChanges.size > 0) {
      await this.processBatch();
    }

    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }

    this._status = 'stopped';
    this.emit('stopped', { timestamp: new Date().toISOString() });
    console.log('  ⏹ File watcher stopped');
  }

  /**
   * Get current watcher state (for API exposure).
   */
  getState(): WatcherState {
    return {
      status: this._status,
      projectPath: this.config.projectPath,
      watchingSince: this.watchingSince,
      totalEventsEmitted: this.totalEventsEmitted,
      lastBatchAt: this.lastBatchAt,
      pendingChanges: this.pendingChanges.size,
    };
  }

  /**
   * Force a full re-baseline (useful after manual sync or force-analyze).
   */
  rebaseline(javaFiles: string[]): void {
    this.baseline = generateBaseline(this.config.projectPath, javaFiles);
    saveBaseline(this.baseline);
    this.emit('rebaselined', {
      fileCount: javaFiles.length,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Get the current baseline (for API exposure).
   */
  getBaseline(): FingerprintBaseline | null {
    return this.baseline;
  }

  // ─── Internal Event Handling ──────────────────────────────────────────────

  private handleFileEvent(type: 'change' | 'add' | 'unlink', relativePath: string): void {
    const absolutePath = resolve(this.config.projectPath, relativePath);
    this.pendingChanges.set(absolutePath, type);

    // Reset debounce timer
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }

    this.debounceTimer = setTimeout(() => {
      void this.processBatch();
    }, this.config.debounceMs);
  }

  private async processBatch(): Promise<void> {
    if (this.pendingChanges.size === 0) return;

    this._status = 'processing';
    const batchChanges = new Map(this.pendingChanges);
    this.pendingChanges.clear();

    const changes: FileChangeEvent[] = [];
    let structuralCount = 0;
    let cosmeticCount = 0;
    let addedCount = 0;
    let removedCount = 0;

    for (const [filePath, eventType] of batchChanges) {
      const relPath = relative(this.config.projectPath, filePath);

      if (eventType === 'unlink') {
        // File removed
        changes.push({
          type: 'unlink',
          filePath,
          relativePath: relPath,
          changeLevel: 'STRUCTURAL',
          timestamp: new Date().toISOString(),
        });
        removedCount++;
        // Remove from baseline
        if (this.baseline?.fingerprints[filePath]) {
          delete this.baseline.fingerprints[filePath];
        }
        continue;
      }

      if (eventType === 'add') {
        // New file — always structural
        if (existsSync(filePath)) {
          const newFp = generateFingerprint(filePath);
          changes.push({
            type: 'add',
            filePath,
            relativePath: relPath,
            changeLevel: 'STRUCTURAL',
            timestamp: new Date().toISOString(),
          });
          addedCount++;
          // Add to baseline
          if (this.baseline) {
            this.baseline.fingerprints[filePath] = newFp;
          }
        }
        continue;
      }

      // eventType === 'change'
      if (!existsSync(filePath)) continue;

      const newFp = generateFingerprint(filePath);
      const oldFp = this.baseline?.fingerprints[filePath];

      let changeLevel: ChangeLevel;

      if (!oldFp) {
        // Not in baseline — treat as structural (new file scenario)
        changeLevel = 'STRUCTURAL';
        structuralCount++;
      } else if (newFp.contentHash === oldFp.contentHash) {
        // Content identical — skip (shouldn't normally happen with chokidar)
        changeLevel = 'NONE';
      } else if (newFp.structuralHash === oldFp.structuralHash) {
        // Structure unchanged — cosmetic only
        changeLevel = 'COSMETIC';
        cosmeticCount++;
      } else {
        // Structure changed — requires re-analysis
        changeLevel = 'STRUCTURAL';
        structuralCount++;
      }

      // Skip NONE changes entirely
      if (changeLevel === 'NONE') continue;

      // Skip cosmetic changes unless configured to report them
      if (changeLevel === 'COSMETIC' && !this.config.reportCosmetic) {
        // Still update baseline fingerprint even if not reporting
        if (this.baseline) {
          this.baseline.fingerprints[filePath] = newFp;
        }
        continue;
      }

      changes.push({
        type: 'change',
        filePath,
        relativePath: relPath,
        changeLevel,
        timestamp: new Date().toISOString(),
      });

      // Update baseline with new fingerprint
      if (this.baseline) {
        this.baseline.fingerprints[filePath] = newFp;
      }
    }

    // Only emit if there are meaningful changes
    if (changes.length > 0) {
      this.batchCounter++;
      const batchEvent: BatchChangeEvent = {
        batchId: `batch-${Date.now()}-${this.batchCounter}`,
        timestamp: new Date().toISOString(),
        projectPath: this.config.projectPath,
        changes,
        summary: {
          structural: structuralCount + addedCount + removedCount,
          cosmetic: cosmeticCount,
          added: addedCount,
          removed: removedCount,
        },
        requiresReanalysis: structuralCount > 0 || addedCount > 0 || removedCount > 0,
      };

      this.totalEventsEmitted++;
      this.lastBatchAt = batchEvent.timestamp;

      this.emit('batch', batchEvent);

      // Save updated baseline to disk
      if (this.baseline) {
        saveBaseline(this.baseline);
      }
    }

    this._status = 'watching';
  }
}
