"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { runEsbuildCli } = require("./run-esbuild-cli");

const root = path.resolve(__dirname, "..");

function loadCacheFileNames() {
  const outputPath = path.join(os.tmpdir(), `lic-mutation-cache-file-names-${process.pid}-${Date.now()}.cjs`);
  runEsbuildCli([
    path.join("src-ts", "cache-file-names.ts"),
    "--bundle",
    "--platform=node",
    "--format=cjs",
    "--target=es2020",
    `--outfile=${outputPath}`,
    "--log-level=silent"
  ], { cwd: root, stdio: "pipe" });
  try {
    return require(outputPath);
  } finally {
    fs.rmSync(outputPath, { force: true });
  }
}

const pathOps = {
  joinPath: (...parts) => parts.filter(Boolean).join("/"),
  dirnamePath: (filePath) => filePath.slice(0, Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")))
};

const cache = loadCacheFileNames();

assert.equal(cache.getCacheBackupTimestamp(new Date("2026-08-24T01:02:03.456Z")), "2026-08-24T01-02-03-456");
assert.equal(
  cache.getBrokenCacheFilePath(pathOps, "cache-backups", "2026-08-24T01-02-03-456Z", "deadbeef"),
  "cache-backups/broken/tinyLocal-cache.broken-2026-08-24T01-02-03-456Z-deadbeef.json"
);
assert.equal(
  cache.getCacheTempFilePath(pathOps, "vault\\tinyLocal-cache.json", 12, 345, "deadbeef"),
  "vault/.tinyLocal-cache.json.tinylocal-345-deadbeef.tmp"
);
assert.equal(
  cache.getCacheTempFilePath(pathOps, "vault/", 12, 345, "deadbeef"),
  "vault/.tinyLocal-cache.json.tinylocal-345-deadbeef.tmp"
);
assert.deepEqual(
  cache.getCacheBackupPath(pathOps, "cache-backups", "deadbeef", new Date("2026-08-24T01:02:03.456Z")),
  { backupDir: "cache-backups", backupFile: "cache-backups/tinyLocal-cache-backup-2026-08-24T01-02-03-456-deadbeef.json" }
);

for (const [predicate, validName, invalidName] of [
  [cache.isCacheTempFileName, ".tinyLocal-cache-abc.tmp", ".not-a-cache.tmp"],
  [cache.isCacheBackupFileName, "tinyLocal-cache-backup-abc.json", "tinyLocal-cache-backup-abc.tmp"],
  [cache.isBrokenCacheFileName, "tinyLocal-cache.broken-abc.json", "tinyLocal-cache.broken-abc.tmp"]
]) {
  assert.equal(predicate(validName), true);
  assert.equal(predicate(invalidName), false);
}
assert.equal(cache.isCacheTempFileName(".tinyLocal-cache-abc.json"), false);

const recovery = "tinyLocal-cache.broken-2026-08-24T01-02-03-456Z";
for (const suffix of ["", "-123", "-deadbeef", "-" + "a".repeat(32)]) {
  const fileName = recovery + suffix + ".json";
  assert.equal(cache.isValidBrokenCacheFileName(fileName), true, fileName);
}
for (const fileName of [
  recovery.replace("broken-", "broken-copy-") + ".json",
  recovery + ".json.json",
  recovery + "-abc.json",
  recovery + "-deadbee.json",
  recovery + "-" + "a".repeat(33) + ".json",
  recovery.slice(0, -1) + ".json"
]) {
  assert.equal(cache.isValidBrokenCacheFileName(fileName), false, fileName);
}

// Run this standalone test outside UTC so local-time parsing fails even on CI.
process.env.TZ = "America/New_York";
const created = Date.parse("2026-08-24T01:02:03.456Z");
const backup = "tinyLocal-cache-backup-2026-08-24T01-02-03-456-deadbeef.json";
// The three trailing digits in the oldest regular names identify a copy.
assert.equal(cache.getCacheBackupCreatedAt("tinyLocal-cache-backup-2026-08-24T01-02-03-456.json"), created - 456);
assert.equal(cache.getCacheBackupCreatedAt(recovery + ".json"), created);
assert.equal(cache.getCacheBackupCreatedAt(backup), created);
assert.equal(cache.getCacheBackupCreatedAt(backup.replace("-08-", "-13-")), null);
assert.equal(cache.getCacheBackupCreatedAt("unknown.json"), null);
// A copy can inherit the old file's modification time or arrive later via sync.
assert.equal(cache.getCacheBackupTime(backup, created - 1000), created);
assert.equal(cache.getCacheBackupTime(backup, created + 1000), created + 1000);
assert.equal(cache.getCacheBackupTime("unknown.json", created), created);

for (const fileName of [
  "tinyLocal-cache-backup-2026-08-24T01-02-03-456.json",
  "tinyLocal-cache-backup-2026-08-24T01-02-03-deadbeef.json",
  "tinyLocal-cache-backup-2026-08-24T01-02-03-456-deadbeef.json"
]) {
  assert.equal(cache.isValidCacheBackupFileName(fileName), true, fileName);
}
for (const fileName of [
  "tinyLocal-cache-backup-2026-08-24T01-02-03.json",
  "tinyLocal-cache-backup-2026-08-24T01-02-03-456.txt",
  "prefix-tinyLocal-cache-backup-2026-08-24T01-02-03-456.json",
  "tinyLocal-cache-backup-2026-08-24T01-02-03-456.json.bak",
  "folder/tinyLocal-cache-backup-2026-08-24T01-02-03-456.json",
  "folder\\tinyLocal-cache-backup-2026-08-24T01-02-03-456.json",
  "..tinyLocal-cache-backup-2026-08-24T01-02-03-456.json"
]) {
  assert.equal(cache.isValidCacheBackupFileName(fileName), false, fileName);
}
