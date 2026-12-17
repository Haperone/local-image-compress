import * as obsidian from "obsidian";
import { getLogTag, normalizeVaultPathRoot } from "../utils";
import type LocalImageCompressPlugin from "../plugin";

type VaultWithOptionalConfigChange = obsidian.Vault & {
  on(name: "config-changed", callback: () => void | Promise<void>): obsidian.EventRef;
};

export class EventRouter {
  constructor(private readonly plugin: LocalImageCompressPlugin) {}

  private async runGuardedEvent(label: string, operation: () => Promise<void>) {
    if (this.plugin.isUnloading) return;
    try {
      await operation();
    } catch (error) {
      if (!this.plugin.isUnloading) {
        console.error(getLogTag(this.plugin), `${label} event failed:`, error);
      }
    }
  }

  scheduleIndexTask(key: string, delay: number, task: () => Promise<void>) {
    const p = this.plugin;
    if (p.isUnloading) return;
    p.clearIndexRefreshTimer(key);
    const timer = p.setWindowTimeout(async () => {
      if (p.indexRefreshTimers.get(key) !== timer) return;
      p.indexRefreshTimers.delete(key);
      await this.runGuardedEvent(key, task);
    }, delay);
    p.indexRefreshTimers.set(key, timer);
  }

  scheduleFileRefresh(filePath: string | null | undefined, reason: string) {
    if (!filePath) return;
    const p = this.plugin;
    const normalizedPath = normalizeVaultPathRoot(filePath);
    this.scheduleIndexTask(`file:${normalizedPath}`, 250, async () => {
      const file = p.app.vault.getAbstractFileByPath(normalizedPath);
      if (file) await p.updateImageIndexForFile(file);
      else p.removeImageIndexFile(normalizedPath);
      if (!p.isUnloading) p.scheduleStatusBarUpdate(reason);
    });
  }

  scheduleStatusBarUpdate(reason: string) {
    const p = this.plugin;
    if (p.isUnloading) return;
    const now = Date.now();
    if (!p.statusUpdateFirstQueuedAt) p.statusUpdateFirstQueuedAt = now;
    const overdue = now - p.statusUpdateFirstQueuedAt >= p.statusUpdateMaxWaitMs;
    if (p.statusUpdateTimer !== null) {
      if (!overdue) return;
      p.clearWindowTimeout(p.statusUpdateTimer);
    }
    const timer = p.setWindowTimeout(async () => {
      if (p.statusUpdateTimer !== timer) return;
      p.statusUpdateTimer = null;
      p.statusUpdateFirstQueuedAt = 0;
      await this.runGuardedEvent(reason, async () => await p.statusBarController.update());
    }, overdue ? 0 : p.statusUpdateDebounceMs);
    p.statusUpdateTimer = timer;
  }

  private registerConfigChange() {
    try {
      const vault = this.plugin.app.vault as VaultWithOptionalConfigChange;
      const eventRef = vault.on("config-changed", () => this.runGuardedEvent("config-changed", () => this.plugin.handleLocaleConfigChanged()));
      if (eventRef) {
        this.plugin.registerEvent(eventRef);
      }
    } catch (error) {
      console.debug(getLogTag(this.plugin), "Vault config-change event is unavailable; locale will refresh on reload.", error);
    }
  }

  private registerUserActivityTracking() {
    const documents = new Set<Document>([this.plugin.getActiveDocument()]);
    const statusDocument = this.plugin.statusBarItem?.ownerDocument;
    if (statusDocument) {
      documents.add(statusDocument);
    }
    this.plugin.app.workspace.iterateAllLeaves((leaf) => {
      const document = leaf.view.containerEl?.ownerDocument;
      if (document) {
        documents.add(document);
      }
    });
    this.plugin.backgroundCompressionService.setupUserActivityTracking(documents);
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("window-open", (_workspaceWindow, ownerWindow) => {
        if (!this.plugin.isUnloading) {
          this.plugin.backgroundCompressionService.registerUserActivityDocument(ownerWindow.document);
        }
      })
    );
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("window-close", (_workspaceWindow, ownerWindow) => {
        this.plugin.backgroundCompressionService.unregisterUserActivityDocument(ownerWindow.document);
      })
    );
  }

  private readonly pendingOutputs = new Set<string>();
  private allOutputs = false;

  clearPendingOutputs() {
    this.pendingOutputs.clear();
    this.allOutputs = false;
  }

  private async refreshOutputs(outputs?: Iterable<string>) {
    const p = this.plugin;
    if (!outputs) {
      await p.refreshImageIndexProcessedStates();
      return;
    }
    const sources = new Set<string>();
    for (const output of outputs) {
      for (const path of p.cache.getSourcePathsForOutput(output)) sources.add(path);
    }
    if (sources.size) await p.refreshImageIndexProcessedStates(sources);
  }

  scheduleProcessedRefresh(reason: string, outputs?: string[]) {
    const p = this.plugin;
    if (p.isUnloading) return;
    const key = "processed:outputs";
    if (!outputs) this.allOutputs = true;
    else for (const path of outputs) this.pendingOutputs.add(path);
    if (p.indexRefreshTimers.has(key)) return;
    this.scheduleIndexTask(key, 250, async () => {
      const pending = this.allOutputs ? undefined : [...this.pendingOutputs];
      this.clearPendingOutputs();
      await this.refreshOutputs(pending);
      if (!p.isUnloading) p.scheduleStatusBarUpdate(reason);
    });
  }

  private async outputChanged(file: obsidian.TAbstractFile, reason: string, oldPath?: string) {
    // A pending output remains linked after the user selects a different folder.
    // The old file may also be an ordinary source under the new settings.
    const p = this.plugin;
    const paths = oldPath ? [oldPath, file.path] : [file.path];
    const outputs = file instanceof obsidian.TFolder
      ? p.cache.getOutputsUnderFolders(paths)
      : paths.filter(path => p.isOutputFolderPath(path) || p.cache.getSourcePathsForOutput(path).size);
    if (!outputs.length) return;
    await this.refreshOutputs(outputs);
    if (!p.isUnloading) p.scheduleImageIndexProcessedRefresh(reason, outputs);
  }

  async handleVaultCreate(file: obsidian.TAbstractFile) {
    const p = this.plugin;
    if (p.isUnloading || !p.isInitialized) return;
    const image = p.isImageFile(file);
    if (!image && !(file instanceof obsidian.TFolder)) return;
    p.imageScanner.invalidateImageLookupCache();
    p.savingsCalculator.invalidateStats();
    if (image && !p.isOutputFolderPath(file.path)) {
      await p.updateImageIndexForFile(file);
      if (p.isUnloading) return;
      p.scheduleImageIndexRefresh(file.path, "vault-create-stabilized");
    }
    await this.outputChanged(file, "vault-create-output");
    if (p.isUnloading) return;
    p.scheduleStatusBarUpdate("vault-create");
    await p.handleNewFile(file);
  }

  async handleVaultDelete(file: obsidian.TAbstractFile) {
    const p = this.plugin;
    if (p.isUnloading || !p.isInitialized) return;
    p.imageScanner.invalidateImageLookupCache();
    p.savingsCalculator.invalidateStats();
    p.cancelPendingNewFileCompression(file.path);
    p.clearIndexRefreshTimer(`file:${file.path}`);
    if (!p.isOutputFolderPath(file.path)) p.removeImageIndexFile(file.path);
    await this.outputChanged(file, "vault-delete-output");
    if (p.isUnloading) return;
    if (file instanceof obsidian.TFile) await p.cache.compactPath(file.path);
    else await p.cache.compactDeletedPath(file.path);
    if (!p.isUnloading) p.scheduleStatusBarUpdate("vault-delete");
  }

  async handleVaultRename(file: obsidian.TAbstractFile, oldPath: string) {
    const p = this.plugin;
    if (p.isUnloading || !p.isInitialized) return;
    p.imageScanner.invalidateImageLookupCache();
    p.savingsCalculator.invalidateStats();
    p.cancelPendingNewFileCompression(oldPath);
    p.clearIndexRefreshTimer(`file:${oldPath}`);
    const fromOutput = p.isOutputFolderPath(oldPath);
    const toOutput = p.isOutputFolderPath(file.path);
    if (file instanceof obsidian.TFile && p.isImageFile(file) && !fromOutput && !toOutput) {
      if (!await p.cache.renameCacheEntries(oldPath, file.path)) {
        console.warn(getLogTag(p), `Cache rename was not durably committed: ${oldPath} -> ${file.path}`);
      }
      if (p.isUnloading) return;
    }
    if (toOutput) {
      if (!fromOutput) p.removeImageIndexFile(oldPath);
    } else {
      await p.renameImageIndexFile(file, oldPath);
      if (p.isUnloading) return;
      if (p.isImageFile(file)) p.scheduleImageIndexRefresh(file.path, "vault-rename-stabilized");
    }
    await this.outputChanged(file, "vault-rename-output", oldPath);
    if (!p.isUnloading) p.scheduleStatusBarUpdate("vault-rename");
  }

  async handleVaultModify(file: obsidian.TAbstractFile) {
    const p = this.plugin;
    if (p.isUnloading || !p.isInitialized || !p.isImageFile(file)) return;
    p.savingsCalculator.invalidateStats();
    if (!p.isOutputFolderPath(file.path)) {
      await p.updateImageIndexForFile(file);
      if (p.isUnloading) return;
      p.scheduleImageIndexRefresh(file.path, "vault-modify-stabilized");
    }
    await this.outputChanged(file, "vault-modify-output");
    if (p.isUnloading) return;
    p.scheduleStatusBarUpdate("vault-modify");
    if (p.newFileQueue.hasPendingOrTimer(file.path)) {
      p.cancelPendingNewFileCompression(file.path);
      await p.handleNewFile(file);
    }
  }

  registerAll() {
    this.registerConfigChange();
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("file-menu", (menu, file) => this.plugin.handleFileMenu(menu, file))
    );
    this.plugin.registerEvent(
      this.plugin.app.vault.on("create", (file) => this.runGuardedEvent("create", () => this.plugin.handleVaultCreate(file)))
    );
    this.plugin.registerEvent(
      this.plugin.app.vault.on("delete", (file) => this.runGuardedEvent("delete", () => this.plugin.handleVaultDelete(file)))
    );
    this.plugin.registerEvent(
      this.plugin.app.vault.on("rename", (file, oldPath) => this.runGuardedEvent("rename", () => this.plugin.handleVaultRename(file, oldPath)))
    );
    this.plugin.registerEvent(
      this.plugin.app.vault.on("modify", (file) => this.runGuardedEvent("modify", () => this.plugin.handleVaultModify(file)))
    );
    this.registerUserActivityTracking();
    this.plugin.backgroundCompressionService.startInactivityCheck();
  }
}
