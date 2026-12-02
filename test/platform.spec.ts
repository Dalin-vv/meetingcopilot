import { describe, expect, it } from 'vitest';
import {
  captureKindForPlatform,
  clampWindowOpacity,
  defaultHotkeysForPlatform,
  whisperExecutionProvidersForPlatform,
} from '../shared/platform';

describe('platform defaults', () => {
  it('clamps the main-window opacity to the home-page slider range', () => {
    expect(clampWindowOpacity(0.8)).toBe(0.8);
    expect(clampWindowOpacity(0.2)).toBe(0.5);
    expect(clampWindowOpacity(1.4)).toBe(1);
    expect(clampWindowOpacity(Number.NaN)).toBe(0.94);
  });
  it('uses familiar Command shortcuts on macOS without changing Windows defaults', () => {
    expect(defaultHotkeysForPlatform('darwin')).toEqual({
      toggle: 'Command+B',
      shot: 'Command+Shift+S',
    });
    expect(defaultHotkeysForPlatform('win32')).toEqual({
      toggle: 'Control+B',
      shot: 'Control+Shift+S',
    });
  });

  it('uses Electron loopback only on Windows', () => {
    expect(captureKindForPlatform('win32')).toBe('loopback');
    expect(captureKindForPlatform('darwin')).toBe('input');
    expect(captureKindForPlatform('linux')).toBe('input');
  });

  it('never attempts the Windows DirectML provider on macOS', () => {
    expect(whisperExecutionProvidersForPlatform('win32')).toEqual(['dml', 'cpu']);
    expect(whisperExecutionProvidersForPlatform('darwin')).toEqual(['cpu']);
  });
});
