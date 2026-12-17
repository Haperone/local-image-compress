import type { DropdownComponent } from "obsidian";
import { getCacheBackupCreatedAt } from "../cache-file-names";
import { getUserLang, t } from "../i18n";
import { ProgressModal } from "../progress-modal";
import type { CacheDiagnostics, CacheDiagnosticsOptions } from "../services/cache-diagnostics";
import type { CacheRestorePreview } from "../services/cache-backup-store";
import { showReview, type ReviewHost, type ReviewRow } from "./review-modal";

export function addBackupOptions(host: ReviewHost, dropdown: DropdownComponent, backups: string[]) {
  dropdown.addOption("", t(host.app, "backups.cache.selectPlaceholder"));
  const locale = getUserLang(host.app);
  for (const backup of backups) {
    const created = getCacheBackupCreatedAt(backup);
    const suffix = backup.slice(backup.lastIndexOf("-") + 1, -5).slice(0, 8);
    dropdown.addOption(backup, created === null ? backup : new Date(created).toLocaleString(locale) + " · " + suffix);
  }
}

export async function confirmCacheRestore(host: ReviewHost, preview: CacheRestorePreview) {
  const { app } = host;
  const rows: ReviewRow[] = [
    [new Date(preview.createdAt).toLocaleString(getUserLang(app)), preview.name],
    [t(app, "restore.current"), preview.currentEntries ?? t(app, "restore.unreadable")],
    [t(app, "restore.backup"), preview.backupEntries]
  ];
  if (preview.currentEntries !== null) {
    rows.push(
      [t(app, "restore.added"), preview.added],
      [t(app, "restore.changed"), preview.changed],
      [t(app, "restore.removed"), preview.removed],
      [t(app, "restore.deletions"), `${preview.currentTombstones} → ${preview.backupTombstones}`]
    );
  }
  return await showReview(host, {
    action: "restore", title: t(app, "backups.cache.restore"),
    description: t(app, "restore.warning"),
    rows, warning: true, confirm: t(app, "backups.cache.restore")
  });
}

export interface InspectionHost extends ReviewHost {
  cache: { inspectHistory(options: CacheDiagnosticsOptions): Promise<CacheDiagnostics | null> };
  yieldToUi(): Promise<void>;
}

export async function showCacheDiagnostics(host: InspectionHost) {
  if (host.isUnloading) return;
  const { app } = host;
  const title = t(app, "diagnostics.title");
  const modal = host.trackManagedModal(new ProgressModal(host, title));
  const controller = new AbortController();
  modal.setAbortController(controller);
  let snapshot;
  try {
    modal.open();
    await host.yieldToUi();
    snapshot = await host.cache.inspectHistory({
      signal: controller.signal,
      progress: async (done, total) => {
        modal.updateProgress(done, total, title);
        await host.yieldToUi();
      }
    });
  } finally {
    if (!controller.signal.aborted) modal.close();
  }
  if (!snapshot || host.isUnloading) return;
  const rows: ReviewRow[] = [[t(app, "stats.cache.name"), snapshot.total]];
  for (const key of ["current", "missing", "stale", "legacy", "invalid", "conflicts"] as const) {
    rows.push([t(app, `diagnostics.${key}`), snapshot[key]]);
  }
  rows.push([t(app, "restore.deletions"), snapshot.tombstones]);
  await showReview(host, {
    title,
    description: t(app, snapshot.readable ? "diagnostics.desc" : "diagnostics.failed"),
    rows: snapshot.readable ? rows : [],
    details: snapshot.issues.map(([path, kind]) => [path, t(app, `diagnostics.${kind}`)])
  });
}
