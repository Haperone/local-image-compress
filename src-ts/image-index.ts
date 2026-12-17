import { isAllowedByRoots, isInsideOutputFolder, normalizeVaultPathForComparison } from "./utils";
import type { CachePathEntries, FreshCacheEntry } from "./types";
import type { App, TFile } from "obsidian";

export type ImageIndexFile = TFile;

export type ImageIndexRecord = {
  path: string;
  file: ImageIndexFile;
  extension: string;
  size: number;
  mtime: number;
  allowed: boolean;
  processed: boolean;
};

export type ImageIndexSnapshot = {
  totalImages: number;
  uncompressedImages: number;
};

type ImageIndexOptions = {
  getOutputFolder: () => string;
  getAllowedRoots: () => string[];
  getSupportedExtensions: () => string[];
  yieldToUi: () => Promise<void>;
  batchSize?: number;
};

type ImageIndexCache = {
  isFileAlreadyProcessed(file: ImageIndexFile): Promise<boolean>;
  getEntriesByPathMap?: () => Map<string, CachePathEntries>;
  getEntriesForPathFromMap?: (filePath: string, entriesByPath: Map<string, CachePathEntries>) => CachePathEntries;
  getFreshEntryForFileFromEntries?: (file: ImageIndexFile, entries?: CachePathEntries) => Promise<FreshCacheEntry | null>;
};

export class ImageIndex {
  private records = new Map<string, ImageIndexRecord>();
  private pendingRebuildMutations = new Map<string, ImageIndexRecord | null>();
  private pendingUpserts = new Map<string, ImageIndexRecord>();
  private publishedScope: string | null = null;
  private refreshTask: Promise<void> | null = null;
  private refreshAll = false;
  private pendingRefresh = new Set<string>();
  private generation = 0;
  private rebuildingGeneration: number | null = null;
  private snapshot: ImageIndexSnapshot = {
    totalImages: 0,
    uncompressedImages: 0
  };

  constructor(private app: App, private options: ImageIndexOptions) {}

  isReady() {
    return this.rebuildingGeneration === null && this.publishedScope !== null;
  }

  getSnapshot() {
    return this.snapshot;
  }

  getAllFiles() {
    return Array.from(this.records.values())
      .filter((record) => record.allowed)
      .map((record) => record.file);
  }

  getUncompressedFiles() {
    return Array.from(this.records.values())
      .filter((record) => record.allowed && !record.processed)
      .map((record) => record.file);
  }

  cancelPendingWork() {
    this.generation++;
    this.refreshTask = null;
    this.refreshAll = false;
    this.pendingRefresh.clear();
    this.rebuildingGeneration = null;
    this.pendingRebuildMutations.clear();
    this.pendingUpserts.clear();
    this.publishedScope = null;
  }

  private getScope() {
    return {
      outputFolder: this.options.getOutputFolder(),
      allowedRoots: this.options.getAllowedRoots(),
      supportedExtensions: this.options.getSupportedExtensions()
    };
  }

  async rebuild(cache: ImageIndexCache) {
    const scope = this.getScope();
    scope.allowedRoots = scope.allowedRoots.slice();
    const key = JSON.stringify(scope);
    const generation = ++this.generation;
    this.refreshTask = null;
    this.refreshAll = false;
    this.pendingRefresh.clear();
    this.rebuildingGeneration = generation;
    // Keep a complete snapshot for recovery only while its scope is still valid.
    if (this.publishedScope !== key) this.publishedScope = null;
    this.pendingRebuildMutations.clear();
    this.pendingUpserts.clear();
    const nextRecords = new Map<string, ImageIndexRecord>();

    try {
      const files = this.app.vault.getFiles();
      const batchSize = this.options.batchSize || 150;
      for (let i = 0; i < files.length; i += batchSize) {
        if (!this.isCurrentGeneration(generation)) {
          return;
        }
        for (const file of files.slice(i, i + batchSize)) {
          const record = this.createRecord(file, scope);
          if (record) {
            nextRecords.set(record.path, record);
          }
        }
        if (i + batchSize < files.length) {
          await this.options.yieldToUi();
        }
      }

      if (files.length > 0) {
        await this.options.yieldToUi();
      }
      await this.refreshProcessedStatesForRecords(nextRecords, cache, generation);
      if (this.isCurrentGeneration(generation)) {
        if (key !== JSON.stringify(this.getScope())) {
          this.publishedScope = null;
          return;
        }
        for (const [path, record] of this.pendingRebuildMutations) {
          if (record) {
            nextRecords.set(path, record);
          } else {
            nextRecords.delete(path);
          }
        }
        this.records = nextRecords;
        this.recalculateSnapshot();
        this.publishedScope = key;
      }
    } catch (error) {
      if (this.isCurrentGeneration(generation) && key !== JSON.stringify(this.getScope())) {
        this.publishedScope = null;
      }
      throw error;
    } finally {
      if (this.isCurrentGeneration(generation)) {
        this.rebuildingGeneration = null;
        this.pendingRebuildMutations.clear();
      }
    }
    if (this.isCurrentGeneration(generation) && this.isReady() && (this.refreshAll || this.pendingRefresh.size)) {
      await this.startRefresh(cache);
    }
  }

  async upsert(file: ImageIndexFile, cache: ImageIndexCache) {
    const generation = this.generation;
    const record = this.createRecord(file);
    if (!record) {
      this.remove(file?.path);
      return;
    }
    this.pendingUpserts.set(record.path, record);
    try {
      const processed = await cache.isFileAlreadyProcessed(file);
      if (!this.isCurrentGeneration(generation) || this.pendingUpserts.get(record.path) !== record) {
        return;
      }
      record.processed = processed;
      this.replaceRecord(record.path, record);
      this.trackRebuildMutation(record.path, record);
    } finally {
      if (this.pendingUpserts.get(record.path) === record) {
        this.pendingUpserts.delete(record.path);
      }
    }
  }

  async rename(file: ImageIndexFile, oldPath: string, cache: ImageIndexCache) {
    this.remove(oldPath);
    await this.upsert(file, cache);
  }

  remove(filePath: string) {
    if (filePath) {
      this.pendingUpserts.delete(filePath);
      this.replaceRecord(filePath, null);
      this.trackRebuildMutation(filePath, null);
    }
  }

  private replaceRecord(path: string, next: ImageIndexRecord | null) {
    const previous = this.records.get(path);
    if (!previous && !next) return;
    if (next) this.records.set(path, next);
    else this.records.delete(path);
    this.snapshot = {
      totalImages: this.snapshot.totalImages + Number(!!next?.allowed) - Number(!!previous?.allowed),
      uncompressedImages: this.snapshot.uncompressedImages
        + Number(!!next?.allowed && !next.processed) - Number(!!previous?.allowed && !previous.processed)
    };
  }

  async refreshProcessedStates(cache: ImageIndexCache, paths?: Iterable<string>) {
    if (!paths) this.refreshAll = true;
    else for (const path of paths) this.pendingRefresh.add(path);
    if (this.rebuildingGeneration !== null || (!this.refreshAll && !this.pendingRefresh.size)) return;
    await this.startRefresh(cache);
  }

  private startRefresh(cache: ImageIndexCache) {
    return this.refreshTask ??= this.drainRefreshes(cache, this.generation);
  }

  private async drainRefreshes(cache: ImageIndexCache, generation: number) {
    // Collect concurrent Vault callbacks. Events during an await get their own pass.
    await Promise.resolve();
    try {
      while (this.isCurrentGeneration(generation) && (this.refreshAll || this.pendingRefresh.size)) {
        const paths = this.refreshAll ? new Set(this.records.keys()) : this.pendingRefresh;
        this.refreshAll = false;
        this.pendingRefresh = new Set();
        // A synced cache may have a different case or Unicode spelling.
        const missing = new Set<string>();
        for (const path of paths) {
          if (!this.records.has(path)) missing.add(normalizeVaultPathForComparison(path));
        }
        if (missing.size) {
          for (const path of this.records.keys()) {
            if (missing.has(normalizeVaultPathForComparison(path))) paths.add(path);
          }
        }
        for (const path of paths) {
          if (!this.isCurrentGeneration(generation)) return;
          const record = this.records.get(path);
          if (!record) continue;
          const processed = await cache.isFileAlreadyProcessed(record.file);
          if (!this.isCurrentGeneration(generation)) return;
          if (record === this.records.get(path) && processed !== record.processed) {
            this.replaceRecord(path, { ...record, processed });
          }
        }
      }
    } finally {
      if (this.isCurrentGeneration(generation)) this.refreshTask = null;
    }
  }

  private async refreshProcessedStatesForRecords(recordsByPath: Map<string, ImageIndexRecord>, cache: ImageIndexCache, generation: number) {
    const batchSize = this.options.batchSize || 150;
    const entriesByPath = cache.getEntriesByPathMap ? cache.getEntriesByPathMap() : null;
    const recordPaths = Array.from(recordsByPath.keys());
    for (let i = 0; i < recordPaths.length; i += batchSize) {
      if (!this.isCurrentGeneration(generation)) {
        return;
      }
      for (const recordPath of recordPaths.slice(i, i + batchSize)) {
        const record = recordsByPath.get(recordPath);
        if (!record) {
          continue;
        }
        const processed = entriesByPath && cache.getEntriesForPathFromMap && cache.getFreshEntryForFileFromEntries
          ? !!await cache.getFreshEntryForFileFromEntries(record.file, cache.getEntriesForPathFromMap(record.path, entriesByPath))
          : await cache.isFileAlreadyProcessed(record.file);
        if (!this.isCurrentGeneration(generation)) {
          return;
        }
        record.processed = processed;
      }
    }
  }

  private isCurrentGeneration(generation: number) {
    return generation === this.generation;
  }

  private createRecord(file: ImageIndexFile, scope = this.getScope()): ImageIndexRecord | null {
    if (!file?.path || !file?.extension || !file.stat) {
      return null;
    }
    const extension = file.extension.toLowerCase();
    if (!scope.supportedExtensions.includes(extension)) {
      return null;
    }
    if (isInsideOutputFolder(file.path, scope.outputFolder)) {
      return null;
    }
    const allowed = isAllowedByRoots(file.path, scope.allowedRoots);
    return {
      path: file.path,
      file,
      extension,
      size: file.stat.size,
      mtime: file.stat.mtime,
      allowed,
      processed: false
    };
  }

  private trackRebuildMutation(path: string, record: ImageIndexRecord | null) {
    if (this.rebuildingGeneration === null) {
      return;
    }
    this.pendingRebuildMutations.set(path, record);
  }

  private recalculateSnapshot() {
    let uncompressedImages = 0;
    let totalImages = 0;
    for (const record of this.records.values()) {
      if (!record.allowed) {
        continue;
      }
      totalImages++;
      if (!record.processed) {
        uncompressedImages++;
      }
    }
    this.snapshot = {
      totalImages,
      uncompressedImages
    };
  }
}
