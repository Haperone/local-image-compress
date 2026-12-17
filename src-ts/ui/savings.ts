import { Component } from "obsidian";
import { t } from "../i18n";
import type { SavingsCalculator } from "../savings-calculator";
import type { SettingsTab } from "../settings-tab";
import type { SavingsSnapshot, TimerHandle } from "../types";
import { getLogTag } from "../utils";
import { showReview, type ReviewHost, type ReviewRow } from "./review-modal";

export type SavingsDisplay = Pick<SavingsCalculator,
  "calculateSpaceSavings" | "validateSavingsData" | "formatTooltipData" | "formatFileSize" | "getSavingsBreakdown">;

export async function showSavingsBreakdown(host: ReviewHost & { savingsCalculator: SavingsDisplay }) {
  const { app, savingsCalculator } = host;
  const { savings, folders, formats } = await savingsCalculator.getSavingsBreakdown();
  if (host.isUnloading) return;

  const values = (group: SavingsSnapshot) => {
    const estimate = group.estimatedFiles > 0 ? "~" : "";
    const saved = savingsCalculator.formatFileSize(group.savedSize);
    return `${estimate}${saved} (${group.savedPercentage}%) · ${group.processedFiles}/${group.totalFiles}`;
  };
  const rows = (map: Map<string, SavingsSnapshot>): ReviewRow[] => [...map]
    .sort(([a, x], [b, y]) => y.savedSize - x.savedSize || a.localeCompare(b))
    .map(([label, group]) => [label, values(group)]);

  await showReview(host, {
    title: t(app, "stats.groups"),
    description: t(app, "stats.groups.desc"),
    rows: [
      [t(app, "savings.saved"), values(savings)],
      [t(app, "tooltip.savings.estimated"), savings.estimatedFiles],
      ...rows(formats)
    ],
    details: rows(folders)
  });
}

type SavingsTab = Pick<SettingsTab,
  "plugin" | "getActiveWindow" | "getActiveDocument" | "requestWindowAnimationFrame" |
  "cancelOwnedAnimationFrame" | "getSavingsBarWidths" | "createSavingsTooltip">;

// Render-scoped DOM belongs to the settings surface, including popout windows.
// The tab continues to own frame cancellation and stale-render checks.
export class SavingsView {
  private readonly cleanups: Array<() => void> = [];
  private readonly documents = new Set<Document>();

  constructor(private readonly tab: SavingsTab) {}

  getSavingsBarWidths(savings: SavingsSnapshot) {
    const originalSize = Number.isFinite(savings.originalSize) && savings.originalSize > 0 ? savings.originalSize : 0;
    const savedSize = Number.isFinite(savings.savedSize) && savings.savedSize > 0 ? savings.savedSize : 0;
    const savedWidth = originalSize > 0 ? Math.min(100, Math.max(0, (savedSize / originalSize) * 100)) : 0;
    return {
      savedWidth,
      currentWidth: Math.max(0, 100 - savedWidth)
    };
  }
  cleanupSavingsTooltips() {
    for (const cleanup of this.cleanups.splice(0)) {
      try {
        cleanup();
      } catch (error) {
        console.debug(getLogTag(this.tab), "Savings tooltip cleanup failed:", error);
      }
    }
    try {
      const documents = new Set([this.tab.getActiveDocument(), ...this.documents]);
      for (const activeDocument of documents) {
        const wrappers = Array.from(activeDocument?.querySelectorAll?.(".tiny-local-savings-tooltip-wrapper") || []);
        for (const wrapper of wrappers) {
          wrapper.parentElement?.removeChild(wrapper);
        }
        const contents = Array.from(activeDocument?.querySelectorAll?.(".tiny-local-savings-tooltip") || []);
        for (const content of contents) {
          const parent = content.parentElement;
          if (parent?.classList?.contains?.("tiny-local-savings-tooltip-wrapper")) {
            parent.parentElement?.removeChild(parent);
          } else {
            parent?.removeChild(content);
          }
        }
      }
      this.documents.clear();
    } catch (error) {
      console.debug(getLogTag(this.tab), "Savings tooltip DOM cleanup failed:", error);
    }
  }
  renderSavingsSnapshot(containerEl: HTMLElement, savings: SavingsSnapshot) {
    if (!this.tab.plugin.savingsCalculator.validateSavingsData(savings)) {
      return;
    }
    const indicatorContainer = containerEl.createDiv({ cls: "tiny-local-savings-indicator" });
    const textInfo = indicatorContainer.createDiv({ cls: "tiny-local-savings-text" });
    const { originalFormatted, currentFormatted, savedFormatted, estimatedIndicator } = this.tab.plugin.savingsCalculator.formatTooltipData(savings);
    textInfo.createEl("strong", { text: `${t(this.tab.plugin.app, "savings.original")}:` });
    textInfo.createSpan({ text: ` ${originalFormatted}${estimatedIndicator} \u2192 ` });
    textInfo.createEl("strong", { text: `${t(this.tab.plugin.app, "savings.current")}:` });
    textInfo.createSpan({ text: ` ${currentFormatted} \u2192 ` });
    textInfo.createEl("strong", { text: `${t(this.tab.plugin.app, "savings.saved")}:` });
    textInfo.createSpan({ text: ` ${savedFormatted} (${savings.savedPercentage}%)${estimatedIndicator}` });
    const barContainer = indicatorContainer.createDiv({ cls: "tiny-local-savings-bar" });
    barContainer.setAttribute("aria-hidden", "true");
    const { savedWidth, currentWidth } = this.tab.getSavingsBarWidths(savings);
    if (savedWidth > 0) {
      const savedBlock = barContainer.createDiv({ cls: "tiny-local-savings-saved" });
      savedBlock.setCssProps({ "--local-image-compress-savings-width": `${savedWidth}%` });
    }
    const currentBlock = barContainer.createDiv({ cls: "tiny-local-savings-current" });
    currentBlock.setCssProps({ "--local-image-compress-savings-width": `${currentWidth}%` });
    if (savedWidth === 0 && currentWidth === 0) {
      barContainer.createDiv({ cls: "tiny-local-savings-current tiny-local-savings-fallback" });
    }
    this.tab.createSavingsTooltip(indicatorContainer, savings);
  }

  createSavingsTooltip(container: HTMLElement, savings: SavingsSnapshot) {
    try {
      const { originalFormatted, currentFormatted, savedFormatted, estimatedIndicator, estimatedText } = this.tab.plugin.savingsCalculator.formatTooltipData(savings);
      const accessibleSummary = [
        `${t(this.tab.plugin.app, "tooltip.savings.original")} ${originalFormatted}${estimatedIndicator}`,
        `${t(this.tab.plugin.app, "tooltip.savings.current")} ${currentFormatted}`,
        `${t(this.tab.plugin.app, "tooltip.savings.saved")} ${savedFormatted} (${savings.savedPercentage}%)${estimatedIndicator}`,
        `${t(this.tab.plugin.app, "tooltip.savings.filesProcessed")} ${savings.processedFiles} / ${savings.totalFiles}${estimatedText}`
      ].join(". ");

      // Create custom tooltip
      let tooltip: HTMLElement | null = null;
      let isTooltipActive = false;
      let showTimer: TimerHandle | null = null;
      let hideTimer: TimerHandle | null = null;
      let positionFrame: ReturnType<SavingsTab["requestWindowAnimationFrame"]> = null;
      const ownerWindow = container.win || this.tab.getActiveWindow();
      const activeDocument = container.doc || ownerWindow.document || this.tab.getActiveDocument();
      const tooltipRoot = activeDocument?.body;
      if (!tooltipRoot) {
        return;
      }
      this.documents.add(activeDocument);
      const clearTooltipTimeout = ownerWindow.clearTimeout.bind(ownerWindow);
      const setTooltipTimeout = ownerWindow.setTimeout.bind(ownerWindow);
      const clearTooltipTimer = (timer: TimerHandle | null) => {
        if (timer) {
          clearTooltipTimeout(timer as number);
        }
      };
      const clearShowTimer = () => {
        clearTooltipTimer(showTimer);
        showTimer = null;
      };
      const clearHideTimer = () => {
        clearTooltipTimer(hideTimer);
        hideTimer = null;
      };
      const addTooltipItem = (parent: HTMLElement, label: string, value: string) => {
        const item = parent.createDiv({ cls: "tooltip-item" });
        item.createSpan({ text: label, cls: "tooltip-label" });
        item.createSpan({ text: value, cls: "tooltip-value" });
      };
      const showTooltip = () => {
        if (tooltip || !isTooltipActive) return;

        tooltip = tooltipRoot.createDiv();
        tooltip.classList.add("tiny-local-savings-tooltip-wrapper");
        const tooltipContent = tooltip.createDiv({ cls: "tiny-local-savings-tooltip" });
        tooltipContent.classList.add("tiny-local-savings-tooltip-placement-above");
        tooltipContent.id = "tiny-local-savings-tooltip";
        tooltipContent.setAttribute("role", "tooltip");
        container.setAttribute("aria-describedby", tooltipContent.id);
        tooltipContent.createDiv({ text: t(this.tab.plugin.app, "tooltip.savings.header"), cls: "tooltip-header" });
        addTooltipItem(tooltipContent, t(this.tab.plugin.app, "tooltip.savings.original"), `${originalFormatted}${estimatedIndicator}`);
        addTooltipItem(tooltipContent, t(this.tab.plugin.app, "tooltip.savings.current"), currentFormatted);
        addTooltipItem(tooltipContent, t(this.tab.plugin.app, "tooltip.savings.saved"), `${savedFormatted} (${savings.savedPercentage}%)${estimatedIndicator}`);
        addTooltipItem(tooltipContent, t(this.tab.plugin.app, "tooltip.savings.filesProcessed"), `${savings.processedFiles} / ${savings.totalFiles}${estimatedText}`);
        tooltipRoot.appendChild(tooltip);

        // Position tooltip after a frame to ensure proper sizes
        positionFrame = this.tab.requestWindowAnimationFrame(() => {
          positionFrame = null;
          if (!tooltip || !tooltipRoot.contains(tooltip)) return;

          const rect = container.getBoundingClientRect();
          const tooltipRect = tooltip.getBoundingClientRect();

          let left = rect.left + (rect.width / 2) - (tooltipRect.width / 2);
          let top = rect.top - tooltipRect.height - 10;
          let placement: "above" | "below" = "above";

          // Ensure on-screen positioning
          const margin = 10;
          const maxLeft = ownerWindow.innerWidth - tooltipRect.width - margin;
          const maxTop = ownerWindow.innerHeight - tooltipRect.height - margin;

          left = Math.max(margin, Math.min(left, maxLeft));

          if (top < margin) {
            top = rect.bottom + margin;
            placement = "below";
          }
          top = Math.max(margin, Math.min(top, maxTop));
          const arrowPadding = 12;
          const targetCenterX = rect.left + (rect.width / 2);
          const maxArrowX = Math.max(arrowPadding, tooltipRect.width - arrowPadding);
          const arrowX = Math.max(arrowPadding, Math.min(targetCenterX - left, maxArrowX));
          tooltipContent.classList.remove("tiny-local-savings-tooltip-placement-above", "tiny-local-savings-tooltip-placement-below");
          tooltipContent.classList.add(`tiny-local-savings-tooltip-placement-${placement}`);

          // dynamic position via CSS custom properties (static styles live in CSS)
          tooltip.setCssProps({
            "--local-image-compress-savings-tooltip-left": `${left}px`,
            "--local-image-compress-savings-tooltip-top": `${top}px`,
            "--local-image-compress-savings-tooltip-arrow-x": `${arrowX}px`
          });
        }, ownerWindow);
      };

      const hideTooltip = () => {
        this.tab.cancelOwnedAnimationFrame(positionFrame);
        positionFrame = null;
        if (tooltip && tooltipRoot.contains(tooltip)) {
          tooltipRoot.removeChild(tooltip);
        }
        tooltip = null;
        container.removeAttribute("aria-describedby");
      };

      const activateTooltip = (delay: number) => {
        isTooltipActive = true;
        clearShowTimer();
        clearHideTimer();
        showTimer = setTooltipTimeout(showTooltip, delay);
      };

      const deactivateTooltip = () => {
        isTooltipActive = false;
        clearShowTimer();
        clearHideTimer();
        hideTimer = setTooltipTimeout(hideTooltip, 100);
      };

      container.addClass("tiny-local-savings-tooltip-target");
      container.setAttribute("role", "group");
      container.setAttribute("tabindex", "0");
      container.setAttribute("aria-label", accessibleSummary);
      const onMouseEnter = () => activateTooltip(200);
      const onMouseLeave = () => deactivateTooltip();
      const onFocus = () => activateTooltip(0);
      const onBlur = () => deactivateTooltip();
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          event.preventDefault();
          isTooltipActive = false;
          clearShowTimer();
          clearHideTimer();
          hideTooltip();
        }
      };
      const listeners = new Component();
      listeners.load();
      listeners.registerDomEvent(container, "mouseenter", onMouseEnter);
      listeners.registerDomEvent(container, "mouseleave", onMouseLeave);
      listeners.registerDomEvent(container, "focus", onFocus);
      listeners.registerDomEvent(container, "blur", onBlur);
      listeners.registerDomEvent(container, "keydown", onKeyDown);
      this.cleanups.push(() => {
        listeners.unload();
        clearShowTimer();
        clearHideTimer();
        isTooltipActive = false;
        hideTooltip();
      });
    } catch (error) {
      console.error(getLogTag(this.tab), "Tooltip creation error:", error);
    }
  }
}
