import * as obsidian from "obsidian";
import { t } from "./i18n";
import type { AnimationHandle, TimerHandle } from "./types";
import { getActiveWindowForApp } from "./utils";

type TextElement = HTMLElement & { setText(text: string): void };
type PendingProgressUpdate = {
  current: number;
  total: number;
  status: string;
  percentage: number;
};

export interface ProgressModalHost {
  readonly app: obsidian.App;
  captureModalFocusTarget(): HTMLElement | null;
  untrackManagedModal(modal: { close: () => void }): void;
  restoreModalFocus(target: HTMLElement | null | undefined): void;
}

export class ProgressModal extends obsidian.Modal {
  private readonly plugin: ProgressModalHost;
  private readonly progressLabel: string;
  statusElement: TextElement | null;
  progressContainer: HTMLElement | null;
  progressElement: HTMLElement | null;
  cancelButton: HTMLButtonElement | null;
  private pauseButton: HTMLButtonElement | null = null;
  private resumeSignal: Promise<void> | null = null;
  private releasePause: (() => void) | null = null;
  private finished = false;
  private reportAction: (() => Promise<void>) | null = null;
  private abortController: AbortController | null;
  private canPause = false;
  private cancelRequested: boolean;
  private isClosed: boolean;
  private closeTimer: TimerHandle | null;
  private animationHandle: AnimationHandle | null;
  private focusTimer: TimerHandle | null;
  private pendingProgressUpdate: PendingProgressUpdate | null;
  private readonly listeners = new obsidian.Component();
  private readonly returnFocusTo: HTMLElement | null;

  constructor(plugin: ProgressModalHost, title: string) {
    super(plugin.app);
    this.plugin = plugin;
    this.progressLabel = title;
    this.statusElement = null;
    this.progressContainer = null;
    this.progressElement = null;
    this.cancelButton = null;
    this.abortController = null;
    this.cancelRequested = false;
    this.isClosed = true;
    this.closeTimer = null;
    this.animationHandle = null;
    this.focusTimer = null;
    this.pendingProgressUpdate = null;
    this.returnFocusTo = plugin.captureModalFocusTarget();
    this.titleEl.setText(title);
  }
  getActiveWindow() {
    return getActiveWindowForApp(this.app) || window;
  }
  setModalTimeout(callback: () => void, delay: number) {
    return (this.contentEl?.win || this.getActiveWindow()).setTimeout(callback, delay);
  }
  clearModalTimeout(timer: TimerHandle | null | undefined) {
    if (timer === null || timer === undefined) {
      return;
    }
    (this.contentEl?.win || this.getActiveWindow()).clearTimeout(timer as number);
  }
  requestModalAnimationFrame(callback: () => void) {
    const ownerWindow = this.contentEl?.win || this.getActiveWindow();
    if (ownerWindow.requestAnimationFrame) {
      return ownerWindow.requestAnimationFrame(callback);
    }
    return this.setModalTimeout(callback, 0);
  }
  cancelModalAnimationFrame(handle: AnimationHandle | null | undefined) {
    if (handle === null || handle === undefined) {
      return;
    }
    const ownerWindow = this.contentEl?.win || this.getActiveWindow();
    if (ownerWindow.cancelAnimationFrame) {
      return ownerWindow.cancelAnimationFrame(handle as number);
    }
    return this.clearModalTimeout(handle);
  }
  override onOpen() {
    this.listeners.load();
    const { contentEl } = this;
    this.cancelRequested = false;
    this.isClosed = false;
    this.finished = false;
    contentEl.empty();
    contentEl.createDiv({ text: t(this.app, "progress.processing"), cls: "tiny-local-progress-title" });
    this.statusElement = contentEl.createDiv({
      text: t(this.app, "progress.start"),
      cls: "tiny-local-progress-status"
    });
    this.statusElement.setAttribute("role", "status");
    this.statusElement.setAttribute("aria-live", "polite");
    this.statusElement.setAttribute("aria-atomic", "true");
    const progressContainer = contentEl.createDiv({ cls: "tiny-local-progress-container" });
    progressContainer.setAttribute("role", "progressbar");
    progressContainer.setAttribute("aria-label", this.progressLabel);
    progressContainer.setAttribute("aria-valuemin", "0");
    progressContainer.setAttribute("aria-valuemax", "100");
    progressContainer.setAttribute("aria-valuenow", "0");
    progressContainer.setAttribute("aria-valuetext", t(this.app, "progress.start"));
    this.progressContainer = progressContainer;
    const progressBar = progressContainer.createDiv({ cls: "tiny-local-progress-bar" });
    this.progressElement = progressBar.createDiv({ cls: "tiny-local-progress-fill" });
    const actionsEl = contentEl.createDiv({ cls: "tiny-local-progress-actions" });
    const pauseButton = this.canPause && this.abortController ? actionsEl.createEl("button", {
      text: t(this.app, "progress.pause"),
      cls: "tiny-local-progress-pause"
    }) : null;
    const onPauseClick = () => this.togglePause();
    if (pauseButton) {
      pauseButton.type = "button";
      this.listeners.registerDomEvent(pauseButton, "click", onPauseClick);
      this.pauseButton = pauseButton;
    }
    const cancelButton = actionsEl.createEl("button", {
      text: t(this.app, "common.cancel"),
      cls: "mod-warning tiny-local-progress-cancel"
    });
    cancelButton.type = "button";
    cancelButton.setAttribute("aria-label", t(this.app, "common.cancel"));
    const onCancelClick = () => {
      const report = this.reportAction;
      if (!report) return this.requestCancel();
      this.close();
      report().catch((error: unknown) => {
        console.warn("[Local Image Compress] Failed to show batch report:", error);
      });
    };
    this.listeners.registerDomEvent(cancelButton, "click", onCancelClick);
    this.cancelButton = cancelButton;
    this.focusTimer = this.setModalTimeout(() => {
      this.focusTimer = null;
      if (!this.isClosed && !this.finished && !this.cancelRequested) {
        (pauseButton || cancelButton).focus();
      }
    }, 0);
    // Use adaptive CSS classes instead of inline styles
    contentEl.addClass("tiny-local-progress-modal");
  }
  setAbortController(controller: AbortController | null, canPause = false) {
    this.abortController = controller;
    this.canPause = canPause;
  }
  isPaused() {
    return this.resumeSignal !== null;
  }
  waitForResume() {
    return this.resumeSignal || Promise.resolve();
  }
  private releaseWaiters() {
    this.releasePause?.();
    this.releasePause = null;
    this.resumeSignal = null;
  }
  private togglePause() {
    if (this.isClosed || this.finished || this.cancelRequested || !this.pauseButton) {
      return;
    }
    if (this.isPaused()) {
      this.releaseWaiters();
      this.pauseButton.setText(t(this.app, "progress.pause"));
      this.setStatus(t(this.app, "progress.processing"));
    } else {
      this.resumeSignal = new Promise<void>((resolve) => { this.releasePause = resolve; });
      this.pauseButton.setText(t(this.app, "progress.resume"));
      this.setStatus(t(this.app, "progress.paused"));
    }
  }
  private finish() {
    this.finished = true;
    this.pendingProgressUpdate = null;
    this.releaseWaiters();
    if (this.pauseButton) this.pauseButton.disabled = true;
    if (this.cancelButton) this.cancelButton.disabled = true;
  }
  requestCancel() {
    if (this.isClosed || this.cancelRequested || this.finished) {
      return;
    }
    this.cancelRequested = true;
    this.abortController?.abort();
    this.releaseWaiters();
    this.pendingProgressUpdate = null;
    if (this.pauseButton) this.pauseButton.disabled = true;
    if (this.cancelButton) {
      this.cancelButton.disabled = true;
      this.cancelButton.textContent = t(this.app, "progress.cancelling");
    }
    this.setStatus(t(this.app, "progress.cancelling"));
    this.scheduleClose(1000);
  }
  updateProgress(current: number, total: number, status: string) {
    if (this.isClosed || !this.statusElement || !this.progressElement) {
      return;
    }
    if (this.finished || this.cancelRequested) {
      return;
    }
    const percentage = total > 0 ? Math.min(100, Math.max(0, current / total * 100)) : 0;
    this.pendingProgressUpdate = { current, total, status, percentage };
    if (this.animationHandle) {
      return;
    }
    this.animationHandle = this.requestModalAnimationFrame(() => {
      this.animationHandle = null;
      const pendingUpdate = this.pendingProgressUpdate;
      this.pendingProgressUpdate = null;
      if (this.isClosed || !this.statusElement || !this.progressElement || !pendingUpdate) {
        return;
      }
      const label = this.isPaused() ? t(this.app, "progress.paused") : pendingUpdate.status;
      const message = `${label} (${pendingUpdate.current}/${pendingUpdate.total})`;
      this.statusElement.setText(message);
      this.progressContainer?.setAttribute("aria-valuemax", String(Math.max(0, pendingUpdate.total)));
      this.progressContainer?.setAttribute("aria-valuenow", String(Math.max(0, Math.min(pendingUpdate.current, pendingUpdate.total))));
      this.progressContainer?.setAttribute("aria-valuetext", message);
      this.progressElement.setCssProps({
        "--local-image-compress-progress-width": `${pendingUpdate.percentage}%`
      });
    });
  }
  setStatus(status: string) {
    if (this.isClosed || this.finished || !this.statusElement) {
      return;
    }
    if (this.cancelRequested) status = t(this.app, "progress.cancelling");
    if (this.isPaused()) status = t(this.app, "progress.paused");
    this.statusElement.setText(status);
    this.progressContainer?.setAttribute("aria-valuetext", status);
  }
  setCompleted(message: string) {
    this.finish();
    if (this.isClosed || !this.statusElement || !this.progressElement) {
      return;
    }
    this.statusElement.setText(message);
    const maximum = this.progressContainer?.getAttribute("aria-valuemax") || "100";
    this.progressContainer?.setAttribute("aria-valuenow", maximum);
    this.progressContainer?.setAttribute("aria-valuetext", message);
    this.progressElement.setCssProps({
      "--local-image-compress-progress-width": "100%"
    });
    this.progressElement.classList.add("tiny-local-progress-completed");
    this.scheduleClose(2e3);
  }
  setCancelled(message: string) {
    this.finish();
    if (this.isClosed || !this.statusElement || !this.progressElement) {
      return;
    }
    this.statusElement.setText(message);
    this.progressContainer?.setAttribute("aria-valuetext", message);
    this.progressElement.classList.add("tiny-local-progress-cancelled");
    this.scheduleClose(1000);
  }
  setError(message: string) {
    this.finish();
    if (this.isClosed || !this.statusElement || !this.progressElement) {
      return;
    }
    this.statusElement.setText(message);
    this.progressContainer?.setAttribute("aria-valuetext", message);
    this.progressElement.classList.add("tiny-local-progress-error");
    this.scheduleClose(3e3);
  }
  offerReport(show: () => Promise<void>) {
    if (this.isClosed || !this.finished || !this.cancelButton) return;
    this.reportAction = show;
    this.cancelButton.disabled = false;
    this.cancelButton.classList.remove("mod-warning");
    this.cancelButton.setText(t(this.app, "batch.report"));
    this.cancelButton.setAttribute("aria-label", t(this.app, "batch.report"));
    const doc = this.cancelButton.ownerDocument;
    if (doc && (!doc.activeElement || doc.activeElement === doc.body || this.contentEl.contains(doc.activeElement))) {
      this.cancelButton.focus();
    }
    this.scheduleClose(8000);
  }
  private scheduleClose(delay: number) {
    if (this.isClosed) {
      return;
    }
    if (this.closeTimer) {
      this.clearModalTimeout(this.closeTimer);
    }
    this.closeTimer = this.setModalTimeout(() => {
      this.closeTimer = null;
      if (!this.isClosed) {
        this.close();
      }
    }, delay);
  }
  override onClose() {
    this.isClosed = true;
    this.reportAction = null;
    if (!this.finished) {
      this.abortController?.abort();
    }
    this.releaseWaiters();
    this.pauseButton = null;
    if (this.closeTimer) {
      this.clearModalTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    if (this.animationHandle) {
      this.cancelModalAnimationFrame(this.animationHandle);
      this.animationHandle = null;
    }
    if (this.focusTimer) {
      this.clearModalTimeout(this.focusTimer);
      this.focusTimer = null;
    }
    this.pendingProgressUpdate = null;
    this.listeners.unload();
    // Remove classes on close
    if (this.progressElement) {
      this.progressElement.classList.remove("tiny-local-progress-completed", "tiny-local-progress-cancelled", "tiny-local-progress-error");
    }
    this.cancelButton = null;
    this.abortController = null;
    this.statusElement = null;
    this.progressContainer = null;
    this.progressElement = null;
    this.plugin.untrackManagedModal(this);
    this.plugin.restoreModalFocus(this.returnFocusTo);
  }
}
