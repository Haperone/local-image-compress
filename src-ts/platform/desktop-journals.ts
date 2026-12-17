import { isSafeVaultRelativePath, normalizeVaultPath, vaultBasename } from "../utils";

export const DESKTOP_REPLACEMENT_JOURNAL_DIR = ".local-image-compress/recovery";
export const DESKTOP_REPLACEMENT_JOURNAL_PATTERN = /^desktop-replacement-journal-v1-[a-f0-9]{32}-[a-f0-9]{32}\.json$/i;
export const DESKTOP_CLEANUP_JOURNAL_PATTERN = /^desktop-cleanup-journal-v1-[a-f0-9]{32}-[a-f0-9]{32}\.json$/i;
export const DESKTOP_ID_PATTERN = /^[a-f0-9]{32}$/i;

type DesktopReplacementPhase = "prepared" | "detached" | "installed";

export type DesktopReplacementJournal = {
  version: 1;
  ownerId: string;
  transactionId: string;
  stagedPath: string;
  targetPath: string;
  rollbackPath: string | null;
  stagedSha256: string;
  expectedTargetSha256: string | null;
  rollbackSha256: string | null;
  phase: DesktopReplacementPhase;
};

type StoredDesktopReplacementJournal = DesktopReplacementJournal & {
  checksum: string;
};

export type DesktopCleanupJournal = {
  version: 1;
  ownerId: string;
  transactionId: string;
  sourcePath: string;
  quarantinePath: string;
  expectedSha256: string;
};

type StoredDesktopCleanupJournal = DesktopCleanupJournal & {
  checksum: string;
};

interface JournalOperations {
  resolve(name: string): string;
  dirname(value: string): string;
  basename(value: string): string;
  sha256(value: string): string;
}

// Keep the v1 field order when hashing. Recovery must verify the record, path
// and transaction identity before the filesystem port can act on its contents.
export class DesktopJournals {
  constructor(private readonly ops: JournalOperations) {}

  getReplacementJournalPath(journal: DesktopReplacementJournal): string {
    return this.ops.resolve(`desktop-replacement-journal-v1-${journal.ownerId}-${journal.transactionId}.json`);
  }

  serializeReplacementJournal(journal: DesktopReplacementJournal): string {
    const payload: DesktopReplacementJournal = {
      version: 1,
      ownerId: journal.ownerId,
      transactionId: journal.transactionId,
      stagedPath: journal.stagedPath,
      targetPath: journal.targetPath,
      rollbackPath: journal.rollbackPath,
      stagedSha256: journal.stagedSha256,
      expectedTargetSha256: journal.expectedTargetSha256,
      rollbackSha256: journal.rollbackSha256,
      phase: journal.phase
    };
    const stored: StoredDesktopReplacementJournal = {
      ...payload,
      checksum: this.ops.sha256(JSON.stringify(payload))
    };
    return JSON.stringify(stored);
  }

  parseReplacementJournal(rawJournal: string, journalPath: string): DesktopReplacementJournal {
    const parsed: unknown = JSON.parse(rawJournal);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Invalid desktop replacement journal: ${journalPath}`);
    }
    const record = parsed as Record<string, unknown>;
    const version = record["version"];
    const ownerId = record["ownerId"];
    const transactionId = record["transactionId"];
    const stagedPath = record["stagedPath"];
    const targetPath = record["targetPath"];
    const rollbackValue = record["rollbackPath"];
    const stagedSha256 = record["stagedSha256"];
    const expectedTargetSha256 = record["expectedTargetSha256"];
    const rollbackSha256 = record["rollbackSha256"];
    const phase = record["phase"];
    const checksum = record["checksum"];
    const payload = {
      version,
      ownerId,
      transactionId,
      stagedPath,
      targetPath,
      rollbackPath: rollbackValue,
      stagedSha256,
      expectedTargetSha256,
      rollbackSha256,
      phase
    };
    const isHashOrNull = (value: unknown): value is string | null => value === null
      || (typeof value === "string" && /^[a-f0-9]{64}$/i.test(value));
    const isSafeCanonicalPath = (value: unknown): value is string => typeof value === "string"
      && value.length > 0
      && value === normalizeVaultPath(value)
      && isSafeVaultRelativePath(value);
    const expectedChecksum = this.ops.sha256(JSON.stringify(payload));
    if (version !== 1 || typeof checksum !== "string" || checksum.toLowerCase() !== expectedChecksum
      || typeof ownerId !== "string" || !DESKTOP_ID_PATTERN.test(ownerId)
      || typeof transactionId !== "string" || !DESKTOP_ID_PATTERN.test(transactionId)
      || typeof stagedSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(stagedSha256)
      || !isHashOrNull(expectedTargetSha256) || !isHashOrNull(rollbackSha256)
      || !isSafeCanonicalPath(stagedPath) || !isSafeCanonicalPath(targetPath)
      || (phase !== "prepared" && phase !== "detached" && phase !== "installed")) {
      throw new Error(`Invalid desktop replacement journal: ${journalPath}`);
    }
    const targetDir = this.ops.dirname(targetPath);
    const targetName = vaultBasename(targetPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const stagedPattern = new RegExp(`^\\.?${targetName}\\.tinylocal-(?:recovery-)?\\d+-[a-f0-9]{16,32}\\.tmp$`, "i");
    if (this.ops.dirname(stagedPath) !== targetDir || !stagedPattern.test(vaultBasename(stagedPath))) {
      throw new Error(`Invalid desktop replacement staged path; journal retained: ${journalPath}`);
    }
    let rollbackPath: string | null = null;
    if (rollbackValue !== null) {
      if (!isSafeCanonicalPath(rollbackValue)) {
        throw new Error(`Invalid desktop replacement rollback path; journal retained: ${journalPath}`);
      }
      const rollbackPattern = new RegExp(`^\\.${targetName}\\.tinylocal-rollback-\\d+-[a-f0-9]{32}\\.tmp$`, "i");
      if (this.ops.dirname(rollbackValue) !== targetDir || !rollbackPattern.test(vaultBasename(rollbackValue))) {
        throw new Error(`Invalid desktop replacement rollback path; journal retained: ${journalPath}`);
      }
      rollbackPath = rollbackValue;
    }
    const journal: DesktopReplacementJournal = {
      version: 1,
      ownerId: ownerId.toLowerCase(),
      transactionId: transactionId.toLowerCase(),
      stagedPath,
      targetPath,
      rollbackPath,
      stagedSha256: stagedSha256.toLowerCase(),
      expectedTargetSha256: expectedTargetSha256?.toLowerCase() || null,
      rollbackSha256: rollbackSha256?.toLowerCase() || null,
      phase
    };
    if (this.getReplacementJournalPath(journal) !== journalPath) {
      throw new Error(`Desktop replacement journal identity does not match its path: ${journalPath}`);
    }
    return journal;
  }

  getQuarantineTransactionId(quarantinePath: string): string {
    const match = /^\.tinylocal-quarantine-\d+-([a-f0-9]{32})\.tmp$/i.exec(this.ops.basename(this.ops.dirname(quarantinePath)));
    if (!match?.[1]) {
      throw new Error(`Cleanup quarantine does not expose a transaction identity: ${quarantinePath}`);
    }
    return match[1].toLowerCase();
  }

  getCleanupJournalPath(journal: DesktopCleanupJournal): string {
    return this.ops.resolve(`desktop-cleanup-journal-v1-${journal.ownerId}-${journal.transactionId}.json`);
  }

  serializeCleanupJournal(journal: DesktopCleanupJournal): string {
    const stored: StoredDesktopCleanupJournal = {
      ...journal,
      checksum: this.ops.sha256(JSON.stringify(journal))
    };
    return JSON.stringify(stored);
  }

  parseCleanupJournal(rawJournal: string, journalPath: string): DesktopCleanupJournal {
    const parsed: unknown = JSON.parse(rawJournal);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Invalid desktop cleanup journal: ${journalPath}`);
    }
    const record = parsed as Record<string, unknown>;
    const journal = {
      version: record["version"],
      ownerId: record["ownerId"],
      transactionId: record["transactionId"],
      sourcePath: record["sourcePath"],
      quarantinePath: record["quarantinePath"],
      expectedSha256: record["expectedSha256"]
    };
    const checksum = record["checksum"];
    const expectedChecksum = this.ops.sha256(JSON.stringify(journal));
    if (journal.version !== 1 || typeof checksum !== "string" || checksum.toLowerCase() !== expectedChecksum
      || typeof journal.ownerId !== "string" || !DESKTOP_ID_PATTERN.test(journal.ownerId)
      || typeof journal.transactionId !== "string" || !DESKTOP_ID_PATTERN.test(journal.transactionId)
      || typeof journal.expectedSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(journal.expectedSha256)
      || typeof journal.sourcePath !== "string" || journal.sourcePath !== normalizeVaultPath(journal.sourcePath) || !isSafeVaultRelativePath(journal.sourcePath)
      || typeof journal.quarantinePath !== "string" || journal.quarantinePath !== normalizeVaultPath(journal.quarantinePath) || !isSafeVaultRelativePath(journal.quarantinePath)) {
      throw new Error(`Invalid desktop cleanup journal: ${journalPath}`);
    }
    const quarantineDirectory = this.ops.dirname(journal.quarantinePath);
    const quarantineParent = normalizeVaultPath(this.ops.dirname(quarantineDirectory));
    const sourceParent = normalizeVaultPath(this.ops.dirname(journal.sourcePath));
    if (quarantineParent !== sourceParent
      || vaultBasename(journal.quarantinePath) !== vaultBasename(journal.sourcePath)
      || this.getQuarantineTransactionId(journal.quarantinePath) !== journal.transactionId.toLowerCase()) {
      throw new Error(`Desktop cleanup journal does not own its quarantine: ${journalPath}`);
    }
    const normalized: DesktopCleanupJournal = {
      version: 1,
      ownerId: journal.ownerId.toLowerCase(),
      transactionId: journal.transactionId.toLowerCase(),
      sourcePath: journal.sourcePath,
      quarantinePath: journal.quarantinePath,
      expectedSha256: journal.expectedSha256.toLowerCase()
    };
    if (this.getCleanupJournalPath(normalized) !== journalPath) {
      throw new Error(`Desktop cleanup journal identity does not match its path: ${journalPath}`);
    }
    return normalized;
  }
}
