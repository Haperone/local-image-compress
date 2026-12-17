import type { TFile } from "obsidian";
import { t } from "../i18n";
import type { LocalImageCompressSettings } from "../settings";
import type { CompressionBatchResult } from "../types";
import { showReview, type ReviewHost, type ReviewRow } from "../ui/review-modal";
import { getVaultFileByPath } from "../utils";

export interface BatchReviewHost extends ReviewHost {
  readonly settings: LocalImageCompressSettings;
  readonly savingsCalculator: {
    formatFileSize(bytes: number): string;
    getCompressionRatio(extension: string, size: number): number;
  };
  readonly compressor: { isTooLargeInput(bytes: number): boolean };
  getPlatformPorts(): { fs: { availableBytes?(folder: string): Promise<number | null> } };
  getOutputFolder(): string;
}

export interface BatchPlan {
  files: ReadonlyMap<TFile, { path: string; mtime: number; size: number }>;
  outputFolder: string;
  inputBytes: number;
  eligible: number;
  expectedBytes: number;
  estimatedSavings: number;
  availableBytes: number | null;
}

export function minimumImageBytes(extension: string) {
  return extension.toLowerCase() === "png" ? 5 * 1024 : 10 * 1024;
}

export async function planCompression(host: BatchReviewHost, files: TFile[]): Promise<BatchPlan> {
  const sources = new Map<TFile, { path: string; mtime: number; size: number }>();
  let inputBytes = 0, expectedBytes = 0, eligible = 0;
  for (const file of files) {
    if (sources.has(file)) continue;
    const { mtime, size } = file.stat;
    const extension = file.extension.toLowerCase();
    sources.set(file, { path: file.path, mtime, size });
    if (!Number.isFinite(size) || size < minimumImageBytes(extension) || host.compressor.isTooLargeInput(size)) continue;
    eligible++;
    inputBytes += size;
    expectedBytes += Math.round(size / host.savingsCalculator.getCompressionRatio(extension, size));
  }
  const outputFolder = host.getOutputFolder();
  const availableBytes = await host.getPlatformPorts().fs.availableBytes?.(outputFolder) ?? null;
  return { files: sources, eligible, inputBytes, expectedBytes, estimatedSavings: inputBytes - expectedBytes, outputFolder, availableBytes };
}

export function matchesBatchPlan(host: BatchReviewHost, plan: BatchPlan, file: TFile) {
  const source = plan.files.get(file);
  return !!source && file.path === source.path && file.stat.mtime === source.mtime && file.stat.size === source.size
    && host.getOutputFolder() === plan.outputFolder && getVaultFileByPath(host.app.vault, source.path) === file;
}

export async function confirmCompression(host: BatchReviewHost, plan: BatchPlan, title: string) {
  const { app, savingsCalculator } = host;
  const low = plan.availableBytes !== null && plan.availableBytes < plan.expectedBytes;
  const rows: ReviewRow[] = [
    [t(app, "batch.selected"), plan.files.size],
    [t(app, "batch.eligible"), plan.eligible],
    [t(app, "savings.original"), savingsCalculator.formatFileSize(plan.inputBytes)],
    [t(app, "batch.estimated"), savingsCalculator.formatFileSize(plan.estimatedSavings)],
    [t(app, "space.needed"), savingsCalculator.formatFileSize(plan.expectedBytes)],
    [t(app, "space.free"), plan.availableBytes === null ? t(app, "space.unknown") : savingsCalculator.formatFileSize(plan.availableBytes)],
    [t(app, "paths.output.name"), plan.outputFolder]
  ];
  if (host.settings.autoMoveCompressedEnabled) {
    rows.push([t(app, "auto.move.toggle.name"), host.settings.autoMoveCompressedThreshold]);
  }
  const description = [t(app, "batch.estimateInfo")];
  if (low) description.push(t(app, plan.availableBytes === 0 ? "space.insufficient" : "space.low"));
  return await showReview(host, {
    action: "compress", title, rows, description: description.join(" "), warning: low,
    ...(plan.availableBytes === 0 && plan.expectedBytes > 0 ? {} : { confirm: t(app, "batch.start") })
  });
}

const reasons: Record<string, string> = {
  too_small: "validation.tooSmall",
  too_large: "compress.error.tooLarge",
  output: "validation.outputFolder",
  outside: "validation.pathNotAllowed",
  unsupported: "compress.error.unsupportedFormat",
  already_processed: "validation.alreadyCompressed",
  changed: "batch.changed",
  compressed_not_smaller: "compress.error.notSmaller",
  invalid_image_dimensions: "batch.dimensions",
  pngquant_quality_failed: "compress.error.pngQuality",
  mozjpeg_failed: "batch.jpeg",
  corrupt_encoder_output: "batch.corrupt",
  wasm_init_failed: "warning.wasmInitFailed",
  insufficient_space: "space.insufficient",
  unknown: "compress.error.unknown"
};

export interface BatchReport {
  total: number;
  compressed: number;
  processed: number;
  cancelled: boolean;
  items: [path: string, reason: string][];
}

export function batchReport(result: CompressionBatchResult, total: number, items: BatchReport["items"]): BatchReport {
  return { total, compressed: result.compressed, processed: result.processed, cancelled: result.cancelled, items };
}

export async function showBatchReport(host: ReviewHost, report: BatchReport | null) {
  const { app } = host;
  const title = t(app, "batch.report");
  const rows: ReviewRow[] = [];
  if (!report) {
    await showReview(host, { title, rows, description: t(app, "batch.noReport") });
    return;
  }
  rows.push([t(app, "progress.compressed"), `${report.compressed} / ${report.total}`]);
  const counts = new Map<string, number>();
  const details: ReviewRow[] = report.items.map(([path, reason]) => {
    const label = t(app, reasons[reason] ?? "compress.error.unknown");
    counts.set(label, (counts.get(label) ?? 0) + 1);
    return [path, label];
  });
  const remaining = report.total - report.compressed - details.length;
  if (remaining > 0) rows.push([t(app, report.cancelled ? "progress.cancelled" : "batch.notRun"), remaining]);
  for (const pair of counts) rows.push(pair);
  await showReview(host, { title, rows, details });
}
