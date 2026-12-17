import { Component, Modal } from "obsidian";
import { t } from "../i18n";
import type { ProgressModalHost } from "../progress-modal";

export interface ReviewHost extends ProgressModalHost {
  readonly isUnloading: boolean;
  trackManagedModal<T extends { close: () => void }>(modal: T): T;
  scheduleElementFocus(target: HTMLElement): void;
}

export type ReviewRow = [label: string, value: string | number];

interface ReviewContent {
  title: string;
  action?: "move" | "compress" | "restore";
  description?: string;
  rows: ReviewRow[];
  details?: ReviewRow[];
  confirm?: string;
  warning?: boolean;
}

// One decision per modal. Escape, the close control and unload all mean cancel.
class ReviewModal extends Modal {
  private readonly trigger: HTMLElement | null;
  private readonly listeners = new Component();
  private confirmed = false;
  private closed = false;

  constructor(private readonly host: ReviewHost, private readonly review: ReviewContent, private readonly settle: (confirmed: boolean) => void) {
    super(host.app);
    this.trigger = host.captureModalFocusTarget();
  }

  private button(parent: HTMLElement, label: string, cls: string, action: () => void) {
    const button = parent.createEl("button", { text: label, cls });
    button.type = "button";
    this.listeners.registerDomEvent(button, "click", action);
    return button;
  }

  private renderRows(container: HTMLElement, rows: ReviewRow[]) {
    for (const [label, value] of rows) {
      const row = container.createDiv({ cls: "tiny-local-review-row" });
      row.createSpan({ text: label });
      row.createSpan({ text: String(value), cls: "tiny-local-review-value" });
    }
  }

  private renderDetails(rows: ReviewRow[]) {
    const pageSize = 20;
    const list = this.contentEl.createDiv({ cls: "tiny-local-review-list" });
    list.tabIndex = 0;
    list.setAttribute("role", "region");
    list.setAttribute("aria-label", this.review.title);
    if (rows.length <= pageSize) {
      this.renderRows(list, rows);
      return;
    }
    const nav = this.contentEl.createDiv({ cls: "tiny-local-review-actions" });
    let start = 0;
    const previous = this.button(nav, t(this.app, "review.previous"), "tiny-local-review-previous", () => render(start - pageSize));
    const page = nav.createSpan();
    page.setAttribute("role", "status");
    const next = this.button(nav, t(this.app, "review.next"), "tiny-local-review-next", () => render(start + pageSize));
    const render = (offset: number) => {
      start = offset;
      list.empty();
      this.renderRows(list, rows.slice(start, start + pageSize));
      list.scrollTop = 0;
      const active = list.ownerDocument?.activeElement;
      previous.disabled = start === 0;
      next.disabled = start + pageSize >= rows.length;
      const end = Math.min(start + pageSize, rows.length);
      const range = start + 1 === end ? String(end) : `${start + 1}–${end}`;
      page.setText(`${range} / ${rows.length}`);
      if (previous.disabled && active === previous) next.focus();
      if (next.disabled && active === next) previous.focus();
    };
    render(0);
  }

  override onOpen() {
    this.listeners.load();
    this.titleEl.setText(this.review.title);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("tiny-local-review");
    if (this.review.action) contentEl.setAttribute("data-lic-action", this.review.action);
    if (this.review.description) contentEl.createEl("p", { text: this.review.description });
    this.renderRows(contentEl, this.review.rows);
    if (this.review.details?.length) this.renderDetails(this.review.details);
    const actions = contentEl.createDiv({ cls: "tiny-local-review-actions" });
    const cancel = this.button(actions, t(this.app, this.review.confirm ? "common.cancel" : "common.close"), "tiny-local-review-close", () => this.close());
    if (this.review.confirm) {
      const cls = this.review.warning ? "mod-warning" : "mod-cta";
      this.button(actions, this.review.confirm, `tiny-local-review-confirm ${cls}`, () => {
        this.confirmed = true;
        this.close();
      });
    }
    cancel.focus();
    // Obsidian may focus the first page control after onOpen returns.
    this.host.scheduleElementFocus(cancel);
  }

  override onClose() {
    if (this.closed) return;
    this.closed = true;
    this.listeners.unload();
    this.host.untrackManagedModal(this);
    this.settle(this.confirmed && !this.host.isUnloading);
    this.host.restoreModalFocus(this.trigger);
  }
}

export function showReview(host: ReviewHost, review: ReviewContent) {
  if (host.isUnloading) return Promise.resolve(false);
  return new Promise<boolean>((resolve, reject) => {
    const modal = host.trackManagedModal(new ReviewModal(host, review, resolve));
    try {
      modal.open();
    } catch (error) {
      reject(error instanceof Error ? error : new Error("Review dialog failed", { cause: error }));
      modal.close();
    }
  });
}
