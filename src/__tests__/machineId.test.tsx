// @vitest-environment jsdom
// One id per machine (0.7.1): routes, replies and runner.* events name a
// machine by its con_ id, and a run_ id in a path answers 404. Each runner
// row carries the machine id as both id and machine. A waiting sign-in
// (lgn_) carries the machine id it asks to sign in as; approving it moves a
// machine already listed with that id to the new sign-in.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveDataSource } from '../data/LiveDataSource';
import { PendingMachine, RunnerInfo } from '../types';
import { click, flush, MachinesView, render, unmountAll } from './helpers';

const BASE = 'http://cockpit.test';
const now = () => new Date().toISOString();

// A runner row as GET /api/v0/runners answers it from 0.7.1.
const runner = (id: string, name: string, online: boolean): RunnerInfo => ({
  id,
  machine: id,
  name,
  role: 'runner',
  online,
  last_seen: now(),
  enrolled: now(),
  capacity: 4,
  labels: [],
  harnesses: [],
  folders: [],
});
const BOX = runner('con_0123456789abcdef', 'box', false);
const MAC = runner('con_fedcba9876543210', 'mac', true);

// A pending row as GET /api/v0/runners answers it from 0.7.1.
const waiting = (machine?: string): PendingMachine =>
  ({
    id: 'lgn_00112233aabbccdd',
    ...(machine ? { machine } : {}),
    name: 'box-again',
    os: 'linux',
    arch: 'arm64',
    labels: [],
    asked: now(),
    expires: new Date(Date.now() + 15 * 60_000).toISOString(),
  }) as PendingMachine;

const actions = () => ({ approve: vi.fn(async () => {}), refuse: vi.fn(async () => {}), remove: vi.fn(async () => {}) });

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('a waiting machine names its machine id', () => {
  it('shows the machine id, and says approving moves the machine listed with it', async () => {
    const a = actions();
    const r = await render(<MachinesView runners={[MAC, BOX]} pending={[waiting(BOX.id)]} error={null} actions={a} />);
    const row = r.container.querySelector('[data-pending="lgn_00112233aabbccdd"]')!;
    expect(row.getAttribute('title')).toBe(BOX.id);
    expect(row.textContent).toContain('moves box');
    await click(row);
    const side = r.container.querySelector('.pg-side')!;
    const machineRow = [...side.querySelectorAll('.pg-kv tr')].find((tr) => tr.firstElementChild?.textContent === 'Machine')!;
    expect(machineRow.querySelector('code')!.textContent).toBe(BOX.id);
    expect(machineRow.textContent).toContain('listed as box: approving moves it to this sign-in');
    // Approve still goes by the sign-in's own id.
    const input = side.querySelector('input[aria-label="Code shown on the machine"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, 'bcdf-ghjk');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click([...side.querySelectorAll('button')].find((b) => b.textContent === 'Approve')!);
    await flush();
    expect(a.approve).toHaveBeenCalledWith('lgn_00112233aabbccdd', 'bcdf-ghjk');
  });

  it('a new machine shows its id and moves nothing', async () => {
    const r = await render(<MachinesView runners={[MAC]} pending={[waiting('con_aaaaaaaaaaaaaaaa')]} error={null} actions={actions()} />);
    const row = r.container.querySelector('[data-pending]')!;
    expect(row.textContent).not.toContain('moves');
    await click(row);
    const side = r.container.querySelector('.pg-side')!;
    expect(side.textContent).toContain('con_aaaaaaaaaaaaaaaa');
    expect(side.textContent).not.toContain('approving moves');
  });

  it('a request that named no machine shows no Machine row', async () => {
    const r = await render(<MachinesView runners={[]} pending={[waiting()]} error={null} actions={actions()} />);
    const side = r.container.querySelector('.pg-side')!;
    expect([...side.querySelectorAll('.pg-kv td:first-child')].map((td) => td.textContent)).not.toContain('Machine');
  });
});

describe('a runner is named by its machine id', () => {
  it('the detail shows the one id once, as Machine', async () => {
    const r = await render(<MachinesView runners={[MAC]} error={null} />);
    const side = r.container.querySelector('.pg-side')!;
    const keys = [...side.querySelectorAll('.pg-kv td:first-child, .grid td:first-child')].map((td) => td.textContent);
    expect(keys).toContain('Machine');
    expect(keys).not.toContain('Id');
    expect(side.querySelectorAll('code').length).toBe([...side.querySelectorAll('code')].filter((c) => c.textContent === MAC.id).length);
  });

  it('every runner route takes the id the list gives, con_', async () => {
    const paths: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const u = new URL(input);
        paths.push(`${init?.method ?? 'GET'} ${u.pathname}`);
        if (u.pathname === '/api/v0/runners') return new Response(JSON.stringify({ runners: [BOX], pending: [], delegated: {}, record: null }));
        if (u.pathname.endsWith('/remove')) return new Response(null, { status: 204 });
        return new Response(JSON.stringify(BOX));
      })
    );
    const s = new LiveDataSource({ baseUrl: BASE, token: 't' });
    const got = await s.readRunners!();
    const id = got!.runners[0].id;
    await s.setTurnsAtOnce!(id, 3);
    await s.removeRunner!(id);
    expect(paths).toEqual([
      'GET /api/v0/runners',
      `PUT /api/v0/runners/${BOX.id}/turns-at-once`,
      `POST /api/v0/runners/${BOX.id}/remove`,
    ]);
  });
});
