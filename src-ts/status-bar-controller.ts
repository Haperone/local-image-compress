import { Component } from "obsidian";
import { t } from "./i18n";
import { getLogTag, getPluginName } from "./utils";
import type LocalImageCompressPlugin from "./plugin";
import type { TimerHandle } from "./types";

type StatusMenuAction = {
  action: () => unknown;
  text: string;
};

type StatusFocusTarget = { focus?: () => void; ownerDocument?: Document; isConnected?: boolean };

type StatusMenuOpenEvent = {
  keyboard?: boolean;
  preventDefault?: () => void;
  returnFocusTo?: StatusFocusTarget | null;
  target?: EventTarget | null;
};

const STATUS_MENU_VIEWPORT_MARGIN = 10;
const STATUS_MENU_FALLBACK_WIDTH = 360;
const STATUS_MENU_FALLBACK_HEIGHT = 160;

export class StatusBarController {
  private readonly plugin: LocalImageCompressPlugin;
  private openStatusMenu: {
    element: HTMLElement;
    listeners: Component;
    focusTarget: StatusFocusTarget | null;
  } | null = null;
  private menuGeneration = 0;
  private statusGeneration = 0;

  constructor(plugin: LocalImageCompressPlugin) {
    this.plugin = plugin;
  }

  closeMenu(restoreFocus = false): void {
    this.menuGeneration += 1;
    const current = this.openStatusMenu;
    this.openStatusMenu = null;
    this.setStatusMenuExpanded(false);
    if (!current) return;
    try {
      current.listeners.unload();
    } finally {
      current.element.parentElement?.removeChild(current.element);
      if (restoreFocus) this.restoreStatusMenuFocus(current.focusTarget);
    }
  }

  async update(): Promise<void> {
    if (this.plugin.isUnloading || !this.plugin.statusBarItem) {
      return;
    }
    const generation = ++this.statusGeneration;
    const item = this.plugin.statusBarItem;
    const { uncompressedImages: uncompressedCount, totalImages: totalCount } = await this.plugin.getImageCompressionCounts();
    if (generation !== this.statusGeneration || this.plugin.isUnloading || this.plugin.statusBarItem !== item) return;
    if (totalCount > 0) {
      const backlogThreshold = this.plugin.settings.autoBackgroundThreshold || this.plugin.backgroundCompressionService.AUTO_BACKGROUND_THRESHOLD || 50;
      const hasBacklog = uncompressedCount >= backlogThreshold;
      const statusText = this.plugin.backgroundCompressionService.isBackgroundCompressionRunning
        ? `\u27F3 ${uncompressedCount} / ${totalCount}`
        : hasBacklog
          ? `\u25CF ${uncompressedCount} / ${totalCount}`
          : `${uncompressedCount} / ${totalCount}`;
      const accessibleStatusText = `${getPluginName(this.plugin)}: ${statusText}`;
      this.plugin.statusBarItem.setText(statusText);
      this.plugin.statusBarItem.setAttribute?.("aria-label", accessibleStatusText);
      this.plugin.statusBarItem.removeAttribute?.("title");
      this.plugin.statusBarItem.show();
      this.plugin.statusBarItem.removeClass("tiny-local-compressing");
      this.plugin.statusBarItem.removeClass("tiny-local-status-attention");
      if (this.plugin.backgroundCompressionService.isBackgroundCompressionRunning) {
        this.plugin.statusBarItem.addClass("tiny-local-compressing");
      } else if (hasBacklog) {
        this.plugin.statusBarItem.addClass("tiny-local-status-attention");
      } else {
        this.plugin.statusBarItem.removeClass("tiny-local-compressing");
      }
    } else {
      this.plugin.statusBarItem.hide();
    }
  }

  async showMenu(event: StatusMenuOpenEvent): Promise<void> {
    if (this.plugin.isUnloading) return;
    const activeDocument = this.plugin.getActiveDocument();
    const activeWindow = this.plugin.getActiveWindow();
    // Close a previously opened menu before rendering the new one.
    this.closeMenu();

    const generation = this.menuGeneration;
    let counts;
    try {
      counts = await Promise.all([
        this.plugin.getImageCompressionCounts(),
        this.plugin.moveService.getCompressedFilesCount()
      ]);
    } catch (error) {
      // The caller closes the menu on error. An older request no longer owns it.
      if (generation !== this.menuGeneration || this.plugin.isUnloading) return;
      throw error;
    }
    if (generation !== this.menuGeneration || this.plugin.isUnloading || activeWindow.closed) return;
    const [{ uncompressedImages: uncompressedCount, totalImages: totalCount }, movableCompressedCount] = counts;
    this.createMenu(event, uncompressedCount, totalCount, movableCompressedCount, activeDocument, activeWindow);
  }

  private bindMenuEvents(menu: HTMLElement, listeners: Component, activeDocument: Document, activeWindow: Window) {
    const current = () => !this.plugin.isUnloading && this.openStatusMenu?.element === menu;
    listeners.registerDomEvent(activeDocument, "keydown", (e) => {
      if (!current()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.closeMenu(true);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        this.focusAdjacentMenuItem(menu, e, e.key === "ArrowDown" ? 1 : -1, activeDocument);
      } else if (e.key === "Home" || e.key === "End") {
        this.focusBoundaryMenuItem(menu, e, e.key === "Home" ? 0 : -1);
      }
    });
    listeners.registerDomEvent(activeWindow, "blur", () => {
      if (current()) this.closeMenu();
    });

    // The opening click should not immediately dismiss its own menu.
    let timer: TimerHandle | null = null;
    timer = this.plugin.setWindowTimeout(() => {
      timer = null;
      if (!current()) return;
      try {
        listeners.registerDomEvent(activeDocument, "click", (e) => {
          if (current() && !menu.contains(e.target as Node | null)) this.closeMenu();
        });
      } catch (error) {
        this.closeMenu();
        this.ignoreNonCriticalError(error);
      }
    }, 0, activeWindow);
    listeners.register(() => {
      if (timer === null) return;
      try {
        this.plugin.clearWindowTimeout(timer, activeWindow);
      } catch (error) {
        // A closed popout must not interrupt the remaining listener cleanups.
        this.ignoreNonCriticalError(error);
      }
    });
  }

  private ignoreNonCriticalError(_error: unknown): void {
    void _error;
  }

  private setStatusMenuExpanded(expanded: boolean): void {
    this.plugin.statusBarItem?.setAttribute?.("aria-expanded", expanded ? "true" : "false");
  }

  private restoreStatusMenuFocus(focusTarget: StatusFocusTarget | null): void {
    if (!focusTarget?.focus || focusTarget.isConnected === false || this.plugin.isUnloading) return;
    const generation = this.menuGeneration;
    const doc = focusTarget.ownerDocument || this.plugin.getActiveDocument();
    try {
      focusTarget.focus();
      this.plugin.requestWindowAnimationFrame(() => {
        if (this.plugin.isUnloading || generation !== this.menuGeneration || focusTarget.isConnected === false) return;
        // A newly focused control, such as a confirmation button, takes precedence.
        if (!doc.activeElement || doc.activeElement === doc.body) focusTarget.focus?.();
      });
    } catch (error) {
      this.ignoreNonCriticalError(error);
    }
  }

  private getMenuItems(menu: HTMLElement): HTMLElement[] {
    return Array.from(menu.querySelectorAll(".tiny-local-status-menu-item"));
  }

  private focusFirstMenuItem(menu: HTMLElement): void {
    const firstItem = this.getMenuItems(menu)[0];
    try {
      firstItem?.focus?.();
    } catch (error) {
      this.ignoreNonCriticalError(error);
    }
  }

  private focusAdjacentMenuItem(menu: HTMLElement, event: KeyboardEvent, direction: 1 | -1, activeDocument: Document): void {
    const menuItems = this.getMenuItems(menu);
    if (menuItems.length === 0) {
      return;
    }
    event.preventDefault?.();
    const activeElement = activeDocument.activeElement as HTMLElement | null;
    const currentTarget = event.target as HTMLElement | null || activeElement;
    const currentIndex = Math.max(
      currentTarget ? menuItems.indexOf(currentTarget) : -1,
      activeElement ? menuItems.indexOf(activeElement) : -1
    );
    const nextIndex = currentIndex >= 0
      ? (currentIndex + direction + menuItems.length) % menuItems.length
      : direction > 0
        ? 0
        : menuItems.length - 1;
    try {
      menuItems[nextIndex]?.focus?.();
    } catch (error) {
      this.ignoreNonCriticalError(error);
    }
  }

  private focusBoundaryMenuItem(menu: HTMLElement, event: KeyboardEvent, index: 0 | -1): void {
    const menuItems = this.getMenuItems(menu);
    if (menuItems.length === 0) {
      return;
    }
    event.preventDefault?.();
    try {
      menuItems[index === 0 ? 0 : menuItems.length - 1]?.focus?.();
    } catch (error) {
      this.ignoreNonCriticalError(error);
    }
  }

  private runMenuAction(menu: HTMLElement, action: StatusMenuAction["action"]): void {
    if (this.plugin.isUnloading || this.openStatusMenu?.element !== menu) return;
    this.closeMenu(true);
    Promise.resolve(action()).catch((error) => {
      console.error(getLogTag(this.plugin), "Status menu action failed:", error);
    });
  }

  private getFiniteNumber(value: unknown, fallback: number): number {
    const numeric = typeof value === "number" ? value : Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
  }

  private getMenuTargetRect(event: StatusMenuOpenEvent): { bottom?: number; height: number; left: number; top: number; width: number } | null {
    const target = event?.target as { getBoundingClientRect?: () => { bottom?: number; height: number; left: number; top: number; width: number } } | null | undefined;
    const rect = target?.getBoundingClientRect?.();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      return null;
    }
    return rect;
  }

  private positionMenu(menu: HTMLElement, event: StatusMenuOpenEvent, activeWindow = this.plugin.getActiveWindow()): void {
    const rect = this.getMenuTargetRect(event);
    if (!rect) {
      return;
    }
    const measuredRect = menu.getBoundingClientRect?.();
    const measuredWidth = this.getFiniteNumber(measuredRect?.width, 0);
    const measuredHeight = this.getFiniteNumber(measuredRect?.height, 0);
    const menuWidth = measuredWidth > 0 ? measuredWidth : STATUS_MENU_FALLBACK_WIDTH;
    const menuHeight = measuredHeight > 0 ? measuredHeight : STATUS_MENU_FALLBACK_HEIGHT;
    const viewportWidth = Math.max(menuWidth + STATUS_MENU_VIEWPORT_MARGIN * 2, this.getFiniteNumber(activeWindow.innerWidth, menuWidth + STATUS_MENU_VIEWPORT_MARGIN * 2));
    const viewportHeight = Math.max(menuHeight + STATUS_MENU_VIEWPORT_MARGIN * 2, this.getFiniteNumber(activeWindow.innerHeight, menuHeight + STATUS_MENU_VIEWPORT_MARGIN * 2));
    const maxLeft = Math.max(STATUS_MENU_VIEWPORT_MARGIN, viewportWidth - menuWidth - STATUS_MENU_VIEWPORT_MARGIN);
    const left = Math.max(STATUS_MENU_VIEWPORT_MARGIN, Math.min(rect.left, maxLeft));
    const rectBottom = typeof rect.bottom === "number" ? rect.bottom : rect.top + rect.height;
    const topAbove = rect.top - menuHeight - STATUS_MENU_VIEWPORT_MARGIN;
    const topBelow = rectBottom + STATUS_MENU_VIEWPORT_MARGIN;
    const topFitsAbove = topAbove >= STATUS_MENU_VIEWPORT_MARGIN;
    const topFitsBelow = topBelow + menuHeight <= viewportHeight - STATUS_MENU_VIEWPORT_MARGIN;
    const preferredTop = topFitsAbove || !topFitsBelow ? topAbove : topBelow;
    const maxTop = Math.max(STATUS_MENU_VIEWPORT_MARGIN, viewportHeight - menuHeight - STATUS_MENU_VIEWPORT_MARGIN);
    const top = Math.max(STATUS_MENU_VIEWPORT_MARGIN, Math.min(preferredTop, maxTop));
    menu.setCssProps({
      "--local-image-compress-status-menu-left": `${Math.round(left)}px`,
      "--local-image-compress-status-menu-top": `${Math.round(top)}px`,
      "--local-image-compress-status-menu-transform": "none"
    });
  }

  createMenu(
    event: StatusMenuOpenEvent, uncompressedCount: number, totalCount: number,
    movableCompressedCount = 0, activeDocument = this.plugin.getActiveDocument(), activeWindow = this.plugin.getActiveWindow()
  ) {
    if (this.plugin.isUnloading || activeWindow.closed) return null;
    if (this.openStatusMenu) this.closeMenu();
    if (!this.getMenuTargetRect(event)) {
      console.warn(getLogTag(this.plugin), "Status menu skipped because the status bar item is not visible");
      return null;
    }
    const focusTarget = event.returnFocusTo ?? (event.keyboard ? event.target as StatusFocusTarget ?? null : null);
    const listeners = new Component();
    const menu = activeDocument.body.createDiv();
    // Own the DOM before rendering. A popout can disappear during setup.
    this.openStatusMenu = { element: menu, listeners, focusTarget };
    try {
      listeners.load();
      this.renderMenu(menu, listeners, uncompressedCount, totalCount, movableCompressedCount);
      this.positionMenu(menu, event, activeWindow);
      this.bindMenuEvents(menu, listeners, activeDocument, activeWindow);
      this.setStatusMenuExpanded(true);
      if (event.keyboard) this.focusFirstMenuItem(menu);
      return menu;
    } catch (error) {
      if (this.openStatusMenu?.element === menu) this.closeMenu();
      throw error;
    }
  }

  private renderMenu(menu: HTMLElement, listeners: Component, uncompressedCount: number, totalCount: number, movableCompressedCount: number) {
    menu.className = "tiny-local-status-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", getPluginName(this.plugin));
    menu.createDiv({
      text: `${t(this.plugin.app, "stats.uncompressed.name")}: ${uncompressedCount} / ${totalCount}`,
      cls: "tiny-local-status-menu-header"
    });
    const menuItems: StatusMenuAction[] = [
      { text: t(this.plugin.app, "command.compressInNote"), action: () => this.plugin.compressImagesInNote() },
      { text: t(this.plugin.app, "command.compressAll"), action: () => this.plugin.compressAllImages() }
    ];
    if (movableCompressedCount > 0) {
      menuItems.push({
        text: `${t(this.plugin.app, "command.moveCompressed")} (${movableCompressedCount})`,
        action: () => this.plugin.moveService.moveCompressedToFiles()
      });
    }
    menuItems.forEach((item) => {
      const menuItem = menu.createEl("button", {
        text: item.text,
        cls: "tiny-local-status-menu-item"
      });
      menuItem.type = "button";
      menuItem.setAttribute("role", "menuitem");
      listeners.registerDomEvent(menuItem, "click", () => {
        this.runMenuAction(menu, item.action);
      });
      listeners.registerDomEvent(menuItem, "keydown", (event2: KeyboardEvent) => {
        if (event2.key !== "Enter" && event2.key !== " ") {
          return;
        }
        event2.preventDefault();
        this.runMenuAction(menu, item.action);
      });
    });
  }
}
