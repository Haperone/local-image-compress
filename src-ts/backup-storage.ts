import type { FsDirEntry, FsPort } from "./platform/ports";

export const BACKUP_STORAGE_FOLDER = ".local-image-compress";

// v1 used an ISO timestamp alone. Later releases added 4 or 16 random bytes.
const IMAGE_BACKUP_NAME = /^backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-(?:[a-f0-9]{8}|[a-f0-9]{32}))?$/;

export function isImageBackupDirectory(entry: FsDirEntry) {
  return entry.isDirectory && !entry.isSymbolicLink && IMAGE_BACKUP_NAME.test(entry.name);
}

export interface BackupStoragePaths {
  root: string;
  backupsRoot: string;
  cacheBackups: string;
  originalFilesBackups: string;
}

export function getBackupStoragePaths(fsPort: FsPort): BackupStoragePaths {
  const root = BACKUP_STORAGE_FOLDER;
  const backupsRoot = fsPort.joinPath(root, "backups");
  return {
    root,
    backupsRoot,
    cacheBackups: fsPort.joinPath(backupsRoot, "cache"),
    originalFilesBackups: fsPort.joinPath(backupsRoot, "originals")
  };
}
