import { normalizePath, TFile, TFolder, type App } from "obsidian";
import { getVaultFolderPath, isPathInsideRoot, isSafeVaultRelativePath, normalizeVaultPath } from "../utils";

export function getVaultFolders(app: App): TFolder[] {
  // getAllFolders was introduced in 1.6.6. Keep the 1.4 picker working.
  const vault: Pick<App["vault"], "getAllLoadedFiles"> & {
    getAllFolders?(includeRoot?: boolean): TFolder[];
  } = app.vault;
  if (typeof vault.getAllFolders === "function") return vault.getAllFolders(true);
  return app.vault.getAllLoadedFiles().filter((file): file is TFolder => file instanceof TFolder);
}

export function getBatchFiles(app: App, folderPath: string, recursive: boolean): TFile[] {
  // "/" is the existing whole-vault action. "" with recursive=false means
  // only direct children of the vault root.
  if (folderPath === "/" || (folderPath === "" && recursive)) return app.vault.getFiles();
  const relative = normalizeVaultPath(folderPath).replace(/\/+$/, "");
  if (folderPath && !isSafeVaultRelativePath(relative)) return [];
  const path = relative ? normalizePath(relative) : "";
  const folder = path ? app.vault.getAbstractFileByPath(path) : app.vault.getRoot();
  if (!(folder instanceof TFolder)) return [];

  const files: TFile[] = [];
  const pending = [folder];
  while (pending.length) {
    const current = pending.pop();
    if (!current) break;
    for (const child of current.children) {
      if (child instanceof TFolder) {
        if (recursive) pending.push(child);
      } else if (child instanceof TFile && (recursive
        ? isPathInsideRoot(child.path, path)
        : getVaultFolderPath(child.path) === path)) {
        files.push(child);
      }
    }
  }
  return files;
}
