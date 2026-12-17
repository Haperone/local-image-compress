import type { Cache } from "../cache";
import type { CacheData, CacheEntry, CachePathEntries } from "../types";
import { normalizeVaultPathForComparison } from "../utils";

// Derived in memory. Whole-cache replacement (load, migration, rename, restore)
// changes the entries object. Individual writes and rollbacks update only their buckets.
export class CachePathIndex {
  private entries: CacheData["entries"] | undefined;
  private mutations = 0;
  private readonly sources = new Map<string, CachePathEntries>();
  private readonly outputs = new Map<string, Map<string, string>>();

  constructor(private readonly cache: Cache) {}

  get revision() {
    return this.mutations;
  }

  private linkOutput(key: string, entry: CacheEntry, path: string) {
    if (!entry.outputPath || this.cache.getCacheEntryState(entry) !== "pending_move") return;
    const output = normalizeVaultPathForComparison(this.cache.getEntryOutputPath(entry));
    if (!output) return;
    let sources = this.outputs.get(output);
    if (!sources) {
      sources = new Map();
      this.outputs.set(output, sources);
    }
    sources.set(key, path);
  }

  current() {
    if (this.entries !== this.cache.cacheData.entries) {
      this.sources.clear();
      this.outputs.clear();
      for (const [key, entry] of this.cache.getCachePathEntries()) {
        const filePath = this.cache.getEntryPath(key, entry);
        if (!filePath) continue;
        const pathKey = normalizeVaultPathForComparison(filePath);
        const bucket = this.sources.get(pathKey);
        if (bucket) bucket.push([key, entry]);
        else this.sources.set(pathKey, [[key, entry]]);
        this.linkOutput(key, entry, filePath);
      }
      this.entries = this.cache.cacheData.entries;
    }
    return this.sources;
  }

  sourcesForOutput(path: string) {
    this.current();
    return new Set(this.outputs.get(normalizeVaultPathForComparison(path))?.values());
  }

  outputsUnderFolders(folders: string[]) {
    this.current();
    const prefixes = folders.map(path => normalizeVaultPathForComparison(path) + "/");
    const paths: string[] = [];
    for (const output of this.outputs.keys()) {
      if (prefixes.some(prefix => output.startsWith(prefix))) paths.push(output);
    }
    return paths;
  }

  write(key: string, next: CacheEntry | undefined) {
    this.mutations++;
    const entries = this.cache.cacheData.entries;
    const old = entries[key];
    if (next) entries[key] = next;
    else delete entries[key];
    if (entries !== this.entries) return;

    // Replace buckets so an in-progress selection retains its original snapshot.
    const from = old && normalizeVaultPathForComparison(this.cache.getEntryPath(key, old));
    const path = next && this.cache.getEntryPath(key, next);
    const to = path && normalizeVaultPathForComparison(path);
    if (from && from !== to) {
      const remaining = this.sources.get(from)?.filter(([id]) => id !== key);
      if (remaining?.length) this.sources.set(from, remaining);
      else this.sources.delete(from);
    }
    if (old?.outputPath) {
      const output = normalizeVaultPathForComparison(this.cache.getEntryOutputPath(old));
      const links = this.outputs.get(output);
      links?.delete(key);
      if (!links?.size) this.outputs.delete(output);
    }
    if (next && path && to) {
      const bucket = this.sources.get(to)?.slice() ?? [];
      const position = bucket.findIndex(([id]) => id === key);
      bucket[position < 0 ? bucket.length : position] = [key, next];
      this.sources.set(to, bucket);
      this.linkOutput(key, next, path);
    }
  }
}
