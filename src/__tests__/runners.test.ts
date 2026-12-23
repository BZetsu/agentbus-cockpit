// The runners as the machine-actions framework gives them: GET
// /api/v0/runners carries record (control's record size), each row carries
// folders and generation.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveDataSource } from '../data/LiveDataSource';
import { RunnerInfo } from '../types';

const BASE = 'http://cockpit.test';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const row = (id: string, generation?: number, extra: Partial<RunnerInfo> = {}): RunnerInfo => ({
  id,
  name: id,
  role: 'runner',
  online: true,
  last_seen: '2026-12-17T08:00:00Z',
  labels: [],
  harnesses: [],
  ...(generation !== undefined ? { generation } : {}),
  ...extra,
});

const RECORD = {
  data_folder: '/Users/ana/.agentbus',
  file_bytes: 2048,
  used_bytes: 1024,
  reusable_bytes: 1024,
  growth_per_day: null,
  measured_since: null,
  free_disk_bytes: 50_000_000_000,
  low_disk: false,
};

afterEach(() => vi.unstubAllGlobals());

describe('readRunners', () => {
  it("readRunners keeps each row's folders and generation, and the record", async () => {
    const folders = [{ ref: 'fld_00000000000000a1', name: 'app', machine: 'con_a', runner: 'run_a' }];
    vi.stubGlobal('fetch', vi.fn(async () => json({ runners: [row('run_a', 7, { folders })], pending: [], record: RECORD })));
    const got = await new LiveDataSource({ baseUrl: BASE, token: 't' }).readRunners();
    expect(got?.record).toEqual(RECORD);
    expect(got?.runners[0].generation).toBe(7);
    expect(got?.runners[0].folders).toEqual(folders);
  });

  it('a record control cannot read is null; an older service sends none', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ runners: [], pending: [], record: null })));
    expect((await new LiveDataSource({ baseUrl: BASE, token: 't' }).readRunners())?.record).toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => json({ runners: [], pending: [] })));
    expect(await new LiveDataSource({ baseUrl: BASE, token: 't' }).readRunners()).toEqual({ runners: [], pending: [] });
  });
});
