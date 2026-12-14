import { describe, expect, it } from 'vitest';
import {
  buildReplayCommand,
  normalizeReplayReport,
  parseReplayRequest,
  summarizeCase,
} from '../src/core/replay.js';

describe('parseReplayRequest', () => {
  const now = new Date('2026-12-13T16:10:54Z');

  it('defaults to all cases, one semantic strict run', () => {
    expect(parseReplayRequest({}, now)).toEqual({
      cases: [],
      repeat: 1,
      mode: 'semantic',
      strict: true,
      reportFile: '20261213-161054-studio.json',
    });
  });

  it('refuses names that could leave the case dir, and bad options', () => {
    expect(parseReplayRequest({ cases: ['../x'] })).toMatch(/invalid case/);
    expect(parseReplayRequest({ cases: ['a b'] })).toMatch(/invalid case/);
    expect(parseReplayRequest({ cases: 'a' })).toMatch(/array/);
    expect(parseReplayRequest({ repeat: 0 })).toMatch(/repeat/);
    expect(parseReplayRequest({ repeat: 21 })).toMatch(/repeat/);
    expect(parseReplayRequest({ mode: 'x' })).toMatch(/mode/);
  });
});

describe('buildReplayCommand', () => {
  it('replays the chosen case files', () => {
    const cmd = buildReplayCommand({
      cases: ['login', 'pay.v2'],
      repeat: 3,
      mode: 'interactive',
      strict: false,
      reportFile: 'r.json',
    });
    expect(cmd).toBe(
      "'sandboxd' 'replay' '-repeat' '3' '-mode' 'interactive' '-strict=false' '-out' " +
        "'.sandbox/replay/reports/r.json' '.sandbox/replay/cases/login.json' '.sandbox/replay/cases/pay.v2.json'",
    );
  });

  it('replays the whole case dir when no case is chosen', () => {
    const cmd = buildReplayCommand({ cases: [], repeat: 1, mode: 'semantic', strict: true, reportFile: 'r.json' });
    expect(cmd.endsWith("'.sandbox/replay/cases'")).toBe(true);
  });
});

describe('summarizeCase', () => {
  it('lists steps by label and the mock mode', () => {
    const info = summarizeCase('demo.json', {
      name: 'other',
      app: { url: 'http://app/' },
      env: { clock: '2026-01-01T09:00:00+08:00', network: { mode: 'replay', dir: 'x' } },
      steps: [
        { ref: 'assets.search', action: 'setValue', label: '搜索' },
        { ref: 'loader', action: 'press' },
      ],
      created: '2026-12-13T16:10:54Z',
    });
    expect(info).toEqual({
      name: 'demo',
      file: 'demo.json',
      url: 'http://app/',
      stepCount: 2,
      steps: ['搜索 · setValue', 'loader · press'],
      networkMode: 'replay',
      clock: '2026-01-01T09:00:00+08:00',
      created: '2026-12-13T16:10:54Z',
    });
    expect(summarizeCase('x.json', [])).toBeNull();
  });
});

describe('normalizeReplayReport', () => {
  it('keeps runs, failing steps, misses and a safe screenshot path', () => {
    const rep = normalizeReplayReport('r.json', {
      ok: false,
      mode: 'semantic',
      strict: true,
      repeat: 2,
      passed: 1,
      failed: 1,
      started: '2026-12-13T16:10:54Z',
      summary: { demo: { runs: 2, passed: 1, stable: false } },
      runs: [
        { case: 'demo', run: 1, ok: true, steps: [{ index: 0, ref: 'a', action: 'press', ok: true, duration_ms: 5 }],
          network: { config: { mode: 'replay' }, served: 1 }, duration_ms: 50 },
        { case: 'demo', run: 2, ok: false, error: 'step 2: no fixture',
          steps: [{ index: 0, ok: true }, { index: 1, ref: 'b', action: 'press', ok: false, error: 'no fixture',
            network_misses: [{ method: 'GET', url: 'http://app/api' }] }],
          network: { config: { mode: 'replay' }, misses: [{ method: 'GET', url: 'http://app/api' }] },
          screenshot: '/workspace/.sandbox/replay/reports/x-shots/demo-2.png' },
        'junk',
      ],
    });
    expect(rep?.cases).toEqual([{ name: 'demo', runs: 2, passed: 1, stable: false }]);
    expect(rep?.runs).toHaveLength(2);
    const bad = rep!.runs[1];
    expect(bad.ok).toBe(false);
    expect(bad.screenshot).toBe('.sandbox/replay/reports/x-shots/demo-2.png');
    expect(bad.steps[1].misses).toEqual(['GET http://app/api']);
    expect(bad.misses).toEqual(['GET http://app/api']);
    expect(normalizeReplayReport('r.json', { runs: 'x' })).toBeNull();
  });

  it('drops a screenshot path that escapes the workspace', () => {
    const rep = normalizeReplayReport('r.json', { runs: [{ case: 'a', screenshot: '/workspace/../etc/passwd' }] });
    expect(rep?.runs[0].screenshot).toBeUndefined();
  });
});
