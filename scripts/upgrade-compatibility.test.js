"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { host, Plugin, loadPlugin, vaultFixture } = require("./upgrade-fixture");

// These keys are inputs from the published formats. Do not generate them through the code under test.
const md5 = "0123456789abcdef0123456789abcdef";
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const key = (name, mtime) => "v2:" + crypto.createHash("sha256").update([name.toLowerCase(), md5, mtime].join("\n")).digest("hex");
function moved(name) {
  return {
    path: name, md5, state: "moved", sourceMtime: 100, sourceSize: 1000, originalSize: 1000,
    processedMtime: 200, processedSize: 600, outputSize: 600, timestamp: 300, stateUpdatedAt: 300
  };
}

test("1.0.0 settings and exact savings survive migration, save and a second load", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Фото/окно.jpg", 600, 200);
  f.add("Other/outside.png", 80, 200);
  const settings = {
    pngQuality: { min: 41, max: 75 }, jpegQuality: 79, allowedRoots: ["Фото"], outputFolder: "Копии",
    autoBackgroundCompression: false, autoMoveCompressedEnabled: false, extra: { retained: true }
  };
  fs.writeFileSync(f.data, JSON.stringify(settings, null, 2));
  const legacy = JSON.stringify({
    version: "1.0.0", entries: { [photo.path + ":" + md5 + ":100"]: { md5, mtime: 100, timestamp: 300, originalSize: 1000 } }
  }, null, 2);
  fs.writeFileSync(f.cache, legacy);
  const first = await f.start();
  assert.equal(fs.readFileSync(f.data, "utf8"), JSON.stringify(settings, null, 2));
  const backups = path.join(f.root, ".local-image-compress/backups/cache");
  assert(fs.readdirSync(backups).some((file) => fs.readFileSync(path.join(backups, file), "utf8") === legacy));
  first.settings.jpegQuality = 80;
  await first.saveSettings();
  for (const [name, value] of Object.entries({ ...settings, jpegQuality: 80 })) {
    assert.deepEqual(read(f.data)[name], value);
  }
  for (let launch = 0; launch < 2; launch++) {
    const plugin = launch === 0 ? first : await f.start();
    for (const [name, value] of Object.entries({ ...settings, jpegQuality: 80 })) {
      assert.deepEqual(plugin.settings[name], value);
    }
    await plugin.imageIndex.rebuild(plugin.cache);
    assert.deepEqual(await plugin.getImageCompressionCounts(), { totalImages: 1, uncompressedImages: 0 });
    assert.deepEqual(await plugin.savingsCalculator.calculateSpaceSavings(), {
      originalSize: 1000, currentSize: 600, savedSize: 400, savedPercentage: 40,
      totalFiles: 1, processedFiles: 1, estimatedFiles: 0
    });
    await f.stop(plugin);
  }
  assert.equal(read(f.cache).entries[key(photo.path, 100)].originalSize, 1000);
  assert.deepEqual(fs.readFileSync(path.join(f.root, photo.path)), Buffer.alloc(600, 65));
});

test("v2 compaction preserves a synced record added after startup", async (t) => {
  const f = vaultFixture(t);
  const old = "Photos/gone.jpg";
  const other = "Photos/synced.jpg";
  const disk = { version: "2.0.0", entries: { [key(old, 100)]: moved(old) } };
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  const plugin = await f.start();
  disk.entries[key(other, 100)] = moved(other);
  disk.foreign = { note: "updated by a synced client" };
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  assert.equal((await plugin.cache.compactCache()).removed, 1);
  const result = read(f.cache);
  assert(result.tombstones[key(old, 100)]);
  assert.deepEqual(result.entries[key(other, 100)], moved(other));
  assert.deepEqual(result.foreign, disk.foreign);
});

test("v2 rename preserves a synced record and its savings after restart", async (t) => {
  const f = vaultFixture(t);
  const old = "Photos/old.jpg";
  const next = f.add("Photos/new.jpg", 600, 200);
  const other = f.add("Photos/other.jpg", 600, 200);
  const disk = { version: "2.0.0", entries: { [key(old, 100)]: moved(old) } };
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  const plugin = await f.start();
  disk.entries[key(other.path, 100)] = moved(other.path);
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  assert(await plugin.cache.renameCacheEntries(old, next.path));
  await f.stop(plugin);
  const second = await f.start();
  assert.equal((await second.savingsCalculator.calculateSpaceSavings()).savedSize, 800);
  assert.deepEqual(Object.keys(read(f.cache).entries).sort(), [key(other.path, 100), key(next.path, 100)].sort());
});

test("a missing Vault entry is not proof of a missing file during startup", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Photos/not-indexed.jpg", 600, 200);
  const disk = { version: "2.0.0", entries: { [key(photo.path, 100)]: moved(photo.path) } };
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  const plugin = await f.start();
  f.vault.getFileByPath = () => null;
  assert.equal((await plugin.cache.compactCache()).removed, 0);
  assert.deepEqual(read(f.cache), disk);
});

test("a file that reappears during the safety backup keeps its record", async (t) => {
  const f = vaultFixture(t);
  const name = "Photos/returning.jpg";
  const disk = { version: "2.0.0", entries: { [key(name, 100)]: moved(name) } };
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  const plugin = await f.start();
  const backup = plugin.cache.createBackup.bind(plugin.cache);
  plugin.cache.createBackup = async () => {
    const result = await backup();
    f.add(name, 600, 200);
    return result;
  };
  assert.equal((await plugin.cache.compactCache()).removed, 0);
  assert.deepEqual(read(f.cache), disk);
});

test("an unavailable backup folder stops destructive maintenance", async (t) => {
  const f = vaultFixture(t);
  const plugin = await f.start();
  const name = "Photos/gone.jpg";
  const disk = { version: "2.0.0", entries: { [key(name, 100)]: moved(name) } };
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  await plugin.cache.loadCache();
  plugin.cache.ports.fs.copyFile = async () => { throw new Error("backup unavailable"); };
  assert.equal((await plugin.cache.compactCache()).removed, 0);
  assert.deepEqual(read(f.cache), disk);
  assert.equal(plugin.cache.getEntriesForPath(name).length, 1);
});

test("a migration write error cannot reset a readable cache", async (t) => {
  const f = vaultFixture(t);
  const plugin = await f.start();
  const legacy = { version: "1.0.0", entries: { "photo.jpg": { originalSize: 2048 } } };
  fs.writeFileSync(f.cache, JSON.stringify(legacy));
  const write = plugin.cache.writeCacheFileAtomic.bind(plugin.cache);
  plugin.cache.writeCacheFileAtomic = async (data, ...args) => {
    if (Object.keys(JSON.parse(data).entries).length) throw new Error("migration I/O failure");
    return await write(data, ...args);
  };
  await assert.rejects(plugin.cache.loadCache(), /migration I\/O failure/);
  assert.deepEqual(read(f.cache), legacy);
  assert.equal(plugin.cache.brokenCacheBackupPath, null);
});

test("a failed safety backup cannot publish a migration", async (t) => {
  const f = vaultFixture(t);
  const plugin = await f.start();
  const legacy = { version: "1.0.0", entries: { "photo.jpg": { originalSize: 2048 } } };
  fs.writeFileSync(f.cache, JSON.stringify(legacy));
  plugin.cache.ports.fs.copyFile = async () => { throw new Error("backup unavailable"); };
  await assert.rejects(plugin.cache.loadCache(), /backup/i);
  assert.deepEqual(read(f.cache), legacy);
});

test("a future cache is preserved on load and on a stale instance's later save", async (t) => {
  const f = vaultFixture(t);
  const plugin = await f.start();
  const future = { version: "3.0.0", entries: { "photo.jpg": { state: "new-format" } }, extra: [1, 2] };
  fs.writeFileSync(f.cache, JSON.stringify(future));
  assert.equal(await plugin.cache.saveCache({ mergeDiskEntries: true }), false);
  assert.deepEqual(read(f.cache), future);
  await assert.rejects(plugin.cache.loadCache(), /version/i);
  assert.deepEqual(read(f.cache), future);
});

test("v1 skipped images with MD5, size and mtime retain their history without contributing fictitious savings", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Photos/small.png", 400, 100);
  f.add("Compressed/Photos/small.png", 100, 150);
  const digest = crypto.createHash("md5").update(Buffer.alloc(400, 65)).digest("hex");
  const skipped = { skipped: true, reason: "too_small", md5: digest, mtime: 100, timestamp: 120, originalSize: 400 };
  fs.writeFileSync(f.cache, JSON.stringify({ version: "1.0.0", entries: { [photo.path]: skipped } }));
  const plugin = await f.start();
  assert.equal(plugin.cache.getEntriesForPath(photo.path)[0]?.[1].skipReason, "too_small");
  assert.deepEqual(await plugin.savingsCalculator.calculateSpaceSavings(), {
    originalSize: 400, currentSize: 400, savedSize: 0, savedPercentage: 0,
    totalFiles: 1, processedFiles: 1, estimatedFiles: 0
  });
  fs.writeFileSync(path.join(f.root, photo.path), Buffer.alloc(400, 66));
  assert.equal(await plugin.cache.isFileAlreadyProcessed(photo), false);
});

test("unreadable storage and invalid cache shapes preserve the original bytes and in-memory records", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Photos/current.jpg", 600, 200);
  const previous = { version: "2.0.0", entries: { [key(photo.path, 100)]: moved(photo.path) } };
  fs.writeFileSync(f.cache, JSON.stringify(previous));
  const plugin = await f.start();
  const cache = plugin.cache;
  const readText = cache.ports.fs.readText.bind(cache.ports.fs);
  cache.ports.fs.readText = async (file, ...args) => {
    if (file === cache.cacheFile) throw new Error("storage temporarily unavailable");
    return await readText(file, ...args);
  };
  await assert.rejects(cache.loadCache(), /temporarily unavailable/);
  assert.deepEqual(read(f.cache), previous);
  cache.ports.fs.readText = readText;
  for (const raw of ["null", "[]", '{"entries":[]}', '{"version":"2.1.0","entries":{}}', '{"futureData":true}']) {
    fs.writeFileSync(f.cache, raw);
    await assert.rejects(cache.loadCache(), /cache structure|cache version/i);
    assert.throws(() => cache.loadCacheSync(), /cache structure|cache version/i);
    assert.equal(cache.getEntriesForPath(photo.path).length, 1);
    assert.equal(cache.brokenCacheBackupPath, null);
    assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  }
});

test("incomplete migration copies and exhausted write retries never publish a partial upgrade", async (t) => {
  const f = vaultFixture(t);
  const plugin = await f.start();
  const cache = plugin.cache;
  const raw = JSON.stringify({ entries: { "photo.jpg": { originalSize: 2048 } } }, null, 2);
  fs.writeFileSync(f.cache, raw);
  const copy = cache.ports.fs.copyFile.bind(cache.ports.fs);
  cache.ports.fs.copyFile = async (_, dest) => fs.writeFileSync(path.join(f.root, dest), "truncated");
  await assert.rejects(cache.loadCache(), /backup/i);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  cache.ports.fs.copyFile = copy;
  let commits = 0;
  cache.writeCacheFileAtomic = async () => { commits++; return false; };
  await assert.rejects(cache.loadCache(), /committed/i);
  assert.equal(commits, 3);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  assert.equal(cache.getEntriesForPath("photo.jpg").length, 0);
  cache.persistPendingCacheWriteSync = () => false;
  assert.throws(() => cache.loadCacheSync(), /preserved/i);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  assert.equal(cache.getEntriesForPath("photo.jpg").length, 0);
});

test("unreadable settings cannot start default automation or be replaced by a later save", async (t) => {
  const f = vaultFixture(t);
  const original = '{"autoBackgroundCompression":false,"allowedRoots":["Photos"]';
  for (const raw of [original, "[]", "false", "null"]) {
    fs.writeFileSync(f.data, raw);
    const plugin = f.make();
    await assert.rejects(plugin.initializePlugin(), /settings/i);
    assert(!plugin.cache);
    assert(!fs.existsSync(f.cache));
    await plugin.saveSettings();
    assert.equal(fs.readFileSync(f.data, "utf8"), raw);
    await f.stop(plugin);
  }
  fs.writeFileSync(f.data, original + "}");
  const next = await f.start();
  assert.equal(next.settings.autoBackgroundCompression, false);
  assert.deepEqual(next.settings.allowedRoots, ["Photos"]);
});

test("a null settings result is only safe on a confirmed first install", async (t) => {
  const f = vaultFixture(t);
  const raw = JSON.stringify({ allowedRoots: ["Photos"], autoBackgroundCompression: false });
  fs.writeFileSync(f.data, raw);
  for (const unavailable of [false, true]) {
    const plugin = f.make();
    plugin.loadData = async () => null;
    if (unavailable) plugin.getPlatformPorts().fs.stat = async () => { throw new Error("storage unavailable"); };
    await assert.rejects(plugin.initializePlugin(), /settings/i);
    await plugin.saveSettings();
    assert(!plugin.cache);
    assert.equal(fs.readFileSync(f.data, "utf8"), raw);
    await f.stop(plugin);
  }
  fs.unlinkSync(f.data);
  const first = await f.start();
  assert(first.cache);
  assert.deepEqual(first.settings.allowedRoots, []);
});

test("a queued settings save includes only values accepted at the time of the request", async (t) => {
  const f = vaultFixture(t);
  const plugin = await f.start();
  plugin.settings.jpegQuality = 75;
  plugin.settings.pngQuality.max = 80;
  plugin.settings.allowedRoots = ["Photos"];
  const saved = plugin.saveSettings();
  plugin.settings.jpegQuality = 5;
  plugin.settings.pngQuality.max = 15;
  plugin.settings.allowedRoots.push("Other");
  await saved;
  const settings = read(f.data);
  assert.equal(settings.jpegQuality, 75);
  assert.equal(settings.pngQuality.max, 80);
  assert.deepEqual(settings.allowedRoots, ["Photos"]);
});

test("external files opened by Obsidian never trigger a read or a same-named Vault operation", async (t) => {
  const f = vaultFixture(t);
  const local = f.add("Photos/only.jpg", 500, 300);
  const plugin = await f.start();
  let reads = 0;
  f.vault.cachedRead = async () => { reads++; return "![[Photos/only.jpg]]"; };
  const outside = Object.assign(new host.TExternalFile(), { path: "note.md", extension: "md" });
  assert.deepEqual(await plugin.imageScanner.getImagesInNote(outside), []);
  assert.equal(reads, 0);
  assert.equal(plugin.isImageFile(Object.assign(new host.TExternalFile(), local)), false);
  assert.equal(plugin.isImageFile(local), true);
  const note = Object.assign(new host.TFile(), { path: "note.md", extension: "md" });
  assert.deepEqual(await plugin.imageScanner.getImagesInNote(note), [local]);
});

test("note embeds exclude ordinary links, examples and escapes without losing nested labels", async (t) => {
  const f = vaultFixture(t);
  const note = f.add("Notes/test.md", 100, 100);
  const wiki = f.add("Photos/wiki.jpg", 500, 300);
  const relative = f.add("Notes/local (1).png", 600, 300);
  const nested = f.add("Photos/nested.png", 600, 300);
  const escaped = f.add("Photos/escaped.jpg", 600, 300);
  f.add("Photos/link.jpg", 600, 300);
  f.add("Photos/example.png", 600, 300);
  f.add("Photos/escaped-wiki.png", 600, 300);
  f.add("Photos/escaped-md.png", 600, 300);
  const plugin = await f.start();
  f.vault.cachedRead = async () => [
    "![[Photos/wiki.jpg|400]] [ordinary](Photos/link.jpg)",
    "![unclosed label",
    "[ordinary](Photos/example.png)",
    "\\![[Photos/escaped-wiki.png]]",
    "\\![literal](Photos/escaped-md.png)",
    "![alt [inside]](local%20(1).png)",
    "![other \\] text](../Photos/nested.png)",
    "\\\\![real embed](Photos/escaped.jpg)"
  ].join("\n");
  assert.deepEqual(await plugin.imageScanner.getImagesInNote(note), [wiki, relative, nested, escaped]);
});

test("encoded and unencoded external URI targets never resolve to a Vault image", async (t) => {
  const plugin = await vaultFixture(t).start();
  const scanner = plugin.imageScanner;
  for (const uri of ["file:///C:/Photos/a.jpg", "<obsidian://open/a.png>", "app://local/a.jpg", "//cdn.example.com/a.jpg", "https%3A%2F%2Fhost%2Fa.png", "%5C%5Cserver%5Ca.jpg", "C:\\Photos\\a.png"]) {
    assert.equal(scanner.normalizeEmbeddedImageTarget(uri), null, uri);
  }
  assert.equal(scanner.normalizeEmbeddedImageTarget("../Images/photo%20one.jpg#test"), "../Images/photo one.jpg");
});

test("known embed paths are looked up without enumerating the entire Vault", async (t) => {
  const f = vaultFixture(t);
  const note = f.add("Notes/test.md", 100, 100);
  const local = f.add("Notes/image.png", 600, 400);
  const root = f.add("Photos/image.jpg", 700, 400);
  const plugin = await f.start();
  let scans = 0;
  const getFiles = f.vault.getFiles;
  f.vault.getFiles = () => { scans++; return getFiles(); };
  f.vault.cachedRead = async () => "![[Photos/image.jpg]]\n![](image.png)\n![](../Photos/image.jpg)";
  assert.deepEqual(await plugin.imageScanner.getImagesInNote(note), [root, local]);
  assert.equal(scans, 0);
  f.vault.cachedRead = async () => "![[image.jpg]]\n![[missing.png]]\n![[image.jpg]]";
  assert.deepEqual(await plugin.imageScanner.getImagesInNote(note), [root]);
  assert.equal(scans, 1);
});

test("a closing pop-out cannot cancel the compression read timeout", async (t) => {
  const f = vaultFixture(t);
  const plugin = await f.start();
  const photo = f.add("Photos/one.jpg", 600, 200);
  plugin.app.workspace.activeWindow = { setTimeout: () => 1, clearTimeout() {} };
  plugin.compressor.processTimeoutMs = 5;
  let notices = 0;
  const slowVault = { readBinary: async () => await new Promise((resolve) => setTimeout(() => resolve(new ArrayBuffer(16)), 30)) };
  await assert.rejects(plugin.compressor.readBinaryWithTimeout(slowVault, photo, () => { notices++; }), /timed out/);
  assert.equal(notices, 1);
});

test("bulk selection builds one cache index and still checks live file identities", async (t) => {
  const f = vaultFixture(t);
  const plugin = await f.start();
  const files = Array.from({ length: 400 }, (_, i) => Object.assign(new host.TFile(), {
    path: "Photos/" + i + ".jpg", extension: "jpg", stat: { size: 600, mtime: 200 }
  }));
  plugin.cache.cacheData.entries = Object.fromEntries(files.map((file) => [
    key(file.path, 100), { ...moved(file.path), lastAccessMs: Date.now() }
  ]));
  files[20].stat.size++;
  files[250].stat.mtime++;
  const index = plugin.cache.getEntriesByPathMap.bind(plugin.cache);
  let builds = 0;
  plugin.cache.getEntriesByPathMap = () => { builds++; return index(); };
  const expected = [files[20], files[250]];
  assert.deepEqual(await plugin.filterUnprocessedImageFiles(files), expected);
  assert.equal(builds, 1);
  builds = 0;
  plugin.backgroundCompressionService.isUserInactive = () => true;
  plugin.getAllImageFiles = () => files;
  plugin.statusBarController.update = async () => {};
  let background;
  plugin.processBatchCompressionBackground = async (selection) => { background = selection; };
  await plugin.backgroundCompressionService.startBackgroundCompression();
  assert.deepEqual(background, expected);
  assert.equal(builds, 1);
});

function cacheBackupName(index, broken = false) {
  const suffix = String(index).padStart(3, "0");
  return broken
    ? "tinyLocal-cache.broken-2020-01-01T10-00-00-" + suffix + "Z-deadbeef.json"
    : "tinyLocal-cache-backup-2020-01-01T10-00-00-" + suffix + ".json";
}

test("backup retention avoids reading protected files and verifies expired files before removal", async (t) => {
  const f = vaultFixture(t);
  const plugin = await f.start();
  const dir = plugin.cache.cacheBackupsDir;
  const full = path.join(f.root, dir);
  fs.mkdirSync(full, { recursive: true });
  const names = Array.from({ length: 12 }, (_, i) => cacheBackupName(i));
  for (const name of names) fs.writeFileSync(path.join(full, name), "{}");
  const hash = plugin.cache.ports.hash;
  const fileHash = hash.fileSha256Hex.bind(hash);
  const reads = [];
  hash.fileSha256Hex = async (file, ...args) => { reads.push(path.basename(file)); return await fileHash(file, ...args); };
  await plugin.cache.cleanupOldBackups(dir);
  assert.deepEqual(reads, []);
  const old = new Date(Date.now() - 9 * 86400000);
  for (const name of names.slice(0, 2)) fs.utimesSync(path.join(full, name), old, old);
  await plugin.cache.cleanupOldBackups(dir);
  assert.deepEqual(reads.sort(), names.slice(0, 2));
  assert.deepEqual(fs.readdirSync(full).sort(), names.slice(2).sort());
  assert.equal(fs.readdirSync(path.join(f.root, ".trash")).length, 2);
});

test("current v2 metadata, tombstones and record order survive load and a no-op merge byte for byte", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Photos/current.jpg", 600, 200);
  const deleted = key("Photos/removed.jpg", 100);
  const revision = { counter: 4, ownerId: "a".repeat(32) };
  const existing = {
    entries: { [key(photo.path, 100)]: moved(photo.path) },
    tombstones: { [deleted]: revision },
    version: "2.0.0",
    extra: { values: ["historical", 42] }
  };
  const raw = JSON.stringify(existing);
  fs.writeFileSync(f.cache, raw);
  const plugin = await f.start();
  assert.equal(plugin.cache.serializeForDisk(), raw);
  assert.equal(await plugin.cache.saveCache(), true);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  assert(!fs.existsSync(path.join(f.root, plugin.cache.cacheBackupsDir)));
});

test("unhashed pending results require the recorded output metadata before counting savings", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Photos/source.png", 1000, 100);
  const output = f.add("Compressed/Photos/source.png", 550, 200);
  const outputPath = path.join(f.root, output.path);
  const entry = {
    path: photo.path, state: "pending_move", originalSize: 1000, sourceMtime: 100, sourceSize: 1000,
    md5, outputPath: output.path, outputMtime: Math.round(fs.statSync(outputPath).mtimeMs), outputSize: 550
  };
  fs.writeFileSync(f.cache, JSON.stringify({ version: "2.0.0", entries: { [key(photo.path, 100)]: entry } }));
  const plugin = await f.start();
  assert.equal((await plugin.savingsCalculator.calculateSpaceSavings()).savedSize, 450);
  fs.writeFileSync(outputPath, Buffer.alloc(850, 65));
  assert.equal(await plugin.cache.isFileAlreadyProcessed(photo), false);
  assert.equal((await plugin.savingsCalculator.calculateSpaceSavings()).savedSize, 0);
});

test("v2 hashes bind pending output despite delayed metadata and reserve it through a temporary source disappearance", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Photos/source.png", 1000, 100);
  const output = f.add("Compressed/Photos/source.png", 550, 200);
  const outputPath = path.join(f.root, output.path);
  const sha = (size) => crypto.createHash("sha256").update(Buffer.alloc(size, 65)).digest("hex");
  const entry = {
    path: photo.path, state: "pending_move", originalSize: 1000, sourceMtime: 100, sourceSize: 1000,
    md5, outputPath: output.path, outputMtime: 200, outputSize: 550, sourceSha256: sha(1000), outputSha256: sha(550)
  };
  fs.writeFileSync(f.cache, JSON.stringify({ version: "2.0.0", entries: { [key(photo.path, 100)]: entry } }));
  const plugin = await f.start();
  assert.equal((await plugin.savingsCalculator.calculateSpaceSavings()).savedSize, 450);
  fs.renameSync(path.join(f.root, photo.path), path.join(f.root, "original-away.png"));
  f.vault.getFileByPath = () => null;
  assert.equal((await plugin.cache.compactCache()).removed, 0);
  assert.equal(plugin.cache.getEntriesForPath(photo.path).length, 1);
  fs.writeFileSync(outputPath, Buffer.alloc(550, 66));
  assert.equal(await plugin.cache.outputMatchesEntry(entry), false);
});

test("a future backup cannot replace a readable current cache", async (t) => {
  const f = vaultFixture(t);
  const plugin = await f.start();
  const raw = fs.readFileSync(f.cache);
  const dir = path.join(f.root, plugin.cache.cacheBackupsDir);
  fs.mkdirSync(dir, { recursive: true });
  const name = "tinyLocal-cache-backup-2026-01-05T00-00-00-000.json";
  const backup = JSON.stringify({ version: "3.0.0", entries: { "photo.jpg": { state: "new" } } });
  fs.writeFileSync(path.join(dir, name), backup);
  assert(plugin.cache.backupStore.isValidBackupFileName(name));
  assert.equal(await plugin.cache.restoreFromBackup(name), false);
  assert.deepEqual(fs.readFileSync(f.cache), raw);
  assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), backup);
});

test("automatic and manual image backup cleanup leave unrelated files and recovery folders intact", async (t) => {
  const f = vaultFixture(t);
  const plugin = await f.start();
  const relative = plugin.getBackupStoragePaths().originalFilesBackups;
  const dir = path.join(f.root, relative);
  const known = [
    "backup-2024-09-11T12-30-10-123Z",
    "backup-2024-09-11T12-30-10-123Z-01234567",
    "backup-2024-09-11T12-30-10-123Z-" + "a".repeat(32)
  ];
  const foreign = [
    "archive", "backup-personal", known[0] + " (conflict)",
    ".tinylocal-quarantine-100-" + "e".repeat(32) + ".tmp"
  ];
  const old = new Date(Date.now() - 9 * 86400000);
  for (const name of [...known, ...foreign]) {
    const folder = path.join(dir, name);
    fs.mkdirSync(path.join(folder, "originals"), { recursive: true });
    fs.writeFileSync(path.join(folder, "originals", "image.jpg"), "preserve");
    fs.utimesSync(folder, old, old);
  }
  fs.writeFileSync(path.join(dir, "important.txt"), "preserve");
  plugin.settings.autoBackupsRetentionDays = 1;
  await plugin.moveService.applyBackupsRetention(relative);
  const survivors = () => {
    for (const name of foreign) assert.equal(fs.readFileSync(path.join(dir, name, "originals", "image.jpg"), "utf8"), "preserve");
    assert.equal(fs.readFileSync(path.join(dir, "important.txt"), "utf8"), "preserve");
  };
  survivors();
  for (const name of known) {
    assert(!fs.existsSync(path.join(dir, name)));
    fs.mkdirSync(path.join(dir, name, "compressed"), { recursive: true });
    fs.writeFileSync(path.join(dir, name, "compressed", "image.jpg"), "backup");
  }
  await plugin.clearOriginalFilesBackups();
  survivors();
  for (const name of known) assert(!fs.existsSync(path.join(dir, name)));
});

test("compaction rechecks storage when a synced image returns before the Vault index catches up", async (t) => {
  const f = vaultFixture(t);
  const name = "Photos/back-on-disk.png";
  const disk = { version: "2.0.0", entries: { [key(name, 100)]: moved(name) } };
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  const plugin = await f.start();
  f.vault.getFileByPath = () => null;
  const backup = plugin.cache.createBackup.bind(plugin.cache);
  plugin.cache.createBackup = async (...args) => {
    const ok = await backup(...args);
    f.add(name, 600, 200);
    return ok;
  };
  assert.equal((await plugin.cache.compactCache()).removed, 0);
  assert.deepEqual(read(f.cache), disk);
});

test("compaction keeps a previous revision that became current during backup", async (t) => {
  const f = vaultFixture(t);
  const file = f.add("Photos/edited.png", 600, 200);
  const current = moved(file.path);
  const earlier = { ...moved(file.path), sourceMtime: 50, processedSize: 400, processedMtime: 90 };
  const disk = { version: "2.0.0", entries: { [key(file.path, 100)]: current, [key(file.path, 50)]: earlier } };
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  const plugin = await f.start();
  const backup = plugin.cache.createBackup.bind(plugin.cache);
  plugin.cache.createBackup = async (...args) => {
    const ok = await backup(...args);
    file.stat = { size: 400, mtime: 90 };
    return ok;
  };
  assert.equal((await plugin.cache.compactCache()).removed, 0);
  assert.deepEqual(read(f.cache), disk);
});

test("a concurrent update to the same cache key cannot be deleted by a stale cleanup", async (t) => {
  const f = vaultFixture(t);
  const name = "Photos/remote.png";
  const record = moved(name);
  const disk = { version: "2.0.0", entries: { [key(name, 100)]: record } };
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  const plugin = await f.start();
  const backup = plugin.cache.createBackup.bind(plugin.cache);
  plugin.cache.createBackup = async (...args) => {
    const ok = await backup(...args);
    record.processedSize = 480;
    record.timestamp = 400;
    fs.writeFileSync(f.cache, JSON.stringify(disk));
    return ok;
  };
  assert.equal((await plugin.cache.compactCache()).removed, 0);
  assert.deepEqual(read(f.cache), disk);
  assert.equal(plugin.cache.getEntriesForPath(name).length, 1);
});

test("compaction skips a synced replacement already on disk under the same key", async (t) => {
  const f = vaultFixture(t);
  const name = "Photos/updated-elsewhere.png";
  const record = moved(name);
  const disk = { version: "2.0.0", entries: { [key(name, 100)]: record } };
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  const plugin = await f.start();
  record.processedMtime = 450;
  record.originalSize = 1250;
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  assert.equal((await plugin.cache.compactCache()).removed, 0);
  assert.deepEqual(read(f.cache), disk);
  assert.equal(plugin.cache.getEntriesForPath(name).length, 1);
});

test("a broken Markdown destination cannot hide the next embed or consume a bracketed label", async (t) => {
  const f = vaultFixture(t);
  const note = f.add("Notes/test.md", 100, 100);
  const bracketed = f.add("Notes/bracketed.png", 500, 300);
  const following = f.add("Notes/following.jpg", 500, 300);
  const sameLine = f.add("Notes/inline.jpg", 500, 300);
  f.add("Notes/title.jpg", 500, 300);
  const plugin = await f.start();
  f.vault.cachedRead = async () => [
    '![[label] caption](bracketed.png "Example ![literal](title.jpg)")',
    "![unfinished](missing",
    "![next](following.jpg)",
    "![](broken ![inline](inline.jpg)"
  ].join("\n");
  assert.deepEqual(await plugin.imageScanner.getImagesInNote(note), [bracketed, following, sameLine]);
});

test("a single stored folder string cannot silently expand automation to the entire Vault", async (t) => {
  const f = vaultFixture(t);
  const raw = JSON.stringify({ allowedRoots: "Photos/", autoBackgroundCompression: true });
  fs.writeFileSync(f.data, raw);
  const plugin = await f.start();
  assert.equal(plugin.isAllowedPath("Photos/current.jpg"), true);
  assert.equal(plugin.isAllowedPath("Photos-private/other.jpg"), false);
  assert.equal(fs.readFileSync(f.data, "utf8"), raw);
  plugin.settings.allowedRoots.push("Photos/");
  await plugin.saveSettings();
  assert.deepEqual(read(f.data).allowedRoots, ["Photos"]);
});

test("an unreadable folder list does not become an unrestricted settings file", async (t) => {
  const f = vaultFixture(t);
  for (const roots of [{ path: "Photos" }, [42, {}], true]) {
    const raw = JSON.stringify({ allowedRoots: roots, autoCompressNewFiles: true });
    fs.writeFileSync(f.data, raw);
    const plugin = f.make();
    await assert.rejects(plugin.initializePlugin(), /settings/i);
    assert(!plugin.cache);
    await plugin.saveSettings();
    assert.equal(fs.readFileSync(f.data, "utf8"), raw);
    await f.stop(plugin);
  }
});

test("a UTF-8 byte order mark does not turn a readable cache or its backups into corruption", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Photos/edited-on-windows.jpg", 600, 200);
  const disk = { version: "2.0.0", entries: { [key(photo.path, 100)]: moved(photo.path) } };
  const raw = "\uFEFF" + JSON.stringify(disk);
  fs.writeFileSync(f.cache, raw);
  const plugin = await f.start();
  assert.equal(plugin.cache.lastLoadError, null);
  assert.equal(plugin.cache.brokenCacheBackupPath, null);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  plugin.cache.loadCacheSync();
  assert.equal(plugin.cache.getEntriesForPath(photo.path).length, 1);
  assert(await plugin.cache.createBackup(raw));
  const backups = await plugin.cache.getAvailableBackups();
  assert.equal(backups.length, 1);
  assert(await plugin.cache.saveCache());
  assert.deepEqual(read(f.cache).entries, disk.entries);
  assert(await plugin.cache.clearCache());
  assert.equal(plugin.cache.getEntriesForPath(photo.path).length, 0);
  assert(await plugin.cache.restoreFromBackup(backups[0]));
  assert.equal((await plugin.savingsCalculator.calculateSpaceSavings()).savedSize, 400);
});

for (const mode of ["desktop", "atomic"]) {
  test(mode + " restore preserves the original bytes and the reload cause after a failed rollback check", async (t) => {
    const f = vaultFixture(t);
    const photo = f.add("Albums/restore.jpg", 600, 200);
    const original = JSON.stringify({ version: "2.0.0", entries: { [key(photo.path, 100)]: moved(photo.path) } });
    const selected = JSON.stringify({ version: "2.0.0", entries: {} });
    fs.writeFileSync(f.cache, original);
    const p = await f.start();
    const cache = p.cache;
    const directory = path.join(f.root, cache.cacheBackupsDir);
    fs.mkdirSync(directory, { recursive: true });
    const file = cacheBackupName(0);
    fs.writeFileSync(path.join(directory, file), selected);
    if (mode === "atomic") {
      cache.ports.fs.processTextAtomically = async (target, _initial, update) => {
        assert.equal(target, cache.cacheFile);
        const next = update(fs.readFileSync(f.cache, "utf8"));
        fs.writeFileSync(f.cache, next);
        return next;
      };
    }
    const restoreError = new Error("could not load selected data");
    const rollbackError = new Error("could not reload original");
    const attempts = [];
    const load = t.mock.method(cache, "loadCache", async () => {
      attempts.push(fs.readFileSync(f.cache, "utf8"));
      cache.lastLoadError = attempts.length === 1 ? restoreError : rollbackError;
    });
    const log = t.mock.method(console, "error", () => {});
    assert.equal(await cache.restoreFromBackup(file), false);
    assert.deepEqual(attempts, [selected, original]);
    const error = log.mock.calls.at(-1).arguments.at(-1);
    assert.match(error.message, /rollback could not be verified/);
    assert(error.cause instanceof Error, "Missing rollback failure in the restore error chain");
    assert.match(error.cause.message, /rollback payload failed to load/);
    assert.equal(error.cause.cause, rollbackError);
    assert.equal(fs.readFileSync(f.cache, "utf8"), original);
    load.mock.restore();
    log.mock.restore();
    await f.stop(p);
    const restarted = await f.start();
    assert.equal((await restarted.savingsCalculator.calculateSpaceSavings()).savedSize, 400);
  });
}

test("broken-cache recovery never replaces data with an empty file after a failed or incomplete copy", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Photos/previous.jpg", 600, 200);
  const disk = { version: "2.0.0", entries: { [key(photo.path, 100)]: moved(photo.path) } };
  fs.writeFileSync(f.cache, JSON.stringify(disk));
  const plugin = await f.start();
  const raw = '{"version":"2.0.0","entries":{"previous":';
  fs.writeFileSync(f.cache, raw);
  const { cache } = plugin;
  const port = cache.ports.fs;
  port.copyFile = async () => { throw new Error("storage full"); };
  await assert.rejects(cache.loadCache(), /storage full|recovery/i);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  assert.equal(cache.getEntriesForPath(photo.path).length, 1);
  port.copyFile = async (_from, to) => fs.writeFileSync(path.join(f.root, to), raw.slice(0, 10));
  await assert.rejects(cache.loadCache(), /recovery|backup/i);
  assert.equal(cache.brokenCacheBackupPath, null);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  assert.equal(cache.getEntriesForPath(photo.path).length, 1);
  port.sync.copyFileSync = (_from, to) => fs.writeFileSync(path.join(f.root, to), raw.slice(0, 10));
  assert.throws(() => cache.loadCacheSync(), (error) => {
    assert.match(error.message, /recovery|backup/i);
    assert(error.cause instanceof SyntaxError);
    assert.equal(error.cause, cache.lastLoadError);
    return true;
  });
  assert.equal(cache.brokenCacheBackupPath, null);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  assert.equal(cache.getEntriesForPath(photo.path).length, 1);
});

test("a newer full revision arriving before a migration copy wins instead of disabling startup", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Photos/newer.jpg", 600, 200);
  const plugin = await f.start();
  const raw = JSON.stringify({ version: "2.0.0", entries: { [key(photo.path, 100)]: moved(photo.path) } });
  fs.writeFileSync(f.cache, '{"version":"1.0.0","entries":{}}');
  const port = plugin.cache.ports.fs;
  const copyFile = port.copyFile.bind(port);
  port.copyFile = async (...args) => {
    fs.writeFileSync(f.cache, raw);
    await copyFile(...args);
  };
  await plugin.cache.loadCache();
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  assert.equal(plugin.cache.brokenCacheBackupPath, null);
  assert.equal((await plugin.savingsCalculator.calculateSpaceSavings()).savedSize, 400);
});

for (const broken of [false, true]) {
  test("inherited file age cannot erase a new " + (broken ? "broken copy" : "migration backup"), async (t) => {
    const f = vaultFixture(t);
    const photo = f.add("Photos/old.jpg", 600, 200);
    const { cache } = await f.start();
    const dir = path.join(f.root, cache.cacheBackupsDir, broken ? "broken" : "");
    fs.mkdirSync(dir, { recursive: true });
    const date = new Date(Date.now() - 2 * 86400000);
    for (let i = 0; i < 10; i++) {
      const file = path.join(dir, cacheBackupName(i, broken));
      fs.writeFileSync(file, JSON.stringify({ version: "2.0.0", entries: {} }));
      fs.utimesSync(file, date, date);
    }
    const raw = broken ? '{"partial":' : JSON.stringify({
      version: "1.0.0", entries: { [photo.path + ":" + md5 + ":100"]: { md5, mtime: 100, timestamp: 300, originalSize: 1000 } }
    });
    fs.writeFileSync(f.cache, raw);
    const old = new Date(Date.now() - 100 * 86400000);
    fs.utimesSync(f.cache, old, old);
    // Reproduce native Windows copyFile semantics on every host.
    const port = cache.ports.fs;
    const copy = port.copyFile.bind(port);
    port.copyFile = async (source, target, options) => {
      await copy(source, target, options);
      fs.utimesSync(path.join(f.root, target), old, old);
    };
    await cache.loadCache();
    const copies = () => fs.readdirSync(dir).filter((name) => fs.readFileSync(path.join(dir, name), "utf8") === raw);
    assert.equal(copies().length, 1);
    await cache.cleanupOldBackups(cache.cacheBackupsDir);
    assert.equal(copies().length, 1);
    if (broken) {
      assert.equal(path.basename(cache.brokenCacheBackupPath), copies()[0]);
    } else {
      assert(await cache.restoreFromBackup());
      assert.equal(cache.getEntriesForPath(photo.path).length, 1);
    }
  });
}

test("retention and restore choices ignore renamed backups, conflicts and unrelated prefixed files", async (t) => {
  const f = vaultFixture(t);
  const { cache } = await f.start();
  const base = path.join(f.root, cache.cacheBackupsDir);
  const protectedPaths = [];
  const old = new Date(Date.now() - 20 * 86400000);
  for (const dir of [base, path.join(base, "broken"), path.dirname(f.cache)]) {
    const broken = dir !== base;
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(dir, cacheBackupName(i, broken)), "{}");
    const prefix = broken ? "tinyLocal-cache.broken-" : "tinyLocal-cache-backup-";
    for (const name of [prefix + "manual.json", cacheBackupName(21, broken).replace(".json", " (conflict).json")]) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, "external copy");
      fs.utimesSync(file, old, old);
      protectedPaths.push(file);
    }
  }
  await cache.cleanupOldBackups(cache.cacheBackupsDir);
  for (const file of protectedPaths) assert.equal(fs.readFileSync(file, "utf8"), "external copy");
  assert.deepEqual(await cache.getAvailableBackups(), Array.from({ length: 10 }, (_, i) => cacheBackupName(9 - i)));
});

test("a full fresh backup directory only hashes the overflow and keeps a changed candidate", async (t) => {
  const f = vaultFixture(t);
  const { cache } = await f.start();
  const dir = path.join(f.root, cache.cacheBackupsDir);
  fs.mkdirSync(dir, { recursive: true });
  const date = new Date(Date.now() - 86400000);
  for (let i = 0; i < 51; i++) {
    const file = path.join(dir, cacheBackupName(i));
    fs.writeFileSync(file, "{}");
    fs.utimesSync(file, date, date);
  }
  const hash = cache.ports.hash;
  const fileHash = hash.fileSha256Hex.bind(hash);
  const reads = [];
  hash.fileSha256Hex = async (file, ...args) => {
    reads.push(path.basename(file));
    if (reads.length === 1) fs.writeFileSync(path.join(f.root, file), "changed by Sync");
    return await fileHash(file, ...args);
  };
  await cache.cleanupOldBackups(cache.cacheBackupsDir);
  assert.deepEqual(reads, [cacheBackupName(0)]);
  assert.equal(fs.readFileSync(path.join(dir, cacheBackupName(0)), "utf8"), "changed by Sync");
  await cache.cleanupOldBackups(cache.cacheBackupsDir);
  assert.deepEqual(reads, [cacheBackupName(0), cacheBackupName(1)]);
  assert.equal(fs.readdirSync(dir).length, 50);
});

test("a full directory with future mtimes cannot prune the safety copy it just verified", async (t) => {
  const f = vaultFixture(t);
  const { cache } = await f.start();
  const dir = path.join(f.root, cache.cacheBackupsDir);
  fs.mkdirSync(dir, { recursive: true });
  const future = new Date(Date.now() + 86400000);
  for (let i = 0; i < 50; i++) {
    const file = path.join(dir, cacheBackupName(i));
    fs.writeFileSync(file, "{}");
    fs.utimesSync(file, future, future);
  }
  const raw = fs.readFileSync(f.cache, "utf8");
  assert(await cache.createBackup(raw));
  const names = await cache.getAvailableBackups();
  assert.equal(names.length, 50);
  assert(names.some((name) => fs.readFileSync(path.join(dir, name), "utf8") === raw));
});

test("image retention leaves recovery data and unknown contents inside a recognized set", async (t) => {
  const f = vaultFixture(t);
  const p = await f.start();
  const root = p.getBackupStoragePaths().originalFilesBackups;
  const entries = [
    ["originals", "Photos", ".tinylocal-quarantine-100-" + "e".repeat(32) + ".tmp", "photo.jpg"],
    ["compressed", "notes.txt"],
    ["personal", "scan.png"]
  ];
  const old = new Date(Date.now() - 9 * 86400000);
  const protectedFiles = entries.map((parts, i) => {
    const folder = path.join(f.root, root, "backup-2024-09-11T12-30-10-12" + i + "Z");
    const file = path.join(folder, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "keep");
    fs.utimesSync(folder, old, old);
    return file;
  });
  const retained = () => {
    for (const file of protectedFiles) assert.equal(fs.readFileSync(file, "utf8"), "keep");
  };
  p.settings.autoBackupsRetentionDays = 1;
  await p.moveService.applyBackupsRetention(root);
  retained();
  await p.clearOriginalFilesBackups();
  retained();
});

test("desktop retries a transient ENOTEMPTY only for the same empty directory", async (t) => {
  const f = vaultFixture(t);
  const port = f.make().getPlatformPorts().fs;
  const rmdir = fs.promises.rmdir;
  const options = { recursive: false, force: false };
  const timer = window.setTimeout;
  t.after(() => { window.setTimeout = timer; });
  window.setTimeout = () => { throw new Error("Directory cleanup must not wait for a UI timer"); };
  for (const mode of ["empty", "child", "replaced", "persistent"]) {
    const dir = path.join(f.root, mode);
    fs.mkdirSync(dir);
    let attempts = 0;
    fs.promises.rmdir = async function (full, ...args) {
      if (path.basename(full) !== mode) return await rmdir.call(this, full, ...args);
      attempts++;
      if (attempts === 1 || mode === "persistent") {
        if (mode === "child") fs.writeFileSync(path.join(dir, "sync.txt"), "preserve");
        if (mode === "replaced") {
          fs.renameSync(dir, dir + "-old");
          fs.mkdirSync(dir);
        }
        throw Object.assign(new Error("directory is not empty"), { code: "ENOTEMPTY" });
      }
      return await rmdir.call(this, full, ...args);
    };
    try {
      if (mode === "empty") {
        await port.removeDir(mode, options);
        assert.equal(attempts, 2);
        assert(!fs.existsSync(dir));
      } else {
        await assert.rejects(port.removeDir(mode, options), { code: "ENOTEMPTY" });
        assert(fs.existsSync(dir));
        if (mode === "child") assert.equal(fs.readFileSync(path.join(dir, "sync.txt"), "utf8"), "preserve");
        assert(mode === "persistent" ? attempts > 1 && attempts <= 4 : attempts === 1);
      }
    } finally {
      fs.promises.rmdir = rmdir;
    }
  }
});

test("a transient ENOTEMPTY in a cleanup quarantine leaves no abandoned directory", async (t) => {
  const f = vaultFixture(t);
  const p = await f.start();
  const root = p.getBackupStoragePaths().originalFilesBackups;
  const dir = path.join(f.root, root, "backup-2020-01-03T00-00-00-000Z", "originals");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "old.jpg"), "backup");
  let injected = false;
  const rmdir = fs.promises.rmdir;
  fs.promises.rmdir = async function (full, ...args) {
    // If a real late child is present, let non-recursive rmdir reject it.
    // Inject our synthetic empty-directory race only once the child is gone.
    if (!injected && path.basename(full).startsWith(".tinylocal-quarantine-") && fs.readdirSync(full).length === 0) {
      injected = true;
      throw Object.assign(new Error("directory is not empty"), { code: "ENOTEMPTY" });
    }
    return await rmdir.call(this, full, ...args);
  };
  try {
    await p.clearOriginalFilesBackups();
  } finally {
    fs.promises.rmdir = rmdir;
  }
  assert(injected);
  assert.deepEqual(fs.readdirSync(path.join(f.root, root)), []);
});

test("idle startup and settings do not start codecs, concurrent demand shares the first worker", async (t) => {
  const prior = Object.getOwnPropertyDescriptor(global, "Worker");
  const workers = [];
  global.Worker = class {
    constructor() { workers.push(this); }
    postMessage(message) {
      assert.equal(message.type, "init");
      queueMicrotask(() => this.onmessage?.({ data: { type: "ready", id: message.id } }));
    }
    terminate() { this.stopped = true; }
  };
  t.after(() => {
    if (prior) Object.defineProperty(global, "Worker", prior);
    else delete global.Worker;
  });
  const f = vaultFixture(t);
  const first = await f.start();
  first.applyRuntimeSettings();
  await first.saveSettings();
  assert.equal(first.compressor.getWasmInitError(), null);
  assert.deepEqual(first.compressor.checkBinaries(), { pngquant: false, mozjpeg: false });
  await f.stop(first);
  assert.equal(workers.length, 0);
  const p = await f.start();
  p.compressor.resize(3);
  assert.equal(workers.length, 0);
  const a = p.compressor.ensureWasmReady();
  const b = p.compressor.ensureWasmReady();
  assert.equal(workers.length, 1);
  await Promise.all([a, b]);
  assert.deepEqual(p.compressor.checkBinaries(), { pngquant: true, mozjpeg: true });
  await f.stop(p);
  assert(workers.every(worker => worker.stopped));
});

// v2 fingerprints were originally created with the writer's path comparison rules.
const caseSensitiveKey = (name, mtime, digest = md5) =>
  "v2:" + crypto.createHash("sha256").update([name, digest, mtime].join("\n")).digest("hex");

for (const isWin of [true, false]) {
  const hostName = isWin ? "case-insensitive" : "case-sensitive";
  test("a synced v2 key and its deletion marker survive a " + hostName + " reader", async (t) => {
    const f = vaultFixture(t, isWin ? Plugin : loadPlugin(false));
    const photo = f.add("Albums/Кадр.jpg", 600, 200);
    const foreign = isWin ? caseSensitiveKey(photo.path, 100) : key(photo.path, 100);
    const entry = { ...moved(photo.path), mutationRevision: { counter: 1, ownerId: "writer" } };
    const source = { version: "2.0.0", entries: { [foreign]: entry }, tombstones: {} };
    const raw = JSON.stringify(source);
    fs.writeFileSync(f.cache, raw);
    const p = await f.start();
    assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
    assert.equal((await p.savingsCalculator.calculateSpaceSavings()).savedSize, 400);
    const deletion = { version: "2.0.0", entries: {}, tombstones: { [foreign]: { counter: 2, ownerId: "writer" } } };
    assert.deepEqual(JSON.parse(p.cache.buildMergedCachePayload(raw, JSON.stringify(deletion))), deletion);
    assert.deepEqual(JSON.parse(p.cache.buildMergedCachePayload(JSON.stringify(deletion), raw)), deletion);
    await f.stop(p);
    assert.deepEqual(Object.keys(read(f.cache).entries), [foreign]);
  });
}

test("case-only siblings keep separate history through startup, cleanup and rename", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Albums/Фото.jpg", 600, 200);
  const sibling = photo.path.toLowerCase();
  const firstKey = caseSensitiveKey(photo.path, 100);
  const secondKey = caseSensitiveKey(sibling, 100);
  const entries = {
    [firstKey]: moved(photo.path),
    [secondKey]: { ...moved(sibling), timestamp: 400, processedMtime: 700, originalSize: 1300 }
  };
  fs.writeFileSync(f.cache, JSON.stringify({ version: "2.0.0", entries, tombstones: {} }));
  const p = await f.start();
  assert.deepEqual(read(f.cache).entries, entries);
  assert.equal((await p.cache.compactCache()).removed, 0);
  assert.equal((await p.cache.compactPath(photo.path)).removed, 0);
  assert.equal((await p.cache.compactDeletedPath("Albums")).removed, 0);
  assert.equal((await p.savingsCalculator.calculateSpaceSavings()).savedSize, 400);
  const target = f.add("Albums/Edited.jpg", 600, 200);
  assert(await p.cache.renameCacheEntries(photo.path, target.path));
  await f.stop(p);
  const result = read(f.cache);
  assert.deepEqual(result.entries[secondKey], entries[secondKey]);
  assert.equal(result.entries[key(target.path, 100)].originalSize, 1000);
  assert.deepEqual(Object.keys(result.tombstones), [firstKey]);
});

test("re-recording a synced skip reuses its v2 key and advances its revision", async (t) => {
  const f = vaultFixture(t);
  const photo = f.add("Albums/Фото.png", 600, 200);
  const digest = crypto.createHash("md5").update(Buffer.alloc(600, 65)).digest("hex");
  const foreign = caseSensitiveKey(photo.path, 200, digest);
  const entry = {
    path: photo.path, state: "skipped", skipReason: "too_small", md5: digest, sourceMtime: 200, sourceSize: 600,
    mtime: 200, timestamp: 300, stateUpdatedAt: 300, originalSize: 600, mutationRevision: { counter: 8, ownerId: "writer" }
  };
  fs.writeFileSync(f.cache, JSON.stringify({ version: "2.0.0", entries: { [foreign]: entry }, tombstones: {} }));
  const p = await f.start();
  assert(await p.cache.addSkippedEntry(photo.path, "too_small"));
  await f.stop(p);
  const result = read(f.cache);
  assert.deepEqual(Object.keys(result.entries), [foreign]);
  assert.equal(result.entries[foreign].mutationRevision.counter, 9);
});

test("a case-sensitive writer cannot overwrite a synced sibling with the same digest and time", async (t) => {
  const f = vaultFixture(t, loadPlugin(false));
  const sibling = f.add("Albums/Кадр.png", 600, 200);
  const local = f.add(sibling.path.toLowerCase(), 600, 200);
  const digest = crypto.createHash("md5").update(Buffer.alloc(600, 65)).digest("hex");
  const shared = caseSensitiveKey(local.path, 200, digest);
  const foreign = {
    path: sibling.path, state: "skipped", skipReason: "too_small", md5: digest, sourceMtime: 200, sourceSize: 600,
    mtime: 200, timestamp: 300, stateUpdatedAt: 300, originalSize: 600, mutationRevision: { counter: 1, ownerId: "writer" }
  };
  const raw = JSON.stringify({ version: "2.0.0", entries: { [shared]: foreign }, tombstones: {} });
  fs.writeFileSync(f.cache, raw);
  const p = await f.start();
  assert.equal(await p.cache.addSkippedEntry(local.path, "too_small"), false);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  assert.deepEqual(p.cache.cacheData.entries[shared], foreign);
  const conflict = { ...foreign, path: local.path, mutationRevision: { counter: 2, ownerId: "reader" } };
  const newer = JSON.stringify({ version: "2.0.0", entries: { [shared]: conflict }, tombstones: {} });
  assert.throws(() => p.cache.buildMergedCachePayload(newer, raw), /conflicting.*path/i);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
});

test("a case-only rename on a case-insensitive host retains the existing key and savings", async (t) => {
  const f = vaultFixture(t);
  const old = "Albums/ONE.jpg";
  const renamed = f.add("Albums/one.jpg", 600, 200);
  const originalKey = key(old, 100);
  fs.writeFileSync(f.cache, JSON.stringify({ version: "2.0.0", entries: { [originalKey]: moved(old) }, tombstones: {} }));
  const p = await f.start();
  assert(await p.cache.renameCacheEntries(old, renamed.path));
  await f.stop(p);
  assert.deepEqual(Object.keys(read(f.cache).entries), [originalKey]);
  assert.equal(read(f.cache).entries[originalKey].path, renamed.path);
  assert.deepEqual(read(f.cache).tombstones, {});
  const second = await f.start();
  assert.equal((await second.savingsCalculator.calculateSpaceSavings()).savedSize, 400);
});

async function restoreFixture(t, atomic) {
  const f = vaultFixture(t);
  const a = "Pics/a.jpg", b = "Pics/b.jpg", c = "Pics/c.jpg", d = "Pics/d.jpg";
  const history = (entries) => JSON.stringify({ version: "2.0.0", entries: Object.fromEntries(
    entries.map((entry) => [key(entry.path, 100), entry])
  ) });
  const original = history([moved(a), moved(b), moved(c)]);
  const selected = history([{ ...moved(a), lastAccessMs: 99 }, { ...moved(b), originalSize: 2222 }, moved(d)]);
  fs.writeFileSync(f.cache, original);
  const plugin = await f.start();
  const cache = plugin.cache;
  const dir = path.join(f.root, cache.cacheBackupsDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = cacheBackupName(6);
  const backup = path.join(dir, file);
  fs.writeFileSync(backup, selected);
  if (atomic) {
    cache.ports.fs.restoreProbe = null;
    cache.ports.fs.processTextAtomically = async (target, _initial, update) => {
      assert.equal(target, cache.cacheFile);
      const next = update(fs.readFileSync(f.cache, "utf8"));
      fs.writeFileSync(f.cache, next);
      return next;
    };
  }
  return { f, cache, dir, file, backup, original, selected };
}

for (const mode of ["desktop", "atomic"]) {
  test(mode + " restore preview compares history without changing the vault or saving last access", async (t) => {
    const { f, cache, dir, file, backup, original, selected } = await restoreFixture(t, mode === "atomic");
    const inMemory = structuredClone(cache.cacheData);
    const preview = await cache.previewRestore(file);
    assert.deepEqual([preview.currentEntries, preview.backupEntries, preview.added, preview.removed, preview.changed], [3, 3, 1, 1, 1]);
    assert.ok(preview.createdAt > 0);
    assert.equal(preview.name, file);
    assert.equal(preview.backupRevision, crypto.createHash("sha256").update(selected).digest("hex"));
    assert.deepEqual(fs.readdirSync(dir), [file]);
    assert.equal(fs.readFileSync(f.cache, "utf8"), original);
    assert.equal(fs.readFileSync(backup, "utf8"), selected);
    assert.deepEqual(cache.cacheData, inMemory);
    assert.equal(cache.saveCachePromise, null);
    assert(await cache.restoreFromBackup(file, preview));
    assert.equal(fs.readFileSync(f.cache, "utf8"), selected);
    assert.equal(cache.getEntriesForPath("Pics/b.jpg")[0][1].originalSize, 2222);
    assert(fs.readdirSync(dir).some(name => fs.readFileSync(path.join(dir, name), "utf8") === original));
  });

  test(mode + " restore refuses an unseen change to the selected or current history", async (t) => {
    const { f, cache, file, backup, original, selected } = await restoreFixture(t, mode === "atomic");
    const preview = await cache.previewRestore(file);
    t.mock.method(console, "error", () => {});
    fs.writeFileSync(backup, selected.replace("2222", "3333"));
    assert.equal(await cache.restoreFromBackup(file, preview), false);
    assert.equal(fs.readFileSync(f.cache, "utf8"), original);
    fs.writeFileSync(backup, selected);
    const changed = original.replace("1000", "7890");
    fs.writeFileSync(f.cache, changed);
    assert.equal(await cache.restoreFromBackup(file, preview), false);
    assert.equal(fs.readFileSync(f.cache, "utf8"), changed);
    assert.equal(cache.isAcceptingWrites(), true);
    assert.equal(await cache.restoreFromBackup(file, await cache.previewRestore(file)), true);
  });

  test(mode + " restore aborts if the pending history cannot be flushed", async (t) => {
    const { f, cache, file, original } = await restoreFixture(t, mode === "atomic");
    t.mock.method(cache, "flushPendingCacheSave", async () => false);
    t.mock.method(console, "error", () => {});
    assert.equal(await cache.restoreFromBackup(file), false);
    assert.equal(fs.readFileSync(f.cache, "utf8"), original);
  });

  test(mode + " preview rejects unsafe names and unsupported schemas and reads legacy data without upgrading it", async (t) => {
    const { cache, file, backup, original, f } = await restoreFixture(t, mode === "atomic");
    await assert.rejects(cache.previewRestore("../" + file));
    for (const bad of ["{", '{"version":"9","entries":{}}', '{"entries":{"bad":null}}']) {
      fs.writeFileSync(backup, bad);
      await assert.rejects(cache.previewRestore(file));
      assert.equal(fs.readFileSync(backup, "utf8"), bad);
    }
    const legacy = JSON.stringify({ version: "1.0", entries: { ["Pics/legacy.jpg:" + md5 + ":100"]: { md5, mtime: 100, timestamp: 300 } } });
    fs.writeFileSync(backup, legacy);
    assert.equal((await cache.previewRestore(file)).backupEntries, 1);
    assert.equal(fs.readFileSync(backup, "utf8"), legacy);
    assert.equal(fs.readFileSync(f.cache, "utf8"), original);
  });
}

test("confirmation cannot race a second restore, compression, or a cache write during install", async (t) => {
  const { f, cache, file, original, selected } = await restoreFixture(t, false);
  const preview = await cache.previewRestore(file);
  const busy = cache.isBusyProvider;
  cache.isBusyProvider = () => true;
  assert.equal(await cache.restoreFromBackup(file, preview), false);
  assert.equal(fs.readFileSync(f.cache, "utf8"), original);
  cache.isBusyProvider = busy;
  const replace = cache.ports.fs.replaceFile.bind(cache.ports.fs);
  let checked = false;
  cache.ports.fs.replaceFile = async (...args) => {
    assert.equal(cache.isAcceptingWrites(), false);
    assert.equal(await cache.restoreFromBackup(file, preview), false);
    assert.equal(await cache.clearCache(), false);
    checked = true;
    return await replace(...args);
  };
  assert(await cache.restoreFromBackup(file, preview));
  assert(checked && cache.isAcceptingWrites());
  assert.equal(fs.readFileSync(f.cache, "utf8"), selected);
});

test("read-only cache check reports stale, absent, malformed, legacy and conflicting entries without touching them", async (t) => {
  const f = vaultFixture(t);
  const good = f.add("Albums/one.jpg", 600, 200);
  const stale = f.add("Albums/two.jpg", 601, 200);
  const p = await f.start();
  const c = p.cache;
  const records = [moved(good.path), moved(stale.path), moved("Missing/three.jpg")];
  const entries = Object.fromEntries(records.map(entry => [key(entry.path, 100), entry]));
  entries.older = { ...moved(good.path), sourceMtime: 101, originalSize: 2222 };
  entries.legacy = { path: "Old/four.jpg", timestamp: 9 };
  entries["v2:bad"] = { path: "../outside.jpg" };
  const raw = JSON.stringify({ version: "2.0.0", entries, tombstones: { removed: { counter: 4, ownerId: "a" } } });
  fs.writeFileSync(f.cache, raw);
  const memory = structuredClone(c.cacheData);
  const progress = [];
  const checked = await c.inspectHistory({ progress: async (done, total) => { progress.push([done, total]); } });
  assert.equal(checked.readable, true);
  assert.deepEqual([checked.total, checked.current, checked.missing, checked.stale, checked.legacy, checked.invalid], [6, 2, 1, 1, 1, 1]);
  assert.equal(checked.conflicts, 1);
  assert.equal(checked.tombstones, 1);
  assert.equal(checked.issues.some(([name, kind]) => name === stale.path && kind === "stale"), true);
  assert.deepEqual(progress.at(-1), [6, 6]);
  assert.deepEqual(c.cacheData, memory);
  assert.equal(c.saveCachePromise, null);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
  assert.equal(fs.existsSync(path.join(f.root, c.cacheBackupsDir)), false);
  const abort = new AbortController();
  abort.abort();
  assert.equal(await c.inspectHistory({ signal: abort.signal }), null);
  fs.writeFileSync(f.cache, "{");
  assert.equal((await c.inspectHistory()).readable, false);
  assert.equal(fs.readFileSync(f.cache, "utf8"), "{");
  assert.deepEqual(c.cacheData, memory);
  assert.equal(c.lastLoadError, null);
});

test("cache diagnostics stop between chunks without saving or reporting partial success", async (t) => {
  const f = vaultFixture(t);
  const p = await f.start();
  const records = Array.from({ length: 205 }, (_, i) => moved("Images/" + i + ".jpg"));
  const entries = Object.fromEntries(records.map(entry => [key(entry.path, 100), entry]));
  const raw = JSON.stringify({ version: "2.0.0", entries });
  fs.writeFileSync(f.cache, raw);
  const control = new AbortController();
  let stoppedAt = 0;
  const result = await p.cache.inspectHistory({ signal: control.signal, progress: async done => {
    stoppedAt = done;
    control.abort();
  }});
  assert.equal(result, null);
  assert.ok(stoppedAt > 0 && stoppedAt < records.length);
  assert.equal(fs.readFileSync(f.cache, "utf8"), raw);
});

test("Windows cleanup allows delayed directory release and rechecks ownership after the wait", async (t) => {
  const f = vaultFixture(t);
  const port = f.make().getPlatformPorts().fs;
  const rmdir = fs.promises.rmdir;
  for (const mode of ["release", "late-file", "late-directory"]) {
    const dir = path.join(f.root, mode);
    fs.mkdirSync(dir);
    let attempts = 0, releaseAt;
    let pending;
    const wrapped = t.mock.method(fs.promises, "rmdir", async (name, ...args) => {
      if (name !== dir) return await rmdir(name, ...args);
      attempts++;
      if (attempts === 1) {
        releaseAt = performance.now() + 14;
        pending = new Promise((resolve) => setTimeout(() => {
          if (mode === "late-file" && fs.existsSync(dir)) fs.writeFileSync(path.join(dir, "sync"), "keep");
          if (mode === "late-directory" && fs.existsSync(dir)) {
            fs.renameSync(dir, dir + "-old");
            fs.mkdirSync(dir);
          }
          resolve();
        }, 4));
      }
      if (performance.now() < releaseAt) throw Object.assign(new Error("delayed release"), { code: "ENOTEMPTY" });
      return await rmdir(name, ...args);
    });
    try {
      const operation = port.removeDir(mode, { recursive: false, force: false });
      if (mode === "release") {
        await operation;
        assert(!fs.existsSync(dir));
        assert(attempts > 1 && attempts <= 4);
      } else {
        await assert.rejects(operation, { code: "ENOTEMPTY" });
        await pending;
        assert.equal(attempts, 1);
        assert(fs.existsSync(dir));
        if (mode === "late-file") assert.equal(fs.readFileSync(path.join(dir, "sync"), "utf8"), "keep");
        else assert(fs.existsSync(dir + "-old"));
      }
    } finally {
      await pending;
      wrapped.mock.restore();
    }
  }
});

test("folder and format details partition the same savings in one pass without changing the snapshot", async (t) => {
  const f = vaultFixture(t);
  const names = ["Фото/весна.jpg", "Фото/Дети/lake.JPEG", "home.png"];
  for (const name of names) f.add(name, 600, 200);
  f.add("Фото/new.png", 123, 400);
  f.add("Compressed/Фото/new.png", 87, 500);
  const entries = Object.fromEntries(names.map(name => [key(name, 100), moved(name)]));
  fs.writeFileSync(f.cache, JSON.stringify({ version: "2.0.0", entries }));
  const plugin = await f.start();
  const { savings } = await plugin.getStatsSnapshot();
  assert.deepEqual(savings, {
    originalSize: 3123, currentSize: 1923, savedSize: 1200, savedPercentage: 38,
    totalFiles: 4, processedFiles: 3, estimatedFiles: 0
  });
  const calls = t.mock.method(plugin.cache, "getFreshEntryForFileFromEntries");
  const grouped = await plugin.savingsCalculator.getSavingsBreakdown();
  assert.equal(calls.mock.callCount(), 4);
  assert.deepEqual(grouped.savings, savings);
  for (const groups of [grouped.folders, grouped.formats]) {
    for (const field of ["originalSize", "currentSize", "savedSize", "processedFiles", "estimatedFiles", "totalFiles"]) {
      assert.equal([...groups.values()].reduce((sum, group) => sum + group[field], 0), savings[field], field);
    }
  }
  assert.equal(grouped.formats.get("JPEG").savedSize, 800);
  assert.equal(grouped.formats.get("PNG").totalFiles, 2);
  assert.equal(grouped.folders.get("/").totalFiles, 1);
  assert.equal(grouped.folders.get("Фото").totalFiles, 2);
  assert.equal(grouped.folders.get("Фото/Дети").savedPercentage, 40);
  assert.deepEqual((await plugin.getStatsSnapshot()).savings, savings);
});

test("folder details retain unprocessed counts and zero savings for a vault without history", async (t) => {
  const f = vaultFixture(t);
  f.add("A/new.png", 123, 400);
  const plugin = await f.start();
  const grouped = await plugin.savingsCalculator.getSavingsBreakdown();
  assert.deepEqual(grouped.folders.get("A"), plugin.savingsCalculator.getEmptySavingsResult(1));
  assert.deepEqual(grouped.formats.get("PNG"), grouped.savings);
});

test("desktop async and shutdown leases agree on device scopes and never reclaim a live owner", async (t) => {
  const f = vaultFixture(t);
  const p = await f.start();
  const { lease } = p.getPlatformPorts().fs;
  const lock = ".local-image-compress/Lease test/cache.lock";
  const device = "1".repeat(32);
  for (const sync of [false, true]) {
    const owner = sync ? lease.acquireSync(lock, "shutdown", 1000, 1) : await lease.acquire(lock, "running", 1000, 1);
    assert.ok(owner);
    assert.equal(owner.lockPath, lock + ".device-" + device);
    const raw = fs.readFileSync(path.join(f.root, owner.lockPath), "utf8");
    const payload = JSON.parse(raw);
    assert.deepEqual(payload, { version: 1, deviceOwnerId: device, ownerId: owner.ownerId, leaseId: owner.leaseId,
      ownerPath: owner.ownerPath, pid: process.pid, createdAt: payload.createdAt });
    assert.ok(payload.createdAt > 0);
    assert.equal(lease.acquireSync(lock, "other-sync", 0, 0), null);
    assert.equal(await lease.acquire(lock, "other-async", 0, 0), null);
    assert.equal(fs.readFileSync(path.join(f.root, owner.lockPath), "utf8"), raw);
    assert.equal(await lease.validate(owner), true);
    assert.equal(lease.validateSync(owner), true);
    if (sync) await lease.release(owner);
    else lease.releaseSync(owner);
    assert.equal(lease.validateSync(owner), false);
    assert.equal(await lease.validate(owner), false);
  }
});

test("failure before staging releases the same desktop cache lease and allows the next save", async (t) => {
  const f = vaultFixture(t);
  const old = JSON.stringify({ version: "2.0.0", entries: {}, tombstones: {}, previous: true });
  const next = JSON.stringify({ version: "2.0.0", entries: {}, tombstones: {}, next: true });
  fs.writeFileSync(f.cache, old);
  const p = await f.start();
  const { cache } = p;
  const release = t.mock.method(cache, "releaseCacheWriteLock");
  const cleanup = t.mock.method(cache, "unlinkTempFileWithRetry");
  const hash = cache.ports.hash.sha256Hex.bind(cache.ports.hash);
  const broken = t.mock.method(cache.ports.hash, "sha256Hex", value => {
    if (value === next) throw new Error("hash failed before staging");
    return hash(value);
  });
  await assert.rejects(cache.writeCacheFileAtomic(next), /hash failed before staging/);
  broken.mock.restore();
  assert.equal(release.mock.callCount(), 1);
  assert.equal(cleanup.mock.callCount(), 0, "an unpublished write must not schedule a deletion");
  assert.equal(fs.readFileSync(f.cache, "utf8"), old);
  assert.equal(await cache.writeCacheFileAtomic(next), true);
  assert.equal(fs.readFileSync(f.cache, "utf8"), next);
});

for (const mode of ["desktop", "atomic"]) {
  test(mode + " preview ignores field order but confirmation stays bound to exact bytes", async (t) => {
    const { f, cache, file, backup, original } = await restoreFixture(t, mode === "atomic");
    const reordered = JSON.parse(original);
    for (const [id, entry] of Object.entries(reordered.entries)) {
      reordered.entries[id] = Object.fromEntries(Object.entries({ ...entry, lastAccessMs: 42 }).reverse());
    }
    fs.writeFileSync(backup, JSON.stringify(reordered));
    const preview = await cache.previewRestore(file);
    assert.deepEqual([preview.added, preview.removed, preview.changed], [0, 0, 0]);
    assert.notEqual(preview.backupRevision, preview.currentRevision);
    const entries = Object.values(reordered.entries);
    entries[0].originalSize = 3333;
    delete entries[1].sourceSize;
    entries[2].mutationRevision = { counter: 1, ownerId: "writer" };
    fs.writeFileSync(backup, JSON.stringify(reordered));
    assert.equal((await cache.previewRestore(file)).changed, 3);

    // Reordering again must invalidate a prior confirmation even if the UI comparison is identical.
    fs.writeFileSync(backup, original);
    t.mock.method(console, "error", () => {});
    assert.equal(await cache.restoreFromBackup(file, preview), false);
    assert.equal(fs.readFileSync(f.cache, "utf8"), original);
  });
}
