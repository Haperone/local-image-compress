import { t } from "./i18n";
import { getLogTag, getVaultFolderPath, isSafeVaultRelativePath, normalizeVaultPath, normalizeVaultPathRoot } from "./utils";
import { ConcurrencyLimiter } from "./concurrency-limiter";
import type LocalImageCompressPlugin from "./plugin";
import type { CacheData, SavingsSnapshot, StatsSnapshot } from "./types";
import type { ImageIndexSnapshot } from "./image-index";
import type { TFile } from "obsidian";

export const FILE_SIZE_THRESHOLDS = {
  KB_100: 100 * 1024,
  KB_500: 500 * 1024,
  MB_1: 1024 * 1024
};

// Conservative UI estimates used only when exact cache originalSize is unavailable.
export const COMPRESSION_RATIOS = {
  PNG_SMALL: 2.5,
  PNG_MEDIUM: 2.0,
  PNG_LARGE: 1.8,
  JPEG_SMALL: 1.4,
  JPEG_LARGE: 1.3,
  DEFAULT: 1.5
};
export const MAX_ESTIMATED_COMPRESSION_RATIO = 30;
export const SAVINGS_STATS_IO_CONCURRENCY = 8;
type SavingsFileLike = {
  extension?: string;
  stat?: {
    size?: unknown;
  };
};

type SavingsGroups = {
  folders: Map<string, SavingsSnapshot>;
  formats: Map<string, SavingsSnapshot>;
};

function addFile(total: SavingsSnapshot, original: number, current: number, processed: boolean, estimated: boolean) {
  total.totalFiles++;
  total.originalSize += original;
  total.currentSize += current;
  if (processed) total.processedFiles++;
  if (estimated) total.estimatedFiles++;
}

export class SavingsCalculator {
  private readonly plugin: LocalImageCompressPlugin;
  private pendingStats: {
    entries: CacheData["entries"];
    revision: number;
    index: ImageIndexSnapshot | undefined;
    result: Promise<StatsSnapshot>;
  } | null = null;

  constructor(plugin: LocalImageCompressPlugin) {
    this.plugin = plugin;
  }

  invalidateStats() {
    this.pendingStats = null;
  }

  async getStatsSnapshot(): Promise<StatsSnapshot> {
    // Share work, never a completed value. A load or restore replaces entries,
    // while single-file writes and rollbacks increment the in-memory revision.
    const { cache, imageIndex } = this.plugin;
    const entries = cache.cacheData.entries;
    const revision = cache.entryRevision;
    const index = imageIndex?.isReady() ? imageIndex.getSnapshot() : undefined;
    const active = this.pendingStats;
    if (active && active.entries === entries && active.revision === revision && active.index === index) {
      return await active.result;
    }
    const pending = { entries, revision, index, result: this.collectSnapshot() };
    this.pendingStats = pending;
    try {
      return await pending.result;
    } finally {
      if (this.pendingStats === pending) this.invalidateStats();
    }
  }

  private async collectSnapshot(): Promise<StatsSnapshot> {
    const imageStats = await this.collectImageStats(this.plugin.getAllImageFiles());
    const compressedFilesCount = this.plugin.isUnloading ? 0 : await this.plugin.moveService.getCompressedFilesCount();
    return { ...imageStats, cacheStats: this.plugin.cache.getCacheStats(), compressedFilesCount };
  }

  async calculateSpaceSavings() {
    const stats = await this.collectImageStats(this.plugin.getAllImageFiles());
    return stats.savings;
  }

  getSavingsPercentage(savedSize: number, originalSize: number) {
    if (!Number.isFinite(savedSize) || savedSize <= 0 || !Number.isFinite(originalSize) || originalSize <= 0) {
      return 0;
    }
    return Math.max(0, Math.min(100, Math.round((savedSize / originalSize) * 100)));
  }

  async getSavingsBreakdown() {
    const groups: SavingsGroups = { folders: new Map(), formats: new Map() };
    const { savings } = await this.collectImageStats(this.plugin.getAllImageFiles(), groups);
    for (const map of [groups.folders, groups.formats]) {
      if (!savings.totalFiles || this.plugin.isUnloading) {
        map.clear();
        continue;
      }
      for (const group of map.values()) this.finishSavings(group, savings.processedFiles > 0);
    }
    return { ...groups, savings };
  }

  private group(map: Map<string, SavingsSnapshot>, key: string) {
    let group = map.get(key);
    if (!group) {
      group = this.getEmptySavingsResult();
      map.set(key, group);
    }
    return group;
  }

  private finishSavings(total: SavingsSnapshot, hasHistory: boolean) {
    // The existing dashboard reports zero bytes until the first processed file.
    if (!hasHistory) {
      total.originalSize = 0;
      total.currentSize = 0;
    }
    total.savedSize = Math.max(0, total.originalSize - total.currentSize);
    total.savedPercentage = this.getSavingsPercentage(total.savedSize, total.originalSize);
  }

  async collectImageStats(allFiles: TFile[], groups?: SavingsGroups) {
    try {
      if (allFiles.length === 0) {
        return {
          totalImages: 0,
          uncompressedImages: 0,
          savings: this.getEmptySavingsResult()
        };
      }

      const savings = this.getEmptySavingsResult();
      let uncompressedImages = 0;
      const entriesByPath = this.plugin.cache.getEntriesByPathMap();
      const ioLimit = this.plugin.settings.resourceSaver ? 1 : SAVINGS_STATS_IO_CONCURRENCY;
      const cacheLookupLimiter = new ConcurrencyLimiter(ioLimit);
      const compressedSizeLimiter = new ConcurrencyLimiter(ioLimit);

      const batchSize = 50;
      for (let i = 0; i < allFiles.length; i += batchSize) {
        if (this.plugin.isUnloading) {
          return this.getInterruptedSavingsResult(allFiles.length, uncompressedImages);
        }
        const batch = allFiles.slice(i, i + batchSize);
        const phaseData = await Promise.all(batch.map((file, index) => cacheLookupLimiter.run(async () => {
          const freshCache = await this.plugin.cache.getFreshEntryForFileFromEntries(
            file,
            this.plugin.cache.getEntriesForPathFromMap(file.path, entriesByPath)
          );
          const cachedOutputSize = freshCache?.entry?.outputSize;
          const state = freshCache?.entry.state;
          const skipped = state === "skipped" || state === "skipped_identical";
          const needsSizeFetch = !!freshCache && !skipped && (typeof cachedOutputSize !== "number" || cachedOutputSize <= 0);
          return {
            file,
            index,
            freshCache,
            skipped,
            compressedPath: needsSizeFetch ? this.getCompressedFilePath(file.path) : null
          };
        })));
        const fetchTasks = phaseData.filter((item) => item.compressedPath);
        const fetchedSizes = await Promise.all(fetchTasks.map((item) =>
          compressedSizeLimiter.run(() => this.getCompressedFileSize(item.compressedPath as string).catch(() => null))
        ));
        const fetchedSizeByIndex = new Map<number, number>();
        fetchTasks.forEach((item, index) => {
          const fetchedSize = fetchedSizes[index];
          fetchedSizeByIndex.set(item.index, typeof fetchedSize === "number" ? fetchedSize : 0);
        });

        for (const item of phaseData) {
          const file = item.file;
          const fileSize = file.stat.size;
          const freshCache = item.freshCache;

          let original = fileSize;
          let current = fileSize;
          let estimated = false;
          if (!freshCache) {
            uncompressedImages++;
          } else if (!item.skipped) {
            const entry = freshCache.entry;
            const cachedOriginalSize = Number(entry.originalSize);
            const compressedSize = typeof entry.outputSize === "number" && entry.outputSize > 0
              ? entry.outputSize : fetchedSizeByIndex.get(item.index) || 0;
            if (compressedSize > 0) current = compressedSize;
            estimated = !Number.isFinite(cachedOriginalSize) || cachedOriginalSize <= 0;
            original = estimated
              ? this.estimateOriginalSizeFromCurrent({ stat: { size: current }, extension: file.extension })
              : cachedOriginalSize;
          }
          addFile(savings, original, current, !!freshCache, estimated);
          if (groups) {
            const extension = file.extension.toUpperCase();
            const folder = this.group(groups.folders, getVaultFolderPath(file.path) || "/");
            const format = this.group(groups.formats, extension === "JPG" ? "JPEG" : extension);
            addFile(folder, original, current, !!freshCache, estimated);
            addFile(format, original, current, !!freshCache, estimated);
          }
        }
        if (i + batchSize < allFiles.length && typeof this.plugin.yieldToUi === "function") {
          await this.plugin.yieldToUi();
          if (this.plugin.isUnloading) {
            return this.getInterruptedSavingsResult(allFiles.length, uncompressedImages);
          }
        }
      }

      this.finishSavings(savings, savings.processedFiles > 0);
      if (savings.processedFiles === 0) {
        return { totalImages: allFiles.length, uncompressedImages, savings };
      }
      return { totalFiles: allFiles.length, totalImages: allFiles.length, uncompressedImages, savings };
    } catch (error) {
      console.error(getLogTag(this.plugin), "Space savings calculation error:", error);
      return {
        totalImages: 0,
        uncompressedImages: 0,
        savings: this.getEmptySavingsResult()
      };
    }
  }

  getEmptySavingsResult(totalFiles = 0) {
    return {
      originalSize: 0,
      currentSize: 0,
      savedSize: 0,
      savedPercentage: 0,
      processedFiles: 0,
      totalFiles,
      estimatedFiles: 0
    };
  }

  getInterruptedSavingsResult(totalFiles = 0, uncompressedImages = 0) {
    return {
      totalFiles,
      totalImages: totalFiles,
      uncompressedImages,
      savings: this.getEmptySavingsResult(totalFiles)
    };
  }

  validateSavingsData(savings: unknown): savings is SavingsSnapshot {
    if (!savings) {
      return false;
    }
    const candidate = savings as Partial<Record<keyof SavingsSnapshot, unknown>>;
    const numericFields = [
      "processedFiles",
      "savedSize",
      "originalSize",
      "currentSize",
      "savedPercentage",
      "totalFiles",
      "estimatedFiles"
    ];
    if (!numericFields.every((field) => typeof candidate[field as keyof SavingsSnapshot] === "number" && Number.isFinite(candidate[field as keyof SavingsSnapshot]))) {
      return false;
    }
    const typedSavings = savings as SavingsSnapshot;
    const hasActivity = typedSavings.totalFiles > 0 || typedSavings.processedFiles > 0 || typedSavings.estimatedFiles > 0;
    return hasActivity &&
      typedSavings.savedSize >= 0 &&
      typedSavings.originalSize >= 0 &&
      typedSavings.currentSize >= 0 &&
      typedSavings.savedPercentage >= 0 &&
      typedSavings.savedPercentage <= 100 &&
      typedSavings.savedSize <= typedSavings.originalSize &&
      typedSavings.totalFiles >= 0 &&
      typedSavings.estimatedFiles >= 0;
  }

  estimateOriginalSizeFromCurrent(file: SavingsFileLike): number {
    try {
      if (!file || !file.stat || typeof file.stat.size !== "number" || !Number.isFinite(file.stat.size) || file.stat.size <= 0) {
        return 0;
      }

      const currentSize = file.stat.size;
      const extension = (file.extension || "").toLowerCase();
      const compressionRatio = this.getCompressionRatio(extension, currentSize, FILE_SIZE_THRESHOLDS);
      if (!Number.isFinite(compressionRatio) || compressionRatio <= 0) {
        return currentSize;
      }
      const estimatedSize = Math.round(currentSize * compressionRatio);

      if (!Number.isFinite(estimatedSize) || estimatedSize <= 0 || estimatedSize > currentSize * MAX_ESTIMATED_COMPRESSION_RATIO) {
        return currentSize;
      }

      return estimatedSize;
    } catch (error) {
      console.error(getLogTag(this.plugin), "Original size estimation error:", error);
      return 0;
    }
  }

  getCompressionRatio(extension: string, currentSize: number, sizes = FILE_SIZE_THRESHOLDS) {
    const { KB_100, KB_500, MB_1 } = sizes;
    const ratios = COMPRESSION_RATIOS;

    switch (extension) {
      case "png":
        if (currentSize < KB_100) return ratios.PNG_SMALL;
        if (currentSize < MB_1) return ratios.PNG_MEDIUM;
        return ratios.PNG_LARGE;
      case "jpg":
      case "jpeg":
        if (currentSize < KB_500) return ratios.JPEG_SMALL;
        return ratios.JPEG_LARGE;
      default:
        return ratios.DEFAULT;
    }
  }

  formatTooltipData(savings: SavingsSnapshot | null | undefined) {
    if (!savings) {
      return {
        originalFormatted: "0 B",
        currentFormatted: "0 B",
        savedFormatted: "0 B",
        estimatedIndicator: "",
        estimatedText: ""
      };
    }

    const originalFormatted = this.formatFileSize(savings.originalSize || 0);
    const currentFormatted = this.formatFileSize(savings.currentSize || 0);
    const savedFormatted = this.formatFileSize(savings.savedSize || 0);
    const estimatedIndicator = (savings.estimatedFiles || 0) > 0 ? " ~" : "";
    const estimatedText = (savings.estimatedFiles || 0) > 0 ? ` (${t(this.plugin.app, "tooltip.savings.estimated")}: ${savings.estimatedFiles})` : "";

    return {
      originalFormatted,
      currentFormatted,
      savedFormatted,
      estimatedIndicator,
      estimatedText
    };
  }

  formatFileSize(bytes: number) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";

    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB", "TB", "PB"];
    const i = Math.min(sizes.length - 1, Math.max(0, Math.floor(Math.log(bytes) / Math.log(k))));

    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
  }

  async getCompressedFileSize(compressedFilePath: string): Promise<number | null> {
    try {
      const normalizedPath = normalizeVaultPath(compressedFilePath);
      if (!isSafeVaultRelativePath(normalizedPath)) {
        return null;
      }
      const vaultRelativePath = normalizeVaultPathRoot(normalizedPath);
      const stat = await this.plugin.getPlatformPorts().fs.stat(vaultRelativePath);
      if (!stat || stat.isDirectory) {
        return 0;
      }
      return stat.size;
    } catch (error) {
      console.warn(getLogTag(this.plugin), `Cannot read compressed file size: ${compressedFilePath}`, error);
      return null;
    }
  }

  getDisplaySavingsPercentage(value: unknown) {
    const numeric = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return 0;
    }
    return Math.max(0, Math.min(100, Math.round(numeric)));
  }

  getCompressedFilePath(originalPathOrVaultRelative: string) {
    const normalizedPath = normalizeVaultPath(originalPathOrVaultRelative);
    if (!isSafeVaultRelativePath(normalizedPath)) {
      return null;
    }
    const vaultRelativePath = normalizeVaultPathRoot(normalizedPath);
    return normalizeVaultPathRoot(`${this.plugin.getOutputFolder()}/${vaultRelativePath}`);
  }
}
