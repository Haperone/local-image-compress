"use strict";

const assert = require("node:assert/strict");

async function runBatchChecks({ plugin, ObsidianMock, createMockFile, setMockFiles, originalGlobals, createCompressionSuccess, compileTsModuleForTest }) {
  const { ProgressModal } = compileTsModuleForTest("progress-modal.ts");
  for (const terminal of ["setCompleted", "setCancelled", "setError", "close", "requestCancel"]) {
    const modal = plugin.trackManagedModal(new ProgressModal(plugin, "Batch controls"));
    const controller = new AbortController();
    modal.setAbortController(controller, true);
    modal.open();
    const button = modal.contentEl.querySelectorAll(".tiny-local-progress-pause")[0];
    assert(button, "Manual batch has no pause button");
    let frame;
    modal.requestModalAnimationFrame = (callback) => { frame = callback; return 42; };
    modal.cancelModalAnimationFrame = () => { frame = null; };
    modal.updateProgress(1, 5, "old status");
    button.dispatchEvent("click");
    assert(modal.isPaused() && !controller.signal.aborted);
    const resumed = modal.waitForResume();
    button.dispatchEvent("click");
    await resumed;
    assert(!modal.isPaused());
    button.dispatchEvent("click");
    const waiting = modal.waitForResume();
    modal[terminal]("final status");
    assert(!modal.isPaused(), "Terminal action stranded the queue");
    await waiting;
    frame?.();
    if (terminal === "close" || terminal === "requestCancel") {
      assert(controller.signal.aborted, "Closing or cancelling left a paused batch active");
    } else {
      assert.equal(modal.statusElement.getText(), "final status", "A late animation overwrote the batch summary");
      assert(button.disabled && modal.cancelButton.disabled);
    }
    if (terminal !== "close") modal.close();
    button.dispatchEvent("click");
    assert(!modal.isPaused() && !plugin.managedModals.has(modal));
  }
  const originalRunLimitedForUnload = plugin.runLimitedCompression;
  const originalAddToCacheForUnload = plugin.cache.addToCache;
  const originalIsProcessedForUnload = plugin.cache.isFileAlreadyProcessed;
  const originalUpdateStatusBarForUnload = plugin.updateStatusBar;
  let unloadBatchCacheWrites = 0;
  try {
    plugin.isUnloading = false;
    plugin.settings.allowedRoots = [];
    plugin.cache.isFileAlreadyProcessed = async () => false;
    plugin.cache.addToCache = async () => {
      unloadBatchCacheWrites += 1;
    };
    plugin.updateStatusBar = async () => {};
    plugin.runLimitedCompression = async () => {
      plugin.isUnloading = true;
      return { success: true, savings: 50 };
    };
    await plugin.processBatchCompression([createMockFile("Images/unload-batch.png", 100000, 1)], "Unload smoke");
    assert(unloadBatchCacheWrites === 0, "Batch compression wrote cache after plugin unload");
  } finally {
    plugin.runLimitedCompression = originalRunLimitedForUnload;
    plugin.cache.addToCache = originalAddToCacheForUnload;
    plugin.cache.isFileAlreadyProcessed = originalIsProcessedForUnload;
    plugin.updateStatusBar = originalUpdateStatusBarForUnload;
    plugin.isUnloading = false;
  }

  const originalEnsureWasmReadyForBatch = plugin.compressor.ensureWasmReady;
  const originalRunLimitedForInitFailure = plugin.runLimitedCompression;
  const originalCompressorCompressForInitFailure = plugin.compressor.compress;
  const originalHandleSkippedCompressionForInitFailure = plugin.handleSkippedCompression;
  const originalIsProcessedForInitFailure = plugin.cache.isFileAlreadyProcessed;
  const originalVaultReadBinaryForInitFailure = plugin.app.vault.readBinary;
  const originalFilesForInitFailure = plugin.app._files;
  const originalSaveCacheForInitFailure = plugin.cache.saveCache;
  const originalAddSkippedEntryForInitFailure = plugin.cache.addSkippedEntry;
  try {
    let fatalInitCalls = 0;
    let compressionCallsBeforeInitFailure = 0;
    let initFailureCacheChecks = 0;
    plugin.compressor.compress = async () => ({
      success: false,
      error: "simulated wasm init failure",
      skipReason: "wasm_init_failed"
    });
    plugin.cache.isFileAlreadyProcessed = async () => {
      initFailureCacheChecks += 1;
      if (initFailureCacheChecks > 1) {
        await new Promise((resolve) => originalGlobals.setTimeout(resolve, 10));
      }
      return false;
    };
    plugin.runLimitedCompression = async (task) => {
      compressionCallsBeforeInitFailure += 1;
      return await task();
    };
    const initFailureResult = await plugin.runCompressionBatch([
      createMockFile("Images/init-a.png", 100000, 1),
      createMockFile("Images/init-b.png", 100000, 2),
      createMockFile("Images/init-c.png", 100000, 3),
      createMockFile("Images/init-d.png", 100000, 4)
    ], {
      onFatalError: async () => {
        fatalInitCalls += 1;
      }
    });
    assert(fatalInitCalls === 1, "WASM init failure was not reported exactly once for the batch");
    assert(compressionCallsBeforeInitFailure === 1, `Fatal init failure did not stop later compression attempts: ${compressionCallsBeforeInitFailure}`);
    assert(initFailureResult.processed === 0, "Batch compression advanced progress after WASM init failure");
    assert(initFailureResult.skippedErrors === 4, "Batch init failure did not account for all skipped errors");

    let ensureCallsForTooLarge = 0;
    let compressionCallsForTooLarge = 0;
    plugin.compressor.compress = originalCompressorCompressForInitFailure;
    plugin.compressor.ensureWasmReady = async () => {
      ensureCallsForTooLarge += 1;
      throw new Error("too-large file should not initialize wasm");
    };
    plugin.runLimitedCompression = async (task) => {
      compressionCallsForTooLarge += 1;
      return await task();
    };
    plugin.handleSkippedCompression = originalHandleSkippedCompressionForInitFailure;
    plugin.cache.saveCache = async () => true;
    plugin.cache.addSkippedEntry = async () => true;
    const tooLargeFile = Object.assign(new ObsidianMock.TFile(), createMockFile("Images/init-too-large.png", plugin.compressor.maxInputBytes + 1, 3));
    await setMockFiles(plugin, [tooLargeFile]);
    let tooLargeBookkeepingReads = 0;
    plugin.app.vault.readBinary = async () => {
      tooLargeBookkeepingReads += 1;
      throw new Error("too_large workflow must not read binary content");
    };
    const tooLargeResult = await plugin.runCompressionBatch([tooLargeFile]);
    assert(compressionCallsForTooLarge === 1, "Too-large file did not exercise compressor preflight");
    assert(ensureCallsForTooLarge === 0, "Too-large batch item initialized WASM before compressor preflight skipped it");
    assert(tooLargeResult.skippedValidation === 1 && tooLargeResult.skippedErrors === 0, "Too-large batch item was not handled as validation skip");
    plugin.cache.cacheData.entries = {};
    await plugin.compressFile(tooLargeFile);
    plugin.cache.cacheData.entries = {};
    await plugin.autoCompressNewFile(tooLargeFile);
    assert(compressionCallsForTooLarge === 3, `Too-large manual/auto/batch paths did not all reach compressor preflight: ${compressionCallsForTooLarge}`);
    assert(tooLargeBookkeepingReads === 0 && ensureCallsForTooLarge === 0, "too_large manual/auto/batch path read bytes or initialized WASM");
    plugin.cache.addSkippedEntry = async () => false;
    const failedTooLargeCommit = await plugin.runCompressionBatch([tooLargeFile]);
    assert(failedTooLargeCommit.skippedValidation === 0 && failedTooLargeCommit.skippedErrors === 1, "Failed too_large cache commit was still counted as a durable validation skip");
  } finally {
    plugin.compressor.ensureWasmReady = originalEnsureWasmReadyForBatch;
    plugin.runLimitedCompression = originalRunLimitedForInitFailure;
    plugin.compressor.compress = originalCompressorCompressForInitFailure;
    plugin.handleSkippedCompression = originalHandleSkippedCompressionForInitFailure;
    plugin.cache.isFileAlreadyProcessed = originalIsProcessedForInitFailure;
    plugin.app.vault.readBinary = originalVaultReadBinaryForInitFailure;
    plugin.app._files = originalFilesForInitFailure;
    plugin.cache.saveCache = originalSaveCacheForInitFailure;
    plugin.cache.addSkippedEntry = originalAddSkippedEntryForInitFailure;
  }

  const originalRunLimitedForProgress = plugin.runLimitedCompression;
  const originalCompressorCompressForProgress = plugin.compressor.compress;
  const originalIsProcessedForProgress = plugin.cache.isFileAlreadyProcessed;
  const originalAddCompressionArtifactForProgress = plugin.cache.addCompressionArtifact;
  const originalUpdateImageIndexForProgress = plugin.updateImageIndexForFile;
  const originalStatusBarUpdateForProgress = plugin.statusBarController.update;
  const originalMaybeAutoMoveForProgress = plugin.maybeAutoMoveCompressed;
  const originalCacheCreateBackupForProgress = plugin.cache.createBackup;
  const originalUpdateSavingsForProgress = plugin.updateSavingsIndicatorInSettings;
  try {
    plugin.cache.isFileAlreadyProcessed = async () => false;
    plugin.cache.addCompressionArtifact = async () => true;
    plugin.updateImageIndexForFile = async () => {};
    plugin.statusBarController.update = async () => {};
    plugin.maybeAutoMoveCompressed = async () => {};
    plugin.runLimitedCompression = async (task) => task();
    plugin.compressor.compress = async (file, _settings, operation) => {
      const delay = file.name.includes("slow") ? 40 : 0;
      await new Promise((resolve) => originalGlobals.setTimeout(resolve, delay));
      return createCompressionSuccess(file, operation);
    };
    const progressUpdates = [];
    await plugin.runCompressionBatch([
      createMockFile("Images/slow-progress.jpg", 100000, 1),
      createMockFile("Images/fast-progress-a.jpg", 100000, 2),
      createMockFile("Images/fast-progress-b.jpg", 100000, 3)
    ], {
      onCompressed: async (_file, processed) => {
        progressUpdates.push(processed);
      },
      onCacheUpdated: async (_file, processed) => {
        progressUpdates.push(processed);
      }
    });
    assert(
      JSON.stringify(progressUpdates) === JSON.stringify([1, 1, 2, 2, 3, 3]),
      `Parallel batch progress was not completion-based and monotonic: ${progressUpdates.join(",")}`
    );

    let failedSuccessCallbacks = 0;
    let unexpectedErrorCallbacks = 0;
    plugin.compressor.compress = async (file, _settings, operation) => createCompressionSuccess(file, operation);
    plugin.updateImageIndexForFile = async () => {
      throw new Error("post-commit index failure");
    };
    plugin.cache.createBackup = async () => {
      throw new Error("post-commit backup failure");
    };
    plugin.updateSavingsIndicatorInSettings = async () => {
      throw new Error("post-commit savings failure");
    };
    const reportingFailureResult = await plugin.runCompressionBatch([
      createMockFile("Images/reporting-failure.jpg", 100000, 4)
    ], {
      onCompressed: async () => {
        failedSuccessCallbacks += 1;
        throw new Error("post-commit success callback failure");
      },
      onCacheUpdated: async () => {
        failedSuccessCallbacks += 1;
        throw new Error("post-commit cache callback failure");
      },
      onError: async () => {
        unexpectedErrorCallbacks += 1;
        throw new Error("unexpected error callback failure");
      }
    });
    assert(
      reportingFailureResult.compressed === 1
        && reportingFailureResult.processed === 1
        && reportingFailureResult.skippedErrors === 0,
      `Post-commit reporting failure changed terminal batch counters: ${JSON.stringify(reportingFailureResult)}`
    );
    assert(failedSuccessCallbacks === 2 && unexpectedErrorCallbacks === 0, "Post-commit reporting callbacks did not remain isolated");
    plugin.updateImageIndexForFile = async () => {};
    plugin.cache.createBackup = originalCacheCreateBackupForProgress;
    plugin.updateSavingsIndicatorInSettings = originalUpdateSavingsForProgress;

    global.__progressWidthUpdates = [];
    await plugin.processBatchCompression([
      createMockFile("Images/slow-modal-progress.jpg", 100000, 1),
      createMockFile("Images/fast-modal-progress-a.jpg", 100000, 2),
      createMockFile("Images/fast-modal-progress-b.jpg", 100000, 3)
    ], "Modal progress smoke");
    const modalWidthPercentages = global.__progressWidthUpdates
      .map((value) => Number.parseFloat(String(value)))
      .filter((value) => Number.isFinite(value));
    for (let index = 1; index < modalWidthPercentages.length; index++) {
      assert(
        modalWidthPercentages[index] >= modalWidthPercentages[index - 1],
        `Modal progress width moved backward under parallel compression: ${modalWidthPercentages.join(",")}`
      );
    }
    assert(
      modalWidthPercentages.length > 0 && modalWidthPercentages[modalWidthPercentages.length - 1] === 100,
      `Modal progress did not complete at 100%: ${modalWidthPercentages.join(",")}`
    );

    let modalAutoMoveAfterStatusFailure = 0;
    plugin.statusBarController.update = async () => {
      throw new Error("post-batch status failure");
    };
    plugin.maybeAutoMoveCompressed = async () => {
      modalAutoMoveAfterStatusFailure += 1;
    };
    await plugin.processBatchCompression([
      createMockFile("Images/modal-post-commit-failure.jpg", 100000, 5)
    ], "Modal post-commit failure smoke");
    assert(modalAutoMoveAfterStatusFailure === 1, "Post-batch status failure suppressed auto-move");
    plugin.statusBarController.update = async () => {};
    plugin.maybeAutoMoveCompressed = async () => {};

    const cancellationController = new AbortController();
    let cancellationCompressionCalls = 0;
    let cancellationLimiterTail = Promise.resolve();
    plugin.runLimitedCompression = async (task) => {
      const previous = cancellationLimiterTail;
      let releaseCurrent = null;
      cancellationLimiterTail = new Promise((resolve) => {
        releaseCurrent = resolve;
      });
      await previous;
      try {
        return await task();
      } finally {
        releaseCurrent();
      }
    };
    plugin.compressor.compress = async (file, _settings, operation) => {
      cancellationCompressionCalls += 1;
      cancellationController.abort();
      return createCompressionSuccess(file, operation);
    };
    const cancellationResult = await plugin.runCompressionBatch([
      createMockFile("Images/cancel-a.jpg", 100000, 10),
      createMockFile("Images/cancel-b.jpg", 100000, 11),
      createMockFile("Images/cancel-c.jpg", 100000, 12),
      createMockFile("Images/cancel-d.jpg", 100000, 13)
    ], {
      signal: cancellationController.signal
    });
    assert(cancellationResult.cancelled === true, "Batch cancellation did not mark the result as cancelled");
    assert(cancellationCompressionCalls === 1, `Batch cancellation allowed ${cancellationCompressionCalls} compression calls`);
    assert(cancellationResult.compressed === 1, `Batch cancellation did not preserve the completed in-flight item: ${cancellationResult.compressed}`);
    assert(cancellationResult.processed === 1, `Batch cancellation advanced progress after cancellation: ${cancellationResult.processed}`);
    assert(cancellationResult.skippedErrors === 0, "Batch cancellation was counted as an error");

    plugin.runLimitedCompression = async (task) => await task();
    plugin.compressor.compress = async (file, _settings, operation) => createCompressionSuccess(file, operation);
    plugin.cache.addCompressionArtifact = async () => false;
    let artifactCommitErrors = 0;
    let artifactCommitSuccessCallbacks = 0;
    const artifactCommitFailureResult = await plugin.runCompressionBatch([
      createMockFile("Images/artifact-commit-failure.jpg", 100000, 14)
    ], {
      onCompressed: async () => {
        artifactCommitSuccessCallbacks += 1;
      },
      onError: async (_file, _processed, _total, error) => {
        if (String(error?.message || error).includes("Compression artifact could not be committed")) {
          artifactCommitErrors += 1;
        }
      }
    });
    assert(artifactCommitFailureResult.compressed === 0 && artifactCommitFailureResult.skippedErrors === 1, "Failed artifact commit was counted as compressed");
    assert(artifactCommitErrors === 1 && artifactCommitSuccessCallbacks === 0, "Failed artifact commit did not surface exactly once or still ran success callbacks");
  } finally {
    delete global.__progressWidthUpdates;
    plugin.runLimitedCompression = originalRunLimitedForProgress;
    plugin.compressor.compress = originalCompressorCompressForProgress;
    plugin.cache.isFileAlreadyProcessed = originalIsProcessedForProgress;
    plugin.cache.addCompressionArtifact = originalAddCompressionArtifactForProgress;
    plugin.updateImageIndexForFile = originalUpdateImageIndexForProgress;
    plugin.statusBarController.update = originalStatusBarUpdateForProgress;
    plugin.maybeAutoMoveCompressed = originalMaybeAutoMoveForProgress;
    plugin.cache.createBackup = originalCacheCreateBackupForProgress;
    plugin.updateSavingsIndicatorInSettings = originalUpdateSavingsForProgress;
  }
}

module.exports = { runBatchChecks };
