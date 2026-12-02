import { existsSync, readFileSync, statSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import type { TrialExpiryReason, TrialStatus } from '../shared/protocol';

export const TRIAL_DURATION_MS = 8 * 60 * 60_000;
export const CLOCK_ROLLBACK_TOLERANCE_MS = 2 * 60_000;
const CHECKPOINT_INTERVAL_MS = 30_000;

interface InstallRecord {
  installedAt: number;
  lastSeenAt?: number;
  expiredReason?: TrialExpiryReason;
}

export interface TrialLicenseOptions {
  now?: () => number;
  durationMs?: number;
  rollbackToleranceMs?: number;
  checkpointIntervalMs?: number;
}

function parseIni(text: string): Map<string, string> {
  const values = new Map<string, string>();
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const header = /^\[([^\]]+)]$/.exec(line);
    if (header) {
      section = header[1];
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0) values.set(`${section}.${line.slice(0, eq).trim()}`, line.slice(eq + 1).trim());
  }
  return values;
}

function finiteInteger(value: string | undefined): number | null {
  if (value === undefined || !/^-?\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

export function readInstallRecord(filePath: string): InstallRecord | null {
  if (!existsSync(filePath)) return null;
  try {
    const ini = parseIni(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    const schemaVersion = ini.get('Trial.schemaVersion');
    if (schemaVersion === '2') {
      const storedInstalledAt = finiteInteger(ini.get('Trial.installedAtMs'));
      const installedAt =
        storedInstalledAt ??
        (ini.get('Trial.source') === 'fileCreationTime'
          ? Math.trunc(statSync(filePath).birthtimeMs)
          : null);
      if (installedAt === null || installedAt <= 0) return null;
      const lastSeenAt = finiteInteger(ini.get('Trial.lastSeenAt')) ?? undefined;
      const rawReason = ini.get('Trial.expiredReason');
      const expiredReason =
        rawReason === 'clock-rollback' || rawReason === 'invalid-install-record'
          ? rawReason
          : undefined;
      return { installedAt, lastSeenAt, expiredReason };
    }
    if (schemaVersion !== '1') return null;
    const year = finiteInteger(ini.get('Trial.year'));
    const month = finiteInteger(ini.get('Trial.month'));
    const day = finiteInteger(ini.get('Trial.day'));
    const hour = finiteInteger(ini.get('Trial.hour'));
    const minute = finiteInteger(ini.get('Trial.minute'));
    const second = finiteInteger(ini.get('Trial.second'));
    if ([year, month, day, hour, minute, second].some((v) => v === null)) return null;
    const installedAt = Date.UTC(year!, month! - 1, day!, hour!, minute!, second!);
    const d = new Date(installedAt);
    if (
      !Number.isFinite(installedAt) ||
      d.getUTCFullYear() !== year ||
      d.getUTCMonth() + 1 !== month ||
      d.getUTCDate() !== day ||
      d.getUTCHours() !== hour ||
      d.getUTCMinutes() !== minute ||
      d.getUTCSeconds() !== second
    ) {
      return null;
    }
    const lastSeenAt = finiteInteger(ini.get('Trial.lastSeenAt')) ?? undefined;
    const rawReason = ini.get('Trial.expiredReason');
    const expiredReason =
      rawReason === 'clock-rollback' || rawReason === 'invalid-install-record'
        ? rawReason
        : undefined;
    return { installedAt, lastSeenAt, expiredReason };
  } catch {
    return null;
  }
}

function recordIni(record: InstallRecord): string {
  const lines = [
    '[Trial]',
    'schemaVersion=2',
    `installedAtMs=${Math.trunc(record.installedAt)}`,
  ];
  if (record.lastSeenAt !== undefined) lines.push(`lastSeenAt=${Math.trunc(record.lastSeenAt)}`);
  if (record.expiredReason) lines.push(`expiredReason=${record.expiredReason}`);
  return `${lines.join('\r\n')}\r\n`;
}

/** Offline trial authority. All mutating checks happen in Electron main. */
export class TrialLicense {
  private record: InstallRecord | null;
  private readonly missingReason: TrialExpiryReason | null;
  private inMemoryLastSeenAt: number;
  private persistedLastSeenAt: number;
  private readonly now: () => number;
  private readonly durationMs: number;
  private readonly rollbackToleranceMs: number;
  private readonly checkpointIntervalMs: number;

  constructor(
    private readonly filePath: string | null,
    options: TrialLicenseOptions = {},
    developmentInstalledAt?: number,
  ) {
    this.now = options.now ?? Date.now;
    this.durationMs = options.durationMs ?? TRIAL_DURATION_MS;
    this.rollbackToleranceMs = options.rollbackToleranceMs ?? CLOCK_ROLLBACK_TOLERANCE_MS;
    this.checkpointIntervalMs = options.checkpointIntervalMs ?? CHECKPOINT_INTERVAL_MS;
    if (developmentInstalledAt !== undefined) {
      this.record = { installedAt: developmentInstalledAt };
      this.missingReason = null;
    } else {
      const exists = !!filePath && existsSync(filePath);
      this.record = filePath ? readInstallRecord(filePath) : null;
      this.missingReason = this.record
        ? null
        : exists
          ? 'invalid-install-record'
          : 'missing-install-record';
    }
    this.inMemoryLastSeenAt = this.record?.lastSeenAt ?? this.record?.installedAt ?? 0;
    this.persistedLastSeenAt = this.record?.lastSeenAt ?? 0;
  }

  static development(now: () => number = Date.now): TrialLicense {
    const installedAt = now();
    return new TrialLicense(null, { now }, installedAt);
  }

  getStatus(): TrialStatus {
    const now = this.now();
    if (!this.record) {
      return {
        state: 'expired',
        installedAt: null,
        expiresAt: null,
        remainingSeconds: 0,
        reason: this.missingReason ?? 'invalid-install-record',
      };
    }

    const expiresAt = this.record.installedAt + this.durationMs;
    if (this.record.expiredReason) return this.expired(expiresAt, this.record.expiredReason);

    if (this.record.installedAt > now + this.rollbackToleranceMs) {
      this.record.expiredReason = 'invalid-install-record';
      this.persist();
      return this.expired(expiresAt, 'invalid-install-record');
    }

    if (now + this.rollbackToleranceMs < this.inMemoryLastSeenAt) {
      this.record.expiredReason = 'clock-rollback';
      this.persist();
      return this.expired(expiresAt, 'clock-rollback');
    }

    this.inMemoryLastSeenAt = Math.max(this.inMemoryLastSeenAt, now);
    if (now - this.persistedLastSeenAt >= this.checkpointIntervalMs) this.persist();
    if (now >= expiresAt) return this.expired(expiresAt, 'elapsed');

    return {
      state: 'active',
      installedAt: this.record.installedAt,
      expiresAt,
      remainingSeconds: Math.ceil((expiresAt - now) / 1_000),
    };
  }

  isActive(): boolean {
    return this.getStatus().state === 'active';
  }

  checkpoint(): void {
    if (!this.record) return;
    this.inMemoryLastSeenAt = Math.max(this.inMemoryLastSeenAt, this.now());
    this.persist();
  }

  private expired(expiresAt: number, reason: TrialExpiryReason): TrialStatus {
    return {
      state: 'expired',
      installedAt: this.record?.installedAt ?? null,
      expiresAt,
      remainingSeconds: 0,
      reason,
    };
  }

  private persist(): void {
    if (!this.record || !this.filePath) return;
    this.record.lastSeenAt = this.inMemoryLastSeenAt;
    try {
      // Early trial installers marked both the directory and file hidden.
      // Windows rejects writeFileSync on a hidden file (EPERM), so migrate that
      // marker once; the containing directory remains hidden from casual use.
      if (process.platform === 'win32') {
        try {
          execFileSync('attrib.exe', ['-H', this.filePath], { windowsHide: true });
        } catch {
          // A normal, non-hidden marker makes attrib return success; any other
          // failure is surfaced by the actual write below.
        }
      }
      writeFileSync(this.filePath, recordIni(this.record), 'utf8');
      this.persistedLastSeenAt = this.inMemoryLastSeenAt;
    } catch (e) {
      console.warn('[trial] could not persist clock checkpoint:', (e as Error).message);
    }
  }
}
