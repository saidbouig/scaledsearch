import * as crypto from 'crypto';
import * as os from 'os';
import { SearchEngine, DocVersion } from '../engine/interface';

export interface HistoryEntry {
  version: number;
  description: string;
  checksum: string;
  applied_at: string;
  execution_time_ms: number;
  status: 'success' | 'failed';
  engine: string;
  engine_version: string;
  error_message?: string;
}

const HISTORY_MAPPING = {
  mappings: {
    properties: {
      version: { type: 'integer' as const },
      description: { type: 'keyword' as const },
      checksum: { type: 'keyword' as const },
      applied_at: { type: 'date' as const },
      execution_time_ms: { type: 'long' as const },
      status: { type: 'keyword' as const },
      engine: { type: 'keyword' as const },
      engine_version: { type: 'keyword' as const },
      error_message: { type: 'text' as const },
    },
  },
};

const LOCK_ID = '_lock';

// The lock holder rewrites `renewed_at` every LOCK_RENEW_INTERVAL_MS while it
// runs. Another process may take the lock over only once it has not been
// renewed for LOCK_STALE_AFTER_MS, which means the holder crashed or hung.
// The margin also absorbs clock skew between machines and missed renewals.
export const LOCK_RENEW_INTERVAL_MS = 30 * 1000;
export const LOCK_STALE_AFTER_MS = 5 * 60 * 1000;
// Locks written by scaledsearch <= 1.2.1 have no owner/renewed_at and are
// never renewed. Keep their original 10-minute expiry so an older CLI that
// is still running is not taken over sooner than it used to be.
const LEGACY_LOCK_STALE_AFTER_MS = 10 * 60 * 1000;

export interface LockOptions {
  renewIntervalMs?: number;
  staleAfterMs?: number;
}

interface LockDoc {
  owner: string;
  pid: number;
  host: string;
  locked_at: string;
  renewed_at: string;
}

export class MigrationHistory {
  private engine: SearchEngine;
  private indexName: string;
  private renewIntervalMs: number;
  private staleAfterMs: number;

  // Lock state for this instance.
  private readonly lockOwner = crypto.randomUUID();
  private lockDoc?: LockDoc;
  private lockVersion?: DocVersion;
  private lockLost = false;
  private lastRenewedAt = 0;
  private renewTimer?: NodeJS.Timeout;
  private renewInFlight?: Promise<void>;

  constructor(engine: SearchEngine, indexName: string = '.scaledsearch_history', lockOptions: LockOptions = {}) {
    this.engine = engine;
    this.indexName = indexName;
    this.renewIntervalMs = lockOptions.renewIntervalMs ?? LOCK_RENEW_INTERVAL_MS;
    this.staleAfterMs = lockOptions.staleAfterMs ?? LOCK_STALE_AFTER_MS;
  }

  async ensureIndex(): Promise<void> {
    const exists = await this.engine.indexExists(this.indexName);
    if (!exists) {
      await this.engine.createIndex(this.indexName, HISTORY_MAPPING);
    }
  }

  async getApplied(): Promise<HistoryEntry[]> {
    const exists = await this.engine.indexExists(this.indexName);
    if (!exists) return [];

    const result = await this.engine.search(this.indexName, {
      query: { exists: { field: 'version' } },
      sort: [{ version: 'asc' }],
      size: 10000,
    });

    return result.hits.hits
      .filter((hit: any) => hit._id !== '_lock')
      .map((hit: any) => hit._source as HistoryEntry)
      .filter((entry: HistoryEntry) => entry.status === 'success');
  }

  async getAllEntries(): Promise<HistoryEntry[]> {
    const exists = await this.engine.indexExists(this.indexName);
    if (!exists) return [];

    const result = await this.engine.search(this.indexName, {
      query: { exists: { field: 'version' } },
      sort: [{ version: 'asc' }],
      size: 10000,
    });

    return result.hits.hits
      .filter((hit: any) => hit._id !== '_lock')
      .map((hit: any) => hit._source as HistoryEntry);
  }

  async recordSuccess(entry: Omit<HistoryEntry, 'status'>): Promise<void> {
    await this.ensureIndex();
    await this.engine.indexDocument(this.indexName, `v${entry.version}`, {
      ...entry,
      status: 'success',
    });
  }

  async recordFailure(entry: Omit<HistoryEntry, 'status'>): Promise<void> {
    await this.ensureIndex();
    await this.engine.indexDocument(this.indexName, `v${entry.version}`, {
      ...entry,
      status: 'failed',
    });
  }

  async removeEntry(version: number): Promise<void> {
    await this.engine.deleteDocument(this.indexName, `v${version}`);
  }

  // Take the migration lock. Returns false if another live process holds it.
  // On success, the lock is renewed in the background until releaseLock().
  async acquireLock(): Promise<boolean> {
    await this.ensureIndex();
    const now = new Date().toISOString();
    const doc: LockDoc = {
      owner: this.lockOwner,
      pid: process.pid,
      host: os.hostname(),
      locked_at: now,
      renewed_at: now,
    };

    // Fast path: op_type=create is atomic, it fails if a lock already exists.
    try {
      const version = await this.engine.createDocument(this.indexName, LOCK_ID, doc);
      return await this.holdLock(doc, version || undefined);
    } catch {
      // Lock document exists (or the write failed): inspect it below.
    }

    try {
      const current = await this.engine.getDocumentVersioned(this.indexName, LOCK_ID);
      if (!current) {
        // Released between our create and our read: try once more.
        try {
          const version = await this.engine.createDocument(this.indexName, LOCK_ID, doc);
          return await this.holdLock(doc, version || undefined);
        } catch {
          return false;
        }
      }
      if (!this.isStale(current.source)) {
        return false; // Live lock held by another process
      }
      // Stale lock: take it over with a compare-and-swap write. If several
      // processes race here, only one write matches the stale version; the
      // others get a conflict and back off.
      const version = await this.engine.indexDocumentIfMatch(this.indexName, LOCK_ID, doc, current.version);
      if (!version) return false;
      return await this.holdLock(doc, version);
    } catch {
      return false; // Can't determine lock state — refuse to proceed
    }
  }

  // Throws if this process no longer holds the lock (another process took it
  // over because renewals stopped). Call before each operation so a run that
  // lost its lock stops instead of racing the new holder.
  assertLockHeld(): void {
    // If renewals have been failing for longer than the stale window, another
    // process may already have taken the lock even though we haven't seen it.
    if (this.lockVersion && Date.now() - this.lastRenewedAt > this.staleAfterMs) {
      this.lockLost = true;
    }
    if (this.lockLost) {
      throw new Error(
        'Lost the migration lock: it was not renewed in time and another process took it over. ' +
          'Stopping before the next operation. Check the cluster state before retrying.',
      );
    }
  }

  // Release the lock, but only if this process still owns it.
  async releaseLock(): Promise<void> {
    this.stopRenewal();
    if (this.renewInFlight) await this.renewInFlight.catch(() => {});
    const version = this.lockVersion;
    this.lockVersion = undefined;
    this.lockDoc = undefined;
    if (!version) return; // Never held, or already lost: nothing of ours to delete

    try {
      const deleted = await this.engine.deleteDocumentIfMatch(this.indexName, LOCK_ID, version);
      if (deleted) return;
      // Version moved. If it is still our lock (e.g. a renewal whose response
      // was lost), delete that version; if another process owns it, leave it.
      const current = await this.engine.getDocumentVersioned(this.indexName, LOCK_ID);
      if (current && current.source?.owner === this.lockOwner) {
        await this.engine.deleteDocumentIfMatch(this.indexName, LOCK_ID, current.version);
      }
    } catch {
      // Best-effort cleanup: a lock left behind goes stale and can be taken over
    }
  }

  private isStale(lock: any): boolean {
    const now = Date.now();
    if (lock?.renewed_at) {
      return now - new Date(lock.renewed_at).getTime() > this.staleAfterMs;
    }
    // Legacy lock format (no renewals)
    const lockedAt = lock?.locked_at ? new Date(lock.locked_at).getTime() : NaN;
    if (Number.isNaN(lockedAt)) return true;
    return now - lockedAt > LEGACY_LOCK_STALE_AFTER_MS;
  }

  private async holdLock(doc: LockDoc, version: DocVersion | undefined): Promise<boolean> {
    if (!version) {
      // Engine didn't return a version for the create: read it back.
      const current = await this.engine.getDocumentVersioned(this.indexName, LOCK_ID);
      if (!current || current.source?.owner !== this.lockOwner) return false;
      version = current.version;
    }
    this.lockDoc = doc;
    this.lockVersion = version;
    this.lockLost = false;
    this.lastRenewedAt = Date.now();
    this.renewTimer = setInterval(() => {
      if (this.renewInFlight) return; // previous renewal still running
      this.renewInFlight = this.renewLock().finally(() => {
        this.renewInFlight = undefined;
      });
    }, this.renewIntervalMs);
    // Don't keep the process alive just to renew the lock.
    this.renewTimer.unref?.();
    return true;
  }

  private async renewLock(): Promise<void> {
    if (!this.lockDoc || !this.lockVersion || this.lockLost) return;
    const doc: LockDoc = { ...this.lockDoc, renewed_at: new Date().toISOString() };
    try {
      const version = await this.engine.indexDocumentIfMatch(this.indexName, LOCK_ID, doc, this.lockVersion);
      if (version) {
        this.lockDoc = doc;
        this.lockVersion = version;
        this.lastRenewedAt = Date.now();
        return;
      }
      // Conflict: someone else wrote the lock, or our previous renewal landed
      // but its response was lost. Check who owns it now.
      const current = await this.engine.getDocumentVersioned(this.indexName, LOCK_ID);
      if (current && current.source?.owner === this.lockOwner) {
        this.lockDoc = current.source;
        this.lockVersion = current.version;
        this.lastRenewedAt = Date.now();
        return;
      }
      this.lockLost = true;
      this.lockVersion = undefined;
      this.stopRenewal();
    } catch {
      // Transient error (network blip): try again at the next interval.
    }
  }

  private stopRenewal(): void {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = undefined;
    }
  }
}
