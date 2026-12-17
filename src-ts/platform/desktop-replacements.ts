import type { DesktopReplacementJournal } from "./desktop-journals";
import type { ReplaceFileOptions } from "./ports";

type FileKind = { isFile(): boolean; isSymbolicLink(): boolean };

// Native file operations stay in desktop.ts. Queue ownership also stays there,
// so a cleanup and a replacement cannot race through two different queues.
interface ReplacementIO {
  readonly deviceOwnerId: string | null;
  resolve(path: string): string;
  toJournalRelativePath(path: string): string;
  nextId(): string;
  rollbackPath(target: string, transactionId: string): string;
  lstat(path: string): Promise<FileKind>;
  lstatIfPresent(path: string): Promise<FileKind | null>;
  hash(path: string): Promise<string>;
  getFileSha256IfPresent(path: string): Promise<string | null>;
  recoverInterruptedCleanupUnlocked(): Promise<void>;
  listJournalPaths(): Promise<string[]>;
  journalPath(journal: DesktopReplacementJournal): string;
  readJournal(path: string): Promise<DesktopReplacementJournal>;
  writeReplacementJournal(path: string, journal: DesktopReplacementJournal): Promise<void>;
  removeReplacementJournal(path: string): Promise<void>;
  detach(target: string, rollback: string): Promise<void>;
  publish(staged: string, target: string, options: ReplaceFileOptions): Promise<void>;
  restoreRollbackNoClobber(rollback: string, target: string, hash: string): Promise<boolean>;
  discardVerified(path: string, hash: string): Promise<string | null>;
}

export class DesktopReplacements {
  private readonly inFlightReplacementRevisions = new Map<string, Array<string | null>>();

  constructor(private readonly io: ReplacementIO) {}

  inFlight(target: string): Array<string | null> {
    return [...(this.inFlightReplacementRevisions.get(target) || [])];
  }

  async replace(staged: string, target: string, options: ReplaceFileOptions): Promise<{ leftoverRollbackPath: string | null }> {
    if (!this.io.deviceOwnerId) {
      throw new Error("Device-local recovery identity is unavailable; refusing desktop replacement.");
    }
    await this.io.recoverInterruptedCleanupUnlocked();
    const unresolvedTargets = await this.recover();
    if (unresolvedTargets.has(target)) {
      throw new Error(`Unresolved local replacement recovery blocks target: ${target}`);
    }
    const stagedStat = await this.io.lstat(staged);
    if (!stagedStat.isFile() || stagedStat.isSymbolicLink()) {
      throw new Error(`Replacement source must be a regular file: ${staged}`);
    }
    const stagedHash = await this.io.hash(staged);
    if (options.expectedStagedSha256 && stagedHash !== options.expectedStagedSha256) {
      throw new Error(`Replacement source changed before install: ${staged}`);
    }
    const targetStat = await this.io.lstatIfPresent(target);
    if (targetStat && (!targetStat.isFile() || targetStat.isSymbolicLink())) {
      throw new Error(`Replacement target must be a regular file: ${target}`);
    }
    if (targetStat && options.expectedTargetMissing === true) {
      throw new Error(`Expected replacement target to remain missing: ${target}`);
    }
    if (!targetStat && options.expectedTargetSha256 && options.allowMissingTarget !== true) {
      throw new Error(`Expected replacement target is missing: ${target}`);
    }
    const observedTargetHash = targetStat ? await this.io.hash(target) : null;
    if (targetStat && options.expectedTargetSha256 && observedTargetHash !== options.expectedTargetSha256) {
      throw new Error(`Replacement target changed before transaction start: ${target}`);
    }
    const transactionId = this.io.nextId();
    const rollbackPath = targetStat
      ? this.io.rollbackPath(target, transactionId)
      : null;
    const journal: DesktopReplacementJournal = {
      version: 1,
      ownerId: this.io.deviceOwnerId,
      transactionId,
      stagedPath: this.io.toJournalRelativePath(staged),
      targetPath: this.io.toJournalRelativePath(target),
      rollbackPath: rollbackPath ? this.io.toJournalRelativePath(rollbackPath) : null,
      stagedSha256: stagedHash,
      expectedTargetSha256: observedTargetHash,
      rollbackSha256: null,
      phase: "prepared"
    };
    const journalPath = this.io.journalPath(journal);
    await this.io.writeReplacementJournal(journalPath, journal);
    const trackedRevisions = options.canCommit ? [observedTargetHash, stagedHash] : null;
    if (trackedRevisions) {
      this.inFlightReplacementRevisions.set(target, trackedRevisions);
    }
    try {
      if (options.canCommit && !options.canCommit()) {
        throw new Error(`Replacement commit was cancelled before install: ${target}`);
      }
      if (rollbackPath) {
        await this.io.detach(target, rollbackPath);
        const rollbackHash = await this.io.hash(rollbackPath);
        journal.rollbackSha256 = rollbackHash;
        journal.phase = "detached";
        await this.io.writeReplacementJournal(journalPath, journal);
        if (rollbackHash !== observedTargetHash) {
          if (await this.io.restoreRollbackNoClobber(rollbackPath, target, rollbackHash)) {
            await this.io.removeReplacementJournal(journalPath);
          }
          throw new Error(`Replacement target changed before capture: ${target}`);
        }
      } else {
        journal.phase = "detached";
        await this.io.writeReplacementJournal(journalPath, journal);
      }
      await this.io.publish(staged, target, options);
      if (await this.io.hash(target) !== stagedHash) {
        throw new Error(`Replacement target changed during install: ${target}`);
      }
      const retainedStagedPath = await this.io.discardVerified(staged, stagedHash);
      if (retainedStagedPath) {
        console.warn("[Local Image Compress] Installed replacement retained its detached staged revision:", retainedStagedPath);
      }
      journal.phase = "installed";
      await this.io.writeReplacementJournal(journalPath, journal);
      let leftoverRollbackPath: string | null = null;
      if (rollbackPath && journal.rollbackSha256) {
        const retainedRollbackPath = await this.io.discardVerified(rollbackPath, journal.rollbackSha256);
        if (retainedRollbackPath) {
          leftoverRollbackPath = this.io.toJournalRelativePath(retainedRollbackPath);
          console.warn("[Local Image Compress] Installed replacement retained its detached rollback safety copy:", retainedRollbackPath);
        }
      }
      await this.io.removeReplacementJournal(journalPath);
      return { leftoverRollbackPath };
    } catch (error) {
      const unresolvedTarget = await this.recoverReplacementJournal(journalPath, true).catch((recoveryError: unknown) => {
        console.error("[Local Image Compress] Desktop replacement recovery failed:", journalPath, recoveryError);
        return target;
      });
      const targetHash = await this.io.getFileSha256IfPresent(target);
      if (targetHash === stagedHash) {
        const rollbackExists = rollbackPath && await this.io.lstatIfPresent(rollbackPath);
        return {
          leftoverRollbackPath: rollbackPath && rollbackExists
            ? this.io.toJournalRelativePath(rollbackPath)
            : null
        };
      }
      if (unresolvedTarget) {
        throw new Error(`Desktop replacement conflict retained for recovery at ${journalPath}. ${String(error)}`, { cause: error });
      }
      throw error;
    } finally {
      if (trackedRevisions && this.inFlightReplacementRevisions.get(target) === trackedRevisions) {
        this.inFlightReplacementRevisions.delete(target);
      }
    }
  }

  async recover(): Promise<Set<string>> {
    const unresolvedTargets = new Set<string>();
    for (const journalPath of await this.io.listJournalPaths()) {
      try {
        const unresolvedTarget = await this.recoverReplacementJournal(journalPath);
        if (unresolvedTarget) {
          unresolvedTargets.add(unresolvedTarget);
        }
      } catch (error) {
        console.error("[Local Image Compress] Desktop replacement journal retained after isolated recovery failure:", journalPath, error);
      }
    }
    return unresolvedTargets;
  }

  private async recoverReplacementJournal(journalPath: string, preserveStaged = false): Promise<string | null> {
    const journalStat = await this.io.lstatIfPresent(journalPath);
    if (!journalStat) {
      return null;
    }
    if (!journalStat.isFile() || journalStat.isSymbolicLink()) {
      return null;
    }
    const journal = await this.io.readJournal(journalPath);
    if (!this.io.deviceOwnerId || journal.ownerId !== this.io.deviceOwnerId) {
      return null;
    }
    const stagedPath = this.io.resolve(journal.stagedPath);
    const targetPath = this.io.resolve(journal.targetPath);
    const rollbackPath = journal.rollbackPath ? this.io.resolve(journal.rollbackPath) : null;
    const stagedHash = await this.io.getFileSha256IfPresent(stagedPath);
    const targetHash = await this.io.getFileSha256IfPresent(targetPath);
    const rollbackHash = rollbackPath ? await this.io.getFileSha256IfPresent(rollbackPath) : null;
    if (targetHash === journal.stagedSha256) {
      if (!preserveStaged && stagedHash === journal.stagedSha256) {
        const retainedStagedPath = await this.io.discardVerified(stagedPath, stagedHash);
        if (retainedStagedPath) {
          console.warn("[Local Image Compress] Recovered desktop replacement retained its staged safety copy:", retainedStagedPath);
        }
      }
      if (rollbackPath && journal.rollbackSha256 !== null && rollbackHash === journal.rollbackSha256) {
        console.warn("[Local Image Compress] Recovered desktop replacement kept its exact rollback safety copy:", rollbackPath);
      }
      await this.io.removeReplacementJournal(journalPath);
      return null;
    }
    if (targetHash === null && rollbackPath && rollbackHash !== null
      && journal.expectedTargetSha256 !== null && rollbackHash === journal.expectedTargetSha256) {
      if (await this.io.restoreRollbackNoClobber(rollbackPath, targetPath, rollbackHash)) {
        if (!preserveStaged && stagedHash === journal.stagedSha256) {
          const retainedStagedPath = await this.io.discardVerified(stagedPath, stagedHash);
          if (retainedStagedPath) {
            console.warn("[Local Image Compress] Desktop replacement recovery retained its staged safety copy:", retainedStagedPath);
          }
        }
        console.warn("[Local Image Compress] Desktop replacement recovery restored target and kept the exact rollback safety copy:", rollbackPath);
        await this.io.removeReplacementJournal(journalPath);
        return null;
      }
    }
    if ((stagedHash !== null && stagedHash !== journal.stagedSha256)
      || (journal.rollbackSha256 !== null && rollbackHash !== null && rollbackHash !== journal.rollbackSha256)) {
      return targetPath;
    }
    const hasExactRollbackSafetyCopy = targetHash !== null
      && targetHash !== journal.stagedSha256
      && rollbackPath !== null
      && journal.rollbackSha256 !== null
      && rollbackHash === journal.rollbackSha256;
    const hasConcurrentCreateWinner = journal.expectedTargetSha256 === null
      && rollbackPath === null
      && journal.rollbackSha256 === null
      && targetHash !== null
      && targetHash !== journal.stagedSha256;
    if (hasExactRollbackSafetyCopy || hasConcurrentCreateWinner) {
      console.warn(
        "[Local Image Compress] Retired stale desktop replacement journal and kept its terminal safety evidence:",
        rollbackPath || targetPath
      );
      try {
        await this.io.removeReplacementJournal(journalPath);
      } catch (error) {
        if (await this.io.lstatIfPresent(journalPath)) {
          throw error;
        }
        console.warn("[Local Image Compress] Stale desktop replacement journal was retained outside the active recovery namespace:", error);
      }
      return null;
    }
    if (journal.expectedTargetSha256 === null) {
      if (targetHash === null && rollbackHash === null && stagedHash === journal.stagedSha256) {
        if (!preserveStaged) {
          if (await this.io.discardVerified(stagedPath, stagedHash)) {
            return targetPath;
          }
        }
        await this.io.removeReplacementJournal(journalPath);
        return null;
      }
      return targetPath;
    }
    if (targetHash === journal.expectedTargetSha256 && rollbackHash === null) {
      if (!preserveStaged && stagedHash === journal.stagedSha256) {
        if (await this.io.discardVerified(stagedPath, stagedHash)) {
          return targetPath;
        }
      }
      await this.io.removeReplacementJournal(journalPath);
      return null;
    }
    if (targetHash === null && rollbackPath && rollbackHash !== null
      && journal.rollbackSha256 !== null && rollbackHash === journal.rollbackSha256) {
      if (await this.io.restoreRollbackNoClobber(rollbackPath, targetPath, rollbackHash)) {
        if (!preserveStaged && stagedHash === journal.stagedSha256) {
          if (await this.io.discardVerified(stagedPath, stagedHash)) {
            return targetPath;
          }
        }
        console.warn("[Local Image Compress] Desktop replacement recovery restored target and kept the exact rollback safety copy:", rollbackPath);
        await this.io.removeReplacementJournal(journalPath);
        return null;
      }
    }
    return targetPath;
  }
}
