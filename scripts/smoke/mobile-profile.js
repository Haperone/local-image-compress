"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const { createTestDirectory, removeTestDirectory } = require("../test-directory");
const os = require("node:os");
const path = require("node:path");
const { cloneArrayBuffer, createValidEncodedOutput, createValidJpegBytes } = require("./image-fixtures");
const { createMockElement } = require("./mock-dom");
const { assertReplacementSafety, assertShortJournalSafety } = require("./replacement-safety");

async function runMobileProfile({
  withTestTimeout, artifact, originalGlobals, compileTsModuleForTest, plugin,
  setMobileNodeBan, createMockFile, toArrayBuffer, mockLocalStorage
}) {
  // ==== Mobile platform profile ====
  // Re-evaluates the built bundle with every Node/Electron module banned and a
  // DataAdapter-only fake app, then drives init -> compress -> cache ->
  // move+backup -> validated restore/rollback -> async unload flush. Cache keys must stay
  // byte-identical to Node crypto (desktop) output.
  await withTestTimeout("mobile platform profile", (async () => {
    const MobileObsidianMock = require("obsidian");
    const originalPlatformState = { ...MobileObsidianMock.Platform };
    let mobilePlugin, mobileReloadedPlugin;
	    const previousMobileWorker = global.Worker;
    const stubbedSetTimeout = global.setTimeout;
    const stubbedClearTimeout = global.clearTimeout;
    const artifactPath = require.resolve(artifact);
    const mobileTemp = createTestDirectory(path.join(os.tmpdir(), "lic-mobile-"));
	    const originalConsoleErrorForMobile = console.error;
	    try {
	      const mobileJournalDir = ".local-image-compress/recovery";
	      const mobileLegacyJournalPath = `${mobileJournalDir}/mobile-replacement-journal-v1.json`;
	      const mobileJournalFilePattern = /^mobile-replacement-journal-v2-[a-f0-9]{32}-[a-f0-9]{32}\.json$/i;
	      const serializeMobileJournal = (journal) => {
	        const payload = {
	          version: 2,
	          ownerId: journal.ownerId,
	          transactionId: journal.transactionId,
	          stagedPath: journal.stagedPath,
	          targetPath: journal.targetPath,
	          rollbackPath: journal.rollbackPath,
	          stagedSha256: journal.stagedSha256,
	          expectedTargetSha256: journal.expectedTargetSha256,
	          rollbackSha256: journal.rollbackSha256,
	          phase: journal.phase
	        };
	        return JSON.stringify({ ...payload, checksum: crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex") });
	      };
	      const getMobileJournalPath = (journal) => {
	        return `${mobileJournalDir}/mobile-replacement-journal-v2-${journal.ownerId}-${journal.transactionId}.json`;
	      };
	      const isMobileJournalPath = (vaultPath) => {
	        const normalized = String(vaultPath || "").replace(/\\/g, "/");
	        return normalized === mobileLegacyJournalPath
	          || (path.posix.dirname(normalized) === mobileJournalDir && mobileJournalFilePattern.test(path.posix.basename(normalized)));
	      };
      // The bundled js-md5/js-sha256 must take their pure-JS path like on a
      // real mobile webview, not their Node crypto fast path.
      global.window.JS_SHA256_NO_NODE_JS = true;
      global.window.JS_MD5_NO_NODE_JS = true;
      global.setTimeout = originalGlobals.setTimeout;
      global.clearTimeout = originalGlobals.clearTimeout;
      Object.assign(MobileObsidianMock.Platform, {
        isDesktopApp: false,
        isMobile: true,
        isMobileApp: true,
        isWin: false,
        isMacOS: false,
        isLinux: false,
        isIosApp: true,
        isAndroidApp: false
      });
      const desktopOnly = compileTsModuleForTest("platform/desktop.ts");
      assert.throws(() => desktopOnly.createDesktopPorts(plugin.app), /desktop app/i, "Mobile must reject desktop ports even with a filesystem adapter");
      global.Worker = class MobileFakeWorker {
        constructor() {
          this.onmessage = null;
          this.onerror = null;
        }
        postMessage(message) {
          const reply = message && message.type === "init"
            ? { id: message.id, type: "ready" }
            : { id: message && message.id, type: "result", ok: true, output: createValidEncodedOutput("jpeg") };
          queueMicrotask(() => {
            this.onmessage?.({ data: reply });
          });
        }
        terminate() {}
      };

	      const resolveMobilePath = (vaultPath) => path.join(mobileTemp, ...String(vaultPath || "").split("/").filter(Boolean));
	      let mobileReadBinaryCalls = 0;
	      let mobileBytesInFlight = 0;
	      let mobilePeakBytesInFlight = 0;
	      let mobileRenameFailure = null;
	      let mobileTrashFailure = null;
	      let mobileProcessBarrier = null;
	      const mobileLocalTrash = [];
	      const mobileAdapter = {
	        // Adversarial capability shape: mobile host must win even when an
	        // adapter happens to expose a desktop-looking method.
	        getBasePath() {
	          return mobileTemp;
	        },
        async exists(vaultPath) {
          return fs.existsSync(resolveMobilePath(vaultPath));
        },
        async stat(vaultPath) {
          try {
            const stats = fs.statSync(resolveMobilePath(vaultPath));
            return { type: stats.isDirectory() ? "folder" : "file", ctime: stats.ctimeMs, mtime: stats.mtimeMs, size: stats.size };
          } catch {
            return null;
          }
        },
        async list(vaultPath) {
          const prefix = String(vaultPath || "").replace(/\/+$/, "");
          const listedFiles = [];
          const listedFolders = [];
          for (const entry of fs.readdirSync(resolveMobilePath(vaultPath), { withFileTypes: true })) {
            (entry.isDirectory() ? listedFolders : listedFiles).push(prefix ? `${prefix}/${entry.name}` : entry.name);
          }
          return { files: listedFiles, folders: listedFolders };
        },
        async read(vaultPath) {
          return fs.readFileSync(resolveMobilePath(vaultPath), "utf8");
        },
	        async readBinary(vaultPath) {
	          const buffer = fs.readFileSync(resolveMobilePath(vaultPath));
	          mobileReadBinaryCalls += 1;
	          mobileBytesInFlight += buffer.byteLength;
	          mobilePeakBytesInFlight = Math.max(mobilePeakBytesInFlight, mobileBytesInFlight);
	          await new Promise((resolve) => setImmediate(resolve));
	          mobileBytesInFlight -= buffer.byteLength;
	          return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
        },
	        async write(vaultPath, text) {
	          fs.mkdirSync(path.dirname(resolveMobilePath(vaultPath)), { recursive: true });
          fs.writeFileSync(resolveMobilePath(vaultPath), text);
        },
        async writeBinary(vaultPath, data) {
          fs.mkdirSync(path.dirname(resolveMobilePath(vaultPath)), { recursive: true });
          fs.writeFileSync(resolveMobilePath(vaultPath), Buffer.from(new Uint8Array(data)));
        },
        async mkdir(vaultPath) {
          fs.mkdirSync(resolveMobilePath(vaultPath), { recursive: true });
        },
        async rmdir(vaultPath, recursive) {
          if (recursive) {
            fs.rmSync(resolveMobilePath(vaultPath), { recursive: true, force: false });
          } else {
            fs.rmdirSync(resolveMobilePath(vaultPath));
          }
	        },
	        async remove(vaultPath) {
	          fs.unlinkSync(resolveMobilePath(vaultPath));
	        },
	        async trashLocal(vaultPath) {
	          if (mobileTrashFailure && mobileTrashFailure(String(vaultPath))) {
	            throw new Error(`Injected mobile trash failure: ${vaultPath}`);
	          }
	          const sourcePath = resolveMobilePath(vaultPath);
	          const trashPath = `.trash-local/${Date.now()}-${mobileLocalTrash.length}-${path.posix.basename(String(vaultPath))}`;
	          fs.mkdirSync(path.dirname(resolveMobilePath(trashPath)), { recursive: true });
	          fs.renameSync(sourcePath, resolveMobilePath(trashPath));
	          mobileLocalTrash.push({ sourcePath: String(vaultPath), trashPath });
	        },
	        async rename(fromPath, toPath) {
	          const renameFailureMode = mobileRenameFailure && mobileRenameFailure(String(fromPath), String(toPath));
	          if (renameFailureMode === "before") {
	            throw new Error(`Injected mobile rename failure: ${fromPath} -> ${toPath}`);
	          }
	          if (fs.existsSync(resolveMobilePath(toPath))) {
	            throw new Error(`Destination file already exists! ${toPath}`);
	          }
	          fs.mkdirSync(path.dirname(resolveMobilePath(toPath)), { recursive: true });
	          fs.renameSync(resolveMobilePath(fromPath), resolveMobilePath(toPath));
	          if (renameFailureMode === "after") {
	            throw new Error(`Injected mobile rename after-effect failure: ${fromPath} -> ${toPath}`);
	          }
	        },
	        async copy(fromPath, toPath) {
	          fs.mkdirSync(path.dirname(resolveMobilePath(toPath)), { recursive: true });
	          fs.copyFileSync(resolveMobilePath(fromPath), resolveMobilePath(toPath));
	        },
	        async process(vaultPath, update) {
	          if (mobileProcessBarrier) {
	            await mobileProcessBarrier(String(vaultPath));
	          }
	          const filePath = resolveMobilePath(vaultPath);
	          const current = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
	          const next = update(current);
	          fs.mkdirSync(path.dirname(filePath), { recursive: true });
	          fs.writeFileSync(filePath, next);
	          return next;
	        }
	      };
	      const listMobileJournalPaths = async () => {
	        if (!await mobileAdapter.exists(mobileJournalDir)) return [];
	        const listing = await mobileAdapter.list(mobileJournalDir);
	        return listing.files.filter(isMobileJournalPath).sort();
	      };
	      const writeMobileJournal = async (journal, journalPath = getMobileJournalPath(journal)) => {
	        const serialized = serializeMobileJournal(journal);
	        if (await mobileAdapter.exists(journalPath)) {
	          await mobileAdapter.process(journalPath, () => serialized);
	        } else {
	          await mobileAdapter.write(journalPath, serialized);
	        }
	      };
      const mobileFiles = [];
      const mobileLayoutCallbacks = [];
      const mobileApp = {
        vault: {
          configDir: ".obsidian",
          adapter: mobileAdapter,
          getFiles: () => mobileFiles,
          getAllLoadedFiles: () => [],
          on: (name) => ({ scope: "vault", name }),
          getFileByPath: (filePath) => mobileFiles.find((file) => file.path === filePath) || null,
          getAbstractFileByPath: (filePath) => mobileFiles.find((file) => file.path === filePath) || null,
          createBinary: async (filePath, data) => {
            const resolvedPath = resolveMobilePath(filePath);
            fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
            fs.writeFileSync(resolvedPath, Buffer.from(new Uint8Array(data)), { flag: "wx" });
          },
          readBinary: async (file) => await mobileAdapter.readBinary(file.path),
          cachedRead: async () => ""
        },
        workspace: {
          activeWindow: global.window,
          onLayoutReady: (callback) => mobileLayoutCallbacks.push(callback),
          on: (name) => ({ scope: "workspace", name }),
          iterateAllLeaves: () => {},
          getActiveFile: () => null
        },
        plugins: {
          enabledPlugins: new Set(),
          disablePlugin: async () => {},
          enablePlugin: async () => {}
        }
      };

      setMobileNodeBan(true);
      assert.throws(() => require("node:fs"), /Mobile profile violation/);
      assert.throws(() => require("electron"), /Mobile profile violation/);
      delete require.cache[artifactPath];
      const mobileModule = require(artifact);
      const MobilePluginClass = mobileModule.default || mobileModule;
      assert(typeof MobilePluginClass === "function", "Mobile bundle evaluation did not expose the plugin class");

      mobilePlugin = new MobilePluginClass();
      mobilePlugin.app = mobileApp;
      mobilePlugin.manifest = {
        id: "local-image-compress",
        name: "Local Image Compress",
        dir: ".obsidian/plugins/local-image-compress"
      };
      const ribbonRegistrations = [];
	      mobilePlugin.addRibbonIcon = (icon, title, callback) => {
	        ribbonRegistrations.push({ icon, title, callback });
        return createMockElement();
      };
      mobilePlugin.onload();
      for (const callback of mobileLayoutCallbacks) {
        callback();
      }
      await mobilePlugin.initializationPromise;
      assert(mobilePlugin.isInitialized === true, `Mobile plugin initialization failed: ${mobilePlugin.initializationError}`);
      assert(mobilePlugin.cache.ports.fs.sync === null, "Mobile profile did not select the adapter fs port");
      assert(mobilePlugin.cache.ports.fs.restoreProbe === null, "Mobile profile unexpectedly exposes a restore probe");
	      assert(ribbonRegistrations.length === 1, "Mobile profile did not register the ribbon menu trigger");
	      const originalMobileShowMenu = mobilePlugin.statusBarController.showMenu;
	      let mobileRibbonMenuCalls = 0;
	      mobilePlugin.statusBarController.showMenu = async () => {
	        mobileRibbonMenuCalls += 1;
	      };
	      await ribbonRegistrations[0].callback({ preventDefault() {} });
	      mobilePlugin.statusBarController.showMenu = originalMobileShowMenu;
	      assert(mobileRibbonMenuCalls === 1, "Mobile ribbon action did not open the status menu");
	      assert(await mobileAdapter.exists(".obsidian/plugins/local-image-compress/tinyLocal-cache.json"), "Mobile cache file was not created through the adapter");
	      assert(mobilePlugin.compressor.activeWorkerCount === 1, `Mobile worker pool must stay at 1, got ${mobilePlugin.compressor.activeWorkerCount}`);
	      assert(mobilePlugin.cache.ports.fs.writeExclusive === null, "Mobile profile still exposes a false exclusive-create capability");
	      assert(typeof mobilePlugin.cache.ports.fs.processTextAtomically === "function", "Mobile profile does not expose atomic text processing");
	      const originalMobileMkdir = mobileAdapter.mkdir;
	      mobileAdapter.mkdir = async (vaultPath) => {
	        await originalMobileMkdir(vaultPath);
	        if (vaultPath === "Race/Nested") {
	          throw new Error("simulated duplicate mkdir race");
	        }
	      };
	      try {
	        await mobilePlugin.getPlatformPorts().fs.mkdir("Race/Nested");
	      } finally {
	        mobileAdapter.mkdir = originalMobileMkdir;
	      }
	      assert(await mobileAdapter.exists("Race/Nested"), "Mobile FsPort did not tolerate a duplicate mkdir race");

	      const budgetFs = mobilePlugin.getPlatformPorts().fs;
	      const budgetFile = Object.assign(new MobileObsidianMock.TFile(), createMockFile("Budget/shared.bin", 16, 1));
	      await mobileAdapter.writeBinary(budgetFile.path, toArrayBuffer(Buffer.alloc(16, 0x5a)));
	      mobileFiles.push(budgetFile);
	      let releaseHeldBudget = null;
	      let markBudgetEntered = null;
	      const budgetEntered = new Promise((resolve) => { markBudgetEntered = resolve; });
	      const heldBudget = budgetFs.runBufferedOperation(async () => {
	        markBudgetEntered();
	        await new Promise((resolve) => { releaseHeldBudget = resolve; });
	      });
	      await budgetEntered;
	      const readsBeforeQueuedBudgetWork = mobileReadBinaryCalls;
	      const queuedHash = mobilePlugin.getPlatformPorts().hash.fileSha256Hex(budgetFile.path);
	      const queuedCacheFingerprint = mobilePlugin.cache.getFileMd5(budgetFile);
	      await new Promise((resolve) => setImmediate(resolve));
	      assert(mobileReadBinaryCalls === readsBeforeQueuedBudgetWork, "Hash/cache full-buffer reads started while another mobile budget owner was active");
	      releaseHeldBudget();
	      await heldBudget;
	      const [budgetHash, budgetMd5] = await Promise.all([queuedHash, queuedCacheFingerprint]);
	      assert(budgetHash === crypto.createHash("sha256").update(Buffer.alloc(16, 0x5a)).digest("hex") && budgetMd5 === crypto.createHash("md5").update(Buffer.alloc(16, 0x5a)).digest("hex"), "Queued mobile budget operations returned incorrect hashes");

	      const originalBudgetStat = mobileAdapter.stat;
	      const originalBudgetReadBinary = mobileAdapter.readBinary;
	      const growthPath = "Budget/growth.bin";
	      const mobileBufferedLimit = mobilePlugin.getPlatformPorts().runtime.maxBufferedFileBytes;
	      assert(typeof mobileBufferedLimit === "number", "Mobile profile is missing its buffered byte limit");
	      try {
	        mobileAdapter.stat = async (vaultPath) => String(vaultPath) === growthPath
	          ? { type: "file", ctime: 1, mtime: 1, size: 1 }
	          : await originalBudgetStat.call(mobileAdapter, vaultPath);
	        mobileAdapter.readBinary = async (vaultPath) => String(vaultPath) === growthPath
	          ? new ArrayBuffer(mobileBufferedLimit + 1)
	          : await originalBudgetReadBinary.call(mobileAdapter, vaultPath);
	        await assert.rejects(() => mobilePlugin.getPlatformPorts().hash.fileSha256Hex(growthPath), /maintenance limit after read/);
	      } finally {
	        mobileAdapter.stat = originalBudgetStat;
	        mobileAdapter.readBinary = originalBudgetReadBinary;
	      }

	      const growthTextPath = "Budget/growth.txt";
	      const oversizedStatTextPath = "Budget/oversized-stat.txt";
	      const originalBudgetReadText = mobileAdapter.read;
	      let oversizedTextRead = false;
	      let oversizedStatTextReads = 0;
	      try {
	        mobileAdapter.stat = async (vaultPath) => {
	          if (String(vaultPath) === growthTextPath) return { type: "file", ctime: 1, mtime: 1, size: 1 };
	          if (String(vaultPath) === oversizedStatTextPath) return { type: "file", ctime: 1, mtime: 1, size: mobileBufferedLimit + 1 };
	          return await originalBudgetStat.call(mobileAdapter, vaultPath);
	        };
	        mobileAdapter.read = async (vaultPath) => {
	          if (String(vaultPath) === growthTextPath) {
	            oversizedTextRead = true;
	            return "x".repeat(mobileBufferedLimit + 1);
	          }
	          if (String(vaultPath) === oversizedStatTextPath) {
	            oversizedStatTextReads += 1;
	            return "must-not-be-read";
	          }
	          return await originalBudgetReadText.call(mobileAdapter, vaultPath);
	        };
	        await assert.rejects(() => budgetFs.readText(oversizedStatTextPath), /maintenance limit:/);
	        assert(oversizedStatTextReads === 0, "Mobile readText ignored its pre-read stat limit");
	        await assert.rejects(() => budgetFs.readText(growthTextPath), /maintenance limit after read/);
	      } finally {
	        mobileAdapter.stat = originalBudgetStat;
	        mobileAdapter.read = originalBudgetReadText;
	      }
	      assert(oversizedTextRead, "Mobile readText did not exercise its post-read UTF-8 byte limit after stale stat");

	      const serializedTextPath = "Budget/serialized.txt";
	      const serializedBinaryPath = "Budget/serialized.bin";
	      await mobileAdapter.write(serializedTextPath, "serialized-text");
	      await mobileAdapter.writeBinary(serializedBinaryPath, toArrayBuffer(Buffer.from("serialized-binary")));
	      const serializedReadText = mobileAdapter.read;
	      const serializedReadBinary = mobileAdapter.readBinary;
	      let activeBufferedAdapterReads = 0;
	      let peakBufferedAdapterReads = 0;
	      let serializedBinaryReadCalls = 0;
	      let releaseSerializedTextRead = null;
	      let markSerializedTextRead = null;
	      let holdSerializedTextRead = true;
	      const serializedTextReadEntered = new Promise((resolve) => { markSerializedTextRead = resolve; });
	      const trackBufferedAdapterRead = async (operation) => {
	        activeBufferedAdapterReads += 1;
	        peakBufferedAdapterReads = Math.max(peakBufferedAdapterReads, activeBufferedAdapterReads);
	        try {
	          return await operation();
	        } finally {
	          activeBufferedAdapterReads -= 1;
	        }
	      };
	      try {
	        mobileAdapter.read = async (vaultPath) => await trackBufferedAdapterRead(async () => {
	          if (holdSerializedTextRead && String(vaultPath) === serializedTextPath) {
	            markSerializedTextRead();
	            await new Promise((resolve) => { releaseSerializedTextRead = resolve; });
	          }
	          return await serializedReadText.call(mobileAdapter, vaultPath);
	        });
	        mobileAdapter.readBinary = async (vaultPath) => await trackBufferedAdapterRead(async () => {
	          if (String(vaultPath) === serializedBinaryPath) {
	            serializedBinaryReadCalls += 1;
	          }
	          return await serializedReadBinary.call(mobileAdapter, vaultPath);
	        });
	        const serializedTextPromise = budgetFs.readText(serializedTextPath);
	        await serializedTextReadEntered;
	        const serializedBinaryPromise = budgetFs.readBinary(serializedBinaryPath);
	        await new Promise((resolve) => setImmediate(resolve));
	        assert(serializedBinaryReadCalls === 0 && peakBufferedAdapterReads === 1, "Mobile binary read overlapped an active text full-buffer read");
	        holdSerializedTextRead = false;
	        releaseSerializedTextRead();
	        const [serializedText, serializedBinary] = await Promise.all([serializedTextPromise, serializedBinaryPromise]);
	        assert(serializedText === "serialized-text" && Buffer.from(serializedBinary).toString("utf8") === "serialized-binary", "Serialized mobile text/binary reads returned incorrect data");
	        await withTestTimeout("nested mobile buffered-operation token", budgetFs.runBufferedOperation(async (token) => {
	          await budgetFs.runBufferedOperation(async (nestedToken) => {
	            assert(nestedToken === token, "Nested mobile buffered operation changed its ownership token");
	            assert(await budgetFs.readText(serializedTextPath, nestedToken) === "serialized-text", "Nested-token mobile text read returned incorrect data");
	            assert(Buffer.from(await budgetFs.readBinary(serializedBinaryPath, nestedToken)).toString("utf8") === "serialized-binary", "Nested-token mobile binary read returned incorrect data");
	            assert(
	              await mobilePlugin.getPlatformPorts().hash.fileSha256Hex(serializedBinaryPath, nestedToken) === crypto.createHash("sha256").update(Buffer.from("serialized-binary")).digest("hex"),
	              "Nested-token mobile hash returned incorrect data"
	            );
	          }, token);
	        }), 1000);
	        assert(peakBufferedAdapterReads === 1, `Mobile full-buffer adapter reads overlapped: ${peakBufferedAdapterReads}`);
	      } finally {
	        if (holdSerializedTextRead && releaseSerializedTextRead) {
	          releaseSerializedTextRead();
	        }
	        mobileAdapter.read = serializedReadText;
	        mobileAdapter.readBinary = serializedReadBinary;
	      }

	      const originalMobileSetting = MobileObsidianMock.Setting;
	      const originalMobileNotice = MobileObsidianMock.Notice;
	      const originalMobileBackups = mobilePlugin.cache.getAvailableBackups;
	      const originalMobileRestore = mobilePlugin.cache.restoreFromBackup;
        const originalPreview = mobilePlugin.cache.previewRestore;
	      const originalMobileRebuild = mobilePlugin.rebuildImageIndex;
	      const originalMobileStatusUpdate = mobilePlugin.statusBarController.update;
	      const mobileNotices = [];
	      let restoreDropdownChange = null;
	      const restoreOptions = new Map();
	      const backupNames = ["tinyLocal-cache-backup-2026-01-01T00-00-00-000.json", "tinyLocal-cache-backup-2026-01-01T00-00-00-000-deadbeefcafebabe.json"];
	      let restoreRebuildCalls = 0;
	      let restoreStatusCalls = 0;
	      try {
	        MobileObsidianMock.Setting = class {
	          constructor() {}
	          setName() { return this; }
	          setDesc() { return this; }
	          setHeading() { return this; }
	          setDisabled() { return this; }
	          addButton(callback) {
	            const button = { setButtonText() { return button; }, onClick() { return button; } };
	            callback(button);
	            return this;
	          }
	          addDropdown(callback) {
	            const dropdown = {
	              addOption(value, label) { restoreOptions.set(value, label); return dropdown; },
                setDisabled() { return dropdown; },
                setValue() { return dropdown; },
	              onChange(handler) { restoreDropdownChange = handler; return dropdown; }
	            };
	            callback(dropdown);
	            return this;
	          }
	        };
	        MobileObsidianMock.Notice = class {
	          constructor(message) { mobileNotices.push(String(message)); }
	        };
	        mobilePlugin.cache.getAvailableBackups = async () => backupNames;
	        let restoreCalls = 0;
          const confirmed = { name: backupNames[0], createdAt: 12345, currentEntries: 4, backupEntries: 5, added: 2, removed: 1, changed: 1, currentTombstones: 1, backupTombstones: 2 };
          mobilePlugin.cache.previewRestore = async () => confirmed;
          mobilePlugin.cache.restoreFromBackup = async (value, preview) => {
            assert.equal(value, backupNames[0]);
            assert.equal(preview, confirmed);
            restoreCalls++;
            return false;
          };
	        mobilePlugin.rebuildImageIndex = async () => { restoreRebuildCalls += 1; };
	        mobilePlugin.statusBarController.update = async () => { restoreStatusCalls += 1; };
	        await mobilePlugin.settingsTab.renderCacheBackupsSection(createMockElement());
	        assert(typeof restoreDropdownChange === "function", "Mobile restore-capable settings did not wire the dropdown action");
	        const labels = backupNames.map((name) => restoreOptions.get(name));
	        assert(labels[0]?.endsWith(" · 000") && labels[1]?.endsWith(" · deadbeef"), "Backup labels lost their distinct suffixes or filename keys");
	        assert(labels[0].split(" · ")[0] === labels[1].split(" · ")[0] && !labels[0].includes("2026:01:01"), "Same-second backups did not get a consistent localized date");
	        for (const confirm of [false, true]) {
            const pending = restoreDropdownChange(backupNames[0]);
            await new Promise(resolve => setImmediate(resolve));
            const dialog = [...mobilePlugin.managedModals].find(modal => modal.contentEl?.classList.contains("tiny-local-review"));
            assert(dialog && !restoreCalls, "Selecting a backup must preview it without writing");
            if (confirm) dialog.contentEl.querySelectorAll(".tiny-local-review-confirm")[0].dispatchEvent("click");
            else dialog.close();
            await pending;
            assert.equal(restoreCalls, Number(confirm));
            assert(!mobilePlugin.managedModals.has(dialog));
          }
          const staleRestore = restoreDropdownChange(backupNames[0]);
          await new Promise(resolve => setImmediate(resolve));
          const staleDialog = [...mobilePlugin.managedModals].find(modal => modal.contentEl?.classList.contains("tiny-local-review"));
          assert(staleDialog, "Restore preview did not open for the settings lifetime test");
          const overlapping = restoreDropdownChange(backupNames[0]);
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(mobilePlugin.managedModals.size, 1, "Overlapping dropdown changes opened a second review");
          await overlapping;
          mobilePlugin.settingsTab.dispose();
          staleDialog.contentEl.querySelectorAll(".tiny-local-review-confirm")[0].dispatchEvent("click");
          await staleRestore;
          assert.equal(restoreCalls, 1, "A closed settings tab still committed a cache restore");
          assert(!mobilePlugin.managedModals.has(staleDialog));
	        assert(restoreRebuildCalls === 0 && restoreStatusCalls === 0, "Failed restore still rebuilt the index or updated status");
	        assert(mobileNotices.some((message) => message.includes("Operation failed")) && !mobileNotices.some((message) => message.includes("Cache cleared")), "Failed restore emitted a success-like Notice");
	      } finally {
	        MobileObsidianMock.Setting = originalMobileSetting;
	        MobileObsidianMock.Notice = originalMobileNotice;
	        mobilePlugin.cache.getAvailableBackups = originalMobileBackups;
	        mobilePlugin.cache.restoreFromBackup = originalMobileRestore;
          mobilePlugin.cache.previewRestore = originalPreview;
	        mobilePlugin.rebuildImageIndex = originalMobileRebuild;
	        mobilePlugin.statusBarController.update = originalMobileStatusUpdate;
	      }

	      const mobileCachePath = ".obsidian/plugins/local-image-compress/tinyLocal-cache.json";
	      await mobileAdapter.remove(mobileCachePath);
	      const emptyMobileCache = JSON.stringify({ entries: {}, version: "2.0.0" });
	      const concurrentEntry = (pathValue, timestamp) => ({
	        path: pathValue,
	        md5: "",
	        mtime: timestamp,
	        timestamp,
	        lastAccessMs: timestamp,
	        originalSize: 1,
	        sourceMtime: timestamp,
	        sourceSize: 1,
	        state: "skipped",
	        stateUpdatedAt: timestamp,
	        skipReason: "too_large",
	        compressionSettingsKey: "png:limits:25:50:too_large"
	      });
	      const androidKey = `v2:${crypto.createHash("sha256").update("Images/mobile-a.png\n\n101").digest("hex")}`;
	      const concurrentPayloadA = JSON.stringify({ entries: { [androidKey]: concurrentEntry("Images/mobile-a.png", 101) }, version: "2.0.0" });
	      const concurrentPayloadB = JSON.stringify({ entries: { "v2:mobile-b": concurrentEntry("Images/mobile-b.png", 102) }, version: "2.0.0" });
	      await Promise.all([
	        mobilePlugin.cache.ports.fs.processTextAtomically(mobileCachePath, emptyMobileCache, (current) => mobilePlugin.cache.buildMergedCachePayload(concurrentPayloadA, current)),
	        mobilePlugin.cache.ports.fs.processTextAtomically(mobileCachePath, emptyMobileCache, (current) => mobilePlugin.cache.buildMergedCachePayload(concurrentPayloadB, current))
	      ]);
	      const concurrentCache = JSON.parse(await mobileAdapter.read(mobileCachePath));
	      const concurrentCachePaths = new Set(Object.values(concurrentCache.entries).map((entry) => entry.path));
	      assert(concurrentCachePaths.has("Images/mobile-a.png") && concurrentCachePaths.has("Images/mobile-b.png"), "Concurrent initial mobile cache writes lost an entry");
	      assert(concurrentCache.entries[androidKey], "iOS rewrote a synced Android cache key");
	      const deletion = JSON.stringify({ version: "2.0.0", entries: {}, tombstones: { [androidKey]: { counter: 1, ownerId: "android" } } });
	      for (const update of [deletion, concurrentPayloadA]) {
	        await mobilePlugin.cache.ports.fs.processTextAtomically(mobileCachePath, emptyMobileCache, (current) =>
	          mobilePlugin.cache.buildMergedCachePayload(update, current));
	      }
	      const afterReplay = JSON.parse(await mobileAdapter.read(mobileCachePath));
	      assert.deepEqual(Object.values(afterReplay.entries).map((entry) => entry.path), ["Images/mobile-b.png"]);
	      assert.equal(afterReplay.tombstones[androidKey]?.counter, 1, "A stale Android snapshot bypassed its deletion on iOS");

	      await mobileAdapter.remove(mobileCachePath);
	      const originalCreateBinaryForExternalCacheCreate = mobileApp.vault.createBinary;
	      let externalCacheCreateInjected = false;
	      mobileApp.vault.createBinary = async (filePath, data) => {
	        if (!externalCacheCreateInjected && String(filePath) === mobileCachePath) {
	          externalCacheCreateInjected = true;
	          await mobileAdapter.write(mobileCachePath, concurrentPayloadB);
	        }
	        return await originalCreateBinaryForExternalCacheCreate.call(mobileApp.vault, filePath, data);
	      };
	      try {
	        await mobilePlugin.cache.ports.fs.processTextAtomically(
	          mobileCachePath,
	          emptyMobileCache,
	          (current) => mobilePlugin.cache.buildMergedCachePayload(concurrentPayloadA, current)
	        );
	      } finally {
	        mobileApp.vault.createBinary = originalCreateBinaryForExternalCacheCreate;
	      }
	      const externallyCreatedCache = JSON.parse(await mobileAdapter.read(mobileCachePath));
	      const externallyCreatedPaths = new Set(Object.values(externallyCreatedCache.entries).map((entry) => entry.path));
	      assert(externalCacheCreateInjected && externallyCreatedPaths.has("Images/mobile-a.png") && externallyCreatedPaths.has("Images/mobile-b.png"), "Mobile cache initialization overwrote a cache created concurrently by Sync");
	      const mobilePluginDirListing = await mobileAdapter.list(".obsidian/plugins/local-image-compress");
	      assert(!mobilePluginDirListing.files.some((filePath) => String(filePath).includes(".tinylocal-init-")), "Mobile cache initialization left an owned temp file");

	      const mobileFs = mobilePlugin.getPlatformPorts().fs;
        await assertReplacementSafety(mobileFs);
        const damagedJournal = await assertShortJournalSafety(mobileFs, mobileAdapter, "write");
        assert.equal(await mobileAdapter.read(damagedJournal), "{");
        await mobileAdapter.remove(damagedJournal);
	      for (const invalidMobilePath of ["/tmp/absolute-mobile.bin", "C:\\Vault\\absolute-mobile.bin", "../mobile-traversal.bin"]) {
	        await assert.rejects(
	          () => mobileFs.readText(invalidMobilePath),
	          /requires a vault-relative path/,
	          `Mobile FsPort accepted a non-vault-relative path: ${invalidMobilePath}`
	        );
	        await assert.rejects(
	          () => mobileFs.fsyncBestEffort(invalidMobilePath),
	          /requires a vault-relative path/,
	          `Mobile FsPort.fsyncBestEffort hid a non-vault-relative path: ${invalidMobilePath}`
	        );
	      }
	      const exclusiveCopySource = "Exclusive/source.bin";
	      const exclusiveCopyTarget = "Exclusive/target.bin";
	      await mobileAdapter.writeBinary(exclusiveCopySource, toArrayBuffer(Buffer.from("exclusive-source")));
	      const originalCreateBinaryForExclusiveCopy = mobileApp.vault.createBinary;
	      let concurrentExclusiveTargetInjected = false;
	      mobileApp.vault.createBinary = async (filePath, data) => {
	        if (!concurrentExclusiveTargetInjected && String(filePath) === exclusiveCopyTarget) {
	          concurrentExclusiveTargetInjected = true;
	          await mobileAdapter.writeBinary(exclusiveCopyTarget, toArrayBuffer(Buffer.from("sync-winner")));
	        }
	        return await originalCreateBinaryForExclusiveCopy.call(mobileApp.vault, filePath, data);
	      };
	      try {
	        await assert.rejects(() => mobileFs.copyFile(exclusiveCopySource, exclusiveCopyTarget, { exclusive: true }));
	      } finally {
	        mobileApp.vault.createBinary = originalCreateBinaryForExclusiveCopy;
	      }
	      assert(concurrentExclusiveTargetInjected, "Mobile exclusive-copy race did not inject a concurrent destination");
	      assert.equal(await mobileAdapter.read(exclusiveCopyTarget), "sync-winner", "Mobile exclusive copy overwrote the concurrently published destination");

	      const mobileCleanupBoundaryPath = "Cleanup/final-boundary.bin";
	      const mobileCleanupBoundaryBytes = Buffer.from("mobile-cleanup-owned-revision");
	      const mobileCleanupReplacementBytes = Buffer.from("mobile-sync-replacement-at-trash-boundary");
	      await mobileAdapter.writeBinary(mobileCleanupBoundaryPath, toArrayBuffer(mobileCleanupBoundaryBytes));
	      const originalTrashLocalForCleanupBoundary = mobileAdapter.trashLocal;
	      let mobileCleanupBoundaryInjected = false;
	      mobileAdapter.trashLocal = async (vaultPath) => {
	        if (!mobileCleanupBoundaryInjected && path.posix.basename(String(vaultPath)).startsWith("final-boundary.bin.delete-")) {
	          mobileCleanupBoundaryInjected = true;
	          await mobileAdapter.writeBinary(vaultPath, toArrayBuffer(mobileCleanupReplacementBytes));
	        }
	        await originalTrashLocalForCleanupBoundary.call(mobileAdapter, vaultPath);
	      };
	      let mobileCleanupBoundaryResult;
	      try {
	        mobileCleanupBoundaryResult = await mobileFs.removeFileIfUnchanged(
	          mobileCleanupBoundaryPath,
	          crypto.createHash("sha256").update(mobileCleanupBoundaryBytes).digest("hex")
	        );
	      } finally {
	        mobileAdapter.trashLocal = originalTrashLocalForCleanupBoundary;
	      }
	      const mobileCleanupTrashEntry = mobileLocalTrash.find((entry) => path.posix.basename(entry.sourcePath).startsWith("final-boundary.bin.delete-"));
	      assert(mobileCleanupBoundaryResult.removed && mobileCleanupBoundaryResult.retainedConflictPath === null, "Mobile conditional cleanup did not logically remove its verified revision");
	      assert(mobileCleanupBoundaryInjected && mobileCleanupTrashEntry, "Mobile cleanup regression did not inject at the final trash boundary");
	      assert.equal(await mobileAdapter.read(mobileCleanupTrashEntry.trashPath), mobileCleanupReplacementBytes.toString(), "Mobile cleanup destroyed a Sync replacement published after its final hash check");

	      const mobileTrashFailurePath = "Cleanup/trash-failure.bin";
	      const mobileTrashFailureBytes = Buffer.from("mobile-cleanup-trash-failure-owned-revision");
	      await mobileAdapter.writeBinary(mobileTrashFailurePath, toArrayBuffer(mobileTrashFailureBytes));
	      const originalTrashLocalForFailure = mobileAdapter.trashLocal;
	      let mobileTrashFailureCalls = 0;
	      mobileAdapter.trashLocal = async (vaultPath) => {
	        if (path.posix.basename(String(vaultPath)).startsWith("trash-failure.bin.delete-")) {
	          mobileTrashFailureCalls += 1;
	          throw new Error("simulated unavailable local trash");
	        }
	        await originalTrashLocalForFailure.call(mobileAdapter, vaultPath);
	      };
	      let mobileTrashFailureResult;
	      try {
	        mobileTrashFailureResult = await mobileFs.removeFileIfUnchanged(
	          mobileTrashFailurePath,
	          crypto.createHash("sha256").update(mobileTrashFailureBytes).digest("hex")
	        );
	      } finally {
	        mobileAdapter.trashLocal = originalTrashLocalForFailure;
	      }
	      assert(!mobileTrashFailureResult.removed && mobileTrashFailureResult.retainedConflictPath, "Mobile cleanup did not report its single retained revision when local trash failed");
	      assert(!await mobileAdapter.exists(mobileTrashFailurePath), "Mobile cleanup restored a failed-trash revision to the recovery journal path");
	      assert(await mobileAdapter.exists(mobileTrashFailureResult.retainedConflictPath), "Mobile cleanup lost the detached revision after local trash failed");
	      const mobileTrashFailureDirectory = path.posix.dirname(mobileTrashFailureResult.retainedConflictPath);
	      const countMobileTrashFailureCopies = async () => (await mobileAdapter.list(mobileTrashFailureDirectory)).files
	        .filter((filePath) => path.posix.basename(String(filePath)).startsWith("trash-failure.bin.delete-")).length;
	      const retainedMobileTrashFailureCopies = await countMobileTrashFailureCopies();
	      await mobileFs.recoverInterruptedReplacement();
	      await mobileFs.recoverInterruptedReplacement();
	      assert(mobileTrashFailureCalls === 1 && retainedMobileTrashFailureCopies === 1 && await countMobileTrashFailureCopies() === 1, "Repeated mobile recovery amplified a retained failed-trash revision");

	      const mobileLifecycleTarget = "Replacement/lifecycle-final-target.bin";
	      const mobileLifecycleStage = `Replacement/.lifecycle-final-target.bin.tinylocal-${Date.now()}-${"a".repeat(32)}.tmp`;
	      const mobileLifecycleTargetBytes = Buffer.from("mobile-lifecycle-old-target");
	      const mobileLifecycleStageBytes = Buffer.from("mobile-lifecycle-new-stage");
	      await mobileAdapter.writeBinary(mobileLifecycleTarget, toArrayBuffer(mobileLifecycleTargetBytes));
	      await mobileAdapter.writeBinary(mobileLifecycleStage, toArrayBuffer(mobileLifecycleStageBytes));
	      const originalReadBinaryForLifecycleFence = mobileAdapter.readBinary;
	      let lifecycleStageReads = 0;
	      let mobileLifecycleCanCommit = true;
	      let mobileCanCommitCalls = 0;
	      let lifecycleStageReadsAtCommit = 0;
	      mobileAdapter.readBinary = async (vaultPath) => {
	        const data = await originalReadBinaryForLifecycleFence.call(mobileAdapter, vaultPath);
	        if (String(vaultPath) === mobileLifecycleStage && ++lifecycleStageReads === 2) {
	          mobileLifecycleCanCommit = false;
	        }
	        return data;
	      };
	      try {
	        await assert.rejects(
	          () => mobileFs.replaceFile(mobileLifecycleStage, mobileLifecycleTarget, {
	            expectedTargetSha256: crypto.createHash("sha256").update(mobileLifecycleTargetBytes).digest("hex"),
	            expectedStagedSha256: crypto.createHash("sha256").update(mobileLifecycleStageBytes).digest("hex"),
	            canCommit: () => {
	              mobileCanCommitCalls += 1;
	              lifecycleStageReadsAtCommit = lifecycleStageReads;
	              return mobileLifecycleCanCommit;
	            }
	          }),
	          /cancelled before publication/
	        );
	      } finally {
	        mobileAdapter.readBinary = originalReadBinaryForLifecycleFence;
	      }
	      assert(lifecycleStageReadsAtCommit === 2 && mobileCanCommitCalls === 1, "Mobile replacement did not evaluate lifecycle ownership after the final staged read");
	      assert.equal(await mobileAdapter.read(mobileLifecycleTarget), mobileLifecycleTargetBytes.toString(), "Mobile final lifecycle fence failed to preserve the old target");

	      await mobileAdapter.writeBinary("Replacement/target.bin", toArrayBuffer(Buffer.from("old")));
	      const stagedReplacementPath = "Replacement/target.bin.tinylocal-1-0123456789abcdef.tmp";
	      await mobileAdapter.writeBinary(stagedReplacementPath, toArrayBuffer(Buffer.from("new")));
	      const originalCreateBinaryForReplacementFailure = mobileApp.vault.createBinary;
	      let replacementCreateFailureInjected = false;
	      mobileApp.vault.createBinary = async (filePath, data) => {
	        if (!replacementCreateFailureInjected && String(filePath) === "Replacement/target.bin") {
	          replacementCreateFailureInjected = true;
	          throw new Error(`Injected mobile createBinary failure: ${filePath}`);
	        }
	        return await originalCreateBinaryForReplacementFailure.call(mobileApp.vault, filePath, data);
	      };
	      try {
	        await assert.rejects(() => mobileFs.replaceFile(stagedReplacementPath, "Replacement/target.bin"), /Injected mobile createBinary failure/);
	      } finally {
	        mobileApp.vault.createBinary = originalCreateBinaryForReplacementFailure;
	      }
	      assert.equal(await mobileAdapter.read("Replacement/target.bin"), "old", "Mobile replacement failure did not restore the original target");

	      const afterEffectPath = "Replacement/target.bin.tinylocal-2-0123456789abcdef.tmp";
	      await mobileAdapter.writeBinary(afterEffectPath, toArrayBuffer(Buffer.from("after")));
	      const originalCreateBinaryForAfterEffect = mobileApp.vault.createBinary;
	      let replacementAfterEffectInjected = false;
	      mobileApp.vault.createBinary = async (filePath, data) => {
	        const result = await originalCreateBinaryForAfterEffect.call(mobileApp.vault, filePath, data);
	        if (!replacementAfterEffectInjected && String(filePath) === "Replacement/target.bin") {
	          replacementAfterEffectInjected = true;
	          throw new Error(`Injected mobile createBinary after-effect failure: ${filePath}`);
	        }
	        return result;
	      };
	      try {
	        await mobileFs.replaceFile(afterEffectPath, "Replacement/target.bin");
	      } finally {
	        mobileApp.vault.createBinary = originalCreateBinaryForAfterEffect;
	      }
	      assert.equal(await mobileAdapter.read("Replacement/target.bin"), "after", "Mobile replacement rejected a createBinary operation that had already landed");

	      const cleanupPath = "Replacement/target.bin.tinylocal-3-0123456789abcdef.tmp";
	      await mobileAdapter.writeBinary(cleanupPath, toArrayBuffer(Buffer.from("clean")));
	      const originalRemoveForReplacementCleanup = mobileAdapter.remove;
	      mobileAdapter.remove = async (vaultPath) => {
	        if (String(vaultPath).includes("tinylocal-rollback")) {
	          throw new Error(`Injected mobile transaction cleanup failure: ${vaultPath}`);
	        }
	        await originalRemoveForReplacementCleanup.call(mobileAdapter, vaultPath);
	      };
	      let cleanupReplacement;
	      try {
	        cleanupReplacement = await mobileFs.replaceFile(cleanupPath, "Replacement/target.bin");
	      } finally {
	        mobileAdapter.remove = originalRemoveForReplacementCleanup;
	      }
	      assert(cleanupReplacement.leftoverRollbackPath && await mobileAdapter.exists(cleanupReplacement.leftoverRollbackPath), "Mobile replacement did not report a leftover rollback file");
	      const cleanupJournalPaths = await listMobileJournalPaths();
	      assert(cleanupJournalPaths.length === 0, "Resolved mobile replacement retained a stale recovery journal");
	      await mobileFs.recoverInterruptedReplacement();
	      assert(await mobileAdapter.exists(cleanupReplacement.leftoverRollbackPath), "Startup maintenance deleted the exact rollback safety copy using mutable canonical proof");

	      const noTrashTarget = "Replacement/no-vault-trash.bin";
	      const noTrashStage = "Replacement/no-vault-trash.bin.tinylocal-4-0123456789abcdef.tmp";
	      await mobileAdapter.writeBinary(noTrashTarget, toArrayBuffer(Buffer.from("old")));
	      await mobileAdapter.writeBinary(noTrashStage, toArrayBuffer(Buffer.from("new")));
	      const mobileTrashCountBeforeReplacement = mobileLocalTrash.length;
	      await mobileFs.replaceFile(noTrashStage, noTrashTarget);
	      assert.equal(mobileLocalTrash.length, mobileTrashCountBeforeReplacement, "Successful mobile replacement accumulated transaction files in the user-visible Vault trash");

	      const originalJournalWrite = mobileAdapter.write;
	      const journalWriteTarget = "Replacement/journal-write.bin";
	      const journalWriteStage = "Replacement/journal-write.bin.tinylocal-8-0123456789abcdef.tmp";
	      await mobileAdapter.writeBinary(journalWriteTarget, toArrayBuffer(Buffer.from("journal-write-old")));
	      await mobileAdapter.writeBinary(journalWriteStage, toArrayBuffer(Buffer.from("journal-write-new")));
	      mobileAdapter.write = async (vaultPath, value) => {
	        if (isMobileJournalPath(vaultPath)) throw new Error("Injected journal write failure");
	        await originalJournalWrite(vaultPath, value);
	      };
	      await assert.rejects(() => mobileFs.replaceFile(journalWriteStage, journalWriteTarget), /Injected journal write failure/);
	      mobileAdapter.write = originalJournalWrite;
	      assert.equal(await mobileAdapter.read(journalWriteTarget), "journal-write-old", "Journal write failure changed the replacement target");
	      assert(await mobileAdapter.exists(journalWriteStage), "Journal write failure removed the staged file");

	      const journalRemoveTarget = "Replacement/journal-remove.bin";
	      const journalRemoveStage = "Replacement/journal-remove.bin.tinylocal-9-0123456789abcdef.tmp";
	      await mobileAdapter.writeBinary(journalRemoveTarget, toArrayBuffer(Buffer.from("journal-remove-old")));
	      await mobileAdapter.writeBinary(journalRemoveStage, toArrayBuffer(Buffer.from("journal-remove-new")));
	      mobileAdapter.remove = async (vaultPath) => {
	        if (String(vaultPath).includes("mobile-replacement-journal-v2-")) {
	          throw new Error(`Injected mobile journal cleanup failure: ${vaultPath}`);
	        }
	        await originalRemoveForReplacementCleanup.call(mobileAdapter, vaultPath);
	      };
	      try {
	        await mobileFs.replaceFile(journalRemoveStage, journalRemoveTarget);
	      } finally {
	        mobileAdapter.remove = originalRemoveForReplacementCleanup;
	      }
	      assert.equal(await mobileAdapter.read(journalRemoveTarget), "journal-remove-new", "Journal cleanup failure reverted a successful replacement");
	      const detachedJournalPaths = (await mobileAdapter.list(mobileJournalDir)).files
	        .filter((filePath) => path.posix.basename(String(filePath)).includes("mobile-replacement-journal-v2-") && String(filePath).includes(".json.delete-"));
	      assert(detachedJournalPaths.length === 1 && await mobileAdapter.exists(detachedJournalPaths[0]), "Journal cleanup failure did not retain exactly one detached terminal journal");
	      assert((await listMobileJournalPaths()).length === 0, "Journal cleanup failure restored a terminal journal to the active recovery namespace");
	      await mobileFs.recoverInterruptedReplacement();
	      assert(await mobileAdapter.exists(detachedJournalPaths[0]), "Startup maintenance destroyed the detached terminal journal after cleanup failed");
	      assert((await mobileAdapter.list(mobileJournalDir)).files.filter((filePath) => String(filePath).includes(".json.delete-")).length === 1, "Repeated mobile recovery amplified a detached terminal journal");

	      const localDeviceOwner = mockLocalStorage.get("local-image-compress:device-owner-v1");
	      assert(/^[a-f0-9]{32}$/i.test(localDeviceOwner || ""), "Mobile replacement did not persist a device-local owner identity");
	      const foreignDeviceOwner = localDeviceOwner === "f".repeat(32) ? "e".repeat(32) : "f".repeat(32);
	      const sha256Text = (value) => crypto.createHash("sha256").update(value).digest("hex");
	      let recoveryCaseId = 100;
	      const createRecoveryState = async ({ ownerId = localDeviceOwner, phase = "detached", expectedTargetText = "old", stagedText = "compressed", targetText = null, rollbackText = null, journalRollbackText = rollbackText } = {}) => {
	        recoveryCaseId += 1;
	        const targetPath = `Replacement/matrix-${recoveryCaseId}.bin`;
	        const stagedPath = `${targetPath}.tinylocal-${recoveryCaseId}-0123456789abcdef.tmp`;
	        const rollbackPath = `Replacement/.matrix-${recoveryCaseId}.bin.tinylocal-rollback-${recoveryCaseId}-0123456789abcdef0123456789abcdef.tmp`;
	        if (stagedText !== null) await mobileAdapter.writeBinary(stagedPath, toArrayBuffer(Buffer.from(stagedText)));
	        if (targetText !== null) await mobileAdapter.writeBinary(targetPath, toArrayBuffer(Buffer.from(targetText)));
	        if (rollbackText !== null) await mobileAdapter.writeBinary(rollbackPath, toArrayBuffer(Buffer.from(rollbackText)));
	        const journal = {
	          ownerId,
	          transactionId: recoveryCaseId.toString(16).padStart(32, "0"),
	          stagedPath,
	          targetPath,
	          rollbackPath: rollbackText === null ? null : rollbackPath,
	          stagedSha256: sha256Text("compressed"),
	          expectedTargetSha256: expectedTargetText === null ? null : sha256Text(expectedTargetText),
	          rollbackSha256: journalRollbackText === null ? null : sha256Text(journalRollbackText),
	          phase
	        };
	        const journalPath = getMobileJournalPath(journal);
	        await writeMobileJournal(journal, journalPath);
	        return { ...journal, journalPath };
	      };
	      const removeRecoveryState = async (state) => {
	        for (const filePath of [state.stagedPath, state.targetPath, state.rollbackPath, state.journalPath]) {
	          if (filePath && await mobileAdapter.exists(filePath)) await mobileAdapter.remove(filePath);
	        }
	      };

	      // Every foreign J/S/T/R subset is read-only. Partial Sync delivery and
	      // a later journal tombstone may never command this device's filesystem.
	      for (let mask = 0; mask < 8; mask++) {
	        const state = await createRecoveryState({
	          ownerId: foreignDeviceOwner,
	          phase: ["prepared", "detached", "installed"][mask % 3],
	          stagedText: (mask & 1) ? "compressed" : null,
	          targetText: (mask & 2) ? "foreign-current" : null,
	          rollbackText: (mask & 4) ? "old" : null
	        });
	        await mobileFs.recoverInterruptedReplacement();
	        assert(await mobileAdapter.exists(state.journalPath), `Foreign recovery journal subset ${mask} was consumed`);
	        assert.equal(await mobileAdapter.exists(state.stagedPath), Boolean(mask & 1), `Foreign staged subset ${mask} was mutated`);
	        assert.equal(await mobileAdapter.exists(state.targetPath), Boolean(mask & 2), `Foreign target subset ${mask} was mutated`);
	        assert.equal(Boolean(state.rollbackPath && await mobileAdapter.exists(state.rollbackPath)), Boolean(mask & 4), `Foreign rollback subset ${mask} was mutated`);
	        await mobileAdapter.remove(state.journalPath);
	        await mobileFs.recoverInterruptedReplacement();
	        assert.equal(await mobileAdapter.exists(state.stagedPath), Boolean(mask & 1), `Foreign staged subset ${mask} changed after journal tombstone`);
	        assert.equal(await mobileAdapter.exists(state.targetPath), Boolean(mask & 2), `Foreign target subset ${mask} changed after journal tombstone`);
	        assert.equal(Boolean(state.rollbackPath && await mobileAdapter.exists(state.rollbackPath)), Boolean(mask & 4), `Foreign rollback subset ${mask} changed after journal tombstone`);
	        await removeRecoveryState(state);
	      }

	      const notStartedState = await createRecoveryState({ phase: "prepared", stagedText: "compressed", targetText: "old" });
	      await mobileFs.recoverInterruptedReplacement();
	      assert.equal(await mobileAdapter.read(notStartedState.targetPath), "old", "Prepared recovery changed an untouched target");
	      assert(!await mobileAdapter.exists(notStartedState.stagedPath) && !await mobileAdapter.exists(notStartedState.journalPath), "Prepared recovery did not abort its owned staged artifact");
	      await removeRecoveryState(notStartedState);

	      const detachedState = await createRecoveryState({ phase: "detached", stagedText: "compressed", targetText: null, rollbackText: "old" });
	      await mobileFs.recoverInterruptedReplacement();
	      assert.equal(await mobileAdapter.read(detachedState.targetPath), "old", "Detached recovery did not restore the captured target");
	      assert(!await mobileAdapter.exists(detachedState.stagedPath) && await mobileAdapter.exists(detachedState.rollbackPath) && !await mobileAdapter.exists(detachedState.journalPath), "Detached recovery did not retain only the exact rollback safety copy");
	      await removeRecoveryState(detachedState);

	      const detachedWithoutStageState = await createRecoveryState({ phase: "detached", stagedText: null, targetText: null, rollbackText: "captured-without-stage" });
	      await mobileFs.recoverInterruptedReplacement();
	      assert.equal(await mobileAdapter.read(detachedWithoutStageState.targetPath), "captured-without-stage", "Mobile recovery left the canonical target missing when its exact rollback existed without a staged file");
	      assert(await mobileAdapter.exists(detachedWithoutStageState.rollbackPath) && !await mobileAdapter.exists(detachedWithoutStageState.journalPath), "Mobile detached-without-stage recovery did not retain only its exact rollback safety copy");
	      await removeRecoveryState(detachedWithoutStageState);

	      const mismatchedRollbackState = await createRecoveryState({
	        phase: "detached",
	        stagedText: "compressed",
	        targetText: null,
	        rollbackText: "sync-replaced-rollback",
	        journalRollbackText: "journal-owned-rollback"
	      });
	      await mobileFs.recoverInterruptedReplacement();
	      assert(!await mobileAdapter.exists(mismatchedRollbackState.targetPath), "Mobile recovery installed a rollback revision that did not match journal.rollbackSha256");
	      assert.equal(await mobileAdapter.read(mismatchedRollbackState.rollbackPath), "sync-replaced-rollback", "Mobile recovery changed the mismatched rollback bytes");
	      assert(await mobileAdapter.exists(mismatchedRollbackState.stagedPath) && await mobileAdapter.exists(mismatchedRollbackState.journalPath), "Mobile recovery discarded staged or journal evidence after rollback hash mismatch");
	      await removeRecoveryState(mismatchedRollbackState);

	      for (const stagedText of [null, "compressed"]) {
	        const installedState = await createRecoveryState({ phase: "installed", stagedText, targetText: "compressed", rollbackText: "old" });
	        await mobileFs.recoverInterruptedReplacement();
	        assert.equal(await mobileAdapter.read(installedState.targetPath), "compressed", "Installed recovery reverted the verified target");
	        assert(!await mobileAdapter.exists(installedState.stagedPath) && await mobileAdapter.exists(installedState.rollbackPath) && !await mobileAdapter.exists(installedState.journalPath), "Installed recovery did not retain only the exact rollback safety copy");
	        await removeRecoveryState(installedState);
	      }

	      const preparedAfterDetachState = await createRecoveryState({
	        phase: "prepared",
	        stagedText: "compressed",
	        targetText: null,
	        rollbackText: "old",
	        journalRollbackText: null
	      });
	      const installedForeignSidesState = await createRecoveryState({
	        phase: "installed",
	        stagedText: "foreign-staged",
	        targetText: "compressed",
	        rollbackText: "foreign-rollback",
	        journalRollbackText: "old"
	      });
	      await mobileFs.recoverInterruptedReplacement();
	      assert.equal(await mobileAdapter.read(preparedAfterDetachState.targetPath), "old", "Prepared-after-detach mobile recovery left the canonical target missing");
	      assert(!await mobileAdapter.exists(preparedAfterDetachState.stagedPath) && await mobileAdapter.exists(preparedAfterDetachState.rollbackPath) && !await mobileAdapter.exists(preparedAfterDetachState.journalPath), "Prepared-after-detach mobile recovery retained active metadata or lost rollback safety");
	      assert.equal(await mobileAdapter.read(installedForeignSidesState.targetPath), "compressed", "Installed mobile terminal recovery changed the verified target");
	      assert.equal(await mobileAdapter.read(installedForeignSidesState.stagedPath), "foreign-staged", "Installed mobile terminal recovery changed the foreign staged artifact");
	      assert.equal(await mobileAdapter.read(installedForeignSidesState.rollbackPath), "foreign-rollback", "Installed mobile terminal recovery changed the foreign rollback artifact");
	      assert(!await mobileAdapter.exists(installedForeignSidesState.journalPath), "Installed mobile terminal recovery retained its active journal");
	      await mobileFs.recoverInterruptedReplacement();
	      await mobileFs.recoverInterruptedReplacement();
	      assert.equal(await mobileAdapter.read(installedForeignSidesState.stagedPath), "foreign-staged", "Repeated mobile recovery changed the foreign staged artifact");
	      assert.equal(await mobileAdapter.read(installedForeignSidesState.rollbackPath), "foreign-rollback", "Repeated mobile recovery changed the foreign rollback artifact");
	      const afterPreparedStage = `${preparedAfterDetachState.targetPath}.tinylocal-1900000000000-${"1".repeat(32)}.tmp`;
	      await mobileAdapter.writeBinary(afterPreparedStage, toArrayBuffer(Buffer.from("after-prepared-detach")));
	      await mobileFs.replaceFile(afterPreparedStage, preparedAfterDetachState.targetPath, {
	        expectedTargetSha256: sha256Text("old"),
	        expectedStagedSha256: sha256Text("after-prepared-detach")
	      });
	      assert.equal(await mobileAdapter.read(preparedAfterDetachState.targetPath), "after-prepared-detach", "Prepared-after-detach recovery blocked the next mobile replacement");
	      const afterForeignSidesStage = `${installedForeignSidesState.targetPath}.tinylocal-1900000000000-${"2".repeat(32)}.tmp`;
	      await mobileAdapter.writeBinary(afterForeignSidesStage, toArrayBuffer(Buffer.from("after-foreign-sides")));
	      await mobileFs.replaceFile(afterForeignSidesStage, installedForeignSidesState.targetPath, {
	        expectedTargetSha256: sha256Text("compressed"),
	        expectedStagedSha256: sha256Text("after-foreign-sides")
	      });
	      assert.equal(await mobileAdapter.read(installedForeignSidesState.targetPath), "after-foreign-sides", "Installed terminal recovery blocked the next mobile replacement");
	      assert.equal(await mobileAdapter.read(installedForeignSidesState.stagedPath), "foreign-staged", "Later mobile replacement changed the retained foreign staged artifact");
	      assert.equal(await mobileAdapter.read(installedForeignSidesState.rollbackPath), "foreign-rollback", "Later mobile replacement changed the retained foreign rollback artifact");
	      await removeRecoveryState(preparedAfterDetachState);
	      await removeRecoveryState(installedForeignSidesState);

	      const capturedConcurrentState = await createRecoveryState({ phase: "detached", stagedText: "compressed", targetText: null, rollbackText: "concurrent-before-capture" });
	      await mobileFs.recoverInterruptedReplacement();
	      assert.equal(await mobileAdapter.read(capturedConcurrentState.targetPath), "concurrent-before-capture", "Recovery deleted the concurrent version captured in rollback");
	      assert(!await mobileAdapter.exists(capturedConcurrentState.journalPath), "Recovered concurrent capture left its journal");
	      await removeRecoveryState(capturedConcurrentState);

	      const restoredExpectedState = await createRecoveryState({ phase: "detached", stagedText: null, targetText: "old", rollbackText: "old" });
	      const concurrentCreateState = await createRecoveryState({ phase: "detached", expectedTargetText: null, stagedText: "compressed", targetText: "concurrent-create", rollbackText: null });
	      const conflictState = await createRecoveryState({ phase: "detached", stagedText: null, targetText: "concurrent-after-install", rollbackText: "old" });
	      const independentState = await createRecoveryState({ phase: "installed", stagedText: null, targetText: "compressed", rollbackText: "old" });
	      const detachedMobileJournalCountBeforeStaleRecovery = (await mobileAdapter.list(mobileJournalDir)).files
	        .filter((filePath) => String(filePath).includes(".json.delete-")).length;
	      mobileAdapter.remove = async (vaultPath) => {
	        if (String(vaultPath).startsWith(`${conflictState.journalPath}.delete-`)) {
	          throw new Error(`Injected stale mobile journal cleanup failure: ${vaultPath}`);
	        }
	        await originalRemoveForReplacementCleanup.call(mobileAdapter, vaultPath);
	      };
	      try {
	        await mobileFs.recoverInterruptedReplacement();
	      } finally {
	        mobileAdapter.remove = originalRemoveForReplacementCleanup;
	      }
	      assert.equal(await mobileAdapter.read(restoredExpectedState.targetPath), "old", "Mobile terminal recovery changed an already restored expected target");
	      assert(await mobileAdapter.exists(restoredExpectedState.rollbackPath) && !await mobileAdapter.exists(restoredExpectedState.journalPath), "Mobile terminal recovery discarded the restored target's exact rollback copy or kept its active journal");
	      assert.equal(await mobileAdapter.read(concurrentCreateState.targetPath), "concurrent-create", "Mobile create-race recovery overwrote the concurrent target");
	      assert(await mobileAdapter.exists(concurrentCreateState.stagedPath) && !await mobileAdapter.exists(concurrentCreateState.journalPath), "Mobile create-race recovery discarded staged safety evidence or kept its active journal");
	      assert.equal(await mobileAdapter.read(conflictState.targetPath), "concurrent-after-install", "Stale mobile recovery overwrote the newer target");
	      assert(await mobileAdapter.exists(conflictState.rollbackPath), "Stale mobile recovery discarded the exact rollback safety copy");
	      assert(!await mobileAdapter.exists(conflictState.journalPath), "Stale mobile journal remained in the active recovery namespace");
	      assert(await mobileAdapter.exists(independentState.rollbackPath) && !await mobileAdapter.exists(independentState.journalPath), "One unresolved journal blocked or over-cleaned an independent recovery");
	      const detachedConflictJournalPaths = (await mobileAdapter.list(mobileJournalDir)).files
	        .filter((filePath) => String(filePath).startsWith(`${conflictState.journalPath}.delete-`));
	      assert(detachedConflictJournalPaths.length === 1, "Mobile stale-journal cleanup failure did not retain exactly one detached terminal journal");
	      await mobileFs.recoverInterruptedReplacement();
	      await mobileFs.recoverInterruptedReplacement();
	      assert(
	        (await mobileAdapter.list(mobileJournalDir)).files.filter((filePath) => String(filePath).includes(".json.delete-")).length === detachedMobileJournalCountBeforeStaleRecovery + 1,
	        "Repeated mobile recovery amplified a detached stale journal"
	      );
	      const blockedStage = `${conflictState.targetPath}.tinylocal-999-0123456789abcdef.tmp`;
	      await mobileAdapter.writeBinary(blockedStage, toArrayBuffer(Buffer.from("blocked")));
	      await mobileFs.replaceFile(blockedStage, conflictState.targetPath);
	      assert.equal(await mobileAdapter.read(conflictState.targetPath), "blocked", "Stale mobile journal still blocked a later replacement");
	      assert(!await mobileAdapter.exists(blockedStage), "Successful mobile replacement retained its staged file");
	      assert(await mobileAdapter.exists(conflictState.rollbackPath), "Later mobile replacement removed the retained old safety copy");
	      const restoredExpectedStage = `${restoredExpectedState.targetPath}.tinylocal-998-fedcba9876543210.tmp`;
	      await mobileAdapter.writeBinary(restoredExpectedStage, toArrayBuffer(Buffer.from("after-restored-target")));
	      await mobileFs.replaceFile(restoredExpectedStage, restoredExpectedState.targetPath);
	      assert.equal(await mobileAdapter.read(restoredExpectedState.targetPath), "after-restored-target", "Restored-target journal still blocked a later mobile replacement");
	      assert(await mobileAdapter.exists(restoredExpectedState.rollbackPath), "Later mobile replacement removed the restored target's retained safety copy");
	      await mobileFs.replaceFile(concurrentCreateState.stagedPath, concurrentCreateState.targetPath);
	      assert.equal(await mobileAdapter.read(concurrentCreateState.targetPath), "compressed", "Create-race journal still blocked a later mobile replacement");
	      assert(!await mobileAdapter.exists(concurrentCreateState.stagedPath), "Later mobile create-race replacement retained its staged file");
	      await removeRecoveryState(restoredExpectedState);
	      await removeRecoveryState(concurrentCreateState);
	      await removeRecoveryState(conflictState);
	      await removeRecoveryState(independentState);

	      const missingAbortState = await createRecoveryState({ phase: "prepared", expectedTargetText: null, stagedText: "compressed", targetText: null, rollbackText: null });
	      await mobileFs.recoverInterruptedReplacement();
	      assert(!await mobileAdapter.exists(missingAbortState.stagedPath) && !await mobileAdapter.exists(missingAbortState.journalPath), "Missing-target prepared recovery did not abort its owned staged file");
	      await removeRecoveryState(missingAbortState);
	      const missingInstalledState = await createRecoveryState({ phase: "installed", expectedTargetText: null, stagedText: null, targetText: "compressed", rollbackText: null });
	      await mobileFs.recoverInterruptedReplacement();
	      assert(!await mobileAdapter.exists(missingInstalledState.journalPath) && await mobileAdapter.exists(missingInstalledState.targetPath), "Missing-target installed recovery did not reach terminal state");
	      await removeRecoveryState(missingInstalledState);

	      const invalidState = await createRecoveryState({ phase: "detached", stagedText: "compressed", targetText: "keep-invalid-target", rollbackText: "old" });
	      await mobileAdapter.process(invalidState.journalPath, (current) => current.replace(/"checksum":"[a-f0-9]+"/i, '"checksum":"invalid"'));
	      await mobileFs.recoverInterruptedReplacement();
	      assert.equal(await mobileAdapter.read(invalidState.targetPath), "keep-invalid-target", "Invalid journal changed its target");
	      assert(await mobileAdapter.exists(invalidState.journalPath), "Invalid journal was renamed or deleted without trusted ownership");
	      await removeRecoveryState(invalidState);

	      const legacyPayload = {
	        version: 1,
	        stagedPath: "Replacement/legacy.bin.tinylocal-1-0123456789abcdef.tmp",
	        targetPath: "Replacement/legacy.bin",
	        rollbackPath: null,
	        phase: "prepared"
	      };
	      await mobileAdapter.writeBinary(legacyPayload.targetPath, toArrayBuffer(Buffer.from("legacy-current")));
	      await mobileAdapter.write(mobileLegacyJournalPath, JSON.stringify({ ...legacyPayload, checksum: sha256Text(JSON.stringify(legacyPayload)) }));
	      await mobileFs.recoverInterruptedReplacement();
	      assert.equal(await mobileAdapter.read(legacyPayload.targetPath), "legacy-current", "Unowned v1 journal changed an existing target");
	      assert(await mobileAdapter.exists(mobileLegacyJournalPath), "Unowned v1 journal was automatically consumed");
	      await mobileAdapter.remove(mobileLegacyJournalPath);
	      await mobileAdapter.remove(legacyPayload.targetPath);

	      await mobileAdapter.writeBinary("Migration/source-file.bin", toArrayBuffer(Buffer.from("migration-file")));
	      await mobilePlugin.migrationRunner.moveOrCopyMigrationItem("Migration/source-file.bin", "Migration/dest-file.bin");
	      assert(!await mobileAdapter.exists("Migration/source-file.bin") && await mobileAdapter.exists("Migration/dest-file.bin"), "Mobile file migration did not copy, verify and remove the file source");

	      const migrationRaceSource = "Migration/race-source.bin";
	      const migrationRaceDest = "Migration/race-dest.bin";
	      await mobileAdapter.writeBinary(migrationRaceSource, toArrayBuffer(Buffer.from("same-version")));
	      await mobileAdapter.writeBinary(migrationRaceDest, toArrayBuffer(Buffer.from("same-version")));
	      const originalMoveFileToUniqueSibling = mobileFs.moveFileToUniqueSibling;
	      let migrationRaceQuarantine = null;
	      mobileFs.moveFileToUniqueSibling = async (sourcePath, options) => {
	        migrationRaceQuarantine = await originalMoveFileToUniqueSibling.call(mobileFs, sourcePath, options);
	        await mobileAdapter.writeBinary(sourcePath, toArrayBuffer(Buffer.from("new-sync-version")));
	        return migrationRaceQuarantine;
	      };
	      try {
	        await mobilePlugin.migrationRunner.mergeMigrationItem(migrationRaceSource, migrationRaceDest);
	      } finally {
	        mobileFs.moveFileToUniqueSibling = originalMoveFileToUniqueSibling;
	      }
	      assert.equal(await mobileAdapter.read(migrationRaceSource), "new-sync-version", "Migration deleted a source version written after quarantine");
	      assert.equal(await mobileAdapter.read(migrationRaceDest), "same-version", "Migration changed an already verified destination during source quarantine");
	      assert(migrationRaceQuarantine && await mobileAdapter.exists(migrationRaceQuarantine), "Migration discarded the exact isolated source safety copy");
	      assert.equal(await mobileAdapter.read(migrationRaceQuarantine), "same-version", "Migration quarantine did not preserve the isolated source revision");
	      assert(
	        (await mobileAdapter.list(mobileJournalDir)).files.some((journalPath) => path.posix.basename(journalPath).startsWith("migration-quarantine-v1-")),
	        "Migration race did not retain its recovery journal"
	      );

	      const migrationMismatchSource = "Migration/mismatch-source.bin";
	      const migrationMismatchDest = "Migration/mismatch-dest.bin";
	      await mobileAdapter.writeBinary(migrationMismatchSource, toArrayBuffer(Buffer.from("source-version")));
	      await mobileAdapter.writeBinary(migrationMismatchDest, toArrayBuffer(Buffer.from("target-version")));
	      let migrationMismatchQuarantine = null;
	      mobileFs.moveFileToUniqueSibling = async (sourcePath, options) => {
	        migrationMismatchQuarantine = await originalMoveFileToUniqueSibling.call(mobileFs, sourcePath, options);
	        return migrationMismatchQuarantine;
	      };
	      try {
	        await assert.rejects(() => mobilePlugin.migrationRunner.mergeMigrationItem(migrationMismatchSource, migrationMismatchDest), /source retained at/);
	      } finally {
	        mobileFs.moveFileToUniqueSibling = originalMoveFileToUniqueSibling;
	      }
	      assert(migrationMismatchQuarantine && await mobileAdapter.exists(migrationMismatchQuarantine), "Migration mismatch discarded its verified quarantine fallback");
	      assert.equal(await mobileAdapter.read(migrationMismatchSource), "source-version", "Migration mismatch did not restore the isolated source bytes to the original path");
	      assert.equal(await mobileAdapter.read(migrationMismatchDest), "target-version", "Migration mismatch overwrote the destination");
	      assert((await mobileAdapter.list(mobileJournalDir)).files.some((journalPath) => path.posix.basename(journalPath).startsWith("migration-quarantine-v1-")), "Migration mismatch did not retain its recovery journal");

	      const migrationCollisionSource = "Migration/collision-source.bin";
	      const migrationCollisionDest = "Migration/collision-dest.bin";
	      await mobileAdapter.writeBinary(migrationCollisionSource, toArrayBuffer(Buffer.from("collision")));
	      await mobileAdapter.writeBinary(migrationCollisionDest, toArrayBuffer(Buffer.from("collision")));
	      const originalMkdirForMigrationCollision = mobileAdapter.mkdir;
	      let migrationCollisionDir = null;
	      mobileAdapter.mkdir = async (vaultPath) => {
	        if (!migrationCollisionDir && String(vaultPath).includes(".tinylocal-quarantine-")) {
	          migrationCollisionDir = String(vaultPath);
	          await originalMkdirForMigrationCollision(vaultPath);
	          throw new Error("Injected quarantine directory collision");
	        }
	        await originalMkdirForMigrationCollision(vaultPath);
	      };
	      try {
	        await mobilePlugin.migrationRunner.mergeMigrationItem(migrationCollisionSource, migrationCollisionDest);
	      } finally {
	        mobileAdapter.mkdir = originalMkdirForMigrationCollision;
	      }
	      assert(migrationCollisionDir && await mobileAdapter.exists(migrationCollisionDir), "Migration quarantine collision was not retried with a different owned directory");
	      await mobileAdapter.rmdir(migrationCollisionDir, false);

	      const migrationAfterEffectSource = "Migration/after-effect-source.bin";
	      const migrationAfterEffectDest = "Migration/after-effect-dest.bin";
	      await mobileAdapter.writeBinary(migrationAfterEffectSource, toArrayBuffer(Buffer.from("after-effect")));
	      await mobileAdapter.writeBinary(migrationAfterEffectDest, toArrayBuffer(Buffer.from("after-effect")));
	      mobileRenameFailure = (fromPath, toPath) => fromPath === migrationAfterEffectSource && toPath.includes(".tinylocal-quarantine-") ? "after" : null;
	      await mobilePlugin.migrationRunner.mergeMigrationItem(migrationAfterEffectSource, migrationAfterEffectDest);
	      mobileRenameFailure = null;
	      assert(!await mobileAdapter.exists(migrationAfterEffectSource), "Migration rejected a quarantine rename that had already landed");

	      await mobileAdapter.writeBinary("Migration/source-dir/nested.bin", toArrayBuffer(Buffer.from("migration-dir")));
	      await mobilePlugin.migrationRunner.moveOrCopyMigrationItem("Migration/source-dir", "Migration/dest-dir");
	      assert(await mobileAdapter.exists("Migration/dest-dir/nested.bin"), "Mobile directory migration did not publish the verified destination child");
	      assert(!await mobileAdapter.exists("Migration/source-dir/nested.bin"), "Mobile directory migration left the canonical source child in place");
	      if (await mobileAdapter.exists("Migration/source-dir")) {
	        const retainedSourceListing = await mobileAdapter.list("Migration/source-dir");
	        assert(
	          retainedSourceListing.files.length === 0
	            && retainedSourceListing.folders.length > 0
	            && retainedSourceListing.folders.every((folderPath) => path.posix.basename(folderPath).startsWith(".tinylocal-quarantine-")),
	          "Mobile directory migration left non-recovery content at the source"
	        );
	      }
	      await mobilePlugin.migrationRunner.moveOrCopyMigrationItem("Migration/source-dir", "Migration/dest-dir");
	      const repeatedDestinationListing = await mobileAdapter.list("Migration/dest-dir");
	      assert(
	        repeatedDestinationListing.folders.every((folderPath) => !path.posix.basename(folderPath).startsWith(".tinylocal-quarantine-")),
	        "Repeated mobile migration copied a retained recovery directory into the destination"
	      );
	      await mobileAdapter.writeBinary("Migration/late-source/base.bin", toArrayBuffer(Buffer.from("base")));
	      const originalVerifyMigrationForLateChild = mobilePlugin.migrationRunner.verifyMigrationItem;
	      let lateChildInjected = false;
	      mobilePlugin.migrationRunner.verifyMigrationItem = async (...args) => {
	        await originalVerifyMigrationForLateChild.apply(mobilePlugin.migrationRunner, args);
	        if (!lateChildInjected && args[0] === "Migration/late-source") {
	          lateChildInjected = true;
	          await mobileAdapter.writeBinary("Migration/late-source/late.bin", toArrayBuffer(Buffer.from("late")));
	        }
	      };
	      await mobilePlugin.migrationRunner.moveOrCopyMigrationItem("Migration/late-source", "Migration/late-dest");
	      mobilePlugin.migrationRunner.verifyMigrationItem = originalVerifyMigrationForLateChild;
	      assert(lateChildInjected && await mobileAdapter.exists("Migration/late-dest/late.bin"), "Migration reconciliation lost a child added after verification");
	      fs.mkdirSync(path.dirname(resolveMobilePath("Migration/oversized.bin")), { recursive: true });
	      fs.writeFileSync(resolveMobilePath("Migration/oversized.bin"), Buffer.alloc(25 * 1024 * 1024 + 1));
	      await assert.rejects(() => mobilePlugin.migrationRunner.moveOrCopyMigrationItem("Migration/oversized.bin", "Migration/oversized-dest.bin"), /exceeds the mobile maintenance limit/);
	      assert(await mobileAdapter.exists("Migration/oversized.bin") && !await mobileAdapter.exists("Migration/oversized-dest.bin"), "Oversized mobile migration created a partial destination or removed its source");
	      await mobileAdapter.writeBinary("Migration/failing-source.bin", toArrayBuffer(Buffer.from("preserve-me")));
	      const originalCreateBinaryForMigrationFailure = mobileApp.vault.createBinary;
	      mobileApp.vault.createBinary = async (filePath, data) => {
	        if (String(filePath) === "Migration/failing-dest.bin") {
	          throw new Error(`Injected mobile copy failure: ${filePath}`);
	        }
	        return await originalCreateBinaryForMigrationFailure.call(mobileApp.vault, filePath, data);
	      };
	      try {
	        await assert.rejects(() => mobilePlugin.migrationRunner.moveOrCopyMigrationItem("Migration/failing-source.bin", "Migration/failing-dest.bin"), /Injected mobile copy failure/);
	      } finally {
	        mobileApp.vault.createBinary = originalCreateBinaryForMigrationFailure;
	      }
	      assert(await mobileAdapter.exists("Migration/failing-source.bin"), "Failed mobile migration removed its source");

	      const oversizedMobilePath = "Images/mobile-oversized.jpg";
	      fs.mkdirSync(path.dirname(resolveMobilePath(oversizedMobilePath)), { recursive: true });
	      fs.writeFileSync(resolveMobilePath(oversizedMobilePath), Buffer.alloc(25 * 1024 * 1024 + 1));
	      const oversizedMobileStat = await mobileAdapter.stat(oversizedMobilePath);
	      const oversizedMobileFile = Object.assign(new MobileObsidianMock.TFile(), createMockFile(oversizedMobilePath, oversizedMobileStat.size, oversizedMobileStat.mtime));
	      mobileFiles.push(oversizedMobileFile);
	      const readsBeforeOversized = mobileReadBinaryCalls;
	      let oversizedWasmCalls = 0;
	      const originalEnsureWasmReadyForOversized = mobilePlugin.compressor.ensureWasmReady;
	      mobilePlugin.compressor.ensureWasmReady = async () => {
	        oversizedWasmCalls += 1;
	        throw new Error("Oversized mobile input must not initialize WASM");
	      };
	      const oversizedMobileResult = await mobilePlugin.compressor.compress(oversizedMobileFile, mobilePlugin.settings);
	      mobilePlugin.compressor.ensureWasmReady = originalEnsureWasmReadyForOversized;
	      assert(oversizedMobileResult.skipReason === "too_large", "Mobile oversized input did not use the safety skip");
	      await mobilePlugin.cache.addSkippedEntry(oversizedMobilePath, "too_large", mobilePlugin.getCompressionSettingsKey(oversizedMobileFile, "too_large"));
	      assert(mobileReadBinaryCalls === readsBeforeOversized && oversizedWasmCalls === 0, "Mobile too_large persistence read bytes or initialized WASM");
	      const oversizedCacheEntry = Object.values(mobilePlugin.cache.cacheData.entries).find((entry) => entry.path === oversizedMobilePath);
	      assert(!oversizedCacheEntry, "Mobile too_large entry was cached without a content identity");
	      await assert.rejects(() => mobilePlugin.getPlatformPorts().hash.fileSha256Hex(oversizedMobilePath), /exceeds the mobile 25 MB maintenance limit/);
	      assert(mobileReadBinaryCalls === readsBeforeOversized, "Mobile oversized maintenance hash read the file before rejecting it");

	      const mobileInputBytes = createValidJpegBytes(64 * 1024);
      await mobileAdapter.writeBinary("Images/mobile.jpg", cloneArrayBuffer(mobileInputBytes));
      const mobileInputStat = await mobileAdapter.stat("Images/mobile.jpg");
      const mobileImage = Object.assign(new MobileObsidianMock.TFile(), createMockFile("Images/mobile.jpg", mobileInputStat.size, mobileInputStat.mtime));
      mobileFiles.push(mobileImage);
      const mobileValidation = await mobilePlugin.validateFileForCompression(mobileImage);
      assert(mobileValidation.valid === true, `Mobile validation rejected the fixture: ${JSON.stringify(mobileValidation)}`);
	      await mobilePlugin.compressFile(mobileImage);
	      assert(await mobileAdapter.exists("Compressed/Images/mobile.jpg"), "Mobile compression did not write the staged output through the adapter");
	      const mobileOutputStat = await mobileAdapter.stat("Compressed/Images/mobile.jpg");
	      assert(mobileOutputStat.size < mobileInputStat.size, "Mobile compression output is not smaller than the input");
	      const mobileOutputBeforeFailedReplace = Buffer.from(new Uint8Array(await mobileAdapter.readBinary("Compressed/Images/mobile.jpg")));
	      mobileRenameFailure = (fromPath, toPath) => fromPath.includes("Compressed/Images/mobile.jpg.tinylocal-") && toPath === "Compressed/Images/mobile.jpg" ? "before" : null;
	      const failedRepeatedMobileResult = await mobilePlugin.compressor.compress(mobileImage, mobilePlugin.settings);
	      mobileRenameFailure = null;
	      const mobileOutputAfterFailedReplace = Buffer.from(new Uint8Array(await mobileAdapter.readBinary("Compressed/Images/mobile.jpg")));
	      assert(mobileOutputAfterFailedReplace.equals(mobileOutputBeforeFailedReplace), "Interrupted repeated mobile compression did not preserve the previous output bytes");
	      assert(typeof failedRepeatedMobileResult.success === "boolean", "Interrupted repeated mobile compression returned an invalid result");
	      const repeatedMobileResult = await mobilePlugin.compressor.compress(mobileImage, mobilePlugin.settings);
	      assert(repeatedMobileResult.success === true && await mobileAdapter.exists("Compressed/Images/mobile.jpg"), "Repeated mobile compression could not replace an existing output");
	      await mobilePlugin.handleSuccessfulCompression(mobileImage, repeatedMobileResult);
	      await mobilePlugin.cache.flushPendingCacheSave();

      const mobileEntryPair = Object.entries(mobilePlugin.cache.cacheData.entries).find(([, entry]) => entry.path === "Images/mobile.jpg");
      assert(mobileEntryPair, "Mobile compression did not record a cache entry");
      const [mobileCacheKey, mobileEntry] = mobileEntryPair;
      const expectedMobileMd5 = crypto.createHash("md5").update(new Uint8Array(mobileInputBytes)).digest("hex");
      assert.equal(mobileEntry.md5, expectedMobileMd5, "Mobile js-md5 fingerprint diverged from Node crypto");
      const expectedMobileFingerprint = `images/mobile.jpg\n${expectedMobileMd5}\n${Math.round(mobileInputStat.mtime)}`;
      const expectedMobileKey = `v2:${crypto.createHash("sha256").update(expectedMobileFingerprint).digest("hex")}`;
      assert.equal(mobileCacheKey, expectedMobileKey, "Mobile cache key diverged from desktop crypto parity");

	      const mobileMoveRecord = {
        compressedPath: "Compressed/Images/mobile.jpg",
        relativePath: "Images/mobile.jpg",
        name: "mobile.jpg",
	        size: mobileOutputStat.size
	      };
	      const secondMobileInput = createValidJpegBytes(48 * 1024);
	      const secondMobileOutput = createValidEncodedOutput("jpeg");
	      await mobileAdapter.writeBinary("Images/mobile-second.jpg", cloneArrayBuffer(secondMobileInput));
	      await mobileAdapter.writeBinary("Compressed/Images/mobile-second.jpg", secondMobileOutput);
	      const secondMobileInputStat = await mobileAdapter.stat("Images/mobile-second.jpg");
	      const secondMobileOutputStat = await mobileAdapter.stat("Compressed/Images/mobile-second.jpg");
	      mobileFiles.push(Object.assign(new MobileObsidianMock.TFile(), createMockFile("Images/mobile-second.jpg", secondMobileInputStat.size, secondMobileInputStat.mtime)));
	      const secondMobileMd5 = crypto.createHash("md5").update(new Uint8Array(secondMobileInput)).digest("hex");
	      const secondMobileKey = mobilePlugin.cache.buildCacheKey("Images/mobile-second.jpg", secondMobileMd5, secondMobileInputStat.mtime);
	      mobilePlugin.cache.setMutatedCacheEntry(secondMobileKey, {
	        path: "Images/mobile-second.jpg",
	        md5: secondMobileMd5,
	        mtime: secondMobileInputStat.mtime,
	        timestamp: Date.now(),
	        sourceMtime: secondMobileInputStat.mtime,
	        sourceSize: secondMobileInputStat.size,
	        sourceSha256: await mobilePlugin.getPlatformPorts().hash.fileSha256Hex("Images/mobile-second.jpg"),
	        state: "pending_move",
	        outputPath: "Compressed/Images/mobile-second.jpg",
	        outputMtime: secondMobileOutputStat.mtime,
	        outputSize: secondMobileOutputStat.size,
	        outputSha256: await mobilePlugin.getPlatformPorts().hash.fileSha256Hex("Compressed/Images/mobile-second.jpg")
	      });
	      const secondMobileMoveRecord = {
	        compressedPath: "Compressed/Images/mobile-second.jpg",
	        relativePath: "Images/mobile-second.jpg",
	        name: "mobile-second.jpg",
	        size: secondMobileOutputStat.size
	      };
	      mobilePeakBytesInFlight = 0;
	      assert(mobilePlugin.moveService.getIOConcurrency() === 1, "Mobile move I/O concurrency is not serialized");
      const originalMobileMoveStat = mobileAdapter.stat.bind(mobileAdapter);
      let staleCompressedStatReads = 0;
      let staleStagedStatReads = 0;
      mobileAdapter.stat = async (vaultPath) => {
        const stat = await originalMobileMoveStat(vaultPath);
        if (stat?.type === "file" && String(vaultPath) === "Compressed/Images/mobile.jpg") {
          staleCompressedStatReads++;
          return { ...stat, size: 0 };
        }
        if (stat?.type === "file" && String(vaultPath).includes(".tinylocal-") && String(vaultPath).endsWith(".tmp")) {
          staleStagedStatReads++;
          return { ...stat, size: 0 };
        }
        return stat;
      };
      try {
        assert(
          await mobilePlugin.cache.isFileAlreadyProcessed(mobileImage),
          "Mobile pending cache proof rejected exact output bytes because compressed size metadata lagged"
        );
        const mobileBackupResult = await mobilePlugin.moveService.createBackupBeforeMove([mobileMoveRecord, secondMobileMoveRecord]);
        assert(mobileBackupResult.files.length === 2, `Mobile move backup preflight failed: ${mobileMoveRecord.moveSkipReason || secondMobileMoveRecord.moveSkipReason || mobileBackupResult.errorCount}`);
        assert(mobilePeakBytesInFlight <= mobileInputStat.size, `Mobile move preflight exceeded one-file buffered reads: peak=${mobilePeakBytesInFlight}, file=${mobileInputStat.size}`);
        await mobilePlugin.moveService.moveSingleFile(mobileBackupResult.files[0]);
      } finally {
        mobileAdapter.stat = originalMobileMoveStat;
      }
      assert(staleCompressedStatReads > 0, "Mobile move preflight did not exercise stale compressed-output size metadata");
      assert(staleStagedStatReads > 0, "Mobile move did not exercise stale staged-file size metadata");
      assert(!mobileMoveRecord.moveSkipReason, `Mobile move was skipped: ${mobileMoveRecord.moveSkipReason}`);
      assert((await mobileAdapter.stat("Images/mobile.jpg")).size === mobileOutputStat.size, "Mobile move did not replace the original with compressed bytes");
      assert(!await mobileAdapter.exists("Compressed/Images/mobile.jpg"), "Mobile move left the compressed output behind");
      const staleMovedFile = Object.assign(new MobileObsidianMock.TFile(), createMockFile("Images/mobile.jpg", 0, mobileInputStat.mtime));
      assert(
        await mobilePlugin.cache.isFileAlreadyProcessed(staleMovedFile),
        "Mobile moved cache proof rejected exact installed bytes because TFile metadata lagged"
      );
      const mobileBackupRoots = (await mobileAdapter.list(".local-image-compress/backups/originals")).folders;
      assert(mobileBackupRoots.length === 1, "Mobile move did not create exactly one originals backup");
      assert(
        await mobileAdapter.exists(`${mobileBackupRoots[0]}/originals/Images/mobile.jpg`),
        "Mobile originals backup is missing the backed-up file"
      );

      const mobileCacheBackupDir = ".local-image-compress/backups/cache";
      const mobileRestoreBackupName = "tinyLocal-cache-backup-2026-01-01T00-00-00-000.json";
      const mobileRestoreBackupPath = `${mobileCacheBackupDir}/${mobileRestoreBackupName}`;
      const cacheBeforeMobileRestore = await mobileAdapter.read(mobileCachePath);
      const cachePathsBeforeMobileRestore = Object.values(JSON.parse(cacheBeforeMobileRestore).entries).map((entry) => entry.path).sort();
      const restoredPath = "Images/mobile-restored.png";
      const restoredTimestamp = 303;
      const restoredKey = mobilePlugin.cache.buildCacheKey(restoredPath, "", restoredTimestamp);
      const restoredPayload = JSON.stringify({
        entries: { [restoredKey]: concurrentEntry(restoredPath, restoredTimestamp) },
        version: "2.0.0"
      });
      const backupNamesBeforeRestore = new Set(await mobilePlugin.cache.getAvailableBackups());
      await mobileAdapter.write(mobileRestoreBackupPath, restoredPayload);
      const mobileRestoreResult = await mobilePlugin.cache.restoreFromBackup(mobileRestoreBackupName);
      assert(mobileRestoreResult === true, "Mobile restore did not apply a validated adapter backup");
      const restoredDiskCache = JSON.parse(await mobileAdapter.read(mobileCachePath));
      assert(Object.values(restoredDiskCache.entries).some((entry) => entry.path === restoredPath), "Mobile restore did not update the disk cache");
      assert(mobilePlugin.cache.getEntriesForPath(restoredPath).length === 1, "Mobile restore did not update the in-memory cache");

      const backupNamesAfterRestore = await mobilePlugin.cache.getAvailableBackups();
      const newSafetyBackupNames = backupNamesAfterRestore.filter((name) => name !== mobileRestoreBackupName && !backupNamesBeforeRestore.has(name));
      let safetyBackupName = null;
      for (const backupName of newSafetyBackupNames) {
        const candidate = JSON.parse(await mobileAdapter.read(`${mobileCacheBackupDir}/${backupName}`));
        const candidatePaths = Object.values(candidate.entries || {}).map((entry) => entry.path).sort();
        if (JSON.stringify(candidatePaths) === JSON.stringify(cachePathsBeforeMobileRestore)) {
          safetyBackupName = backupName;
          break;
        }
      }
      assert(safetyBackupName, "Mobile restore did not create a verified safety backup of the previous cache");
      assert(await mobilePlugin.cache.restoreFromBackup(safetyBackupName), "Mobile safety backup could not be restored in reverse");
      const reverseRestoredPaths = Object.values(JSON.parse(await mobileAdapter.read(mobileCachePath)).entries).map((entry) => entry.path).sort();
      assert.deepEqual(reverseRestoredPaths, cachePathsBeforeMobileRestore, "Reverse mobile restore did not reproduce the pre-restore cache");

      const cacheBeforeFailedRestores = await mobileAdapter.read(mobileCachePath);
      const memoryBeforeFailedRestores = JSON.stringify(mobilePlugin.cache.cacheData);
      const mobileRestoreErrors = [];
      console.error = (...args) => {
        mobileRestoreErrors.push(args.map((value) => String(value)).join(" "));
      };
      try {
        const malformedBackupName = "tinyLocal-cache-backup-2026-01-02T00-00-00-000.json";
        await mobileAdapter.write(`${mobileCacheBackupDir}/${malformedBackupName}`, JSON.stringify({ entries: [], version: "2.0.0" }));
        assert(!await mobilePlugin.cache.restoreFromBackup(malformedBackupName), "Mobile restore accepted an invalid cache schema");
        assert.equal(await mobileAdapter.read(mobileCachePath), cacheBeforeFailedRestores, "Invalid mobile restore changed the disk cache");
        assert.equal(JSON.stringify(mobilePlugin.cache.cacheData), memoryBeforeFailedRestores, "Invalid mobile restore changed the in-memory cache");

        const safetyFailureBackupName = "tinyLocal-cache-backup-2026-01-03T00-00-00-000.json";
        await mobileAdapter.write(`${mobileCacheBackupDir}/${safetyFailureBackupName}`, restoredPayload);
	        const createBinaryBeforeSafetyFailure = mobileApp.vault.createBinary;
	        mobileApp.vault.createBinary = async (filePath, data) => {
	          if (String(filePath).startsWith(`${mobileCacheBackupDir}/tinyLocal-cache-backup-`)) {
	            throw new Error("Injected required safety-backup failure");
	          }
	          return await createBinaryBeforeSafetyFailure.call(mobileApp.vault, filePath, data);
	        };
	        try {
	          assert(!await mobilePlugin.cache.restoreFromBackup(safetyFailureBackupName), "Mobile restore continued without its required safety backup");
	        } finally {
	          mobileApp.vault.createBinary = createBinaryBeforeSafetyFailure;
	        }
        assert.equal(await mobileAdapter.read(mobileCachePath), cacheBeforeFailedRestores, "Safety-backup failure changed the mobile cache");

        const readbackFailureBackupName = "tinyLocal-cache-backup-2026-01-04T00-00-00-000.json";
        await mobileAdapter.write(`${mobileCacheBackupDir}/${readbackFailureBackupName}`, restoredPayload);
        const processBeforeReadbackFailure = mobileAdapter.process;
        let injectedReadbackResultFailure = false;
        mobileAdapter.process = async (vaultPath, update) => {
          if (!injectedReadbackResultFailure && String(vaultPath) === mobileCachePath) {
            injectedReadbackResultFailure = true;
            const next = await processBeforeReadbackFailure.call(mobileAdapter, vaultPath, update);
            return `${next} `;
          }
          return await processBeforeReadbackFailure.call(mobileAdapter, vaultPath, update);
        };
        try {
          assert(!await mobilePlugin.cache.restoreFromBackup(readbackFailureBackupName), "Mobile restore accepted an inconsistent atomic-process result");
        } finally {
          mobileAdapter.process = processBeforeReadbackFailure;
        }
        assert(injectedReadbackResultFailure, "Mobile restore readback failure was not injected");
        assert.equal(await mobileAdapter.read(mobileCachePath), cacheBeforeFailedRestores, "Failed mobile restore did not roll back the disk cache");
        assert.equal(JSON.stringify(mobilePlugin.cache.cacheData), memoryBeforeFailedRestores, "Failed mobile restore did not roll back the in-memory cache");

        const oversizedBackupName = "tinyLocal-cache-backup-2026-01-05T00-00-00-000.json";
        const oversizedBackupPath = `${mobileCacheBackupDir}/${oversizedBackupName}`;
        await mobileAdapter.write(oversizedBackupPath, restoredPayload);
        const originalRestoreLimit = mobilePlugin.getPlatformPorts().runtime.maxBufferedFileBytes;
        const statBeforeOversizedRestore = mobileAdapter.stat;
        let oversizedRestoreRead = false;
        const readBeforeOversizedRestore = mobileAdapter.read;
        mobilePlugin.getPlatformPorts().runtime.maxBufferedFileBytes = 64;
        mobileAdapter.stat = async (vaultPath) => String(vaultPath) === oversizedBackupPath
          ? { type: "file", ctime: 1, mtime: 1, size: 1 }
          : await statBeforeOversizedRestore.call(mobileAdapter, vaultPath);
        mobileAdapter.read = async (vaultPath) => {
          if (String(vaultPath) === oversizedBackupPath) oversizedRestoreRead = true;
          return await readBeforeOversizedRestore.call(mobileAdapter, vaultPath);
        };
        try {
          assert(!await mobilePlugin.cache.restoreFromBackup(oversizedBackupName), "Mobile restore accepted a backup exceeding the post-read UTF-8 byte limit");
        } finally {
          mobileAdapter.stat = statBeforeOversizedRestore;
          mobileAdapter.read = readBeforeOversizedRestore;
          mobilePlugin.getPlatformPorts().runtime.maxBufferedFileBytes = originalRestoreLimit;
        }
        assert(oversizedRestoreRead, "Mobile restore did not exercise its post-read byte-limit check");
        assert.equal(await mobileAdapter.read(mobileCachePath), cacheBeforeFailedRestores, "Oversized mobile restore changed the cache");
        assert(!await mobilePlugin.cache.restoreFromBackup("../tinyLocal-cache-backup-2026-01-05T00-00-00-000.json"), "Mobile restore accepted path traversal");
      } finally {
        console.error = originalConsoleErrorForMobile;
      }
      assert(mobileRestoreErrors.length >= 5, "Expected mobile restore failures were not surfaced through error logging");

	      mobilePlugin.cache.saveCacheDelayMs = 60_000;
	      mobilePlugin.cache.cacheData.entries = { ...mobilePlugin.cache.cacheData.entries, ["v2:old-unload"]: concurrentEntry("Images/old-unload.png", 201) };
	      const pendingOldUnloadSave = mobilePlugin.cache.saveCache({ mergeDiskEntries: true });
	      assert(mobilePlugin.cache.saveCacheTimer, "Mobile unload test did not leave a genuinely pending cache save");

	      mobileReloadedPlugin = new MobilePluginClass();
	      mobileReloadedPlugin.app = mobileApp;
	      mobileReloadedPlugin.manifest = mobilePlugin.manifest;
	      // Direct initialization bypasses onload, which normally claims settings ownership.
	      mobileReloadedPlugin.claimSettingsPersistenceOwnership();
	      await mobileReloadedPlugin.initializePlugin();
	      mobileReloadedPlugin.cache.saveCacheDelayMs = 60_000;
	      mobileReloadedPlugin.cache.cacheData.entries = { ...mobileReloadedPlugin.cache.cacheData.entries, ["v2:new-load"]: concurrentEntry("Images/new-load.png", 202) };
	      const pendingNewLoadSave = mobileReloadedPlugin.cache.saveCache({ mergeDiskEntries: true });
	      let releaseMobileProcessBarrier;
	      let markMobileProcessEntered;
	      let mobileProcessBarrierUsed = false;
	      const mobileProcessEntered = new Promise((resolve) => { markMobileProcessEntered = resolve; });
	      const mobileProcessRelease = new Promise((resolve) => { releaseMobileProcessBarrier = resolve; });
	      mobileProcessBarrier = async () => {
	        if (mobileProcessBarrierUsed) return;
	        mobileProcessBarrierUsed = true;
	        markMobileProcessEntered();
	        await mobileProcessRelease;
	      };
	      const newLoadFlush = mobileReloadedPlugin.cache.flushPendingCacheSave();
	      await mobileProcessEntered;
	      mobilePlugin.onunload();
	      await new Promise((resolve) => setImmediate(resolve));
	      assert(mobilePlugin.cache.activeWritePromise, "Old mobile unload did not queue behind the active new-load cache process");
	      releaseMobileProcessBarrier();
	      await Promise.all([pendingOldUnloadSave, pendingNewLoadSave, newLoadFlush]);
	      mobileProcessBarrier = null;
	      await Promise.all([
	        mobilePlugin.cache.activeWritePromise || Promise.resolve(),
	        mobileReloadedPlugin.cache.activeWritePromise || Promise.resolve()
	      ]);
	      const mobileRawCache = JSON.parse(await mobileAdapter.read(mobileCachePath));
	      const mobileReloadPaths = new Set(Object.values(mobileRawCache.entries).map((entry) => entry.path));
	      assert(mobileReloadPaths.has("Images/old-unload.png") && mobileReloadPaths.has("Images/new-load.png"), "Mobile old-unload/new-load overlap lost a cache entry");
	      mobileReloadedPlugin.onunload();
    } finally {
      // Keep failure paths from leaving background intervals alive.
      for (const instance of [mobileReloadedPlugin, mobilePlugin]) {
        if (instance && !instance.isUnloading) instance.onunload();
      }
      console.error = originalConsoleErrorForMobile;
      setMobileNodeBan(false);
      Object.assign(MobileObsidianMock.Platform, originalPlatformState);
	      if (previousMobileWorker === undefined) {
        delete global.Worker;
      } else {
        global.Worker = previousMobileWorker;
	      }
      global.setTimeout = stubbedSetTimeout;
      global.clearTimeout = stubbedClearTimeout;
      delete global.window.JS_SHA256_NO_NODE_JS;
      delete global.window.JS_MD5_NO_NODE_JS;
      delete require.cache[artifactPath];
      removeTestDirectory(mobileTemp);
    }
  })(), 30000);
}

module.exports = { runMobileProfile };
