"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function runMoveBackupChecks({ plugin, ObsidianMock, createMockFile, setMockFiles, seedPendingMoveArtifact, withSmokeVault, withRealGlobalTimers, originalGlobals }) {
  await withSmokeVault(plugin, "backup-failure", async (backupFailureMoveTemp) => {
    const okOriginal = path.join(backupFailureMoveTemp, "Images", "ok.jpg");
    const failOriginal = path.join(backupFailureMoveTemp, "Images", "fail.jpg");
    const okCompressed = path.join(backupFailureMoveTemp, "Compressed", "Images", "ok.jpg");
    const failCompressed = path.join(backupFailureMoveTemp, "Compressed", "Images", "fail.jpg");
    for (const filePath of [okOriginal, failOriginal, okCompressed, failCompressed]) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    }
    fs.writeFileSync(okOriginal, Buffer.alloc(100));
    fs.writeFileSync(failOriginal, Buffer.alloc(100));
    fs.writeFileSync(okCompressed, Buffer.alloc(50));
    fs.writeFileSync(failCompressed, Buffer.alloc(50));
    plugin.settings.outputFolder = "Compressed";
    await setMockFiles(plugin, [
      Object.assign(new ObsidianMock.TFile(), createMockFile("Images/ok.jpg", 100, 1)),
      Object.assign(new ObsidianMock.TFile(), createMockFile("Images/fail.jpg", 100, 1))
    ]);
    plugin.cache.cacheData.entries = {};
    seedPendingMoveArtifact(plugin, "Images/ok.jpg", "Compressed/Images/ok.jpg", okOriginal, okCompressed);
    seedPendingMoveArtifact(plugin, "Images/fail.jpg", "Compressed/Images/fail.jpg", failOriginal, failCompressed);
    const originalCopyFile = fs.promises.copyFile;
    const originalConsoleError = console.error;
    const backupFailureErrors = [];
    let delayedSiblingCopyFinished = false;
    try {
      console.error = (...args) => {
        backupFailureErrors.push(args.map((value) => value instanceof Error ? value.message : String(value)).join(" "));
      };
      fs.promises.copyFile = async (sourcePath, destPath) => {
        if (
          sourcePath === failOriginal
          && String(destPath).includes(path.join(".local-image-compress", "backups", "originals"))
        ) {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          fs.writeFileSync(destPath, "pre-existing-backup");
          const error = new Error("simulated pre-existing backup collision");
          error.code = "EEXIST";
          throw error;
        }
        if (sourcePath === failCompressed && String(destPath).includes(path.join(".local-image-compress", "backups", "originals"))) {
          await new Promise((resolve) => originalGlobals.setTimeout(resolve, 50));
          await originalCopyFile.call(fs.promises, sourcePath, destPath);
          delayedSiblingCopyFinished = true;
          return;
        }
        return await originalCopyFile.call(fs.promises, sourcePath, destPath);
      };
      await withRealGlobalTimers(() => plugin.moveService.moveCompressedToFiles("automatic"));
    } finally {
      fs.promises.copyFile = originalCopyFile;
      console.error = originalConsoleError;
    }
    assert(fs.statSync(okOriginal).size === 50, `Move flow did not move the file with a complete backup: ${backupFailureErrors.join(" | ")}`);
    assert(fs.statSync(failOriginal).size === 100, "Move flow replaced a file whose backup failed");
    assert(!fs.existsSync(okCompressed), "Move flow did not remove moved compressed output");
    assert(fs.existsSync(failCompressed), "Move flow removed compressed output for a file whose backup failed");
    assert(delayedSiblingCopyFinished, "Backup failure path did not await the delayed sibling copy before cleanup");
    const failedBackupRoot = path.join(backupFailureMoveTemp, ".local-image-compress", "backups", "originals");
    const failedBackupFiles = fs.existsSync(failedBackupRoot)
      ? fs.readdirSync(failedBackupRoot, { recursive: true }).map(String).filter((filePath) => filePath.endsWith("fail.jpg"))
      : [];
    assert(failedBackupFiles.length === 1, `Failed backup cleanup did not preserve exactly the pre-existing collision: ${failedBackupFiles.join(", ")}`);
    assert(fs.readFileSync(path.join(failedBackupRoot, failedBackupFiles[0]), "utf8") === "pre-existing-backup", "Failed backup cleanup removed or changed a pre-existing collision");
  });

  await withSmokeVault(plugin, "backup-retention", async (backupTemp) => {
    const originalPath = path.join(backupTemp, "Images", "move-original.jpg");
    const compressedPath = path.join(backupTemp, "Compressed", "Images", "move-original.jpg");
    fs.mkdirSync(path.dirname(originalPath), { recursive: true });
    fs.mkdirSync(path.dirname(compressedPath), { recursive: true });
    fs.writeFileSync(originalPath, Buffer.alloc(100));
    fs.writeFileSync(compressedPath, Buffer.alloc(50));
    seedPendingMoveArtifact(plugin, "Images/move-original.jpg", "Compressed/Images/move-original.jpg", originalPath, compressedPath);
    plugin.settings.autoBackupsRetentionEnabled = false;
    const originalApplyBackupsRetention = plugin.moveService.applyBackupsRetention;
    let retentionCalls = 0;
    try {
      plugin.moveService.applyBackupsRetention = async () => {
        retentionCalls += 1;
      };
      await plugin.moveService.createBackupBeforeMove([
        {
          compressedPath: "Compressed/Images/move-original.jpg",
          originalPath: "Images/move-original.jpg",
          relativePath: "Images/move-original.jpg",
          name: "move-original.jpg",
          size: 50
        }
      ]);
      assert(retentionCalls === 0, "Image backup retention ran while autoBackupsRetentionEnabled was false");

      plugin.settings.autoBackupsRetentionEnabled = true;
      await plugin.moveService.createBackupBeforeMove([
        {
          compressedPath: "Compressed/Images/move-original.jpg",
          originalPath: "Images/move-original.jpg",
          relativePath: "Images/move-original.jpg",
          name: "move-original.jpg",
          size: 50
        }
      ]);
      assert(retentionCalls === 1, "Image backup retention did not run while autoBackupsRetentionEnabled was true");
    } finally {
      plugin.moveService.applyBackupsRetention = originalApplyBackupsRetention;
    }
    const originalDeleteDirectoryForClear = plugin.moveService.deleteDirectoryRecursiveAsync;
    try {
      const clearBackupsRoot = plugin.getBackupStoragePaths().originalFilesBackups;
      const backupDirs = [
        plugin.getPlatformPorts().fs.joinPath(clearBackupsRoot, "backup-2025-01-03T00-00-00-100Z"),
        plugin.getPlatformPorts().fs.joinPath(clearBackupsRoot, "backup-2025-01-04T00-00-00-100Z-aabbccdd"),
        plugin.getPlatformPorts().fs.joinPath(clearBackupsRoot, "backup-2025-01-05T00-00-00-100Z-" + "a".repeat(32))
      ];
      const nativeBackupDirs = backupDirs.map((backupDir) => path.join(backupTemp, ...backupDir.split("/")));
      for (const backupDir of nativeBackupDirs) {
        fs.mkdirSync(path.join(backupDir, "originals", "nested"), { recursive: true });
        fs.writeFileSync(path.join(backupDir, "originals", "nested", "image.jpg"), "backup");
      }
      const backupMarkerFile = path.join(backupTemp, ...plugin.getPlatformPorts().fs.joinPath(clearBackupsRoot, "not-a-directory.txt").split("/"));
      fs.writeFileSync(backupMarkerFile, "keep");
      let activeBackupDeletes = 0;
      let maxActiveBackupDeletes = 0;
      plugin.moveService.deleteDirectoryRecursiveAsync = async function (dirPath, ...args) {
        activeBackupDeletes += 1;
        maxActiveBackupDeletes = Math.max(maxActiveBackupDeletes, activeBackupDeletes);
        try {
          await Promise.resolve();
          return await originalDeleteDirectoryForClear.call(this, dirPath, ...args);
        } finally {
          activeBackupDeletes -= 1;
        }
      };
      await plugin.clearOriginalFilesBackups();
      assert(maxActiveBackupDeletes > 1, "Original-files backup cleanup did not delete directories concurrently");
      assert(nativeBackupDirs.every((backupDir) => !fs.existsSync(backupDir)), "Original-files backup cleanup left backup directories behind");
      assert.equal(fs.readFileSync(backupMarkerFile, "utf8"), "keep", "Image backup cleanup removed an unrelated file");
    } finally {
      plugin.moveService.deleteDirectoryRecursiveAsync = originalDeleteDirectoryForClear;
    }
    const retentionRootPath = "original-files-backups-retention";
    const retentionRoot = path.join(backupTemp, retentionRootPath);
    const expiredBackup = path.join(retentionRoot, "backup-2025-01-03T00-00-00-000Z");
    const freshBackup = path.join(retentionRoot, "backup-2025-01-04T00-00-00-000Z");
    fs.mkdirSync(path.join(expiredBackup, "originals"), { recursive: true });
    fs.mkdirSync(freshBackup, { recursive: true });
    fs.writeFileSync(path.join(expiredBackup, "originals", "old.jpg"), "old");
    const oldTime = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    fs.utimesSync(path.join(expiredBackup, "originals", "old.jpg"), oldTime, oldTime);
    fs.utimesSync(path.join(expiredBackup, "originals"), oldTime, oldTime);
    fs.utimesSync(expiredBackup, oldTime, oldTime);
    plugin.settings.autoBackupsRetentionDays = 0.001;
    await plugin.moveService.applyBackupsRetention(retentionRootPath);
    assert(fs.existsSync(expiredBackup), "Fractional image backup retention days deleted backups");
    assert(fs.existsSync(freshBackup), "Fractional image backup retention days removed a fresh backup");
    plugin.settings.autoBackupsRetentionDays = 1;
    await plugin.moveService.applyBackupsRetention(retentionRootPath);
    assert(!fs.existsSync(expiredBackup), "Expired image backup directory was not removed");
    assert(fs.existsSync(freshBackup), "Fresh image backup directory was removed by retention");

    const concurrentCleanupDir = path.join(retentionRoot, "concurrent-cleanup");
    const concurrentCleanupPath = `${retentionRootPath}/concurrent-cleanup`;
    fs.mkdirSync(path.join(concurrentCleanupDir, "originals"), { recursive: true });
    fs.writeFileSync(path.join(concurrentCleanupDir, "originals", "snapshot.jpg"), "snapshot");
    const backupFsPortForConcurrentCleanup = plugin.getPlatformPorts().fs;
    const originalListEntriesForConcurrentCleanup = backupFsPortForConcurrentCleanup.listEntries;
    let injectedConcurrentChild = false;
    try {
      backupFsPortForConcurrentCleanup.listEntries = async function(dirPath) {
        const entries = await originalListEntriesForConcurrentCleanup.call(this, dirPath);
        if (!injectedConcurrentChild && path.resolve(backupFsPortForConcurrentCleanup.resolvePath(String(dirPath))) === path.resolve(concurrentCleanupDir)) {
          injectedConcurrentChild = true;
          fs.writeFileSync(path.join(concurrentCleanupDir, "sync-child.txt"), "sync");
        }
        return entries;
      };
      const concurrentCleanupRemoved = await plugin.moveService.deleteDirectoryRecursiveAsync(concurrentCleanupPath);
      assert(concurrentCleanupRemoved === false, "Directory cleanup reported success after Sync created a child outside its snapshot");
    } finally {
      backupFsPortForConcurrentCleanup.listEntries = originalListEntriesForConcurrentCleanup;
    }
    assert(fs.existsSync(path.join(concurrentCleanupDir, "sync-child.txt")), "Directory cleanup deleted a Sync-created child");
    assert(fs.existsSync(concurrentCleanupDir), "Directory cleanup recursively removed a directory that gained a new child");

    const replacementCleanupDir = path.join(retentionRoot, "replacement-cleanup");
    const replacementCleanupPath = `${retentionRootPath}/replacement-cleanup`;
    const replacementCleanupFile = path.join(replacementCleanupDir, "originals", "snapshot.jpg");
    fs.mkdirSync(path.dirname(replacementCleanupFile), { recursive: true });
    fs.writeFileSync(replacementCleanupFile, "snapshot-old");
    const originalRemoveMatchingVersion = plugin.moveService.removeFileVersionIfContentMatches;
    let replacementCleanupInjected = false;
    try {
      plugin.moveService.removeFileVersionIfContentMatches = async function(filePath, expectedSha256) {
        if (!replacementCleanupInjected && path.resolve(backupFsPortForConcurrentCleanup.resolvePath(String(filePath))) === path.resolve(replacementCleanupFile)) {
          replacementCleanupInjected = true;
          fs.writeFileSync(replacementCleanupFile, "sync-same-name-replacement");
        }
        return await originalRemoveMatchingVersion.call(this, filePath, expectedSha256);
      };
      const replacementCleanupRemoved = await plugin.moveService.deleteDirectoryRecursiveAsync(replacementCleanupPath);
      assert(replacementCleanupRemoved === false, "Directory cleanup reported success after a same-name file replacement");
    } finally {
      plugin.moveService.removeFileVersionIfContentMatches = originalRemoveMatchingVersion;
    }
    assert(replacementCleanupInjected, "Directory cleanup replacement test did not reach the conditional deletion boundary");
    assert(fs.existsSync(replacementCleanupFile) && fs.readFileSync(replacementCleanupFile, "utf8") === "sync-same-name-replacement", "Directory cleanup deleted the same-name replacement published after its hash snapshot");
  });
}

module.exports = { runMoveBackupChecks };
