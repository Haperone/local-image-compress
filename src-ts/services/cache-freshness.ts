import type { Cache } from "../cache";
import type { CacheEntry, ImageFileLike } from "../types";
import { getLogTag } from "../utils";

export type CacheFileIdentity = {
  path: string;
  stat: {
    mtime: number;
    size: number;
  };
};

// Compare the stored identity with the current source and output. Access times
// and cache writes belong to the caller, so inspection can use the same checks.
export class CacheFreshness {
  constructor(private readonly cache: Cache) {}

  async getOutputMetadata(outputPath: string | null | undefined) {
    try {
      if (!outputPath) {
        return null;
      }
      const fullPath = this.cache.resolveVaultPath(outputPath);
      if (!fullPath) {
        return null;
      }
      const stats = await this.cache.ports.fs.stat(fullPath);
      if (!stats) {
        return null;
      }
      return {
        outputPath: this.cache.normalizeVaultPath(outputPath),
        outputMtime: this.cache.normalizeMtime(stats.mtimeMs),
        outputSize: stats.size
      };
    } catch {
      return null;
    }
  }

  sourceMatchesCurrentFile(entry: CacheEntry, file: CacheFileIdentity) {
    if (!this.cache.hasFiniteNumber(entry.sourceMtime) || !this.cache.hasNonNegativeSize(entry.sourceSize) || !this.cache.hasFiniteNumber(file?.stat?.mtime) || !this.cache.hasNonNegativeSize(file?.stat?.size)) {
      return false;
    }
    return this.cache.normalizeMtime(entry.sourceMtime) === this.cache.normalizeMtime(file.stat.mtime) && Number(entry.sourceSize) === Number(file.stat.size);
  }

  isSha256(value: string | null | undefined): value is string {
    return /^[a-f0-9]{64}$/i.test(value || "");
  }

  async fileHashMatches(filePath: string, expectedSha256: string | null | undefined) {
    if (expectedSha256 === undefined || expectedSha256 === null || expectedSha256 === "") {
      return true;
    }
    if (!this.cache.isSha256(expectedSha256)) {
      return false;
    }
    const normalizedPath = this.cache.normalizeVaultPath(filePath);
    if (!normalizedPath) {
      return false;
    }
    try {
      const actualSha256 = await this.cache.ports.fs.runBufferedOperation(async (token) =>
        await this.cache.ports.hash.fileSha256Hex(normalizedPath, token)
      );
      return actualSha256.toLowerCase() === expectedSha256.toLowerCase();
    } catch (error) {
      console.warn(getLogTag(this.cache), "Cache content-identity check failed:", normalizedPath, error);
      return false;
    }
  }

  processedMatchesCurrentFile(entry: CacheEntry, file: CacheFileIdentity) {
    if (!this.cache.hasFiniteNumber(entry.processedMtime) || !this.cache.hasNonNegativeSize(entry.processedSize) || !this.cache.hasFiniteNumber(file?.stat?.mtime) || !this.cache.hasNonNegativeSize(file?.stat?.size)) {
      return false;
    }
    return this.cache.normalizeMtime(entry.processedMtime) === this.cache.normalizeMtime(file.stat.mtime) && Number(entry.processedSize) === Number(file.stat.size);
  }

  async outputMatchesEntry(entry: CacheEntry) {
    const metadata = await this.cache.getOutputMetadata(entry.outputPath);
    if (!metadata) {
      return false;
    }
    if (!this.cache.hasNonNegativeSize(entry.outputSize) || !this.cache.hasFiniteNumber(entry.outputMtime)) {
      return false;
    }
    if (!entry.outputSha256) {
      return metadata.outputSize === Number(entry.outputSize)
        && metadata.outputMtime === this.cache.normalizeMtime(entry.outputMtime);
    }
    return await this.cache.fileHashMatches(metadata.outputPath, entry.outputSha256);
  }

  isLegacyEntry(entry: CacheEntry) {
    return this.cache.getCacheEntryState(entry) === "processed" && entry.sourceMtime === undefined && entry.sourceSize === undefined && entry.processedMtime === undefined && entry.processedSize === undefined;
  }

  async entryMatchesCurrentFile(entry: CacheEntry, file: ImageFileLike) {
    if (!entry || !file?.stat) {
      return false;
    }
    const state = this.cache.getCacheEntryState(entry);
    switch (state) {
      case "pending_move":
        return this.cache.sourceMatchesCurrentFile(entry, file)
          && await this.cache.fileHashMatches(file.path, entry.sourceSha256)
          && await this.cache.outputMatchesEntry(entry);
      case "moved": {
        if (!this.cache.hasFiniteNumber(entry.processedMtime) || !this.cache.hasNonNegativeSize(entry.processedSize)) {
          return false;
        }
        if (this.cache.isSha256(entry.outputSha256)) {
          return await this.cache.fileHashMatches(file.path, entry.outputSha256);
        }
        const hasNoOutputHash = entry.outputSha256 === undefined
          || entry.outputSha256 === null
          || entry.outputSha256 === "";
        return hasNoOutputHash && this.cache.processedMatchesCurrentFile(entry, file);
      }
      case "skipped":
      case "skipped_identical":
        if (!this.cache.sourceMatchesCurrentFile(entry, file) || !this.cache.skippedSettingsMatch(entry, file)) {
          return false;
        }
        if (!entry.sourceSha256 && entry.md5 && /^[a-f0-9]{32}$/i.test(entry.md5)) {
          return (await this.cache.getFileMd5(file)).toLowerCase() === entry.md5.toLowerCase();
        }
        return await this.cache.fileHashMatches(file.path, entry.sourceSha256);
      case "processed":
        if (this.cache.processedMatchesCurrentFile(entry, file)) {
          return await this.cache.fileHashMatches(file.path, entry.outputSha256);
        }
        if (this.cache.sourceMatchesCurrentFile(entry, file)) {
          return await this.cache.fileHashMatches(file.path, entry.sourceSha256);
        }
        return false;
    }
    return false;
  }

  isSettingsSensitiveSkipReason(skipReason: string | undefined) {
    return skipReason === "pngquant_quality_failed" || skipReason === "mozjpeg_failed" || skipReason === "compressed_not_smaller" || skipReason === "too_large";
  }

  skippedSettingsMatch(entry: CacheEntry, file: ImageFileLike) {
    if (!entry.compressionSettingsKey) {
      return !this.cache.isSettingsSensitiveSkipReason(entry.skipReason);
    }
    if (typeof this.cache.compressionSettingsProvider !== "function") {
      return true;
    }
    const currentKey = this.cache.compressionSettingsProvider(file, entry.skipReason);
    return entry.compressionSettingsKey === currentKey;
  }
}
