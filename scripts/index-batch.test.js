"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { host, vaultFixture } = require("./upgrade-fixture");

const hash = "a".repeat(64);
function file(path) {
  return Object.assign(new host.TFile(), {
    path, name: path.split("/").pop(), extension: path.split(".").pop(), stat: { size: 16000, mtime: 2000 }
  });
}
function moved(path) {
  return { path, state: "moved", timestamp: 3000, originalSize: 20000, processedSize: 16000, processedMtime: 2000, outputSha256: hash };
}
function pending(path, outputPath) {
  return { ...moved(path), state: "pending_move", outputPath, outputSize: 8000, outputMtime: 3000, sourceMtime: 2000, sourceSize: 16000, sourceSha256: hash };
}
function watchTimers(plugin) {
  const timers = new Map();
  let next = 0;
  plugin.setWindowTimeout = (fn) => { timers.set(++next, fn); return next; };
  plugin.clearWindowTimeout = (id) => timers.delete(id);
  return async () => {
    for (const [id, fn] of timers) {
      timers.delete(id);
      await fn();
    }
  };
}

// Count actual lookups and hash requests. Disk latency and CPU speed are not test inputs.
async function indexed(t, count, pendingCount = 0) {
  const f = vaultFixture(t);
  const p = await f.start();
  p.isInitialized = true;
  const images = Array.from({ length: count }, (_, i) => file(`Images/${i}.jpg`));
  const outputs = images.slice(0, pendingCount).map((_, i) => file(`Compressed/${i}.jpg`));
  const paths = new Map([...images, ...outputs].map(image => [image.path, image]));
  const changed = new Set();
  const calls = { hashes: 0, builds: 0 };
  f.vault.getFiles = () => [...paths.values()];
  f.vault.getAbstractFileByPath = f.vault.getFileByPath = (name) => paths.get(name) || null;
  const ports = p.getPlatformPorts();
  ports.hash.fileSha256Hex = async (name) => {
    calls.hashes++;
    return changed.has(name) ? "b".repeat(64) : hash;
  };
  const stat = ports.fs.stat.bind(ports.fs);
  ports.fs.stat = async (name, ...args) => name.startsWith("Compressed/")
    ? paths.has(name) ? { size: 8000, mtimeMs: 3000 } : null
    : stat(name, ...args);
  const c = p.cache;
  c.lastAccessSaveAt = Date.now();
  const entries = c.getCachePathEntries.bind(c);
  c.getCachePathEntries = () => { calls.builds++; return entries(); };
  c.cacheData.entries = Object.fromEntries(images.map((image, i) => [
    image.path, outputs[i] ? pending(image.path, outputs[i].path) : moved(image.path)
  ]));
  p.yieldToUi = async () => {};
  await p.imageIndex.rebuild(c);
  assert.deepEqual(p.imageIndex.getSnapshot(), { totalImages: count, uncompressedImages: 0 });
  assert.equal(calls.hashes, count + pendingCount);
  calls.hashes = calls.builds = 0;
  return { f, p, c, images, outputs, paths, changed, calls, drain: watchTimers(p) };
}

for (const n of [1000, 10000, 50000]) {
  test(`index at ${n} images checks only affected outputs, including same-size replacements`, async (t) => {
    const { p, images, outputs, paths, changed, calls, drain } = await indexed(t, n, 20);
    const ix = p.imageIndex;
    const start = ix.getSnapshot();
    const note = file("Notes/typing.md");
    paths.set(note.path, note);
    await p.handleVaultModify(note);
    await drain();
    assert.equal(ix.getSnapshot(), start, "unrelated note edits must not rebuild the counters");
    changed.add(outputs[1].path);
    paths.delete(outputs[4].path);
    await Promise.all(outputs.map(output => p.handleVaultModify(output)));
    changed.add(outputs[0].path);
    await drain();
    assert.deepEqual(ix.getUncompressedFiles(), [images[0], images[1], images[4]]);
    assert.equal(ix.getSnapshot().uncompressedImages, 3);
    assert.ok(calls.hashes <= 80, `unexpected full verification of unrelated files (${calls.hashes} hashes)`);
    assert.ok(calls.builds <= 2, `rebuilt the entire path map ${calls.builds} times`);
    const full = ix.getSnapshot();
    await ix.rebuild(p.cache);
    assert.deepEqual(ix.getSnapshot(), full);
  });
}

test("an output changed during verification is rechecked, including a final delete", async (t) => {
  const { p, c, outputs, paths, drain } = await indexed(t, 12, 1);
  const original = c.outputMatchesEntry.bind(c);
  let release, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  let first = true;
  c.outputMatchesEntry = async entry => {
    const result = await original(entry);
    if (first) { first = false; started(); await held; }
    return result;
  };
  const modify = p.handleVaultModify(outputs[0]);
  await waiting;
  paths.delete(outputs[0].path);
  const remove = p.handleVaultDelete(outputs[0]);
  release();
  await Promise.all([modify, remove]);
  await drain();
  assert.equal(p.imageIndex.getSnapshot().uncompressedImages, 1);
  paths.set(outputs[0].path, outputs[0]);
  await p.handleVaultCreate(outputs[0]);
  await drain();
  assert.equal(p.imageIndex.getSnapshot().uncompressedImages, 0);
});

test("renaming across the output boundary removes or indexes the actual source", async (t) => {
  const { p, images, paths, drain } = await indexed(t, 2);
  const original = images[0].path;
  async function rename(to) {
    const old = images[0].path;
    paths.delete(old);
    images[0].path = to;
    paths.set(to, images[0]);
    await p.handleVaultRename(images[0], old);
    await drain();
  }
  await rename("Compressed/0.jpg");
  assert.deepEqual(p.imageIndex.getAllFiles(), [images[1]]);
  await rename("Images/back.jpg");
  assert.deepEqual(p.imageIndex.getSnapshot(), { totalImages: 2, uncompressedImages: 1 });
  assert.equal(paths.has(original), false);
});

test("blocked refresh must not resurrect an old record or schedule work after unload", async (t) => {
  const { p, c, images, outputs, drain } = await indexed(t, 5, 1);
  let release, started;
  const waiting = new Promise(resolve => { started = resolve; });
  c.outputMatchesEntry = () => new Promise(resolve => { release = resolve; started(); });
  const update = p.handleVaultModify(outputs[0]);
  await waiting;
  p.imageIndex.remove(images[0].path);
  p.onunload();
  release(false);
  await update;
  await drain();
  assert.equal(p.imageIndex.isReady(), false);
  assert.equal(p.indexRefreshTimers.size, 0);
  assert.deepEqual(p.imageIndex.getSnapshot(), { totalImages: 4, uncompressedImages: 0 });
});

test("live path lookup tracks output changes, rollback, replacement, deletion and case siblings", async (t) => {
  const { c, images, outputs, calls } = await indexed(t, 3, 1);
  const a = images[0].path;
  const old = c.cacheData.entries[a];
  const snapshot = c.getEntriesByPathMap();
  const lookup = (name) => [...c.getSourcePathsForOutput(name)].sort();
  assert.deepEqual(lookup(outputs[0].path.toUpperCase()), [a]);
  const next = c.setMutatedCacheEntry(a, pending(a, "Compressed/new.jpg"));
  assert.deepEqual(lookup(outputs[0].path), []);
  assert.deepEqual(lookup("Compressed/new.jpg"), [a]);
  assert.equal(c.getEntriesForPath(a)[0][1], next);
  assert.equal(c.getEntriesForPathFromMap(a, snapshot)[0][1], old);
  c.rollbackEntryMutationIfCurrent(a, old, undefined, next, c.getEntryMutationSignature(next));
  assert.deepEqual(lookup("Compressed/new.jpg"), []);
  assert.deepEqual(lookup(outputs[0].path), [a]);
  const b = a.toUpperCase();
  c.setMutatedCacheEntry("sibling", pending(b, outputs[0].path));
  assert.deepEqual(lookup(outputs[0].path), [a,b].sort());
  assert.deepEqual(c.getEntriesForPath(a).map(([key]) => key), [a]);
  assert.deepEqual(c.getEntriesForPath(b).map(([key]) => key), ["sibling"]);
  const removed = c.tombstoneCacheEntry(a);
  assert.deepEqual(lookup(outputs[0].path), [b]);
  c.rollbackTombstoneMutationIfCurrent(a, old, undefined, removed);
  assert.deepEqual(lookup(outputs[0].path), [a,b].sort());
  assert.ok(calls.builds <= 1);
  c.cacheData = { version: "2.0.0", entries: {} };
  assert.deepEqual(c.getEntriesForPath(a), []);
  assert.deepEqual(lookup(outputs[0].path), []);
});

function mockEncoding(p) {
  const calls = [];
  p.compressor.compress = async item => {
    calls.push(item.path);
    return { success: true, savings: 20, artifact: { sourcePath: item.path, sourceSize: item.stat.size, outputSize: 12800 } };
  };
  p.cache.addCompressionArtifact = async () => true;
  p.updateImageIndexForFile = async () => {};
  p.cache.createBackup = async () => true;
  return calls;
}

test("a bounded batch uses live state, starts work gradually and preserves a mid-batch cache write", async (t) => {
  const { p, c, calls } = await indexed(t, 1000);
  const items = Array.from({ length: 100 }, (_, i) => file(`New/${i}.jpg`));
  const encoded = mockEncoding(p);
  const expected = items[89];
  const validate = p.validateFileForCompression.bind(p);
  let starts = 0, active = 0, peak = 0;
  p.validateFileForCompression = async item => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    if (item === expected) c.setMutatedCacheEntry("late", moved(item.path));
    try { return await validate(item); } finally { active--; }
  };
  const result = await p.runCompressionBatch(items, {
    onFileStart: () => { if (!encoded.length) starts++; }
  });
  assert.equal(encoded.length, 99);
  assert.equal(encoded.includes(expected.path), false);
  assert.equal(result.skippedAlreadyCompressed, 1);
  assert.equal(result.processed, 100);
  assert.ok(peak <= p.compressionLimiter.getLimit());
  assert.ok(starts <= p.compressionLimiter.getLimit());
  assert.ok(calls.builds <= 1);
});

test("pause drains active work, releases guards and resumes from the remaining files", async (t) => {
  const { p } = await indexed(t, 1);
  const items = Array.from({ length: 30 }, (_, i) => file(`New/${i}.jpg`));
  const calls = mockEncoding(p);
  let guarded = false, paused = false, waits = 0;
  p.withCompressionGuards = async task => {
    guarded = true;
    try { return await task(); } finally { guarded = false; }
  };
  const result = await p.runCompressionBatch(items, {
    pause: {
      isPaused: () => paused,
      waitForResume: async () => {
        waits++;
        assert.equal(guarded, false);
        assert.equal(p.compressionJobsInFlight, 0);
        assert.ok(calls.length > 0 && calls.length < items.length);
        paused = false;
      }
    },
    onCompressed: (_, done) => { if (done === 1) paused = true; }
  });
  assert.equal(waits, 1);
  assert.equal(result.compressed, items.length);
  assert.deepEqual(new Set(calls), new Set(items.map(item => item.path)));
  assert.equal(guarded, false);
  assert.equal(p.compressionWorkflowsInFlight, 0);
});

test("cancelling while paused preserves completed jobs and does not start the queue", async (t) => {
  const { p } = await indexed(t, 1);
  const items = Array.from({ length: 40 }, (_, i) => file(`New/${i}.jpg`));
  const encoded = mockEncoding(p);
  const control = new AbortController();
  p.withCompressionGuards = async task => await task();
  const result = await p.runCompressionBatch(items, {
    signal: control.signal,
    pause: { isPaused: () => encoded.length > 0, waitForResume: async () => control.abort() }
  });
  assert.equal(result.cancelled, true);
  assert.equal(result.compressed, encoded.length);
  assert.equal(result.skippedErrors, 0);
  assert.ok(encoded.length > 0 && encoded.length <= p.compressionLimiter.getLimit());
  assert.equal(p.compressionWorkflowsInFlight, 0);
});

test("resource saver limits load without changing image quality or interrupting active work", async (t) => {
  const f = vaultFixture(t);
  const p = await f.start();
  const originalSettings = structuredClone(p.settings);
  const normal = p.compressionLimiter.getLimit();
  assert.ok(normal > 1);
  assert.equal(p.compressor.activeWorkerCount, normal);
  assert.equal("resourceSaver" in originalSettings, false);
  await p.runLimitedCompression(async () => {
    p.settings.resourceSaver = true;
    await p.saveSettings();
    assert.equal(p.compressor.activeWorkerCount, normal);
    assert.equal(p.compressionLimiter.getLimit(), normal);
  });
  assert.equal(p.compressor.activeWorkerCount, 1);
  assert.equal(p.compressionLimiter.getLimit(), 1);
  assert.equal(p.moveService.getIOConcurrency(), 1);
  const list = Array.from({ length: 60 }, (_, i) => file(`Images/${i}.jpg`));
  let active = 0, peak = 0;
  p.cache.isFileAlreadyProcessed = async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return false;
  };
  assert.deepEqual(await p.filterUnprocessedImageFiles(list), list);
  assert.equal(peak, 1);
  await f.stop(p);
  const next = await f.start();
  assert.equal(next.compressor.activeWorkerCount, 1);
  assert.equal(next.compressionLimiter.getLimit(), 1);
  assert.deepEqual(next.settings, { ...originalSettings, resourceSaver: true });
  next.settings.resourceSaver = false;
  await next.saveSettings();
  assert.equal(next.compressionLimiter.getLimit(), normal);
  assert.equal(next.compressor.activeWorkerCount, normal);
  assert.deepEqual(next.settings, originalSettings);
  assert.deepEqual(await next.loadData(), originalSettings);
});

test("folder pickers prefer the folder API and retain the Obsidian 1.4 fallback", async (t) => {
  const p = await vaultFixture(t).start();
  const root = Object.assign(new host.TFolder(), { path: "/" });
  const dir = Object.assign(new host.TFolder(), { path: "Фото" });
  let legacy = 0, modern = 0;
  p.app.vault.getAllLoadedFiles = () => { legacy++; return [root, file("plain.jpg"), dir]; };
  p.app.vault.getAllFolders = includeRoot => { modern++; return includeRoot ? [root, dir] : [dir]; };
  const choices = [];
  p.showFolderSelector = async list => { choices.push(list); return null; };
  await p.compressImagesInFolder();
  assert.equal(modern, 1);
  assert.equal(legacy, 0);
  delete p.app.vault.getAllFolders;
  await p.compressImagesInFolder();
  assert.equal(legacy, 1);
  assert.deepEqual(choices, [["/", "Фото"], ["/", "Фото"]]);
});

test("selected folder reads only its children, with a single scan reserved for the whole vault", async (t) => {
  const p = await vaultFixture(t).start();
  const folder = (path, children) => Object.assign(new host.TFolder(), { path, children });
  const outside = file("AB/out.png");
  const direct = file("A/a.jpg");
  const nested = file("A/B/b.jpg");
  const top = file("root.png");
  const sub = folder("A/B", [nested]);
  const dir = folder("A", [direct, sub]);
  const root = folder("/", [top, dir, folder("AB", [outside])]);
  const vault = p.app.vault;
  let scans = 0;
  vault.getFiles = () => { scans++; return [direct, nested, outside, top]; };
  vault.getRoot = () => root;
  vault.getAbstractFileByPath = path => path === "A" ? dir : null;
  const selected = [];
  p.filterUnprocessedImageFiles = async files => files;
  p.processBatchCompression = async items => { selected.push(items.map(f => f.path).sort()); };
  await p.compressImagesInFolderPath("A/");
  await p.compressImagesInFolderPath("A", true);
  await p.compressImagesInFolderPath("", false);
  await p.compressImagesInFolderPath("../A", true);
  await p.compressImagesInFolderPath("missing", true);
  assert.equal(scans, 0);
  assert.deepEqual(selected, [["A/a.jpg"], ["A/B/b.jpg", "A/a.jpg"], ["root.png"]]);
  await p.compressAllImages();
  assert.equal(scans, 1);
  assert.deepEqual(selected.at(-1), ["A/B/b.jpg", "A/a.jpg", "AB/out.png", "root.png"]);
});

test("pending outputs still refresh after switching output folders", async (t) => {
  const { p, c, images, outputs, paths, changed, calls, drain } = await indexed(t, 5000, 2);
  p.settings.outputFolder = "Other";
  p.settings.allowedRoots = ["Images"];
  const output = outputs[0];
  const old = output.path;
  const ix = p.imageIndex;
  await ix.rebuild(c);

  async function check(event, count) {
    calls.hashes = 0;
    await event;
    await drain();
    const before = ix.getSnapshot();
    assert.equal(before.uncompressedImages, count);
    assert.ok(calls.hashes <= 12, "one output or subfolder rehashed unrelated sources");
    await ix.rebuild(c);
    assert.deepEqual(ix.getSnapshot(), before);
  }
  changed.add(old);
  await check(p.handleVaultModify(output), 1);
  assert.deepEqual(ix.getUncompressedFiles(), [images[0]]);
  changed.clear();
  await check(p.handleVaultModify(output), 0);
  paths.delete(old);
  await check(p.handleVaultDelete(output), 1);
  paths.set(old, output);
  await check(p.handleVaultCreate(output), 0);

  paths.delete(old);
  const renamed = file("Elsewhere/0.jpg");
  paths.set(renamed.path, renamed);
  await check(p.handleVaultRename(renamed, old), 1);
  paths.delete(renamed.path);
  paths.set(old, output);
  await check(p.handleVaultRename(output, renamed.path), 0);

  const folder = Object.assign(new host.TFolder(), { path: "Compressed" });
  paths.delete(old);
  await check(p.handleVaultDelete(folder), 1);
  paths.set(old, output);
  await check(p.handleVaultCreate(folder), 0);
});

test("a previous output can become a source without losing its pending dependency", async (t) => {
  const { p, c, images, outputs, changed, drain } = await indexed(t, 3, 1);
  p.settings.outputFolder = "Other";
  await p.imageIndex.rebuild(c);
  assert.deepEqual(p.imageIndex.getUncompressedFiles(), [outputs[0]]);
  changed.add(outputs[0].path);
  await p.handleVaultModify(outputs[0]);
  await drain();
  assert.deepEqual(p.imageIndex.getUncompressedFiles(), [images[0], outputs[0]]);
});

test("uncached deletes and renames skip full cache enumeration while folders keep subtree checks", async (t) => {
  const { p, c, calls, drain } = await indexed(t, 1000);
  const original = c.getCacheTombstones.bind(c);
  let clones = 0;
  c.getCacheTombstones = (data) => { clones++; return original(data); };
  await p.handleVaultDelete(file("Notes/old.md"));
  await p.handleVaultDelete(file("Notes/unused.jpg"));
  await p.handleVaultRename(file("Notes/new.jpg"), "Notes/missing.jpg");
  await drain();
  assert.deepEqual(calls, { builds: 0, hashes: 0 });
  assert.equal(clones, 0);
  await p.handleVaultDelete(Object.assign(new host.TFolder(), { path: "Archive" }));
  assert.equal(calls.builds, 1);
});

test("concurrent dashboard requests share verification only while it is in flight", async t => {
  const { p, calls } = await indexed(t, 1000, 20);
  let moveCounts = 0;
  p.moveService.getCompressedFilesCount = async () => { moveCounts++; return 20; };
  const snapshots = await Promise.all(Array.from({ length: 8 }, () => p.getStatsSnapshot()));
  for (const snapshot of snapshots) assert.deepEqual(snapshot, snapshots[0]);
  assert.equal(snapshots[0].savings.processedFiles, 1000);
  assert.equal(moveCounts, 1);
  assert.equal(calls.hashes, 1020);
  await p.getStatsSnapshot();
  assert.equal(calls.hashes, 2040);
  assert.equal(moveCounts, 2);
  p.moveService.getCompressedFilesCount = async () => { throw new Error("storage not ready"); };
  await assert.rejects(p.getStatsSnapshot(), /storage not ready/);
  p.moveService.getCompressedFilesCount = async () => 15;
  assert.equal((await p.getStatsSnapshot()).compressedFilesCount, 15);
});

test("in-flight statistics invalidate on a write, rollback, restore, Vault activity and settings", async t => {
  const { p, c, images, outputs } = await indexed(t, 5, 1);
  const a = images[0].path;
  const old = c.cacheData.entries[a];
  const pending = [];
  p.moveService.getCompressedFilesCount = async () => 0;
  p.savingsCalculator.collectImageStats = () => new Promise(resolve => {
    const totalImages = pending.length;
    pending.push(() => resolve({ totalImages, uncompressedImages: 0, savings: {} }));
  });
  const first = p.getStatsSnapshot();
  const same = p.getStatsSnapshot();
  assert.equal(pending.length, 1);
  const newEntry = c.setMutatedCacheEntry(a, moved(a));
  const second = p.getStatsSnapshot();
  assert.equal(pending.length, 2);
  pending[0]();
  assert.equal((await first).totalImages, 0);
  assert.equal((await same).totalImages, 0);
  const stillSecond = p.getStatsSnapshot();
  assert.equal(pending.length, 2, "an older request cleared its successor");
  c.rollbackEntryMutationIfCurrent(a, old, undefined, newEntry, c.getEntryMutationSignature(newEntry));
  const third = p.getStatsSnapshot();
  c.cacheData = { ...c.cacheData, entries: { ...c.cacheData.entries } };
  const fourth = p.getStatsSnapshot();
  await p.handleVaultModify(outputs[0]);
  const fifth = p.getStatsSnapshot();
  p.settings.resourceSaver = true;
  p.applyRuntimeSettings();
  const sixth = p.getStatsSnapshot();
  p.imageIndex.remove(a);
  const seventh = p.getStatsSnapshot();
  assert.equal(pending.length, 7);
  pending.slice(1).reverse().forEach(release => release());
  const done = await Promise.all([second, stillSecond, third, fourth, fifth, sixth, seventh]);
  assert.deepEqual(done.map(snapshot => snapshot.totalImages), [1, 1, 2, 3, 4, 5, 6]);
});

test("scheduled updates ignore superseded and unloaded callbacks and contain rejected reads", async t => {
  const { p, images } = await indexed(t, 3);
  const timers = [];
  p.setWindowTimeout = callback => { timers.push(callback); return timers.length; };
  p.clearWindowTimeout = () => {};
  const name = images[0].path;
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  p.updateImageIndexForFile = async () => { throw new Error("unreadable image"); };
  p.statusBarController.update = async () => { throw new Error("status unavailable"); };
  p.scheduleImageIndexRefresh(name);
  p.scheduleImageIndexRefresh(name);
  await timers[0]();
  assert.equal(p.indexRefreshTimers.get("file:" + name), 2);
  assert.equal(errors.length, 0);
  await timers[1]();
  assert.equal(errors.length, 1);
  assert.equal(p.indexRefreshTimers.size, 0);
  p.scheduleStatusBarUpdate();
  p.statusUpdateFirstQueuedAt = Date.now() - 3000;
  p.scheduleStatusBarUpdate();
  await timers[2]();
  assert.equal(p.statusUpdateTimer, 4);
  assert.equal(errors.length, 1);
  await timers[3]();
  assert.equal(errors.length, 2);
  let retried = 0;
  p.statusBarController.update = async () => { retried++; };
  p.scheduleStatusBarUpdate();
  await timers[4]();
  assert.equal(retried, 1);
  p.scheduleStatusBarUpdate();
  p.scheduleImageIndexRefresh(name);
  p.onunload();
  await timers[5]();
  await timers[6]();
  assert.equal(retried, 1);
  assert.equal(errors.length, 2);
  assert.equal(p.indexRefreshTimers.size, 0);
});

test("overlapping rebuilds keep a completed snapshot after a newer read fails", async (t) => {
  const { p, c, calls } = await indexed(t, 3);
  const ix = p.imageIndex;
  const previous = ix.getSnapshot();
  let resume;
  p.yieldToUi = () => new Promise(resolve => { resume = resolve; });
  const first = ix.rebuild(c);
  assert(!ix.isReady());
  p.yieldToUi = async () => { throw new Error("interrupted"); };
  await assert.rejects(ix.rebuild(c), /interrupted/);
  resume();
  await first;
  assert(ix.isReady());
  assert.equal(await p.getImageCompressionCounts(), previous);
  assert.equal(calls.hashes, 0);
});

test("a failed rebuild cannot reuse a previous folder restriction", async (t) => {
  const { p, c } = await indexed(t, 3);
  const ix = p.imageIndex;
  p.settings.allowedRoots = ["Elsewhere"];
  p.yieldToUi = async () => { throw new Error("interrupted"); };
  await assert.rejects(ix.rebuild(c), /interrupted/);
  assert(!ix.isReady());
  assert.deepEqual(p.getAllImageFiles(), []);
  assert.deepEqual(await p.getImageCompressionCounts(), { totalImages: 0, uncompressedImages: 0 });
  p.yieldToUi = async () => {};
  await ix.rebuild(c);
  assert(ix.isReady());
  assert.deepEqual(ix.getAllFiles(), []);
});

test("a rebuild skips publication when the output folder changed during a yield", async (t) => {
  const { p, c } = await indexed(t, 3);
  const ix = p.imageIndex;
  p.yieldToUi = async () => { p.settings.outputFolder = "Images"; };
  await ix.rebuild(c);
  assert(!ix.isReady());
  assert.deepEqual(p.getAllImageFiles(), []);
  p.yieldToUi = async () => {};
  await ix.rebuild(c);
  assert(ix.isReady());
  assert.deepEqual(ix.getAllFiles(), []);
});
