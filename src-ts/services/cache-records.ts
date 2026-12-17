import type { Cache } from "../cache";
import type { CacheData, CacheEntry, CacheEntryState, CacheMutationRevision } from "../types";
import { getLogTag, vaultPathsEqual } from "../utils";

type RecordHost = Pick<Cache,
  "CACHE_VERSION" | "normalizeMtime" | "normalizeVaultPath" | "hasFiniteNumber" |
  "hasNonNegativeSize" | "buildCacheKey" | "serializeForDisk">;

// Normalize old and current records before comparing revisions. This service
// can build a candidate payload, but cannot publish it or change the live index.
export class CacheRecords {
  constructor(private readonly cache: RecordHost) {}

  isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }
  cloneCacheValue(value: unknown): unknown {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((entry) => this.cloneCacheValue(entry));
    }
    if (this.isPlainRecord(value)) {
      return this.clonePlainRecord(value);
    }
    return undefined;
  }
  clonePlainRecord(value: Record<string, unknown>) {
    const clone: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(value)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        continue;
      }
      const clonedValue = this.cloneCacheValue(nestedValue);
      if (clonedValue !== undefined) {
        clone[key] = clonedValue;
      }
    }
    return clone;
  }
  isCacheEntryState(value: unknown): value is CacheEntryState {
    return value === "processed" || value === "pending_move" || value === "moved" || value === "skipped" || value === "skipped_identical";
  }
  getLegacyCacheFlag(entry: CacheEntry, key: "moved" | "skipped") {
    return (entry as Record<string, unknown>)[key] === true;
  }
  getLegacyCacheNumber(entry: CacheEntry, key: "movedAt") {
    const numeric = Number((entry as Record<string, unknown>)[key]);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  inferCacheEntryState(entry: CacheEntry): CacheEntryState {
    if (this.isCacheEntryState(entry.state)) {
      return entry.state;
    }
    if (this.getLegacyCacheFlag(entry, "moved")) {
      return "moved";
    }
    if (this.getLegacyCacheFlag(entry, "skipped")) {
      return "skipped";
    }
    if (entry.pendingSince !== undefined || entry.outputPath || entry.outputMtime !== undefined || entry.outputSize !== undefined) {
      return "pending_move";
    }
    return "processed";
  }
  getCacheEntryState(entry: CacheEntry): CacheEntryState {
    return this.inferCacheEntryState(entry);
  }
  stripLegacyCacheStateFields(entry: CacheEntry) {
    const sanitized = { ...entry } as CacheEntry & Record<string, unknown>;
    if (sanitized.skipReason === undefined && typeof sanitized["reason"] === "string" && sanitized["reason"]) {
      sanitized.skipReason = sanitized["reason"];
    }
    delete sanitized["reason"];
    delete sanitized["skipped"];
    delete sanitized["moved"];
    delete sanitized["movedAt"];
    return sanitized as CacheEntry;
  }
  normalizeCacheEntrySkipReason(entry: CacheEntry) {
    const legacyEntry = entry as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(legacyEntry, "reason")) {
      return false;
    }
    if (entry.skipReason === undefined && typeof legacyEntry["reason"] === "string" && legacyEntry["reason"]) {
      entry.skipReason = legacyEntry["reason"];
    }
    delete legacyEntry["reason"];
    return true;
  }
  normalizeCacheEntryState(entry: CacheEntry) {
    const legacyEntry = entry as Record<string, unknown>;
    let changed = false;
    const state = this.inferCacheEntryState(entry);
    if (entry.state !== state) {
      entry.state = state;
      changed = true;
    }
    const fallbackStateUpdatedAt = [
      this.getLegacyCacheNumber(entry, "movedAt"),
      Number(entry.pendingSince),
      Number(entry.timestamp)
    ].find((candidate): candidate is number => typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0);
    if (state !== "processed" && entry.stateUpdatedAt === undefined && fallbackStateUpdatedAt !== undefined) {
      entry.stateUpdatedAt = fallbackStateUpdatedAt;
      changed = true;
    }
    for (const legacyKey of ["skipped", "moved", "movedAt"]) {
      if (Object.prototype.hasOwnProperty.call(legacyEntry, legacyKey)) {
        delete legacyEntry[legacyKey];
        changed = true;
      }
    }
    return changed;
  }
  parseCacheJson(text: string): unknown {
    // Windows editors may prepend a UTF-8 BOM. Hash and back up the original text unchanged.
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  }
  validateStoredCache(parsed: unknown, label = "Cache") {
    if (!this.isPlainRecord(parsed) || !this.isPlainRecord(parsed["entries"])) {
      throw new Error(`${label} has an invalid cache structure`);
    }
    const version = parsed["version"];
    // The original unversioned format and v0/v1 releases predate the current schema.
    const legacy = typeof version === "string" ? /^[01](?:\.\d+){0,2}$/.test(version) : version === 0 || version === 1;
    if (version !== undefined && version !== this.cache.CACHE_VERSION && !legacy) {
      throw new Error(`${label} has an unsupported cache version`);
    }
    return parsed as Record<string, unknown> & { entries: Record<string, unknown> };
  }
  parseLegacyCacheKey(cacheKey: string) {
    const key = String(cacheKey || "");
    if (!key || key.startsWith("v2:")) {
      return { path: "", md5: "", mtime: undefined };
    }
    const md5Match = key.match(/^(.*):([a-f0-9]{32}):(\d+(?:\.\d+)?)$/i);
    if (md5Match) {
      return {
        path: md5Match[1],
        md5: md5Match[2],
        mtime: this.cache.normalizeMtime(md5Match[3])
      };
    }
    const fallbackMtimeMatch = key.match(/^(.*):(\d{12,})$/);
    if (fallbackMtimeMatch) {
      return {
        path: fallbackMtimeMatch[1],
        md5: "",
        mtime: this.cache.normalizeMtime(fallbackMtimeMatch[2])
      };
    }
    return { path: key, md5: "", mtime: undefined };
  }
  getEntryPath(cacheKey: string, entry: CacheEntry | null = null) {
    const entryPath = entry?.path;
    if (entryPath) {
      return this.cache.normalizeVaultPath(entryPath);
    }
    return this.cache.normalizeVaultPath(this.parseLegacyCacheKey(cacheKey).path);
  }
  normalizeCacheData(parsed: unknown) {
    const stored = this.isPlainRecord(parsed) ? parsed : {};
    const parsedEntries = stored["entries"];
    const parsedTombstones = stored["tombstones"];
    // Keep the original key order for revision hashes. Clone the large maps only once below.
    const baseData = this.clonePlainRecord({ ...stored, entries: null, tombstones: null });
    const sourceEntries = this.isPlainRecord(parsedEntries) ? parsedEntries : {};
    const sourceTombstones = this.isPlainRecord(parsedTombstones) ? parsedTombstones : {};
    const entries: Record<string, CacheEntry> = {};
    const tombstones: Record<string, CacheMutationRevision> = {};
    let changed = false;
    if (parsedEntries !== undefined && !this.isPlainRecord(parsedEntries)) {
      changed = true;
      console.warn(getLogTag(this.cache), `cache.entries has invalid type (${Array.isArray(parsedEntries) ? "array" : typeof parsedEntries}); using empty entries`);
    }
    for (const [cacheKey, rawEntry] of Object.entries(sourceEntries)) {
      if (!this.isPlainRecord(rawEntry)) {
        changed = true;
        console.warn(getLogTag(this.cache), `cache entry has invalid type (${Array.isArray(rawEntry) ? "array" : typeof rawEntry}); skipping ${cacheKey}`);
        continue;
      }
      const entry = this.clonePlainRecord(rawEntry) as CacheEntry;
      if (entry.mutationRevision !== undefined) {
        const mutationRevision = this.getMutationRevision(entry.mutationRevision);
        if (mutationRevision) {
          entry.mutationRevision = mutationRevision;
        } else {
          delete entry.mutationRevision;
          changed = true;
        }
      }
      if (this.getLegacyCacheFlag(entry, "skipped") && (!this.cache.hasFiniteNumber(entry.sourceMtime) || !this.cache.hasNonNegativeSize(entry.sourceSize))) {
        changed = true;
        // v1 wrote skipped images under the plain path with the original file's fingerprint.
        if (!/^[a-f0-9]{32}$/i.test(entry.md5 || "") || typeof entry.mtime !== "number" || !Number.isFinite(entry.mtime)
          || typeof entry.originalSize !== "number" || !this.cache.hasNonNegativeSize(entry.originalSize)) {
          continue;
        }
        entry.sourceMtime = entry.mtime;
        entry.sourceSize = entry.originalSize;
      }
      const entryPath = this.getEntryPath(cacheKey, entry);
      if (entryPath && entry.path !== entryPath) {
        entry.path = entryPath;
        changed = true;
      }
      if (this.normalizeCacheEntryState(entry)) {
        changed = true;
      }
      if (this.normalizeCacheEntrySkipReason(entry)) {
        changed = true;
      }
      const parsedKey = this.parseLegacyCacheKey(cacheKey);
      const md5 = entry.md5 || parsedKey.md5 || "";
      const mtime = entry.sourceMtime ?? entry.mtime ?? parsedKey.mtime;
      const normalizedCacheKey = entryPath && mtime !== undefined ? this.cache.buildCacheKey(entryPath, md5, mtime, cacheKey) : cacheKey;
      if (normalizedCacheKey !== cacheKey) {
        changed = true;
      }
      const existingEntry = entries[normalizedCacheKey];
      if (existingEntry && this.compareEntryMutations(existingEntry, entry) >= 0) {
        continue;
      }
      entries[normalizedCacheKey] = entry;
    }
    if (parsedTombstones !== undefined && !this.isPlainRecord(parsedTombstones)) {
      changed = true;
    }
    for (const [cacheKey, rawRevision] of Object.entries(sourceTombstones)) {
      const revision = this.getMutationRevision(rawRevision);
      if (!revision) {
        changed = true;
        continue;
      }
      tombstones[cacheKey] = revision;
      const entry = entries[cacheKey];
      const entryRevision = entry ? this.getMutationRevision(entry.mutationRevision) : null;
      if (!entryRevision || this.compareMutationRevisions(revision, entryRevision) >= 0) {
        delete entries[cacheKey];
      } else {
        delete tombstones[cacheKey];
      }
    }
    return {
      changed,
      data: {
        ...baseData,
        entries,
        tombstones,
        version: this.cache.CACHE_VERSION
      }
    };
  }
  getMutationRevision(value: unknown): CacheMutationRevision | null {
    if (!this.isPlainRecord(value)) {
      return null;
    }
    const counter = Number(value["counter"]);
    const ownerId = value["ownerId"];
    return Number.isSafeInteger(counter) && counter > 0 && typeof ownerId === "string" && ownerId.length > 0
      ? { counter, ownerId }
      : null;
  }
  compareMutationRevisions(left: CacheMutationRevision | null, right: CacheMutationRevision | null) {
    if (!left || !right) {
      return left ? 1 : right ? -1 : 0;
    }
    return left.counter - right.counter || (left.ownerId === right.ownerId ? 0 : left.ownerId > right.ownerId ? 1 : -1);
  }
  compareEntryMutations(left: CacheEntry, right: CacheEntry) {
    const leftRevision = this.getMutationRevision(left.mutationRevision);
    const rightRevision = this.getMutationRevision(right.mutationRevision);
    if (leftRevision || rightRevision) {
      return this.compareMutationRevisions(leftRevision, rightRevision);
    }
    return this.getEntryMutationTime(left) - this.getEntryMutationTime(right);
  }
  getEntryMutationTime(entry: CacheEntry) {
    const candidates = [
      entry.timestamp,
      entry.stateUpdatedAt,
      this.getLegacyCacheNumber(entry, "movedAt"),
      entry.pendingSince,
      entry.outputMtime,
      entry.processedMtime,
      entry.sourceMtime,
      entry.mtime
    ];
    let newest = 0;
    for (const candidate of candidates) {
      const numeric = Number(candidate);
      if (Number.isFinite(numeric) && numeric > newest) {
        newest = numeric;
      }
    }
    return newest;
  }
  getEntryLastAccessTime(entry: CacheEntry) {
    const lastAccessMs = Number(entry.lastAccessMs);
    return Number.isFinite(lastAccessMs) && lastAccessMs > 0 ? lastAccessMs : 0;
  }
  getEntryMutationSignature(entry: CacheEntry) {
    const mutationFields = { ...entry };
    delete mutationFields.lastAccessMs;
    return JSON.stringify(mutationFields);
  }
  getCacheTombstones(data: CacheData) {
    return data.tombstones || {};
  }
  checkCacheKeyPath(existing: CacheEntry | undefined, path: string | undefined) {
    if (existing?.path && path && existing.path !== path && !vaultPathsEqual(existing.path, path)) {
      throw new Error("Conflicting paths for the same cache key");
    }
  }
  mergeCacheEntries(diskEntries: Record<string, CacheEntry>, nextEntries: Record<string, CacheEntry>, existingEntriesOnly = false) {
    const merged: Record<string, CacheEntry> = { ...diskEntries };
    for (const [cacheKey, nextEntry] of Object.entries(nextEntries)) {
      const diskEntry = merged[cacheKey];
      if (!diskEntry) {
        if (!existingEntriesOnly) {
          merged[cacheKey] = nextEntry;
        }
        continue;
      }
      this.checkCacheKeyPath(diskEntry, nextEntry.path);
      const selectedEntry = existingEntriesOnly || this.compareEntryMutations(diskEntry, nextEntry) >= 0
        ? diskEntry
        : nextEntry;
      const lastAccessMs = Math.max(this.getEntryLastAccessTime(diskEntry), this.getEntryLastAccessTime(nextEntry));
      merged[cacheKey] = lastAccessMs > 0 && this.getEntryLastAccessTime(selectedEntry) !== lastAccessMs
        ? { ...selectedEntry, lastAccessMs }
        : selectedEntry;
    }
    return merged;
  }
  mergeCacheTombstones(
    diskTombstones: Record<string, CacheMutationRevision>,
    nextTombstones: Record<string, CacheMutationRevision>,
    existingEntriesOnly = false
  ) {
    const merged = { ...diskTombstones };
    if (existingEntriesOnly) {
      return merged;
    }
    for (const [cacheKey, nextRevision] of Object.entries(nextTombstones)) {
      const diskRevision = merged[cacheKey];
      if (!diskRevision || this.compareMutationRevisions(nextRevision, diskRevision) > 0) {
        merged[cacheKey] = nextRevision;
      }
    }
    return merged;
  }
  buildMergedCachePayload(nextRawData: string, diskRawData: string, existingEntriesOnly = false) {
    const nextData = this.normalizeCacheData(this.parseCacheJson(nextRawData)).data;
    const diskData = this.normalizeCacheData(this.validateStoredCache(this.parseCacheJson(diskRawData))).data;
    const entries = this.mergeCacheEntries(diskData.entries, nextData.entries, existingEntriesOnly);
    const tombstones = this.mergeCacheTombstones(
      this.getCacheTombstones(diskData),
      this.getCacheTombstones(nextData),
      existingEntriesOnly
    );
    for (const cacheKey of new Set([...Object.keys(entries), ...Object.keys(tombstones)])) {
      const entry = entries[cacheKey];
      const tombstone = tombstones[cacheKey];
      if (!tombstone) {
        continue;
      }
      const entryRevision = entry ? this.getMutationRevision(entry.mutationRevision) : null;
      if (!entryRevision || this.compareMutationRevisions(tombstone, entryRevision) >= 0) {
        delete entries[cacheKey];
      } else {
        delete tombstones[cacheKey];
      }
    }
    return this.cache.serializeForDisk({
      ...nextData,
      ...diskData,
      entries,
      tombstones,
      version: this.cache.CACHE_VERSION
    });
  }
}
