import type { Cache } from "../cache";
import { getCacheTempFilePath, LEGACY_CACHE_FILE_NAME } from "../cache-file-names";
import type { ReplaceFileOptions } from "../platform/ports";
import type { CacheMutationRevision } from "../types";
import { getErrorCode, getLogTag, randomHexSuffix, randomHexSuffixSync } from "../utils";

export type CacheWriteOptions = {
  mergeDiskEntries?: boolean;
  // Access-only snapshots may update surviving entries but must never recreate
  // a key removed by an authoritative compaction in another instance.
  existingEntriesOnly?: boolean;
  // Authoritative writes (e.g. clearCache) must NOT merge disk entries even when coalesced with a
  // concurrent additive save — they intentionally overwrite the whole cache.
  authoritative?: boolean;
  // undefined means no caller CAS; null means the cache must still be absent.
  expectedRevision?: string | null;
  requiredEntryMutation?: {
    cacheKey: string;
    revision: CacheMutationRevision;
    signature: string;
  };
};

export type PendingCacheWrite = {
  version: 1;
  ownerId: string;
  createdAt: number;
  mergeDiskEntries: boolean;
  existingEntriesOnly: boolean;
  expectedRevision: string | null;
  acceptedRevisions: Array<string | null>;
  data: string;
};

const CACHE_TEMP_STALE_MS = 5 * 60_000;
const CACHE_TEMP_FILE_PATTERN = /^\.tinyLocal-cache-\d+-(\d+)-[a-f0-9]{32}\.tmp$/i;
const PENDING_CACHE_FILE_PATTERN = /^\.tinyLocal-cache-pending-\d+-(\d+)-[a-f0-9]{32}\.json$/i;

// Cache owns live state and schedules writes. This service publishes a single
// validated revision and recovers pending shutdown journals through the same path.
export class CacheStorage {
  constructor(private readonly cache: Cache) {}

  getStaleCacheTempTimestamp(fileName: string, now = Date.now()) {
    const targetName = this.cache.cacheFile.replace(/\\/g, "/").split("/").pop() || LEGACY_CACHE_FILE_NAME;
    const escapedTargetName = targetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const currentPattern = new RegExp(`^\\.?${escapedTargetName}\\.tinylocal-(?:recovery-)?(\\d+)-[a-f0-9]{32}\\.tmp$`, "i");
    const match = CACHE_TEMP_FILE_PATTERN.exec(fileName) || currentPattern.exec(fileName);
    const timestamp = Number(match?.[1]);
    return Number.isFinite(timestamp) && timestamp > 0 && now - timestamp >= CACHE_TEMP_STALE_MS ? timestamp : null;
  }
  async cleanupOrphanedTempFiles() {
    const cacheDir = this.cache.ports.fs.dirnamePath(this.cache.cacheFile);
    const lock = await this.cache.acquireCacheWriteLock();
    if (!lock) {
      return;
    }
    try {
      const entries = await this.cache.ports.fs.listNames(cacheDir).catch((error: unknown) => {
        if (getErrorCode(error) !== "ENOENT") {
          console.warn(getLogTag(this.cache), "Orphan cache temp scan failed:", error);
        }
        return [] as string[];
      });
      for (const fileName of entries) {
        if (this.cache.getStaleCacheTempTimestamp(fileName) === null || !await this.cache.renewAndValidateCacheWriteLock(lock)) {
          continue;
        }
        try {
          const tempPath = this.cache.ports.fs.joinPath(cacheDir, fileName);
          const expectedSha256 = await this.cache.ports.hash.fileSha256Hex(tempPath);
          const result = await this.cache.ports.fs.removeFileIfUnchanged(tempPath, expectedSha256);
          if (result.retainedConflictPath) {
            console.warn(getLogTag(this.cache), "Orphan cache temp cleanup conflict retained:", result.retainedConflictPath);
          }
        } catch (error) {
          if (getErrorCode(error) !== "ENOENT") {
            console.warn(getLogTag(this.cache), "Orphan cache temp cleanup failed:", fileName, error);
          }
        }
      }
    } catch (error) {
      console.warn(getLogTag(this.cache), "Orphan cache temp cleanup failed:", error);
    } finally {
      await this.cache.releaseCacheWriteLock(lock);
    }
  }
  // fsync is unsupported on some network/virtual filesystems; the atomic
  // rename still guarantees readers never observe a torn cache file. The
  // platform port swallows those errors (LLL2-A-6 durability best effort).
  async fsyncPathBestEffort(filePath: string) {
    await this.cache.ports.fs.fsyncBestEffort(filePath);
  }
  async unlinkTempFileWithRetry(tempFile: string, expectedSha256: string, context: string) {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await this.cache.ports.fs.removeFileIfUnchanged(tempFile, expectedSha256);
        if (result.removed) {
          return true;
        }
        console.warn(getLogTag(this.cache), `Temporary cache cleanup retained a changed file after ${context}:`, result.retainedConflictPath || tempFile);
        return false;
      } catch (error) {
        if (getErrorCode(error) === "ENOENT") {
          return true;
        }
        lastError = error;
        await this.cache.sleepForCacheLock(25 * (attempt + 1));
      }
    }
    console.warn(getLogTag(this.cache), `Temporary cache cleanup failed after ${context}:`, lastError);
    return false;
  }
  isRetriableCacheRenameError(error: unknown) {
    const code = getErrorCode(error);
    return code === "EPERM" || code === "EACCES" || code === "EBUSY";
  }
  async renameCacheFileWithRetry(
    tempFile: string,
    targetFile: string,
    replaceOptions: ReplaceFileOptions,
    canCommit: () => Promise<boolean> = async () => true
  ) {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      if (!await canCommit()) {
        return false;
      }
      try {
        await this.cache.ports.fs.replaceFile(tempFile, targetFile, replaceOptions);
        return true;
      } catch (error) {
        if (!this.cache.isRetriableCacheRenameError(error)) {
          if (!await canCommit()) {
            return false;
          }
          throw error;
        }
        lastError = error;
        await this.cache.sleepForCacheLock(25 * (attempt + 1));
      }
    }
    throw lastError;
  }
  persistPendingCacheWriteSync(
    data: string,
    mergeDiskEntries: boolean,
    existingEntriesOnly: boolean,
    expectedRevision: string | null,
    acceptedRevisions: Array<string | null> = [expectedRevision]
  ) {
    const syncFs = this.cache.requireSyncFs();
    const createdAt = Date.now();
    const finalPath = this.cache.getPendingCacheWritePath(createdAt, randomHexSuffixSync());
    const stagedPath = `${finalPath}.stage-${randomHexSuffixSync()}`;
    const payload: PendingCacheWrite = {
      version: 1,
      ownerId: this.cache.cacheLockOwnerId,
      createdAt,
      mergeDiskEntries,
      existingEntriesOnly,
      expectedRevision,
      acceptedRevisions: [...new Set([expectedRevision, ...acceptedRevisions])],
      data
    };
    try {
      syncFs.writeTextSync(stagedPath, JSON.stringify(payload));
      syncFs.fsyncBestEffortSync(stagedPath);
      syncFs.replaceFileSync(stagedPath, finalPath);
      return true;
    } catch (error) {
      // No sync conditional-delete primitive exists. Retain a possibly partial
      // stage instead of deleting a path that another process may have replaced.
      console.error(getLogTag(this.cache), "Pending cache journal publication failed:", error);
      return false;
    }
  }
  async writeCacheFileAtomic(data: string, shouldCommit: () => boolean = () => true, options: CacheWriteOptions = {}) {
    const cacheDir = this.cache.ports.fs.dirnamePath(this.cache.cacheFile);
    await this.cache.ports.fs.mkdir(cacheDir);
    const processTextAtomically = this.cache.ports.fs.processTextAtomically;
    if (processTextAtomically) {
      if (!shouldCommit()) {
        return false;
      }
      const initialData = this.cache.serializeForDisk(this.cache.getEmptyCacheData());
      const existedBefore = await this.cache.ports.fs.exists(this.cache.cacheFile);
      let committed = false;
      await processTextAtomically(this.cache.cacheFile, initialData, (currentData) => {
        if (!shouldCommit()) {
          return currentData;
        }
        if (Object.prototype.hasOwnProperty.call(options, "expectedRevision")) {
          const revisionMatches = options.expectedRevision === null
            ? !existedBefore && currentData === initialData
            : options.expectedRevision === this.cache.getCacheRevision(currentData);
          if (!revisionMatches) {
            return currentData;
          }
        }
        const finalData = options.mergeDiskEntries
          ? this.cache.buildMergedCachePayload(data, currentData, options.existingEntriesOnly === true)
          : data;
        if (options.requiredEntryMutation && !this.cache.cachePayloadContainsRequiredMutation(finalData, options.requiredEntryMutation)) {
          return currentData;
        }
        committed = true;
        return finalData;
      });
      return committed;
    }
    const lock = await this.cache.acquireCacheWriteLock();
    if (!lock) {
      return false;
    }
    let staged: { path: string; sha256: string } | null = null;
    try {
      const randomSuffix = await randomHexSuffix();
      const tempFile = getCacheTempFilePath(this.cache.ports.fs, this.cache.cacheFile, this.cache.ports.runtime.instanceId, Date.now(), randomSuffix);
      if (!shouldCommit()) {
        return false;
      }
      const observedRawData = await this.cache.readCacheRawIfPresent();
      if (!this.cache.cacheRevisionMatches(options, observedRawData)) {
        return false;
      }
      const finalData = options.mergeDiskEntries
        ? this.cache.buildMergedCachePayload(
            data,
            observedRawData ?? this.cache.serializeForDisk(this.cache.getEmptyCacheData()),
            options.existingEntriesOnly === true
          )
        : data;
      if (options.requiredEntryMutation && !this.cache.cachePayloadContainsRequiredMutation(finalData, options.requiredEntryMutation)) {
        return false;
      }
      const finalDataSha256 = this.cache.ports.hash.sha256Hex(finalData);
      staged = { path: tempFile, sha256: finalDataSha256 };
      await this.cache.ports.fs.writeText(tempFile, finalData);
      if (!shouldCommit()) {
        await this.cache.unlinkTempFileWithRetry(tempFile, finalDataSha256, "cancelled commit");
        return false;
      }
      // LLL2-A-6: flush temp contents to disk before the rename so a power loss
      // immediately after rename cannot surface a zero-length / torn cache file.
      await this.cache.fsyncPathBestEffort(tempFile);
      const observedRevision = this.cache.getCacheRevision(observedRawData);
      if (!shouldCommit()
        || !await this.cache.renewAndValidateCacheWriteLock(lock)
        || this.cache.getCacheRevision(await this.cache.readCacheRawIfPresent()) !== observedRevision) {
        await this.cache.unlinkTempFileWithRetry(tempFile, finalDataSha256, "lost lease or cache revision");
        return false;
      }
      const committed = await this.cache.renameCacheFileWithRetry(
        tempFile,
        this.cache.cacheFile,
        {
          ...(observedRevision ? { expectedTargetSha256: observedRevision } : {}),
          expectedTargetMissing: observedRevision === null,
          allowMissingTarget: observedRevision === null,
          expectedStagedSha256: finalDataSha256,
          canCommit: shouldCommit
        },
        async () => shouldCommit()
          && await this.cache.renewAndValidateCacheWriteLock(lock)
          && this.cache.getCacheRevision(await this.cache.readCacheRawIfPresent()) === observedRevision
      );
      if (!committed) {
        await this.cache.unlinkTempFileWithRetry(tempFile, finalDataSha256, "lost commit fence");
      }
      return committed;
    } catch (error) {
      if (staged) await this.cache.unlinkTempFileWithRetry(staged.path, staged.sha256, "failed atomic write");
      throw error;
    } finally {
      await this.cache.releaseCacheWriteLock(lock);
    }
  }
  getPendingCacheWritePath(createdAt: number, randomSuffix: string) {
    return this.cache.ports.fs.joinPath(
      this.cache.ports.fs.dirnamePath(this.cache.cacheFile),
      `.tinyLocal-cache-pending-${this.cache.ports.runtime.instanceId}-${createdAt}-${randomSuffix}.json`
    );
  }
  parsePendingCacheWrite(fileName: string, rawData: string): PendingCacheWrite | null {
    const match = PENDING_CACHE_FILE_PATTERN.exec(fileName);
    if (!match) {
      return null;
    }
    try {
      const parsed = this.cache.parseCacheJson(rawData);
      if (!this.cache.isPlainRecord(parsed)) {
        return null;
      }
      const createdAt = Number(parsed["createdAt"]);
      const expectedRevision = parsed["expectedRevision"];
      const data = parsed["data"];
      const ownerId = parsed["ownerId"];
      const mergeDiskEntries = parsed["mergeDiskEntries"];
      const rawExistingEntriesOnly = parsed["existingEntriesOnly"];
      const existingEntriesOnly = rawExistingEntriesOnly === undefined ? false : rawExistingEntriesOnly;
      const rawAcceptedRevisions = parsed["acceptedRevisions"];
      const acceptedRevisions = rawAcceptedRevisions === undefined ? [expectedRevision] : rawAcceptedRevisions;
      if (parsed["version"] !== 1
        || createdAt !== Number(match[1])
        || !Number.isFinite(createdAt) || createdAt <= 0
        || typeof ownerId !== "string" || !ownerId
        || typeof mergeDiskEntries !== "boolean"
        || typeof existingEntriesOnly !== "boolean"
        || typeof data !== "string"
        || !Array.isArray(acceptedRevisions)
        || acceptedRevisions.length === 0
        || acceptedRevisions.some((revision) => revision !== null && (typeof revision !== "string" || !/^[a-f0-9]{64}$/i.test(revision)))
        || (expectedRevision !== null && (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/i.test(expectedRevision)))) {
        return null;
      }
      // Validate the snapshot now; malformed journals remain for diagnosis and
      // never reach the authoritative cache path.
      this.cache.validateStoredCache(this.cache.parseCacheJson(data));
      return {
        version: 1,
        ownerId,
        createdAt,
        mergeDiskEntries,
        existingEntriesOnly,
        expectedRevision,
        acceptedRevisions: [...new Set(acceptedRevisions as Array<string | null>)],
        data
      };
    } catch (error) {
      void error;
      return null;
    }
  }
  pendingRevisionMatches(pending: PendingCacheWrite, revision: string | null) {
    return pending.acceptedRevisions.includes(revision);
  }
  async recoverPendingCacheWrites() {
    const cacheDir = this.cache.ports.fs.dirnamePath(this.cache.cacheFile);
    let fileNames: string[];
    try {
      fileNames = (await this.cache.ports.fs.listNames(cacheDir)).filter((name) => PENDING_CACHE_FILE_PATTERN.test(name)).sort();
    } catch (error) {
      if (getErrorCode(error) !== "ENOENT") {
        console.warn(getLogTag(this.cache), "Pending cache journal scan failed:", error);
      }
      return;
    }
    for (const fileName of fileNames) {
      try {
        const journalPath = this.cache.ports.fs.joinPath(cacheDir, fileName);
        const journalData = await this.cache.ports.fs.readText(journalPath);
        const journalSha256 = this.cache.ports.hash.sha256Hex(journalData);
        const pending = this.cache.parsePendingCacheWrite(fileName, journalData);
        if (!pending) {
          console.warn(getLogTag(this.cache), "Invalid pending cache journal retained:", fileName);
          continue;
        }
        const currentRevision = this.cache.getCacheRevision(await this.cache.readCacheRawIfPresent());
        if (!pending.mergeDiskEntries && !this.cache.pendingRevisionMatches(pending, currentRevision)) {
          await this.cache.ports.fs.removeFileIfUnchanged(journalPath, journalSha256);
          continue;
        }
        const committed = await this.cache.writeCacheFileAtomic(pending.data, () => true, {
          mergeDiskEntries: pending.mergeDiskEntries,
          existingEntriesOnly: pending.existingEntriesOnly,
          ...(!pending.mergeDiskEntries ? { expectedRevision: currentRevision } : {})
        });
        if (committed) {
          await this.cache.ports.fs.removeFileIfUnchanged(journalPath, journalSha256);
          continue;
        }
        if (!pending.mergeDiskEntries && !this.cache.pendingRevisionMatches(pending, this.cache.getCacheRevision(await this.cache.readCacheRawIfPresent()))) {
          await this.cache.ports.fs.removeFileIfUnchanged(journalPath, journalSha256);
        }
      } catch (error) {
        if (getErrorCode(error) === "ENOENT") {
          continue;
        }
        console.warn(getLogTag(this.cache), "Pending cache journal recovery deferred:", fileName, error);
      }
      break;
    }
  }
  recoverPendingCacheWritesSync() {
    const syncFs = this.cache.requireSyncFs();
    const cacheDir = this.cache.ports.fs.dirnamePath(this.cache.cacheFile);
    if (!syncFs.existsSync(cacheDir)) {
      return;
    }
    const fileNames = syncFs.listNamesSync(cacheDir).filter((name) => PENDING_CACHE_FILE_PATTERN.test(name)).sort();
    for (const fileName of fileNames) {
      try {
        const journalPath = this.cache.ports.fs.joinPath(cacheDir, fileName);
        const pending = this.cache.parsePendingCacheWrite(fileName, syncFs.readTextSync(journalPath));
        if (!pending) {
          console.warn(getLogTag(this.cache), "Invalid pending cache journal retained:", fileName);
          continue;
        }
        const currentRevision = this.cache.getCacheRevision(this.cache.readCacheRawIfPresentSync());
        if (!pending.mergeDiskEntries && !this.cache.pendingRevisionMatches(pending, currentRevision)) {
          continue;
        }
        const committed = this.cache.writeCacheFileSyncAtomic(pending.data, {
          mergeDiskEntries: pending.mergeDiskEntries,
          existingEntriesOnly: pending.existingEntriesOnly,
          ...(!pending.mergeDiskEntries ? { expectedRevision: currentRevision } : {})
        });
        if (committed) {
          continue;
        }
      } catch (error) {
        if (getErrorCode(error) === "ENOENT") {
          continue;
        }
        console.warn(getLogTag(this.cache), "Pending cache journal recovery deferred:", fileName, error);
      }
      break;
    }
  }
}
