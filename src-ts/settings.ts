import { normalizeOutputFolder, normalizeVaultPathRoot } from "./utils";

export interface PngQualitySettings {
  min: number;
  max: number;
}

export interface LocalImageCompressSettings {
  pngQuality: PngQualitySettings;
  jpegQuality: number;
  resourceSaver?: boolean;
  allowedRoots: string[];
  outputFolder: string;
  autoCompressNewFiles: boolean;
  autoBackgroundCompression: boolean;
  autoBackgroundThreshold: number;
  inactivityThresholdMinutes: number;
  autoBackupsRetentionEnabled: boolean;
  autoBackupsRetentionDays: number;
  autoMoveCompressedEnabled: boolean;
  autoMoveCompressedThreshold: number;
}

export function cloneSettings(settings: LocalImageCompressSettings): LocalImageCompressSettings {
  return {
    ...settings,
    pngQuality: { ...settings.pngQuality },
    allowedRoots: [...settings.allowedRoots]
  };
}

export const DEFAULT_SETTINGS: LocalImageCompressSettings = {
  pngQuality: {
    min: 65,
    max: 80
  },
  jpegQuality: 85,
  allowedRoots: [],
  outputFolder: "Compressed",
  autoCompressNewFiles: false,
  autoBackgroundCompression: true,
  autoBackgroundThreshold: 50,
  inactivityThresholdMinutes: 2,
  autoBackupsRetentionEnabled: false,
  autoBackupsRetentionDays: 30,
  autoMoveCompressedEnabled: false,
  autoMoveCompressedThreshold: 50
};

const REMOVED_PASTE_RENAME_GUARD_SETTING = "disablePasteImageRename" + "DuringCompression";
const REMOVED_SETTING_KEYS = [
  "pngquantPath",
  "mozjpegPath",
  "pluginGuard" + "TimeoutMs",
  "worker" + "PoolSize",
  "compression" + "TimeoutSeconds",
  "wasmInit" + "TimeoutSeconds",
  "maxInput" + "SizeMB",
  "maxImagePixels" + "Millions",
  "cacheRetentionMonths",
  "autoCleanupGhostsOnStart",
  REMOVED_PASTE_RENAME_GUARD_SETTING
];

export const INTERNAL_PLUGIN_GUARD_TIMEOUT_MS = 8_000;
export const INTERNAL_COMPRESSION_TIMEOUT_SECONDS = 120;
export const INTERNAL_WASM_INIT_TIMEOUT_SECONDS = 60;
export const INTERNAL_MAX_INPUT_SIZE_MB = 100;
export const INTERNAL_MAX_IMAGE_PIXELS_MILLIONS = 100;
export const INTERNAL_COMPRESSION_MEMORY_BUDGET_MB = 1024;
// Mobile webviews are killed near ~1.5GB; large decode buffers must stay far
// below that, so mobile caps inputs harder and runs a single worker.
export const MOBILE_MAX_INPUT_SIZE_MB = 25;
export const MOBILE_MAX_IMAGE_PIXELS_MILLIONS = 50;
export const MOBILE_COMPRESSION_MEMORY_BUDGET_MB = 512;
const INTERNAL_DEFAULT_WORKER_POOL_SIZE = 2;
export const INTERNAL_MAX_WORKER_POOL_SIZE = 4;

export function getInternalWorkerPoolSize(hardwareConcurrency?: unknown) {
  const numeric = typeof hardwareConcurrency === "number" ? hardwareConcurrency : Number(hardwareConcurrency);
  const halfCores = Number.isFinite(numeric) && numeric > 0
    ? Math.floor(numeric / 2)
    : INTERNAL_DEFAULT_WORKER_POOL_SIZE;
  return Math.max(1, Math.min(INTERNAL_MAX_WORKER_POOL_SIZE, halfCores || 1));
}

export function getPlatformWorkerPoolSize(isMobile: boolean, hardwareConcurrency?: unknown, resourceSaver = false) {
  return isMobile || resourceSaver ? 1 : getInternalWorkerPoolSize(hardwareConcurrency);
}

export function getMaxInputSizeMb(isMobile: boolean) {
  return isMobile ? MOBILE_MAX_INPUT_SIZE_MB : INTERNAL_MAX_INPUT_SIZE_MB;
}

export function getMaxImagePixelsMillions(isMobile: boolean) {
  return isMobile ? MOBILE_MAX_IMAGE_PIXELS_MILLIONS : INTERNAL_MAX_IMAGE_PIXELS_MILLIONS;
}

export function getCompressionMemoryBudgetBytes(isMobile: boolean) {
  const budgetMb = isMobile ? MOBILE_COMPRESSION_MEMORY_BUDGET_MB : INTERNAL_COMPRESSION_MEMORY_BUDGET_MB;
  return budgetMb * 1024 * 1024;
}

export function getCompressionSettingsKeyForSnapshot(
  extensionValue: string,
  settings: LocalImageCompressSettings,
  skipReason = "",
  isMobile = false
): string | null {
  const extension = extensionValue.replace(/^\./, "").toLowerCase();
  const reason = skipReason.trim();
  if (reason === "too_large") {
    return `${extension || "unknown"}:limits:${getMaxInputSizeMb(isMobile)}:${getMaxImagePixelsMillions(isMobile)}:${reason}`;
  }
  if (extension === "png") {
    return `png:${settings.pngQuality.min}-${settings.pngQuality.max}`;
  }
  if (extension === "jpg" || extension === "jpeg") {
    return `jpeg:${settings.jpegQuality}`;
  }
  return reason ? `${extension || "unknown"}:${reason}` : null;
}

function clampInteger(value: unknown, fallback: number, min: number, max: number) {
  const numeric = typeof value === "number" ? value : Number(value);
  const integer = Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
  return Math.max(min, Math.min(max, integer));
}

function normalizeBoolean(value: unknown, fallback: boolean) {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeAllowedRoots(value: unknown) {
  if (value == null) {
    return [...DEFAULT_SETTINGS.allowedRoots];
  }
  // An empty list authorizes the entire Vault. Never infer it from unrecognized data.
  const roots = typeof value === "string" ? [value] : value;
  if (!Array.isArray(roots) || roots.some((root) => typeof root !== "string")) {
    throw new Error("Invalid allowed folders in settings");
  }
  return [...new Set(roots.map((root: string) => normalizeVaultPathRoot(root)).filter(Boolean))];
}

function normalizePngQuality(value: unknown): PngQualitySettings {
  const source = value && typeof value === "object" ? value as Partial<PngQualitySettings> : {};
  const min = clampInteger(source.min, DEFAULT_SETTINGS.pngQuality.min, 1, 100);
  const max = Math.max(min, clampInteger(source.max, DEFAULT_SETTINGS.pngQuality.max, 1, 100));
  return { min, max };
}

export function normalizeSettings(loadedData: unknown): LocalImageCompressSettings {
  const rawSource = loadedData && typeof loadedData === "object" ? loadedData as Partial<LocalImageCompressSettings> & Record<string, unknown> : {};
  const source = { ...rawSource };
  // Keep the original settings shape unless the user opts in.
  if (source.resourceSaver !== true) delete source.resourceSaver;
  for (const key of REMOVED_SETTING_KEYS) {
    delete source[key];
  }
  return {
    ...DEFAULT_SETTINGS,
    ...source,
    pngQuality: normalizePngQuality(source.pngQuality),
    jpegQuality: clampInteger(source.jpegQuality, DEFAULT_SETTINGS.jpegQuality, 1, 95),
    allowedRoots: normalizeAllowedRoots(source.allowedRoots),
    outputFolder: normalizeOutputFolder(
      typeof source.outputFolder === "string" ? source.outputFolder : DEFAULT_SETTINGS.outputFolder,
      DEFAULT_SETTINGS.outputFolder
    ),
    autoCompressNewFiles: normalizeBoolean(source.autoCompressNewFiles, DEFAULT_SETTINGS.autoCompressNewFiles),
    autoBackgroundCompression: normalizeBoolean(source.autoBackgroundCompression, DEFAULT_SETTINGS.autoBackgroundCompression),
    autoBackgroundThreshold: clampInteger(source.autoBackgroundThreshold, DEFAULT_SETTINGS.autoBackgroundThreshold, 10, 1000),
    inactivityThresholdMinutes: clampInteger(source.inactivityThresholdMinutes, DEFAULT_SETTINGS.inactivityThresholdMinutes, 1, 60),
    autoBackupsRetentionEnabled: normalizeBoolean(source.autoBackupsRetentionEnabled, DEFAULT_SETTINGS.autoBackupsRetentionEnabled),
    autoBackupsRetentionDays: clampInteger(source.autoBackupsRetentionDays, DEFAULT_SETTINGS.autoBackupsRetentionDays, 1, 365),
    autoMoveCompressedEnabled: normalizeBoolean(source.autoMoveCompressedEnabled, DEFAULT_SETTINGS.autoMoveCompressedEnabled),
    autoMoveCompressedThreshold: clampInteger(source.autoMoveCompressedThreshold, DEFAULT_SETTINGS.autoMoveCompressedThreshold, 1, 1000)
  };
}
