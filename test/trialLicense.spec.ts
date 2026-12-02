import { mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { TrialLicense } from '../electron/trialLicense';

const dirs: string[] = [];

function marker(installedAt: number, extra = ''): string {
  const d = new Date(installedAt);
  return [
    '[Trial]',
    'schemaVersion=1',
    `year=${d.getUTCFullYear()}`,
    `month=${d.getUTCMonth() + 1}`,
    `day=${d.getUTCDate()}`,
    `hour=${d.getUTCHours()}`,
    `minute=${d.getUTCMinutes()}`,
    `second=${d.getUTCSeconds()}`,
    extra,
    '',
  ].join('\r\n');
}

function stateFile(installedAt: number, extra = ''): string {
  const dir = mkdtempSync(join(tmpdir(), 'yuhe-trial-'));
  dirs.push(dir);
  const file = join(dir, 'install.ini');
  writeFileSync(file, marker(installedAt, extra), 'utf8');
  return file;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('TrialLicense', () => {
  it('uses installer time, rounds remaining display up to seconds, and expires at exactly eight hours', () => {
    const installedAt = Date.UTC(2026, 11, 2, 3, 0, 0);
    let now = installedAt;
    const trial = new TrialLicense(stateFile(installedAt), { now: () => now });
    expect(trial.getStatus()).toMatchObject({ state: 'active', remainingSeconds: 28_800 });
    now = installedAt + 1_001;
    expect(trial.getStatus()).toMatchObject({ state: 'active', remainingSeconds: 28_799 });
    now = installedAt + 8 * 60 * 60_000;
    expect(trial.getStatus()).toMatchObject({ state: 'expired', reason: 'elapsed' });
  });

  it('stays expired after close and reopen', () => {
    const installedAt = Date.UTC(2026, 11, 2, 3, 0, 0);
    const file = stateFile(installedAt);
    const now = installedAt + 8 * 60 * 60_000 + 60_000;
    expect(new TrialLicense(file, { now: () => now }).getStatus().state).toBe('expired');
    expect(new TrialLicense(file, { now: () => now }).getStatus().state).toBe('expired');
  });

  it('preserves the original install time when the installer marker is reused', () => {
    const installedAt = Date.UTC(2026, 11, 2, 3, 0, 0);
    const file = stateFile(installedAt);
    const status = new TrialLicense(file, { now: () => installedAt + 30_000 }).getStatus();
    expect(status.installedAt).toBe(installedAt);
    expect(status.expiresAt).toBe(installedAt + 28_800_000);
  });

  it('uses the installer marker creation time before the app has ever launched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yuhe-trial-'));
    dirs.push(dir);
    const file = join(dir, 'install.ini');
    writeFileSync(file, '[Trial]\r\nschemaVersion=2\r\nsource=fileCreationTime\r\n', 'utf8');
    const createdAt = Math.trunc(statSync(file).birthtimeMs);
    const trial = new TrialLicense(file, { now: () => createdAt + 1_000 });
    expect(trial.getStatus()).toMatchObject({ state: 'active', installedAt: createdAt });
  });

  it('permanently expires after a material clock rollback', () => {
    const installedAt = Date.UTC(2026, 11, 2, 3, 0, 0);
    const file = stateFile(installedAt, `lastSeenAt=${installedAt + 5 * 60_000}`);
    let now = installedAt + 2 * 60_000;
    const trial = new TrialLicense(file, { now: () => now });
    expect(trial.getStatus()).toMatchObject({ state: 'expired', reason: 'clock-rollback' });
    now = installedAt + 6 * 60_000;
    expect(new TrialLicense(file, { now: () => now }).getStatus()).toMatchObject({
      state: 'expired',
      reason: 'clock-rollback',
    });
  });

  it('fails closed for a missing or corrupt installer record', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yuhe-trial-'));
    dirs.push(dir);
    expect(new TrialLicense(join(dir, 'missing.ini')).getStatus()).toMatchObject({
      state: 'expired',
      reason: 'missing-install-record',
    });
    const corrupt = join(dir, 'corrupt.ini');
    writeFileSync(corrupt, '[Trial]\nyear=oops\n', 'utf8');
    expect(new TrialLicense(corrupt).getStatus()).toMatchObject({
      state: 'expired',
      reason: 'invalid-install-record',
    });
  });
});
