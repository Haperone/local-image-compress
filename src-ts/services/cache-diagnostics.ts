import type { Cache } from "../cache";
import { getVaultFileByPath, isExternalFile, normalizeVaultPathForComparison } from "../utils";

type HistoryIssue = "missing" | "stale" | "legacy" | "invalid" | "conflicts";
export interface CacheDiagnosticsOptions {
  signal?: AbortSignal;
  progress?: (done: number, total: number) => Promise<void>;
}

export interface CacheDiagnostics {
  readable: boolean;
  total: number;
  current: number;
  missing: number;
  stale: number;
  legacy: number;
  invalid: number;
  conflicts: number;
  tombstones: number;
  issues: [string, HistoryIssue][];
}

// Inspect a detached disk snapshot, never the live map. Avoid getFreshEntryForFile,
// which records an access time and can enqueue a cache save.
export async function inspectCacheHistory(cache: Cache, options: CacheDiagnosticsOptions): Promise<CacheDiagnostics | null> {
  const stopped = () => options.signal?.aborted || cache.isUnloadingProvider?.();
  if (stopped()) return null;
  const result: CacheDiagnostics = {
    readable: false, total: 0, current: 0, missing: 0, stale: 0,
    legacy: 0, invalid: 0, conflicts: 0, tombstones: 0, issues: []
  };
  let snapshot;
  try {
    const raw = await cache.backupStore.readCurrentForInspection();
    const stored = cache.validateStoredCache(cache.parseCacheJson(raw));
    result.total = Object.keys(stored.entries).length;
    snapshot = cache.normalizeCacheData(stored).data;
    result.tombstones = Object.keys(snapshot.tombstones ?? {}).length;
    result.readable = true;
  } catch {
    // A check must never repair, migrate, or replace a corrupt or unsupported file.
    return stopped() ? null : result;
  }

  const entries = Object.entries(snapshot.entries);
  result.invalid = result.total - entries.length;
  const currentSources = new Set<string>();
  const pendingOutputs = new Map<string, string>();
  const conflicts = new Set<string>();
  const mark = (path: string, issue: HistoryIssue) => {
    result[issue]++;
    if (path) result.issues.push([path, issue]);
  };
  for (let i = 0; i < entries.length; i++) {
    if (stopped()) return null;
    const pair = entries[i];
    if (!pair) continue;
    const [key, entry] = pair;
    const path = cache.getEntryPath(key, entry);
    const file = path ? getVaultFileByPath(cache.app.vault, path) : null;
    if (!path || isExternalFile(file)) {
      mark(path, "invalid");
    } else if (cache.isLegacyEntry(entry)) {
      mark(path, "legacy");
    } else if (!file) {
      mark(path, "missing");
    } else if (!await cache.entryMatchesCurrentFile(entry, file)) {
      mark(path, "stale");
    } else {
      result.current++;
      const source = normalizeVaultPathForComparison(path);
      if (currentSources.has(source)) conflicts.add(path);
      currentSources.add(source);
      if (entry.state === "pending_move" && entry.outputPath) {
        const output = normalizeVaultPathForComparison(entry.outputPath);
        const owner = pendingOutputs.get(output);
        if (owner && owner !== path) conflicts.add(entry.outputPath);
        pendingOutputs.set(output, path);
      }
    }
    if ((i + 1) % 25 === 0 && !stopped()) await options.progress?.(i + 1, result.total);
  }
  for (const path of conflicts) mark(path, "conflicts");
  if (!stopped()) await options.progress?.(result.total, result.total);
  return stopped() ? null : result;
}
