import * as obsidian from "obsidian";
import { getBackupStoragePaths } from "./backup-storage";
import { LEGACY_CACHE_FILE_NAME } from "./cache-file-names";
import type { FsLease, FsSyncPort, PlatformPorts, ReplaceFileOptions } from "./platform/ports";
import { CacheBackupStore, type CacheRestorePreview } from "./services/cache-backup-store";
import { inspectCacheHistory, type CacheDiagnosticsOptions } from "./services/cache-diagnostics";
import { CacheStorage, type CacheWriteOptions, type PendingCacheWrite } from "./services/cache-storage";
import { CacheFreshness, type CacheFileIdentity } from "./services/cache-freshness";
import { CacheRecords } from "./services/cache-records";
import { CachePathIndex } from "./services/cache-path-index";
import { CacheCompaction } from "./services/cache-compaction";
import type { CacheData, CacheEntry, CacheEntryState, CacheMutationRevision, CachePathEntries, CompressionArtifactContext, FileStatsLike, FreshCacheEntry, ImageFileLike, TimerHandle } from "./types";
import { getErrorCode, getLogTag, getVaultFileByPath, isSafeVaultRelativePath, normalizeVaultPath, normalizeVaultPathForComparison, randomHexSuffixSync, vaultPathsEqual } from "./utils";

type PendingMoveIdentity = CacheFileIdentity & {
  sourceSha256: string;
  outputSha256: string;
};

type MoveCacheEntryIdentity = {
  cacheKey: string;
  outputSha256: string;
};

type CacheApp = obsidian.App & {
  manifest?: {
    dir?: string;
  };
};

type CacheWriteLock = FsLease;

const CACHE_WRITE_LOCK_TIMEOUT_MS = 5_000;
const CACHE_WRITE_LOCK_RETRY_MS = 50;

export class Cache {
  private readonly storage = new CacheStorage(this);
  private readonly records = new CacheRecords(this);
  private readonly freshness = new CacheFreshness(this);
  private readonly pathIndex = new CachePathIndex(this);
  CACHE_VERSION: string;
  app: CacheApp;
  readonly ports: PlatformPorts;
  cacheFile: string;
  cacheBackupsDir: string;
  cacheData: CacheData;
  lastLoadError: unknown;
  brokenCacheBackupPath: string | null;
  compressionSettingsProvider: ((file: ImageFileLike, skipReason?: string) => string | null) | null;
  isUnloadingProvider: (() => boolean) | null;
  isBusyProvider?: () => boolean;
  saveCacheDelayMs: number;
  saveCacheTimer: TimerHandle | null;
  saveCachePromise: Promise<boolean> | null;
  saveCacheResolve: ((committed: boolean) => void) | null;
  activeWritePromise: Promise<boolean> | null;
  activeWriteMergeDiskEntries: boolean;
  activeWriteExistingEntriesOnly: boolean;
  cacheWriteToken: number;
  syncFlushToken: number;
  acceptingWrites: boolean;
  backupStore: CacheBackupStore;
  compaction: CacheCompaction;
  lastInvalidMtimeFallback: number;
  cacheLockOwnerId: string;
  pendingSaveMergeDiskEntries: boolean;
  pendingSaveExistingEntriesOnly: boolean;
  pendingSaveAuthoritative: boolean;
  lastAccessSaveIntervalMs: number;
  lastAccessSaveAt: number;
  lastAccessSavePromise: Promise<void> | null;

  constructor(app: CacheApp, cacheBackupsDir: string | undefined, ports: PlatformPorts) {
    this.CACHE_VERSION = "2.0.0";
    this.app = app;
    this.ports = ports;
    const manifestDir = app.manifest?.dir;
    const configDir = app.vault.configDir;
    const cacheDir = normalizeVaultPath(manifestDir || `${configDir}/plugins/local-image-compress`);
    if (cacheDir && !isSafeVaultRelativePath(cacheDir)) {
      throw new Error(`Plugin cache directory is outside the vault: ${cacheDir}`);
    }
    this.cacheFile = ports.fs.joinPath(cacheDir, LEGACY_CACHE_FILE_NAME);
    this.cacheBackupsDir = normalizeVaultPath(cacheBackupsDir ?? getBackupStoragePaths(ports.fs).cacheBackups);
    if (!isSafeVaultRelativePath(this.cacheBackupsDir)) {
      throw new Error(`Cache backup directory is outside the vault: ${this.cacheBackupsDir}`);
    }
    this.cacheData = {
      entries: {},
      version: this.CACHE_VERSION
    };
    this.lastLoadError = null;
    this.brokenCacheBackupPath = null;
    this.compressionSettingsProvider = null;
    this.isUnloadingProvider = null;
    this.saveCacheDelayMs = 50;
    this.saveCacheTimer = null;
    this.saveCachePromise = null;
    this.saveCacheResolve = null;
    this.activeWritePromise = null;
    this.activeWriteMergeDiskEntries = false;
    this.activeWriteExistingEntriesOnly = false;
    this.cacheWriteToken = 0;
    this.syncFlushToken = 0;
    this.acceptingWrites = true;
    this.backupStore = new CacheBackupStore(this);
    this.compaction = new CacheCompaction(this);
    this.lastInvalidMtimeFallback = 0;
    this.cacheLockOwnerId = `${ports.runtime.instanceId}-${Date.now()}-${randomHexSuffixSync()}`;
    this.pendingSaveMergeDiskEntries = true;
    this.pendingSaveExistingEntriesOnly = false;
    this.pendingSaveAuthoritative = false;
    this.lastAccessSaveIntervalMs = 60_000;
    this.lastAccessSaveAt = 0;
    this.lastAccessSavePromise = null;
  }
  isAcceptingWrites() {
    return this.acceptingWrites && !this.backupStore.restoreInProgress && !this.isUnloadingProvider?.();
  }
  // The sync facet exists only on desktop; sync cache paths are unreachable on
  // mobile (locks disabled, unload flush falls back to async there).
  requireSyncFs(): FsSyncPort {
    const syncFs = this.ports.fs.sync;
    if (!syncFs) {
      throw new Error("Synchronous cache filesystem is unavailable on this platform");
    }
    return syncFs;
  }
  lockWritesForUnload() {
    this.acceptingWrites = false;
  }
  getEmptyCacheData() {
    return {
      entries: {},
      tombstones: {},
      version: this.CACHE_VERSION
    };
  }
  serializeForDisk(data: unknown = this.cacheData) {
    return JSON.stringify(data);
  }
  getCacheLockFile() {
    return `${this.cacheFile}.lock`;
  }
  async sleepForCacheLock(delayMs: number) {
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
  }
  async acquireCacheWriteLock(timeoutMs = CACHE_WRITE_LOCK_TIMEOUT_MS): Promise<CacheWriteLock | null> {
    const leasePort = this.ports.fs.lease;
    if (!leasePort) {
      return null;
    }
    const lease = await leasePort.acquire(this.getCacheLockFile(), this.cacheLockOwnerId, timeoutMs, CACHE_WRITE_LOCK_RETRY_MS);
    if (!lease) {
      console.warn(getLogTag(this), "Could not acquire cache write lease; skipping cache write to avoid multi-instance corruption");
    }
    return lease;
  }
  async renewAndValidateCacheWriteLock(lock: CacheWriteLock) {
    const leasePort = this.ports.fs.lease;
    return !!leasePort && await leasePort.renew(lock) && await leasePort.validate(lock);
  }
  async releaseCacheWriteLock(lock: CacheWriteLock | null) {
    if (!lock) {
      return;
    }
    try {
      await this.ports.fs.lease?.release(lock);
    } catch (error) {
      if (getErrorCode(error) !== "ENOENT") {
        console.warn(getLogTag(this), "Cache write lock release failed:", error);
      }
    }
  }
  getMutationRevision(value: unknown): CacheMutationRevision | null {
    return this.records.getMutationRevision(value);
  }
  compareMutationRevisions(left: CacheMutationRevision | null, right: CacheMutationRevision | null) {
    return this.records.compareMutationRevisions(left, right);
  }
  compareEntryMutations(left: CacheEntry, right: CacheEntry) {
    return this.records.compareEntryMutations(left, right);
  }
  nextMutationRevision(...candidates: Array<CacheMutationRevision | CacheEntry | null | undefined>): CacheMutationRevision {
    let counter = 0;
    for (const candidate of candidates) {
      const revision = candidate && "counter" in candidate
        ? this.getMutationRevision(candidate)
        : this.getMutationRevision(candidate?.mutationRevision);
      counter = Math.max(counter, revision?.counter || 0);
    }
    return { counter: counter + 1, ownerId: this.cacheLockOwnerId };
  }
  stampEntryMutation(entry: CacheEntry, previousEntry?: CacheEntry, tombstone?: CacheMutationRevision) {
    entry.mutationRevision = this.nextMutationRevision(previousEntry, tombstone);
    return entry;
  }
  getCacheTombstones(data: CacheData) {
    return this.records.getCacheTombstones(data);
  }
  setMutatedCacheEntry(cacheKey: string, entry: CacheEntry) {
    const tombstones = (this.cacheData.tombstones ??= {});
    this.stampEntryMutation(entry, this.cacheData.entries[cacheKey], tombstones[cacheKey]);
    this.pathIndex.write(cacheKey, entry);
    delete tombstones[cacheKey];
    return entry;
  }
  tombstoneCacheEntry(cacheKey: string) {
    const currentEntry = this.cacheData.entries[cacheKey];
    const tombstones = (this.cacheData.tombstones ??= {});
    tombstones[cacheKey] = this.nextMutationRevision(currentEntry, tombstones[cacheKey]);
    this.pathIndex.write(cacheKey, undefined);
    return tombstones[cacheKey];
  }
  mergeCacheEntries(diskEntries: Record<string, CacheEntry>, nextEntries: Record<string, CacheEntry>, existingEntriesOnly = false) {
    return this.records.mergeCacheEntries(diskEntries, nextEntries, existingEntriesOnly);
  }
  mergeCacheTombstones(
    diskTombstones: Record<string, CacheMutationRevision>,
    nextTombstones: Record<string, CacheMutationRevision>,
    existingEntriesOnly = false
  ) {
    return this.records.mergeCacheTombstones(diskTombstones, nextTombstones, existingEntriesOnly);
  }
  buildMergedCachePayload(nextRawData: string, diskRawData: string, existingEntriesOnly = false) {
    return this.records.buildMergedCachePayload(nextRawData, diskRawData, existingEntriesOnly);
  }
  parseCacheJson(text: string): unknown {
    return this.records.parseCacheJson(text);
  }
  getCacheRevision(rawData: string | null) {
    return rawData === null ? null : this.ports.hash.sha256Hex(rawData);
  }
  cachePayloadContainsRequiredMutation(rawData: string, required: NonNullable<CacheWriteOptions["requiredEntryMutation"]>) {
    const entry = this.normalizeCacheData(this.parseCacheJson(rawData)).data.entries[required.cacheKey];
    const revision = this.getMutationRevision(entry?.mutationRevision);
    return !!entry
      && !!revision
      && this.compareMutationRevisions(revision, required.revision) === 0
      && this.getEntryMutationSignature(entry) === required.signature;
  }
  cacheRevisionMatches(options: CacheWriteOptions, rawData: string | null) {
    if (!Object.prototype.hasOwnProperty.call(options, "expectedRevision")) {
      return true;
    }
    return options.expectedRevision === this.getCacheRevision(rawData);
  }
  async readCacheRawIfPresent() {
    try {
      return await this.ports.fs.readText(this.cacheFile);
    } catch (error) {
      if (getErrorCode(error) === "ENOENT") {
        return null;
      }
      throw error;
    }
  }
  readCacheRawIfPresentSync() {
    try {
      return this.requireSyncFs().readTextSync(this.cacheFile);
    } catch (error) {
      if (getErrorCode(error) === "ENOENT") {
        return null;
      }
      throw error;
    }
  }
  isPlainRecord(value: unknown): value is Record<string, unknown> {
    return this.records.isPlainRecord(value);
  }
  cloneCacheValue(value: unknown): unknown {
    return this.records.cloneCacheValue(value);
  }
  clonePlainRecord(value: Record<string, unknown>) {
    return this.records.clonePlainRecord(value);
  }
  isCacheEntryState(value: unknown): value is CacheEntryState {
    return this.records.isCacheEntryState(value);
  }
  getLegacyCacheFlag(entry: CacheEntry, key: "moved" | "skipped") {
    return this.records.getLegacyCacheFlag(entry, key);
  }
  getLegacyCacheNumber(entry: CacheEntry, key: "movedAt") {
    return this.records.getLegacyCacheNumber(entry, key);
  }
  inferCacheEntryState(entry: CacheEntry): CacheEntryState {
    return this.records.inferCacheEntryState(entry);
  }
  getCacheEntryState(entry: CacheEntry): CacheEntryState {
    return this.records.getCacheEntryState(entry);
  }
  stripLegacyCacheStateFields(entry: CacheEntry) {
    return this.records.stripLegacyCacheStateFields(entry);
  }
  normalizeCacheEntrySkipReason(entry: CacheEntry) {
    return this.records.normalizeCacheEntrySkipReason(entry);
  }
  normalizeCacheEntryState(entry: CacheEntry) {
    return this.records.normalizeCacheEntryState(entry);
  }
  createBrokenCacheCopySync(error: unknown, expectedRevision: string | null) {
    this.lastLoadError = error;
    this.brokenCacheBackupPath = null;
    this.logCacheLoadFailure(error);
    try {
      const syncFs = this.requireSyncFs();
      if (!syncFs.existsSync(this.cacheFile)) {
        return false;
      }
      const backupPath = this.backupStore.getBrokenCacheBackupPath();
      syncFs.mkdirSync(this.ports.fs.dirnamePath(backupPath));
      syncFs.copyFileSync(this.cacheFile, backupPath, { exclusive: true });
      if (this.getCacheRevision(syncFs.readTextSync(backupPath)) !== expectedRevision) {
        return false;
      }
      this.brokenCacheBackupPath = backupPath;
      return this.persistPendingCacheWriteSync(
        this.serializeForDisk(this.getEmptyCacheData()),
        false,
        false,
        expectedRevision
      );
    } catch (copyError) {
      console.error(getLogTag(this), "Broken cache recovery failed:", copyError);
      throw copyError;
    }
  }
  async createBrokenCacheCopy(error: unknown, expectedRevision: string | null) {
    this.lastLoadError = error;
    this.brokenCacheBackupPath = null;
    this.logCacheLoadFailure(error);
    try {
      if (!await this.ports.fs.exists(this.cacheFile)) {
        return false;
      }
      const backupPath = this.backupStore.getBrokenCacheBackupPath();
      await this.ports.fs.mkdir(this.ports.fs.dirnamePath(backupPath));
      await this.ports.fs.copyFile(this.cacheFile, backupPath, { exclusive: true });
      if (this.getCacheRevision(await this.ports.fs.readText(backupPath)) !== expectedRevision) {
        if (this.getCacheRevision(await this.readCacheRawIfPresent()) !== expectedRevision) {
          return false;
        }
        throw new Error("Broken cache recovery backup does not match the original");
      }
      this.brokenCacheBackupPath = backupPath;
      await this.backupStore.cleanupOldBrokenCacheCopies(this.ports.fs.dirnamePath(backupPath), backupPath);
      await this.backupStore.cleanupOldBrokenCacheCopies(this.ports.fs.dirnamePath(this.cacheFile));
      return await this.writeCacheFileAtomic(this.serializeForDisk(this.getEmptyCacheData()), () => true, {
        mergeDiskEntries: false,
        expectedRevision
      });
    } catch (copyError) {
      console.error(getLogTag(this), "Broken cache recovery failed:", copyError);
      throw copyError;
    }
  }
  writeCacheFileSyncAtomic(data: string, options: CacheWriteOptions = {}) {
    // Desktop has no crash-safe synchronous conditional-replace primitive.
    // The unload path therefore publishes this snapshot as a complete pending
    // journal below; a raw sync rename would reopen the final-fence race.
    void data;
    void options;
    return false;
  }
  getStaleCacheTempTimestamp(fileName: string, now = Date.now()) {
    return this.storage.getStaleCacheTempTimestamp(fileName, now);
  }
  cleanupOrphanedTempFilesSync() {
    // The sync port has no identity-bound delete. Retain stale artifacts here;
    // the normal async startup pass removes their exact content revisions.
  }
  async cleanupOrphanedTempFiles() {
    return await this.storage.cleanupOrphanedTempFiles();
  }
  async fsyncPathBestEffort(filePath: string) {
    return await this.storage.fsyncPathBestEffort(filePath);
  }
  async unlinkTempFileWithRetry(tempFile: string, expectedSha256: string, context: string) {
    return await this.storage.unlinkTempFileWithRetry(tempFile, expectedSha256, context);
  }
  isRetriableCacheRenameError(error: unknown) {
    return this.storage.isRetriableCacheRenameError(error);
  }
  async renameCacheFileWithRetry(
    tempFile: string,
    targetFile: string,
    replaceOptions: ReplaceFileOptions,
    canCommit: () => Promise<boolean> = async () => true
  ) {
    return await this.storage.renameCacheFileWithRetry(tempFile, targetFile, replaceOptions, canCommit);
  }
  persistPendingCacheWriteSync(
    data: string,
    mergeDiskEntries: boolean,
    existingEntriesOnly: boolean,
    expectedRevision: string | null,
    acceptedRevisions: Array<string | null> = [expectedRevision]
  ) {
    return this.storage.persistPendingCacheWriteSync(data, mergeDiskEntries, existingEntriesOnly, expectedRevision, acceptedRevisions);
  }
  async writeCacheFileAtomic(data: string, shouldCommit: () => boolean = () => true, options: CacheWriteOptions = {}) {
    return await this.storage.writeCacheFileAtomic(data, shouldCommit, options);
  }
  getPendingCacheWritePath(createdAt: number, randomSuffix: string) {
    return this.storage.getPendingCacheWritePath(createdAt, randomSuffix);
  }
  parsePendingCacheWrite(fileName: string, rawData: string): PendingCacheWrite | null {
    return this.storage.parsePendingCacheWrite(fileName, rawData);
  }
  pendingRevisionMatches(pending: PendingCacheWrite, revision: string | null) {
    return this.storage.pendingRevisionMatches(pending, revision);
  }
  async recoverPendingCacheWrites() {
    return await this.storage.recoverPendingCacheWrites();
  }
  validateStoredCache(parsed: unknown, label = "Cache") {
    return this.records.validateStoredCache(parsed, label);
  }
  private prepareStoredCache(parsed: unknown) {
    const stored = this.validateStoredCache(parsed);
    const migrated = this.normalizeCacheData(stored);
    const promotedLegacy = this.migrateLegacyProcessedEntries(migrated.data);
    return {
      data: migrated.data,
      changed: stored["version"] !== this.CACHE_VERSION || migrated.changed || promotedLegacy
    };
  }
  loadCacheSync() {
    this.lastLoadError = null;
    this.brokenCacheBackupPath = null;
    const syncFs = this.requireSyncFs();
    const cacheDir = this.ports.fs.dirnamePath(this.cacheFile);
    if (!syncFs.existsSync(cacheDir)) {
      syncFs.mkdirSync(cacheDir);
    }
    this.cleanupOrphanedTempFilesSync();
    this.recoverPendingCacheWritesSync();
    if (!syncFs.existsSync(this.cacheFile)) {
      const initialCache = this.getEmptyCacheData();
      this.cacheData = initialCache;
      if (!this.persistPendingCacheWriteSync(this.serializeForDisk(initialCache), false, false, null)) {
        console.warn(getLogTag(this), "Initial cache snapshot could not be preserved for async recovery");
      }
      return;
    }
    const data = syncFs.readTextSync(this.cacheFile);
    const observedRevision = this.getCacheRevision(data);
    let parsed: unknown;
    try {
      parsed = this.parseCacheJson(data);
    } catch (error) {
      if (!this.createBrokenCacheCopySync(error, observedRevision)) {
        throw new Error("Broken cache recovery could not be verified", { cause: error });
      }
      this.cacheData = this.getEmptyCacheData();
      return;
    }
    const migrated = this.prepareStoredCache(parsed);
    if (migrated.changed) {
      if (!this.createBackupSync(data)) {
        throw new Error("Cache migration stopped because the backup failed");
      }
      if (!this.persistPendingCacheWriteSync(this.serializeForDisk(migrated.data), false, false, observedRevision)) {
        throw new Error("Migrated cache snapshot could not be preserved for async recovery");
      }
    }
    this.cacheData = migrated.data;
  }
  recoverPendingCacheWritesSync() {
    return this.storage.recoverPendingCacheWritesSync();
  }
  async loadCache(retryCount = 0): Promise<void> {
    this.lastLoadError = null;
    this.brokenCacheBackupPath = null;
    const cacheDir = this.ports.fs.dirnamePath(this.cacheFile);
    await this.ports.fs.mkdir(cacheDir);
    await this.cleanupOrphanedTempFiles();
    await this.recoverPendingCacheWrites();
    if (!await this.ports.fs.exists(this.cacheFile)) {
      const initialCache = this.getEmptyCacheData();
      const created = await this.writeCacheFileAtomic(this.serializeForDisk(initialCache), () => true, {
        mergeDiskEntries: false,
        expectedRevision: null
      });
      if (!created && retryCount < 2) {
        return await this.loadCache(retryCount + 1);
      }
    }
    const data = await this.ports.fs.readText(this.cacheFile);
    const observedRevision = this.getCacheRevision(data);
    let parsed: unknown;
    try {
      parsed = this.parseCacheJson(data);
    } catch (error) {
      const recovered = await this.createBrokenCacheCopy(error, observedRevision);
      if (!recovered) {
        if (retryCount < 2) {
          return await this.loadCache(retryCount + 1);
        }
        throw new Error("Cache changed during recovery", { cause: error });
      }
      this.cacheData = this.getEmptyCacheData();
      return;
    }
    const migrated = this.prepareStoredCache(parsed);
    if (migrated.changed) {
      if (!await this.createBackup(data)) {
        if (retryCount < 2 && this.getCacheRevision(await this.readCacheRawIfPresent()) !== observedRevision) {
          return await this.loadCache(retryCount + 1);
        }
        throw new Error("Cache migration stopped because the backup failed");
      }
      const persisted = await this.writeCacheFileAtomic(this.serializeForDisk(migrated.data), () => true, {
        mergeDiskEntries: false,
        expectedRevision: observedRevision
      });
      if (!persisted) {
        if (retryCount < 2) {
          return await this.loadCache(retryCount + 1);
        }
        throw new Error("Cache migration could not be committed");
      }
    }
    this.cacheData = migrated.data;
  }
  setSaveCacheTimeout(callback: () => void, delay: number) {
    return window.setTimeout(callback, delay);
  }
  clearSaveCacheTimeout(timer: TimerHandle | null | undefined) {
    if (timer === null || timer === undefined) {
      return;
    }
    window.clearTimeout(timer as number);
  }
  async saveCache(options: CacheWriteOptions = {}) {
    if (!this.isAcceptingWrites()) {
      return false;
    }
    if (options.requiredEntryMutation || options.expectedRevision !== undefined) {
      if (this.saveCachePromise) {
        await this.flushPendingCacheSave();
      }
      return await this.queueCacheWrite(this.serializeForDisk(), options);
    }
    const mergeDiskEntries = options.mergeDiskEntries !== false;
    const existingEntriesOnly = options.existingEntriesOnly === true;
    const authoritative = options.authoritative === true;
    if (!this.saveCachePromise) {
      this.saveCachePromise = new Promise((resolve) => {
        this.saveCacheResolve = resolve;
      });
      this.pendingSaveMergeDiskEntries = mergeDiskEntries;
      this.pendingSaveExistingEntriesOnly = existingEntriesOnly;
      this.pendingSaveAuthoritative = authoritative;
    } else {
      // BR-H2: OR the merge intents so a coalesced ADDITIVE write (addToCache, merge:true) is never
      // downgraded to a disk-clobbering merge:false by a concurrent deletion that lands in the same
      // debounce window. Without this, a synced second instance's freshly-written entries are lost.
      // Authoritative writes (clearCache) still force no-merge below via pendingSaveAuthoritative.
      this.pendingSaveMergeDiskEntries = this.pendingSaveMergeDiskEntries || mergeDiskEntries;
      this.pendingSaveExistingEntriesOnly = this.pendingSaveExistingEntriesOnly && existingEntriesOnly;
      this.pendingSaveAuthoritative = this.pendingSaveAuthoritative || authoritative;
    }
    if (this.saveCacheTimer) {
      this.clearSaveCacheTimeout(this.saveCacheTimer);
    }
    this.saveCacheTimer = this.setSaveCacheTimeout(() => {
      this.saveCacheTimer = null;
      this.flushPendingCacheSave().catch((error) => {
        console.error(getLogTag(this), "Cache save failed:", error);
      });
    }, this.saveCacheDelayMs);
    return this.saveCachePromise;
  }
  cancelPendingSave() {
    if (this.saveCacheTimer) {
      this.clearSaveCacheTimeout(this.saveCacheTimer);
      this.saveCacheTimer = null;
    }
    const resolve = this.saveCacheResolve;
    this.saveCachePromise = null;
    this.saveCacheResolve = null;
    this.pendingSaveMergeDiskEntries = true;
    this.pendingSaveExistingEntriesOnly = false;
    this.pendingSaveAuthoritative = false;
    resolve?.(false);
  }
  queueCacheWrite(data: string, options: CacheWriteOptions = {}) {
    const previousWrite = this.activeWritePromise;
    const writeToken = ++this.cacheWriteToken;
    let nextWrite: Promise<boolean>;
    nextWrite = (async () => {
      if (previousWrite) {
        await previousWrite;
      }
      try {
        let committed = false;
        for (let attempt = 0; attempt < 3 && writeToken > this.syncFlushToken; attempt++) {
          committed = await this.writeCacheFileAtomic(data, () => writeToken > this.syncFlushToken, options);
          if (committed) {
            break;
          }
          if (writeToken <= this.syncFlushToken) {
            break;
          }
          await this.sleepForCacheLock(CACHE_WRITE_LOCK_RETRY_MS * (attempt + 1));
        }
        if (!committed && writeToken > this.syncFlushToken) {
          console.warn(getLogTag(this), "Cache write remained pending after conditional commit retries");
        }
        return committed;
      } catch (error) {
        console.error(getLogTag(this), "Cache save failed:", error);
        return false;
      }
    })().finally(() => {
      if (this.activeWritePromise === nextWrite) {
        this.activeWritePromise = null;
        this.activeWriteMergeDiskEntries = false;
        this.activeWriteExistingEntriesOnly = false;
      }
    });
    this.activeWritePromise = nextWrite;
    this.activeWriteMergeDiskEntries = options.mergeDiskEntries === true;
    this.activeWriteExistingEntriesOnly = this.activeWriteMergeDiskEntries && options.existingEntriesOnly === true;
    return nextWrite;
  }
  async flushPendingCacheSave() {
    if (this.saveCacheTimer) {
      this.clearSaveCacheTimeout(this.saveCacheTimer);
      this.saveCacheTimer = null;
    }
    const resolve = this.saveCacheResolve;
    if (!this.saveCachePromise) {
      return this.activeWritePromise ? await this.activeWritePromise : true;
    }
    if (!this.isAcceptingWrites()) {
      this.cancelPendingSave();
      return false;
    }
    const mergeDiskEntries = this.pendingSaveAuthoritative ? false : this.pendingSaveMergeDiskEntries;
    const existingEntriesOnly = mergeDiskEntries && this.pendingSaveExistingEntriesOnly;
    this.saveCachePromise = null;
    this.saveCacheResolve = null;
    this.pendingSaveMergeDiskEntries = true;
    this.pendingSaveExistingEntriesOnly = false;
    this.pendingSaveAuthoritative = false;
    const committed = await this.queueCacheWrite(this.serializeForDisk(), { mergeDiskEntries, existingEntriesOnly });
    resolve?.(committed);
    return committed;
  }
  flushPendingCacheSaveSync() {
    if (!this.ports.fs.sync) {
      // Mobile: no synchronous filesystem — flush the pending snapshot through
      // the async write queue as a best effort during unload. queueCacheWrite
      // intentionally bypasses isAcceptingWrites (unload already locked writes).
      const asyncSnapshot = this.serializeForDisk();
      const hasPendingSave = this.saveCachePromise !== null;
      const asyncMergeDiskEntries = hasPendingSave
        ? (this.pendingSaveAuthoritative ? false : this.pendingSaveMergeDiskEntries)
        : this.activeWriteMergeDiskEntries;
      const asyncExistingEntriesOnly = asyncMergeDiskEntries && (hasPendingSave
        ? this.pendingSaveExistingEntriesOnly
        : this.activeWriteExistingEntriesOnly);
      if (this.saveCacheTimer) {
        this.clearSaveCacheTimeout(this.saveCacheTimer);
        this.saveCacheTimer = null;
      }
      if (!this.saveCachePromise && !this.activeWritePromise) {
        return;
      }
      const resolvePending = this.saveCacheResolve;
      this.syncFlushToken = Math.max(this.syncFlushToken, this.cacheWriteToken);
      this.saveCachePromise = null;
      this.saveCacheResolve = null;
      this.pendingSaveMergeDiskEntries = true;
      this.pendingSaveExistingEntriesOnly = false;
      this.pendingSaveAuthoritative = false;
      this.queueCacheWrite(asyncSnapshot, {
        mergeDiskEntries: asyncMergeDiskEntries,
        existingEntriesOnly: asyncExistingEntriesOnly
      }).catch((error: unknown) => {
        console.warn(getLogTag(this), "Async unload cache flush failed:", error);
      });
      resolvePending?.(false);
      return;
    }
    const snapshot = this.serializeForDisk();
    const hasPendingSave = this.saveCachePromise !== null;
    const mergeDiskEntries = hasPendingSave
      ? (this.pendingSaveAuthoritative ? false : this.pendingSaveMergeDiskEntries)
      : this.activeWriteMergeDiskEntries;
    const existingEntriesOnly = mergeDiskEntries && (hasPendingSave
      ? this.pendingSaveExistingEntriesOnly
      : this.activeWriteExistingEntriesOnly);
    if (this.saveCacheTimer) {
      this.clearSaveCacheTimeout(this.saveCacheTimer);
      this.saveCacheTimer = null;
    }
    if (!this.saveCachePromise && !this.activeWritePromise) {
      return;
    }
    this.syncFlushToken = Math.max(this.syncFlushToken, this.cacheWriteToken);
    let expectedRevision: string | null = null;
    try {
      expectedRevision = this.getCacheRevision(this.readCacheRawIfPresentSync());
    } catch (error) {
      console.warn(getLogTag(this), "Could not capture unload cache revision; authoritative replay will fail closed:", error);
    }
    const inFlightRevisions = this.ports.fs.getInFlightReplacementRevisions?.(this.cacheFile) || [];
    const committed = this.writeCacheFileSyncAtomic(snapshot, {
      mergeDiskEntries,
      existingEntriesOnly,
      ...(!mergeDiskEntries ? { expectedRevision } : {})
    });
    const preserved = committed || this.persistPendingCacheWriteSync(
      snapshot,
      mergeDiskEntries,
      existingEntriesOnly,
      expectedRevision,
      inFlightRevisions
    );
    const resolve = this.saveCacheResolve;
    this.saveCachePromise = null;
    this.saveCacheResolve = null;
    this.pendingSaveMergeDiskEntries = true;
    this.pendingSaveExistingEntriesOnly = false;
    this.pendingSaveAuthoritative = false;
    resolve?.(preserved);
  }
  async getCacheKey(file: ImageFileLike, pathOverride: string | null = null, mtimeOverride: number | null = null) {
    try {
      const buffer = await this.readFileBinaryForFingerprint(file);
      const uint8Buffer = new Uint8Array(buffer);
      const md5 = this.ports.hash.md5Hex(uint8Buffer);
      const mtime = this.resolveSourceMtime(mtimeOverride, file?.stat?.mtime);
      if (mtime === null) {
        console.warn(getLogTag(this), `Cannot build cache key without real mtime: ${pathOverride || file?.path || ""}`);
        return "";
      }
      return this.buildCacheKey(pathOverride || file.path, md5, mtime);
    } catch {
      const mtime = this.resolveSourceMtime(mtimeOverride, file?.stat?.mtime);
      if (mtime === null) {
        console.warn(getLogTag(this), `Cannot build fallback cache key without real mtime: ${pathOverride || file?.path || ""}`);
        return "";
      }
      return this.buildCacheKey(pathOverride || file?.path || "", "", mtime);
    }
  }
  async getFileMd5(file: ImageFileLike) {
    try {
      const buffer = await this.readFileBinaryForFingerprint(file);
      const uint8Buffer = new Uint8Array(buffer);
      // Cache fingerprint only; integrity/security comparisons use SHA-256 helpers.
      return this.ports.hash.md5Hex(uint8Buffer);
    } catch {
      return "";
    }
  }
  async readFileBinaryForFingerprint(file: ImageFileLike) {
    return await this.ports.fs.runBufferedOperation(async () => {
      if (!this.canReadFileBinary(file)) {
        throw new Error("File exceeds the platform buffered-read limit");
      }
      const buffer = await this.app.vault.readBinary(file);
      const limit = this.ports.runtime.maxBufferedFileBytes;
      if (limit !== null && buffer.byteLength > limit) {
        throw new Error("File exceeded the platform buffered-read limit during read");
      }
      return buffer;
    });
  }
  canReadFileBinary(file: ImageFileLike) {
    const limit = this.ports.runtime.maxBufferedFileBytes;
    if (limit === null) {
      return true;
    }
    const size = file?.stat?.size;
    return typeof size === "number" && Number.isFinite(size) && size >= 0 && size <= limit;
  }
  async getFileMd5ByPath(filePath: string) {
    try {
      const normalizedPath = this.normalizeVaultPath(filePath);
      const file = getVaultFileByPath(this.app.vault, normalizedPath);
      if (!file) {
        return "";
      }
      return await this.getFileMd5(file);
    } catch {
      return "";
    }
  }
  normalizeMtime(value: unknown) {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") {
      return this.nextInvalidMtimeFallback();
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.round(numeric) : this.nextInvalidMtimeFallback();
  }
  nextInvalidMtimeFallback() {
    this.lastInvalidMtimeFallback = Math.max(Date.now(), this.lastInvalidMtimeFallback + 1);
    return this.lastInvalidMtimeFallback;
  }
  resolveSourceMtime(...candidates: unknown[]) {
    for (const candidate of candidates) {
      if (candidate === null || candidate === undefined || candidate === "" || typeof candidate === "boolean") {
        continue;
      }
      const numeric = Number(candidate);
      if (Number.isFinite(numeric)) {
        return this.normalizeMtime(numeric);
      }
    }
    return null;
  }
  normalizeVaultPath(filePath: string | null | undefined) {
    if (!filePath) {
      return "";
    }
    const vaultRelativePath = normalizeVaultPath(String(filePath));
    return isSafeVaultRelativePath(vaultRelativePath) ? vaultRelativePath : "";
  }
  resolveVaultPath(filePath: string | null | undefined) {
    const vaultRelativePath = this.normalizeVaultPath(filePath);
    return vaultRelativePath;
  }
  getOutputMetadata(outputPath: string | null | undefined) {
    return this.freshness.getOutputMetadata(outputPath);
  }
  buildCacheKey(filePath: string, md5 = "", mtime: unknown, storedKey?: string) {
    const resolvedMtime = this.resolveSourceMtime(mtime);
    if (resolvedMtime === null) {
      throw new Error(`Cannot build cache key without real mtime: ${filePath}`);
    }
    const normalizedPath = this.normalizeVaultPath(filePath);
    const hashPath = (path: string) => {
      const fingerprint = `${path}\n${md5 || ""}\n${resolvedMtime}`;
      return `v2:${this.ports.hash.sha256Hex(fingerprint)}`;
    };
    const localPath = normalizeVaultPathForComparison(normalizedPath);
    const localKey = hashPath(localPath);
    // A v2 deletion refers to the writer's hash, even on a host with different case rules.
    // During load only the serialized key is authoritative. On writes reuse an exact path.
    const matches = (key: string) => storedKey === undefined
      ? this.cacheData.entries[key]?.path === normalizedPath
      : storedKey === key;
    if (matches(localKey)) {
      return localKey;
    }
    const otherPath = localPath === normalizedPath ? normalizedPath.toLowerCase() : normalizedPath;
    if (otherPath !== localPath) {
      const otherKey = hashPath(otherPath);
      if (matches(otherKey)) {
        return otherKey;
      }
    }
    if (storedKey === undefined) {
      this.records.checkCacheKeyPath(this.cacheData.entries[localKey], normalizedPath);
    }
    return localKey;
  }
  parseLegacyCacheKey(cacheKey: string) {
    return this.records.parseLegacyCacheKey(cacheKey);
  }
  getEntryPath(cacheKey: string, entry: CacheEntry | null = null) {
    return this.records.getEntryPath(cacheKey, entry);
  }
  normalizeCacheData(parsed: unknown) {
    return this.records.normalizeCacheData(parsed);
  }
  migrateLegacyProcessedEntries(data: CacheData) {
    let changed = false;
    for (const [cacheKey, entry] of Object.entries(data.entries)) {
      if (!this.isLegacyEntry(entry)) {
        continue;
      }
      const entryPath = this.normalizeVaultPath(entry.path || "");
      if (!entryPath) {
        continue;
      }
      const file = getVaultFileByPath(this.app.vault, entryPath);
      const processedMtime = this.resolveSourceMtime(file?.stat?.mtime);
      const processedSize = this.resolveSourceSize(null, file?.stat?.size);
      if (processedMtime === null || processedSize === null) {
        continue;
      }
      const previousEntry = { ...entry };
      entry.state = "moved";
      entry.stateUpdatedAt = entry.stateUpdatedAt ?? this.resolveSourceMtime(entry.timestamp) ?? processedMtime;
      entry.processedMtime = processedMtime;
      entry.processedSize = processedSize;
      this.stampEntryMutation(entry, previousEntry, data.tombstones?.[cacheKey]);
      changed = true;
    }
    return changed;
  }
  getCachePathEntries(): CachePathEntries {
    const rawEntries = this.cacheData?.entries;
    if (!this.isPlainRecord(rawEntries)) {
      console.warn(getLogTag(this), `cache.entries has invalid in-memory type (${Array.isArray(rawEntries) ? "array" : typeof rawEntries}); ignoring entries`);
      return [];
    }
    const entries: CachePathEntries = [];
    for (const [cacheKey, entry] of Object.entries(rawEntries)) {
      if (!this.isPlainRecord(entry)) {
        console.warn(getLogTag(this), `cache entry has invalid in-memory type (${Array.isArray(entry) ? "array" : typeof entry}); skipping ${cacheKey}`);
        continue;
      }
      entries.push([cacheKey, entry]);
    }
    return entries;
  }
  async renameCacheEntries(oldPath: string, newPath: string) {
    if (!this.isAcceptingWrites()) {
      return false;
    }
    const oldNormalized = this.normalizeVaultPath(oldPath);
    const newNormalized = this.normalizeVaultPath(newPath);
    if (!oldNormalized || !newNormalized || oldNormalized === newNormalized) {
      return true;
    }
    const matches = this.getEntriesForPath(oldNormalized);
    if (!matches.length) return true;
    const previousData = this.cacheData;
    let changed = false;
    const nextEntries = { ...previousData.entries };
    const nextTombstones = { ...this.getCacheTombstones(previousData) };
    for (const [cacheKey, entry] of matches) {
      const nextEntry: CacheEntry = {
        ...entry,
        path: newNormalized
      };
      const md5 = nextEntry.md5 || this.parseLegacyCacheKey(cacheKey).md5 || "";
      let mtime = nextEntry.sourceMtime ?? nextEntry.mtime;
      if (mtime === undefined) {
        const renamedFile = getVaultFileByPath(this.app.vault, newNormalized);
        mtime = renamedFile?.stat.mtime;
      }
      if (mtime === undefined) {
        console.warn(getLogTag(this), `Cannot rename cache entry without mtime: ${oldNormalized} -> ${newNormalized}`);
        continue;
      }
      const nextKey = this.buildCacheKey(newNormalized, md5, mtime);
      nextEntry.mutationRevision = this.nextMutationRevision(entry, nextEntries[nextKey], nextTombstones[nextKey]);
      delete nextEntries[cacheKey];
      nextEntries[nextKey] = nextEntry;
      nextTombstones[cacheKey] = this.nextMutationRevision(entry, nextTombstones[cacheKey]);
      delete nextTombstones[nextKey];
      changed = true;
    }
    if (!changed) {
      return true;
    }
    if (!this.isAcceptingWrites()) {
      return false;
    }
    const writtenData: CacheData = {
      ...previousData,
      entries: nextEntries,
      tombstones: nextTombstones
    };
    const writtenSignature = this.serializeForDisk(writtenData);
    this.cacheData = writtenData;
    if (!await this.saveCache({ mergeDiskEntries: true })) {
      if (this.cacheData === writtenData && this.serializeForDisk() === writtenSignature) {
        this.cacheData = previousData;
      }
      return false;
    }
    await this.compactPath(newNormalized);
    return true;
  }
  getEntriesByPathMap() {
    return new Map(this.pathIndex.current());
  }
  get entryRevision() {
    return this.pathIndex.revision;
  }
  getSourcePathsForOutput(path: string) {
    return this.pathIndex.sourcesForOutput(path);
  }
  getOutputsUnderFolders(folders: string[]) {
    return this.pathIndex.outputsUnderFolders(folders);
  }
  getEntriesForPathFromMap(filePath: string, entriesByPath: Map<string, CachePathEntries>): CachePathEntries {
    const normalized = this.normalizeVaultPath(filePath);
    const entries = entriesByPath.get(normalizeVaultPathForComparison(normalized)) || [];
    const first = entries[0];
    if (first && entries.length > 1) {
      const firstPath = this.getEntryPath(first[0], first[1]);
      if (entries.some(([key, entry]) => this.getEntryPath(key, entry) !== firstPath)) {
        // Distinct files on a synced case-sensitive device can share a local lookup key.
        return entries.filter(([key, entry]) => this.getEntryPath(key, entry) === normalized);
      }
    }
    return entries;
  }
  getEntriesForPath(filePath: string): CachePathEntries {
    return this.getEntriesForPathFromMap(filePath, this.pathIndex.current());
  }
  sortEntriesByTimestamp(entries: CachePathEntries): CachePathEntries {
    return [...entries].sort((left, right) => Number(right[1]?.timestamp || 0) - Number(left[1]?.timestamp || 0));
  }
  getEntryMutationTime(entry: CacheEntry) {
    return this.records.getEntryMutationTime(entry);
  }
  getEntryLastAccessTime(entry: CacheEntry) {
    return this.records.getEntryLastAccessTime(entry);
  }
  getEntryMutationSignature(entry: CacheEntry) {
    return this.records.getEntryMutationSignature(entry);
  }
  rollbackEntryMutationIfCurrent(
    cacheKey: string,
    previousEntry: CacheEntry | undefined,
    previousTombstone: CacheMutationRevision | undefined,
    writtenEntry: CacheEntry,
    writtenMutationSignature: string
  ) {
    const currentEntry = this.cacheData.entries[cacheKey];
    if (currentEntry !== writtenEntry || this.getEntryMutationSignature(currentEntry) !== writtenMutationSignature) {
      return;
    }
    if (previousEntry) {
      const lastAccessMs = Math.max(this.getEntryLastAccessTime(previousEntry), this.getEntryLastAccessTime(currentEntry));
      this.pathIndex.write(cacheKey, lastAccessMs > this.getEntryLastAccessTime(previousEntry)
        ? { ...previousEntry, lastAccessMs }
        : previousEntry);
    } else {
      this.pathIndex.write(cacheKey, undefined);
    }
    const tombstones = (this.cacheData.tombstones ??= {});
    if (previousTombstone) {
      tombstones[cacheKey] = previousTombstone;
    } else {
      delete tombstones[cacheKey];
    }
  }
  async commitEntryMutation(
    cacheKey: string,
    writtenEntry: CacheEntry,
    previousEntry: CacheEntry | undefined,
    previousTombstone: CacheMutationRevision | undefined,
    requireExactMutation = true
  ) {
    const revision = this.getMutationRevision(writtenEntry.mutationRevision);
    const signature = this.getEntryMutationSignature(writtenEntry);
    const committed = !!revision && await this.saveCache(requireExactMutation
      ? { mergeDiskEntries: true, requiredEntryMutation: { cacheKey, revision, signature } }
      : { mergeDiskEntries: true });
    if (!committed) {
      this.rollbackEntryMutationIfCurrent(cacheKey, previousEntry, previousTombstone, writtenEntry, signature);
    }
    return committed;
  }
  rollbackTombstoneMutationIfCurrent(
    cacheKey: string,
    previousEntry: CacheEntry | undefined,
    previousTombstone: CacheMutationRevision | undefined,
    writtenTombstone: CacheMutationRevision
  ) {
    if (this.cacheData.entries[cacheKey]) {
      return;
    }
    const currentTombstone = this.cacheData.tombstones?.[cacheKey];
    if (this.compareMutationRevisions(this.getMutationRevision(currentTombstone), writtenTombstone) !== 0) {
      return;
    }
    if (previousEntry) {
      this.pathIndex.write(cacheKey, previousEntry);
    }
    const tombstones = (this.cacheData.tombstones ??= {});
    if (previousTombstone) {
      tombstones[cacheKey] = previousTombstone;
    } else {
      delete tombstones[cacheKey];
    }
  }
  hasFiniteNumber(value: unknown) {
    return value !== null && value !== undefined && Number.isFinite(Number(value));
  }
  hasNonNegativeSize(value: unknown) {
    return this.hasFiniteNumber(value) && Number(value) >= 0;
  }
  touchCacheEntry(entry: CacheEntry, now = Date.now()) {
    const current = Number(entry.lastAccessMs || 0);
    if (!Number.isFinite(current) || current < now) {
      entry.lastAccessMs = now;
      return true;
    }
    return false;
  }
  scheduleLastAccessSave(now = Date.now()) {
    if (!this.isAcceptingWrites()) {
      return;
    }
    if (this.lastAccessSavePromise || now - this.lastAccessSaveAt < this.lastAccessSaveIntervalMs) {
      return;
    }
    this.lastAccessSaveAt = now;
    // Access recency is its own delta intent. Queue it separately so coalescing
    // with a state-creation save cannot grant stale keys permission to reappear.
    const savePromise = this.queueCacheWrite(this.serializeForDisk(), {
      mergeDiskEntries: true,
      existingEntriesOnly: true
    })
      .then(() => undefined)
      .catch((error) => {
        console.warn(getLogTag(this), "lastAccessMs cache touch save failed:", error);
      })
      .finally(() => {
        if (this.lastAccessSavePromise === savePromise) {
          this.lastAccessSavePromise = null;
        }
      });
    this.lastAccessSavePromise = savePromise;
  }
  getEntryOutputPath(entry: CacheEntry) {
    return this.normalizeVaultPath(entry.outputPath || "");
  }
  selectEntryForMove(entries: CachePathEntries, outputPath: string | null = null): [string, CacheEntry] | null {
    const sortedEntries = this.sortEntriesByTimestamp(entries);
    const normalizedOutputPath = this.normalizeVaultPath(outputPath || "");
    if (normalizedOutputPath) {
      const outputPathEntries = sortedEntries.filter(([, entry]) => vaultPathsEqual(this.getEntryOutputPath(entry), normalizedOutputPath));
      const outputPathEntry = outputPathEntries.find(([, entry]) => entry?.state === "pending_move") || outputPathEntries[0];
      if (outputPathEntry) {
        return outputPathEntry;
      }
    }
    const pendingEntry = sortedEntries.find(([, entry]) => entry?.state === "pending_move");
    if (pendingEntry) {
      return pendingEntry;
    }
    const stateAwareEntry = sortedEntries.find(([, entry]) => !this.isLegacyEntry(entry));
    return stateAwareEntry || sortedEntries[0] || null;
  }
  selectEntryForMoveByIdentity(
    entries: CachePathEntries,
    outputPath: string | null,
    expectedIdentity: MoveCacheEntryIdentity
  ): [string, CacheEntry] | null {
    const normalizedOutputPath = this.normalizeVaultPath(outputPath || "");
    return entries.find(([cacheKey, entry]) =>
      cacheKey === expectedIdentity.cacheKey
      && this.getCacheEntryState(entry) === "pending_move"
      && (!normalizedOutputPath || vaultPathsEqual(this.getEntryOutputPath(entry), normalizedOutputPath))
      && this.isSha256(entry.outputSha256)
      && entry.outputSha256.toLowerCase() === expectedIdentity.outputSha256.toLowerCase()
    ) || null;
  }
  sourceMatchesCurrentFile(entry: CacheEntry, file: CacheFileIdentity) {
    return this.freshness.sourceMatchesCurrentFile(entry, file);
  }
  isSha256(value: string | null | undefined): value is string {
    return this.freshness.isSha256(value);
  }
  fileHashMatches(filePath: string, expectedSha256: string | null | undefined) {
    return this.freshness.fileHashMatches(filePath, expectedSha256);
  }
  processedMatchesCurrentFile(entry: CacheEntry, file: CacheFileIdentity) {
    return this.freshness.processedMatchesCurrentFile(entry, file);
  }
  outputMatchesEntry(entry: CacheEntry) {
    return this.freshness.outputMatchesEntry(entry);
  }
  isLegacyEntry(entry: CacheEntry) {
    return this.freshness.isLegacyEntry(entry);
  }
  entryMatchesCurrentFile(entry: CacheEntry, file: ImageFileLike) {
    return this.freshness.entryMatchesCurrentFile(entry, file);
  }
  async getFreshEntryForFile(file: ImageFileLike): Promise<FreshCacheEntry | null> {
    if (!file?.path) {
      return null;
    }
    return await this.getFreshEntryForFileFromEntries(file, this.getEntriesForPath(file.path));
  }
  async getFreshEntryForFileFromEntries(file: ImageFileLike, entries?: CachePathEntries): Promise<FreshCacheEntry | null> {
    if (!file?.path || !entries) {
      return null;
    }
    const sortedEntries = this.sortEntriesByTimestamp(entries);
    for (const [cacheKey, entry] of sortedEntries.filter(([, entry]) => !this.isLegacyEntry(entry))) {
      if (await this.entryMatchesCurrentFile(entry, file)) {
        if (this.touchCacheEntry(entry)) {
          this.scheduleLastAccessSave();
        }
        return { cacheKey, entry };
      }
    }
    return null;
  }
  async isFileAlreadyProcessed(file: ImageFileLike, entriesByPath?: Map<string, CachePathEntries>) {
    if (!entriesByPath) {
      return !!await this.getFreshEntryForFile(file);
    }
    return !!await this.getFreshEntryForFileFromEntries(file, this.getEntriesForPathFromMap(file.path, entriesByPath));
  }
  isSettingsSensitiveSkipReason(skipReason: string | undefined) {
    return this.freshness.isSettingsSensitiveSkipReason(skipReason);
  }
  skippedSettingsMatch(entry: CacheEntry, file: ImageFileLike) {
    return this.freshness.skippedSettingsMatch(entry, file);
  }
  // New method: force cache refresh (skip timestamp validation)
  async forceRefreshCache() {
    await this.loadCache();
  }
  async addToCache(
    cacheKey: string,
    originalSize: number | null = null,
    file: ImageFileLike | null = null,
    outputPath: string | null = null,
    pathOverride: string | null = null,
    mtimeOverride: number | null = null
  ) {
    if (!this.isAcceptingWrites()) {
      return false;
    }
    try {
      const legacyParts = this.parseLegacyCacheKey(cacheKey);
      const filePath = this.normalizeVaultPath(pathOverride || file?.path || legacyParts.path);
      if (!filePath) {
        return false;
      }
      const sourceMtime = this.resolveSourceMtime(mtimeOverride, file?.stat?.mtime, legacyParts.mtime);
      if (sourceMtime === null) {
        console.warn(getLogTag(this), `addToCache refusing entry without real mtime: ${filePath}`);
        return false;
      }
      const sourceSize = this.resolveSourceSize(originalSize, file?.stat?.size);
      if (sourceSize === null) {
        console.warn(getLogTag(this), `addToCache refusing entry without real size: ${filePath}`);
        return false;
      }
      let md5 = legacyParts.md5 || "";
      if (!md5 && file) {
        md5 = await this.getFileMd5(file);
      }
      if (!this.isAcceptingWrites()) {
        return false;
      }
      const entryKey = this.buildCacheKey(filePath, md5, sourceMtime);
      const outputMetadata = await this.getOutputMetadata(outputPath);
      if (!this.isAcceptingWrites()) {
        return false;
      }
      const now = Date.now();
      const previousEntry = this.cacheData.entries[entryKey];
      const previousTombstone = this.cacheData.tombstones?.[entryKey];
      const entry = this.setMutatedCacheEntry(entryKey, {
        path: filePath,
        md5,
        mtime: sourceMtime,
        timestamp: now,
        lastAccessMs: now,
        originalSize: originalSize, // Preserve original size
        sourceMtime,
        sourceSize,
        // Intentionally pending until the compressed output is moved or deleted.
        state: "pending_move",
        stateUpdatedAt: now,
        pendingSince: now,
        outputPath: outputMetadata?.outputPath || this.normalizeVaultPath(outputPath),
        ...(outputMetadata?.outputMtime !== undefined ? { outputMtime: outputMetadata.outputMtime } : {}),
        ...(outputMetadata?.outputSize !== undefined ? { outputSize: outputMetadata.outputSize } : {})
      });
      if (!await this.commitEntryMutation(entryKey, entry, previousEntry, previousTombstone, false)) {
        return false;
      }
      await this.compactPath(filePath);
      return true;
    } catch (error) {
      console.warn(getLogTag(this), "addToCache failed:", error);
      return false;
    }
  }
  async addCompressionArtifact(artifact: CompressionArtifactContext) {
    if (!this.isAcceptingWrites()) {
      return false;
    }
    const filePath = this.normalizeVaultPath(artifact.sourcePath);
    const outputPath = this.normalizeVaultPath(artifact.outputPath);
    if (!filePath || !outputPath) {
      throw new Error("Compression artifact contains an invalid Vault path");
    }
    const outputMetadata = await this.getOutputMetadata(outputPath);
    if (!outputMetadata) {
      throw new Error(`Compression output changed before cache commit: ${outputPath}`);
    }
    const outputSha256 = await this.ports.fs.runBufferedOperation(async (token) =>
      await this.ports.hash.fileSha256Hex(outputPath, token)
    );
    const verifiedOutputMetadata = await this.getOutputMetadata(outputPath);
    if (!verifiedOutputMetadata
      || this.normalizeMtime(verifiedOutputMetadata.outputMtime) !== this.normalizeMtime(outputMetadata.outputMtime)
      || outputSha256.toLowerCase() !== artifact.outputSha256.toLowerCase()) {
      throw new Error(`Compression output changed before cache commit: ${outputPath}`);
    }
    if (!this.isAcceptingWrites()) {
      return false;
    }
    const entryKey = this.buildCacheKey(filePath, artifact.sourceMd5, artifact.sourceMtime);
    const now = Date.now();
    const previousEntry = this.cacheData.entries[entryKey];
    const previousTombstone = this.cacheData.tombstones?.[entryKey];
    const entry = this.setMutatedCacheEntry(entryKey, {
      path: filePath,
      md5: artifact.sourceMd5,
      mtime: artifact.sourceMtime,
      timestamp: now,
      lastAccessMs: now,
      originalSize: artifact.sourceSize,
      sourceMtime: artifact.sourceMtime,
      sourceSize: artifact.sourceSize,
      sourceSha256: artifact.sourceSha256,
      state: "pending_move",
      stateUpdatedAt: now,
      pendingSince: now,
      outputPath,
      outputMtime: verifiedOutputMetadata.outputMtime,
      outputSize: artifact.outputSize,
      outputSha256: artifact.outputSha256,
      compressionSettingsKey: artifact.compressionSettingsKey
    });
    if (!await this.commitEntryMutation(entryKey, entry, previousEntry, previousTombstone)) {
      try {
        const cleanup = await this.ports.fs.removeFileIfUnchanged(outputPath, artifact.outputSha256);
        if (cleanup.retainedConflictPath) {
          console.warn(getLogTag(this), "Compression output changed while failed cache commit was cleaned up; newer output retained:", cleanup.retainedConflictPath);
        }
      } catch (error) {
        console.warn(getLogTag(this), "Failed compression output retained after cache commit failure:", outputPath, error);
      }
      return false;
    }
    await this.compactPath(filePath);
    return true;
  }
  async addSkippedEntry(filePath: string, skipReason: string, compressionSettingsKey: string | null = null) {
    if (!this.isAcceptingWrites()) {
      return false;
    }
    try {
      const normalizedPath = this.normalizeVaultPath(filePath);
      const file = getVaultFileByPath(this.app.vault, normalizedPath);
      if (!file)
        return false;
      let md5 = "";
      let sourceSha256: string;
      if (skipReason === "too_large") {
        try {
          sourceSha256 = await this.ports.fs.runBufferedOperation(async (token) =>
            await this.ports.hash.fileSha256Hex(file.path, token)
          );
        } catch (error) {
          console.warn(getLogTag(this), "Skipped entry cannot be content-bound and will not be cached:", normalizedPath, error);
          return false;
        }
      } else {
        const sourceBytes = new Uint8Array(await this.readFileBinaryForFingerprint(file));
        md5 = this.ports.hash.md5Hex(sourceBytes);
        sourceSha256 = this.ports.hash.sha256Hex(sourceBytes);
      }
      const normalizedFilePath = this.normalizeVaultPath(file.path);
      const cacheKey = this.buildCacheKey(normalizedFilePath, md5, file.stat.mtime);
      if (!this.isAcceptingWrites()) {
        return false;
      }
      const now = Date.now();
      const entry: CacheEntry = {
        path: normalizedFilePath,
        md5,
        mtime: file.stat.mtime,
        timestamp: now,
        lastAccessMs: now,
        state: "skipped",
        stateUpdatedAt: now,
        skipReason,
        originalSize: file.stat.size, // Preserve size for skipped files as well
        sourceMtime: this.normalizeMtime(file.stat.mtime),
        sourceSize: file.stat.size,
        sourceSha256,
        ...(compressionSettingsKey ? { compressionSettingsKey } : {})
      };
      const previousEntry = this.cacheData.entries[cacheKey];
      const previousTombstone = this.cacheData.tombstones?.[cacheKey];
      this.setMutatedCacheEntry(cacheKey, entry);
      if (!await this.commitEntryMutation(cacheKey, entry, previousEntry, previousTombstone)) {
        return false;
      }
      await this.compactPath(normalizedFilePath);
      return true;
    } catch (error) {
      console.warn(getLogTag(this), "addSkippedEntry failed:", error);
      return false;
    }
  }
  async markProcessedFileMoved(
    filePath: string,
    processedStats: FileStatsLike,
    originalSize: number | null = null,
    outputPath: string | null = null,
    expectedIdentity: MoveCacheEntryIdentity | null = null
  ) {
    if (!this.isAcceptingWrites()) {
      return false;
    }
    try {
      const normalizedPath = this.normalizeVaultPath(filePath);
      const entries = this.getEntriesForPath(normalizedPath);
      let selectedEntry = expectedIdentity
        ? this.selectEntryForMoveByIdentity(entries, outputPath, expectedIdentity)
        : this.selectEntryForMove(entries, outputPath);
      if (expectedIdentity) {
        if (!selectedEntry || !await this.fileHashMatches(normalizedPath, expectedIdentity.outputSha256)) {
          return false;
        }
        selectedEntry = this.selectEntryForMoveByIdentity(this.getEntriesForPath(normalizedPath), outputPath, expectedIdentity);
        if (!selectedEntry) {
          return false;
        }
      }
      const processedMtime = this.resolveSourceMtime(processedStats?.mtimeMs, processedStats?.mtime);
      const processedSize = this.resolveSourceSize(null, processedStats?.size);
      if (processedMtime === null || processedSize === null) {
        console.warn(getLogTag(this), `Cannot mark moved file without processed mtime/size: ${normalizedPath}`);
        return false;
      }
      const existingEntry = (selectedEntry?.[1] || {});
      let md5 = existingEntry.md5 || "";
      let cacheKey = selectedEntry?.[0];
      if (!cacheKey) {
        md5 = await this.getFileMd5ByPath(normalizedPath);
        if (!md5) {
          console.error(getLogTag(this), "Cannot mark moved file without cache entry or md5:", normalizedPath);
          return false;
        }
        cacheKey = this.buildCacheKey(normalizedPath, md5, processedMtime);
      }
      if (!this.isAcceptingWrites()) {
        return false;
      }
      const now = Date.now();
      const baseEntry = this.stripLegacyCacheStateFields(existingEntry);
      const movedEntry: CacheEntry = {
        ...baseEntry,
        path: normalizedPath,
        timestamp: now,
        lastAccessMs: now,
        originalSize: existingEntry.originalSize || originalSize,
        state: "moved",
        stateUpdatedAt: now,
        processedMtime,
        processedSize
      };
      const movedMd5 = md5 || existingEntry.md5;
      if (movedMd5) {
        movedEntry.md5 = movedMd5;
      }
      const previousEntry = this.cacheData.entries[cacheKey];
      const previousTombstone = this.cacheData.tombstones?.[cacheKey];
      this.stampEntryMutation(movedEntry, previousEntry, previousTombstone);
      this.pathIndex.write(cacheKey, movedEntry);
      delete this.cacheData.tombstones?.[cacheKey];
      if (!await this.commitEntryMutation(cacheKey, movedEntry, previousEntry, previousTombstone)) {
        return false;
      }
      await this.compactPath(normalizedPath);
      return true;
    } catch (error) {
      console.warn(getLogTag(this), "markProcessedFileMoved failed:", error);
      return false;
    }
  }
  async markProcessedFileSkippedIdentical(
    filePath: string,
    processedStats: FileStatsLike,
    originalSize: number | null = null,
    outputPath: string | null = null,
    expectedIdentity: MoveCacheEntryIdentity | null = null
  ) {
    if (!this.isAcceptingWrites()) {
      return false;
    }
    try {
      const normalizedPath = this.normalizeVaultPath(filePath);
      const entries = this.getEntriesForPath(normalizedPath);
      let selectedEntry = expectedIdentity
        ? this.selectEntryForMoveByIdentity(entries, outputPath, expectedIdentity)
        : this.selectEntryForMove(entries, outputPath);
      if (expectedIdentity) {
        if (!selectedEntry || !await this.fileHashMatches(normalizedPath, expectedIdentity.outputSha256)) {
          return false;
        }
        selectedEntry = this.selectEntryForMoveByIdentity(this.getEntriesForPath(normalizedPath), outputPath, expectedIdentity);
        if (!selectedEntry) {
          return false;
        }
      }
      const sourceMtime = this.resolveSourceMtime(processedStats?.mtimeMs, processedStats?.mtime);
      const sourceSize = this.resolveSourceSize(null, processedStats?.size) ?? this.resolveSourceSize(originalSize, null);
      if (sourceMtime === null || sourceSize === null) {
        console.warn(getLogTag(this), `Cannot mark identical skipped file without source mtime/size: ${normalizedPath}`);
        return false;
      }
      const existingEntry = (selectedEntry?.[1] || {});
      const normalizedOutputPath = this.normalizeVaultPath(outputPath || "");
      if (existingEntry.state === "pending_move"
        && normalizedOutputPath
        && vaultPathsEqual(this.getEntryOutputPath(existingEntry), normalizedOutputPath)
        && this.isSha256(existingEntry.sourceSha256)
        && this.isSha256(existingEntry.outputSha256)
        && existingEntry.sourceSha256.toLowerCase() !== existingEntry.outputSha256.toLowerCase()) {
        // The move service has proved that the current target is byte-identical
        // to this pending output. After restart that is a landed move, not an
        // originally-identical compression result; keep the pre-move cache key
        // and record current target metadata as the processed revision.
        return await this.markProcessedFileMoved(normalizedPath, processedStats, originalSize, normalizedOutputPath, expectedIdentity);
      }
      let md5 = existingEntry.md5 || "";
      let cacheKey = selectedEntry?.[0];
      if (!cacheKey) {
        md5 = await this.getFileMd5ByPath(normalizedPath);
        if (!md5) {
          console.error(getLogTag(this), "Cannot mark identical skipped file without cache entry or md5:", normalizedPath);
          return false;
        }
        cacheKey = this.buildCacheKey(normalizedPath, md5, sourceMtime);
      }
      if (!this.isAcceptingWrites()) {
        return false;
      }
      const now = Date.now();
      const baseEntry = this.stripLegacyCacheStateFields(existingEntry);
      const skippedEntry: CacheEntry = {
        ...baseEntry,
        path: normalizedPath,
        timestamp: now,
        lastAccessMs: now,
        originalSize: existingEntry.originalSize || originalSize,
        state: "skipped_identical",
        stateUpdatedAt: now,
        skipReason: "identical_output",
        sourceMtime,
        sourceSize
      };
      const skippedMd5 = md5 || existingEntry.md5;
      if (skippedMd5) {
        skippedEntry.md5 = skippedMd5;
      }
      const previousEntry = this.cacheData.entries[cacheKey];
      const previousTombstone = this.cacheData.tombstones?.[cacheKey];
      this.stampEntryMutation(skippedEntry, previousEntry, previousTombstone);
      this.pathIndex.write(cacheKey, skippedEntry);
      delete this.cacheData.tombstones?.[cacheKey];
      if (!await this.commitEntryMutation(cacheKey, skippedEntry, previousEntry, previousTombstone)) {
        return false;
      }
      await this.compactPath(normalizedPath);
      return true;
    } catch (error) {
      console.warn(getLogTag(this), "markProcessedFileSkippedIdentical failed:", error);
      return false;
    }
  }
  async clearCache() {
    if (!this.isAcceptingWrites()) {
      return false;
    }
    this.cancelPendingSave();
    const removed: Array<{
      cacheKey: string;
      previousEntry: CacheEntry;
      previousTombstone: CacheMutationRevision | undefined;
      writtenTombstone: CacheMutationRevision;
    }> = [];
    for (const cacheKey of Object.keys(this.cacheData.entries)) {
      const previousEntry = this.cacheData.entries[cacheKey];
      if (!previousEntry) {
        continue;
      }
      const previousTombstone = this.cacheData.tombstones?.[cacheKey];
      const writtenTombstone = this.tombstoneCacheEntry(cacheKey);
      removed.push({ cacheKey, previousEntry, previousTombstone, writtenTombstone });
    }
    const committed = await this.saveCache({ mergeDiskEntries: false, authoritative: true });
    if (!committed) {
      for (const mutation of removed) {
        this.rollbackTombstoneMutationIfCurrent(
          mutation.cacheKey,
          mutation.previousEntry,
          mutation.previousTombstone,
          mutation.writtenTombstone
        );
      }
      return false;
    }
    return true;
  }
  async inspectHistory(options: CacheDiagnosticsOptions = {}) {
    return await inspectCacheHistory(this, options);
  }
  getCacheStats() {
    const total = Object.keys(this.cacheData.entries).length;
    const size = JSON.stringify(this.cacheData).length;
    return { total, size };
  }
  // Cache backup naming, retention, and restore live in services/cache-backup-store.ts;
  // the thin delegators below keep the Cache API and instance-level test mocks stable.
  getCacheLoadErrorKind(error: unknown) {
    if (error instanceof SyntaxError) {
      return "parse";
    }
    if (error instanceof Error && /invalid|malformed|schema|version/i.test(error.message)) {
      return "validation";
    }
    return "io";
  }
  logCacheLoadFailure(error: unknown) {
    const kind = this.getCacheLoadErrorKind(error);
    console.warn(getLogTag(this), `Cache load failed (${kind}); preserving broken cache copy before reset:`, error);
  }
  resolveSourceSize(originalSize: number | null | undefined, fileStatSize: unknown) {
    if (originalSize !== null && originalSize !== undefined) {
      return originalSize;
    }
    if (typeof fileStatSize === "number" && Number.isFinite(fileStatSize) && fileStatSize >= 0) {
      return fileStatSize;
    }
    return null;
  }
  async createBackup(expectedText?: string) {
    return await this.backupStore.createBackup(expectedText);
  }
  createBackupSync(expectedText?: string) {
    return this.backupStore.createBackupSync(expectedText);
  }
  async cleanupOldBackups(backupDir: string) {
    await this.backupStore.cleanupOldBackups(backupDir);
  }
  async cleanupRetainedFiles(directory: string, includeFile: (file: string) => boolean) {
    await this.backupStore.cleanupRetainedFiles(directory, includeFile);
  }
  isValidBackupFileName(fileName: string) {
    return this.backupStore.isValidBackupFileName(fileName);
  }
  async previewRestore(backupFileName: string) {
    return await this.backupStore.previewRestore(backupFileName);
  }
  async restoreFromBackup(backupFileName: string | null = null, preview?: CacheRestorePreview) {
    return await this.backupStore.restoreFromBackup(backupFileName, preview);
  }
  async getAvailableBackups() {
    return await this.backupStore.getAvailableBackups();
  }
  async yieldToUi() {
    await new Promise((resolve) => {
      try {
        window.setTimeout(resolve, 0);
        return;
      } catch (error) {
        console.warn(getLogTag(this), "yieldToUi failed:", error);
      }
      window.setTimeout(resolve, 0);
    });
  }
  // Compaction decisions live in services/cache-compaction.ts; thin delegators keep the Cache API stable.
  async compactCache() {
    return await this.compaction.compactCache();
  }
  async compactPath(filePath: string) {
    try {
      return await this.compaction.compactPath(filePath);
    } catch (error) {
      console.warn(getLogTag(this), `Post-commit cache compaction failed for ${filePath}:`, error);
      return { removed: 0, missingFilesRemoved: 0, supersededRemoved: 0 };
    }
  }
  async compactDeletedPath(filePath: string) {
    return await this.compaction.compactDeletedPath(filePath);
  }
  getPendingMoveArtifacts(): Array<{ sourcePath: string; outputPath: string }> {
    const artifacts: Array<{ sourcePath: string; outputPath: string }> = [];
    const seenOutputs = new Set<string>();
    for (const [cacheKey, entry] of this.sortEntriesByTimestamp(this.getCachePathEntries())) {
      if (this.getCacheEntryState(entry) !== "pending_move") {
        continue;
      }
      const sourcePath = this.normalizeVaultPath(this.getEntryPath(cacheKey, entry));
      const outputPath = this.getEntryOutputPath(entry);
      if (!isSafeVaultRelativePath(sourcePath) || !isSafeVaultRelativePath(outputPath)) {
        continue;
      }
      if (!/^[a-f0-9]{64}$/i.test(entry.sourceSha256 || "") || !/^[a-f0-9]{64}$/i.test(entry.outputSha256 || "")) {
        continue;
      }
      const outputKey = normalizeVaultPathForComparison(outputPath);
      if (seenOutputs.has(outputKey)) {
        continue;
      }
      seenOutputs.add(outputKey);
      artifacts.push({ sourcePath, outputPath });
    }
    return artifacts;
  }
  async resolvePendingMoveEntry(file: PendingMoveIdentity, outputPath: string): Promise<{
    status: "none" | "match" | "landed" | "conflict";
    cacheKey?: string;
    entry?: CacheEntry;
  }> {
    const normalizedOutput = this.normalizeVaultPath(outputPath);
    const candidates = this.sortEntriesByTimestamp(this.getEntriesForPath(file.path)).filter(([, entry]) =>
      this.getCacheEntryState(entry) === "pending_move" && vaultPathsEqual(this.getEntryOutputPath(entry), normalizedOutput)
    );
    if (candidates.length === 0) {
      return { status: "none" };
    }
    for (const [cacheKey, entry] of candidates) {
      const sourceSha256 = entry.sourceSha256?.toLowerCase();
      const outputSha256 = entry.outputSha256?.toLowerCase();
      if (!this.isSha256(sourceSha256)
        || !this.isSha256(outputSha256)
        || !this.compaction.isModernCompactionEntry(entry)) {
        continue;
      }
      const currentSourceSha256 = file.sourceSha256.toLowerCase();
      const currentOutputSha256 = file.outputSha256.toLowerCase();
      if (sourceSha256 === currentSourceSha256
        && outputSha256 === currentOutputSha256
        && this.sourceMatchesCurrentFile(entry, file)) {
        return { status: "match", cacheKey, entry };
      }
      if (sourceSha256 !== outputSha256
        && outputSha256 === currentSourceSha256
        && outputSha256 === currentOutputSha256) {
        return { status: "landed", cacheKey, entry };
      }
    }
    return { status: "conflict" };
  }
}
