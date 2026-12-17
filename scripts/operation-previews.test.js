"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { test } = require("node:test");
const { vaultFixture } = require("./upgrade-fixture");
const { assertReplacementSafety, assertShortJournalSafety } = require("./smoke/replacement-safety");

function fileHash(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

async function setupMove(t, landed = false) {
  const f = vaultFixture(t);
  const a = f.add("Photos/move.jpg", 20000, 200);
  const b = f.add("Compressed/Photos/move.jpg", 12500, 400);
  const original = path.join(f.root, a.path);
  const output = path.join(f.root, b.path);
  fs.writeFileSync(output, Buffer.alloc(b.stat.size, 77));
  const pending = {
    md5: crypto.createHash("md5").update(fs.readFileSync(original)).digest("hex"),
    path: a.path, state: "pending_move", originalSize: a.stat.size, sourceSize: a.stat.size,
    sourceMtime: fs.statSync(original).mtimeMs, sourceSha256: fileHash(original), timestamp: 500,
    outputPath: b.path, outputSize: b.stat.size, outputMtime: fs.statSync(output).mtimeMs, outputSha256: fileHash(output)
  };
  if (landed) fs.copyFileSync(output, original);
  const p = await f.start();
  const pendingKey = p.cache.buildCacheKey(a.path, pending.md5, pending.sourceMtime);
  p.cache.setMutatedCacheEntry(pendingKey, pending);
  const calls = [];
  p.withCompressionGuards = async task => { calls.push("guard"); return await task(); };
  p.moveService.showMoveProgressModal = () => ({ updateProgress() {}, close() {} });
  p.moveService.showMoveResult = () => { calls.push("summary"); };
  p.rebuildImageIndex = async () => {};
  p.statusBarController.update = async () => {};
  const copies = path.join(f.root, p.getBackupStoragePaths().originalFilesBackups);
  return { f, p, a, b, pending, pendingKey, original, output, copies, calls };
}

test("desktop capacity probe uses the nearest existing vault directory, never creates one", async (t) => {
  const f = vaultFixture(t);
  const p = await f.start();
  const port = p.getPlatformPorts().fs;
  const bytes = await port.availableBytes("not/created");
  assert.ok(Number.isSafeInteger(bytes) && bytes >= 0);
  assert(!fs.existsSync(path.join(f.root, "not")));
  await assert.rejects(port.availableBytes("../outside"));
});

test("manual move shows exact backup cost and conflicts, cancellation makes no changes", async (t) => {
  const { f, p, pending, copies, calls, output, original } = await setupMove(t);
  f.add("Compressed/Photos/untracked.jpg", 5000, 100);
  const before = structuredClone(p.cache.cacheData);
  p.moveService.confirmMove = async plan => {
    calls.push("preview");
    assert.equal(plan.backupBytes, 32500);
    assert.equal(plan.replacements, 1);
    assert.equal(plan.conflicts, 1);
    assert.equal(plan.reconciliations, 0);
    return false;
  };
  await p.moveService.moveCompressedToFiles();
  assert.deepEqual(calls, ["preview"]);
  assert(!fs.existsSync(copies));
  assert.equal(fileHash(original), pending.sourceSha256);
  assert.equal(fileHash(output), pending.outputSha256);
  assert.equal(p.moveService.moveOperationInProgress, false);
  assert.deepEqual(p.cache.cacheData, before);
});

test("a move preview cannot finalize a previously landed replacement before confirmation", async (t) => {
  const { p, pending, pendingKey, copies, calls, output, original } = await setupMove(t, true);
  p.moveService.confirmMove = async plan => {
    calls.push("preview");
    assert.equal(plan.replacements, 0);
    assert.equal(plan.reconciliations, 1);
    assert.equal(plan.backupBytes, 0);
    return false;
  };
  await p.moveService.moveCompressedToFiles();
  assert.deepEqual(calls, ["preview"]);
  assert(!fs.existsSync(copies));
  assert.equal(fileHash(original), pending.outputSha256);
  assert.equal(fileHash(output), pending.outputSha256);
  assert.equal(p.cache.cacheData.entries[pendingKey].state, "pending_move");
});

for (const mode of ["low", "changed", "allowed roots", "unavailable", "automatic"]) {
  test("move decision revalidates the confirmed pair and capacity – " + mode, async (t) => {
    const { p, pending, copies, calls, output, original } = await setupMove(t);
    const port = p.getPlatformPorts().fs;
    let probes = 0;
    port.availableBytes = async () => {
      probes++;
      if (mode === "unavailable") return null;
      return mode === "low" && probes > 1 ? 1 : 10000000;
    };
    p.moveService.confirmMove = async () => {
      calls.push("preview");
      if (mode === "changed") {
        fs.writeFileSync(original, Buffer.alloc(pending.sourceSize, 88));
        fs.utimesSync(original, pending.sourceMtime / 1000, pending.sourceMtime / 1000);
      }
      if (mode === "allowed roots") p.settings.allowedRoots = ["Different/"];
      return true;
    };
    await p.moveService.moveCompressedToFiles(mode === "automatic" ? "automatic" : "manual");
    assert.equal(calls.includes("preview"), mode !== "automatic");
    assert.ok(probes >= 1);
    if (mode === "changed" || mode === "low" || mode === "allowed roots") {
      assert.equal(fs.readFileSync(original)[0], mode === "changed" ? 88 : 65);
      assert.equal(fileHash(output), pending.outputSha256);
      if (mode === "low") assert.equal(fs.existsSync(copies), false);
    } else {
      assert(calls.includes("guard"));
      assert.equal(fileHash(original), pending.outputSha256);
      assert.equal(fs.existsSync(output), false);
      const backup = path.join(copies, fs.readdirSync(copies)[0]);
      assert.equal(fileHash(path.join(backup, "originals", pending.path)), pending.sourceSha256);
      assert.equal(fileHash(path.join(backup, "compressed", pending.outputPath)), pending.outputSha256);
    }
    assert.equal(p.moveService.moveOperationInProgress, false);
  });
}

test("batch preview uses size and format without reading image data or writing history", async (t) => {
  const f = vaultFixture(t);
  const png = f.add("Albums/photo.png", 50000, 127);
  const jpg = f.add("Albums/other.JPEG", 70000, 128);
  const small = f.add("Albums/mini.jpg", 200, 125);
  const large = f.add("Albums/large.jpg", 100, 126);
  const p = await f.start();
  large.stat.size = p.compressor.maxInputBytes + 1;
  p.getPlatformPorts().fs.availableBytes = async () => 1;
  p.app.vault.readBinary = () => { throw new Error("preview must not decode images"); };
  const raw = fs.readFileSync(f.cache);
  const summary = await p.batchCompressionService.planBatch([png, jpg, small, large]);
  assert.equal(summary.files.size, 4);
  assert.equal(summary.eligible, 2);
  assert.equal(summary.expectedBytes, 70000);
  assert.equal(summary.estimatedSavings, 50000);
  assert.equal(summary.availableBytes, 1);
  assert.deepEqual(fs.readFileSync(f.cache), raw);
  let asked = false;
  p.batchCompressionService.confirmBatch = async () => { asked = true; return false; };
  const guarded = t.mock.method(p, "withCompressionGuards", async () => { throw new Error("unexpected guard"); });
  await p.compressAllImages();
  assert(asked);
  assert.equal(guarded.mock.calls.length, 0);
  assert.deepEqual(fs.readFileSync(f.cache), raw);
});

test("renaming or replacing a file while reviewing prevents that work, and skip reports have stable reasons", async (t) => {
  const f = vaultFixture(t);
  const files = Array.from({ length: 8 }, (_, i) => f.add("Album/" + i + ".jpg", 20000, i + 1));
  const p = await f.start();
  p.getPlatformPorts().fs.availableBytes = async () => null;
  const plan = await p.batchCompressionService.planBatch(files);
  files[0].path = "unreviewed.jpg";
  files[1].stat.size++;
  const originalList = f.vault.getFiles();
  const replacement = { ...files[2] };
  f.vault.getFileByPath = name => name === files[2].path ? replacement : originalList.find(file => file.path === name);
  p.cache.isFileAlreadyProcessed = async file => file === files[3];
  const encoded = [];
  p.compressor.compress = async item => {
    encoded.push(item);
    const skipReason = ["compressed_not_smaller", "invalid_image_dimensions", "corrupt_encoder_output", "mozjpeg_failed"][files.indexOf(item) - 4];
    return { success: false, error: "private technical details", skipReason };
  };
  p.handleSkippedCompression = async () => {};
  const raw = fs.readFileSync(f.cache);
  const result = await p.runCompressionBatch(files, { plan });
  assert.equal(result.processed, files.length);
  assert.deepEqual([result.skippedValidation, result.skippedAlreadyCompressed, result.skippedErrors], [5, 1, 2]);
  assert.deepEqual(new Set(encoded), new Set(files.slice(4)));
  const report = p.batchCompressionService.lastReport;
  assert.equal(report.total, 8);
  assert.equal(report.items.length, 8);
  const reasons = Object.fromEntries(report.items);
  assert.equal(reasons["Album/0.jpg"], "changed");
  assert.equal(reasons["Album/1.jpg"], "changed");
  assert.equal(reasons["Album/2.jpg"], "changed");
  assert.equal(reasons["Album/3.jpg"], "already_processed");
  assert.equal(reasons["Album/4.jpg"], "compressed_not_smaller");
  assert.equal(reasons["Album/5.jpg"], "invalid_image_dimensions");
  assert(!JSON.stringify(report).includes("private technical details"));
  assert.deepEqual(fs.readFileSync(f.cache), raw);
  await f.stop(p);
  assert.equal(p.batchCompressionService.lastReport, null);
});

for (const concurrent of [false, true]) {
  test("desktop replacement publishes only the checked bytes after " + (concurrent ? "a concurrent creation" : "cancellation"), async t => {
    const f = vaultFixture(t);
    const p = await f.start();
    const port = p.getPlatformPorts().fs;
    const target = "Images/original.jpg";
    const stage = "Images/.original.jpg.tinylocal-1-1234567890abcdef.tmp";
    const original = path.join(f.root, target), candidate = path.join(f.root, stage);
    fs.mkdirSync(path.dirname(original), { recursive: true });
    fs.writeFileSync(original, "original");
    fs.writeFileSync(candidate, "encoded");
    const a = fileHash(original), b = fileHash(candidate);
    let callbacks = 0;
    const revisions = [];
    await assert.rejects(port.replaceFile(stage, target, {
      expectedTargetSha256: a, expectedStagedSha256: b,
      canCommit() {
        revisions.push(port.getInFlightReplacementRevisions(target));
        if (++callbacks === 1) return true;
        if (concurrent) fs.writeFileSync(original, "another device", { flag: "wx" });
        return concurrent;
      }
    }), concurrent ? /EEXIST/ : /cancelled before publication/);
    assert.deepEqual(revisions, [[a, b], [a, b]]);
    assert.deepEqual(port.getInFlightReplacementRevisions(target), []);
    const assertPreserved = () => {
      assert.equal(fs.readFileSync(original, "utf8"), concurrent ? "another device" : "original");
      assert.equal(fileHash(candidate), b);
      const rollback = fs.readdirSync(path.dirname(original)).filter(name => name.includes(".tinylocal-rollback-"));
      assert.equal(rollback.length, 1);
      assert.equal(fileHash(path.join(path.dirname(original), rollback[0])), a);
    };
    assertPreserved();
    await port.recoverInterruptedReplacement();
    await port.recoverInterruptedReplacement();
    assertPreserved();
    const current = fileHash(original);
    const result = await port.replaceFile(stage, target, {
      expectedTargetSha256: current, expectedStagedSha256: b, canCommit: () => true
    });
    assert.equal(result.leftoverRollbackPath, null);
    assert.equal(fileHash(original), b);
    assert.equal(fs.existsSync(candidate), false);
    assert.deepEqual(port.getInFlightReplacementRevisions(target), []);
  });
}

test("desktop recovery requires permission for absent targets and rejects unusable stages before detach", async t => {
  const p = await vaultFixture(t).start();
  await assertReplacementSafety(p.getPlatformPorts().fs);
});

test("desktop refuses a truncated journal before moving the original", async t => {
  const p = await vaultFixture(t).start();
  const port = p.getPlatformPorts().fs;
  const journal = await assertShortJournalSafety(port, port, "writeExclusiveNative");
  assert.equal(fs.readFileSync(journal, "utf8"), "{");
});

for (const timing of ["before install", "after install", "sync intervenes"]) {
  test("a failed move recovers only a missing original – " + timing, async t => {
    const { p, pending, pendingKey, original, output, copies } = await setupMove(t);
    const port = p.getPlatformPorts().fs;
    const replace = port.replaceFile.bind(port);
    let attempts = 0;
    p.moveService.confirmMove = async () => true;
    port.replaceFile = async (stage, target, options) => {
      if (target !== pending.path) return await replace(stage, target, options);
      attempts++;
      if (options.allowMissingTarget) {
        if (timing === "sync intervenes") fs.writeFileSync(original, "a newer original", { flag: "wx" });
        return await replace(stage, target, options);
      }
      const result = timing === "after install" ? await replace(stage, target, options) : null;
      fs.renameSync(original, original + ".held-by-test");
      if (result) return result;
      throw new Error("simulated failure after detaching the original");
    };
    await p.moveService.moveCompressedToFiles();
    assert.equal(attempts, 2);
    if (timing === "sync intervenes") assert.equal(fs.readFileSync(original, "utf8"), "a newer original");
    else assert.equal(fileHash(original), pending.sourceSha256);
    const backup = path.join(copies, fs.readdirSync(copies)[0]);
    assert.equal(fileHash(path.join(backup, "originals", pending.path)), pending.sourceSha256);
    assert.equal(fileHash(output), pending.outputSha256);
    assert.equal(p.cache.cacheData.entries[pendingKey].state, "pending_move");
    assert.equal(p.moveService.moveOperationInProgress, false);
  });
}

test("fixture cleanup refuses unrelated and replaced roots", () => {
  const { createTestDirectory, removeTestDirectory } = require("./test-directory");
  const prefix = path.join(require("node:os").tmpdir(), "lic-test-ownership-");
  const root = createTestDirectory(prefix);
  const displaced = root + "-held";
  assert(!fs.existsSync(displaced));
  fs.renameSync(root, displaced);
  try {
    assert.throws(() => removeTestDirectory(displaced), /Unknown test directory/);
    fs.mkdirSync(root);
    try {
      assert.throws(() => removeTestDirectory(root), /Test directory was replaced/);
      assert(fs.lstatSync(root).isDirectory());
    } finally {
      fs.rmdirSync(root);
    }
  } finally {
    fs.renameSync(displaced, root);
    removeTestDirectory(root);
  }
  assert(!fs.existsSync(root));
});
