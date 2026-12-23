// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { AgentsColumn } from '../components/AgentsColumn';
import { NewSessionDialog } from '../components/NewSessionDialog';
import { useRunners } from '../components/RunnersList';
import { ReplayDataSource } from '../data/ReplayDataSource';
import { pageOf, tabOf } from '../page';
import { ApiTurn } from '../data/jobs';
import { LiveDataSource } from '../data/LiveDataSource';
import { versionLabel } from '../utils/format';
import { RunnerInfo, SavedAgent } from '../types';
import { ev, flush, jsonl, MachinesView, render } from './helpers';

// The rows below are timed from now, and read as "3 min ago": the date stands
// still from here on, so they read the same however slow the run.
vi.useFakeTimers({ toFake: ['Date'] });

const runners: RunnerInfo[] = [
  {
    id: 'run_a',
    name: 'mac',
    role: 'runner',
    online: true,
    last_seen: new Date().toISOString(),
    labels: [],
    harnesses: [
      { name: 'claude', found: true, version: '2.1.319' },
      { name: 'codex', found: false },
    ],
  },
  { id: 'run_b', name: 'mac', role: 'connector', online: true, last_seen: new Date().toISOString(), labels: [], harnesses: [] },
  { id: 'run_c', name: 'box', role: 'runner', online: false, last_seen: new Date(Date.now() - 3 * 60_000).toISOString(), labels: [], harnesses: [] },
];

const link = (c: HTMLElement, text: string) =>
  [...c.querySelectorAll('a')].find((a) => a.textContent?.trim().startsWith(text)) as HTMLAnchorElement | undefined;

// A click as a browser sends it: cancelable, so a link the cockpit follows
// itself is not also followed by the page.
async function click(el: Element | null | undefined): Promise<void> {
  if (!el) throw new Error('nothing to click');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
  });
}

afterEach(() => {
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

describe('the pages', () => {
  it('names a page by its path, and any other path is the cockpit', () => {
    // Machines is its own page; the old Runners address opens it.
    expect(pageOf('/machines')).toBe('machines');
    expect(pageOf('/runners')).toBe('machines');
    expect(pageOf('/settings/')).toBe('settings');
    // Machines is no Settings tab.
    expect(tabOf('#machines')).toBe('agents');
    expect(tabOf('')).toBe('agents');
    expect(tabOf('#runners')).toBe('agents');
    expect(pageOf('/')).toBe('cockpit');
    expect(pageOf('/sessions/x')).toBe('cockpit');
  });
});

describe('the machines on the Machines tab', () => {
  it('shows each machine with a dot, when it was last seen, and the CLIs logged in', async () => {
    const list: RunnerInfo[] = [
      { ...runners[0], harnesses: [{ name: 'claude', found: true, version: '2.1.319', login: 'yes' }, { name: 'codex', found: true, login: 'no' }] },
      runners[1],
      runners[2],
    ];
    const r = await render(<MachinesView runners={list} error={null} />);
    const rows = Array.from(r.container.querySelectorAll('[aria-label="Machines"] tbody tr'));
    expect(rows.map((x) => x.getAttribute('data-runner'))).toEqual(['run_a', 'run_b', 'run_c']);
    expect(rows[0].querySelector('.rn-dot.online')).not.toBeNull();
    expect(rows[0].textContent).toContain('online');
    expect(rows[0].textContent).toContain('Claude Code');
    expect(rows[0].textContent).not.toContain('Codex');
    expect(rows[1].textContent).toContain('connector');
    expect(rows[2].querySelector('.rn-dot.offline')).not.toBeNull();
    expect(rows[2].textContent).toContain('3 min ago');
    expect(rows[2].textContent).toContain('none');
    r.unmount();
  });

  it('reads the list, and holds the API’s words on an error', async () => {
    let got: ReturnType<typeof useRunners> | undefined;
    const Probe = ({ load }: { load?: () => Promise<RunnerInfo[] | null> }) => {
      got = useRunners(load);
      return <MachinesView {...got} />;
    };
    const ok = await render(<Probe load={async () => runners} />);
    await flush();
    expect(got!.runners).toHaveLength(3);
    ok.unmount();
    const none = await render(<Probe />);
    await flush();
    expect(got!.runners).toBeNull();
    expect(none.container.textContent).toContain('This service keeps no machines.');
    none.unmount();
    const bad = await render(
      <Probe
        load={async () => {
          throw new Error('the token is not valid');
        }}
      />
    );
    await flush();
    expect(bad.container.querySelector('.form-error')!.textContent).toBe('the token is not valid');
    bad.unmount();
  });
});

describe('turns at once on each machine row', () => {
  const m = (over: Partial<RunnerInfo>): RunnerInfo => ({ ...runners[0], capacity: 5, capacity_set: false, delegated: { at_once: 5, busy: 2, waiting: 1 }, ...over });
  async function type(el: Element | null, value: string) {
    if (!el) throw new Error('no input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('shows the number, busy and waiting, with no default marker', async () => {
    const r = await render(<MachinesView runners={[m({})]} error={null} setTurnsAtOnce={vi.fn()} />);
    const row = r.container.querySelector('[data-runner="run_a"]')!;
    expect((row.querySelector('input[aria-label="Turns at once on mac"]') as HTMLInputElement).value).toBe('5');
    expect(row.textContent).not.toContain('(default)');
    const cells = [...row.querySelectorAll('td')].map((x) => x.textContent);
    expect(cells.slice(-2)).toEqual(['2', '1']);
    // Nothing typed: no Save, and no Default (it is the default).
    expect([...row.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['mac']);
  });

  it('saves a new number with one PUT, refuses one out of range, and returns to the default', async () => {
    const set = vi.fn(async () => ({}));
    const reload = vi.fn();
    const r = await render(<MachinesView runners={[m({})]} error={null} setTurnsAtOnce={set} reload={reload} />);
    const input = r.container.querySelector('input[aria-label="Turns at once on mac"]');
    await type(input, '65');
    expect(r.container.querySelector('[data-runner="run_a"] .form-error')!.textContent).toBe('1 to 64.');
    expect((r.container.querySelector('.rn-atonce-save') as HTMLButtonElement).disabled).toBe(true);
    await type(input, '12');
    await click(r.container.querySelector('.rn-atonce-save'));
    await flush();
    expect(set).toHaveBeenCalledWith('run_a', 12);
    expect(reload).toHaveBeenCalled();
    // A value set on the row offers Default, which sends null.
    await act(async () => r.root.render(<MachinesView runners={[m({ capacity: 12, capacity_set: true })]} error={null} setTurnsAtOnce={set} reload={reload} />));
    expect((r.container.querySelector('input[aria-label="Turns at once on mac"]') as HTMLInputElement).value).toBe('12');
    await click(r.container.querySelector('.rn-atonce-default'));
    await flush();
    expect(set).toHaveBeenLastCalledWith('run_a', null);
  });

  it('shows the API’s words when the PUT is refused', async () => {
    const set = vi.fn(async () => {
      throw new Error('turns_at_once must be 1 to 64, or null');
    });
    const r = await render(<MachinesView runners={[m({})]} error={null} setTurnsAtOnce={set} />);
    await type(r.container.querySelector('input[aria-label="Turns at once on mac"]'), '3');
    await click(r.container.querySelector('.rn-atonce-save'));
    await flush();
    expect(r.container.querySelector('[data-runner="run_a"] .form-error')!.textContent).toBe('turns_at_once must be 1 to 64, or null');
  });

  it('the live source sends PUT /api/v0/runners/{id}/turns-at-once', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string, init?: RequestInit) => {
      calls.push([u, init]);
      return new Response(JSON.stringify(m({ capacity: 3, capacity_set: true })), { status: 200 });
    }));
    const src = new LiveDataSource({ baseUrl: 'http://127.0.0.1:8787', token: 'tok' });
    expect((await src.setTurnsAtOnce('run_a', 3)).capacity).toBe(3);
    await src.setTurnsAtOnce('run_a', null);
    vi.unstubAllGlobals();
    expect(calls.map(([u, i]) => `${i?.method} ${u.replace('http://127.0.0.1:8787', '')} ${i?.body}`)).toEqual([
      'PUT /api/v0/runners/run_a/turns-at-once {"turns_at_once":3}',
      'PUT /api/v0/runners/run_a/turns-at-once {"turns_at_once":null}',
    ]);
  });
});

describe('the picked machine', () => {
  const full: RunnerInfo = {
    ...runners[0],
    capacity: 4,
    os: 'darwin',
    arch: 'arm64',
    labels: ['gpu'],
    enrolled: '2026-11-11T09:00:03Z',
    inventory: { cpus: 10 },
    copies: { overlay: false, overlay_why: 'no overlay support on this filesystem' },
    harnesses: [
      { name: 'claude', found: true, version: '2.1.319', login: 'yes', since: new Date(Date.now() - 5 * 60_000).toISOString() },
      { name: 'codex', found: true, version: '0.164.0', login: 'unknown', reason: 'stale' },
      { name: 'agy', found: false, login: 'unknown', reason: 'not_installed' },
    ],
  };
  const turn = (t: Partial<ApiTurn>): ApiTurn => ({ id: 't', session: 's', agent: 'claude', folder: '', prompt: '', state: 'submitted', ...t });

  it('shows the first machine, and another on a click, with only what it reported', async () => {
    const r = await render(<MachinesView runners={[full, runners[1], runners[2]]} error={null} />);
    const side = () => r.container.querySelector('.pg-side')!;
    expect(r.container.querySelector('[aria-label="Machines"] tr.sel')!.getAttribute('data-runner')).toBe('run_a');
    expect(side().querySelector('.colhead')!.textContent).toBe('macmachine');
    const t = side().textContent!;
    expect(t).toContain('online');
    // Each CLI by its product name, with its login and why it is unknown.
    const cli = (h: string) => side().querySelector(`.rn-harnesses [data-harness="${h}"]`)!.textContent!;
    expect(cli('claude')).toContain('Claude Code');
    expect(cli('claude')).toContain('2.1.319');
    expect(cli('claude')).toContain('yes');
    expect(cli('claude')).toContain('5 min ago');
    expect(cli('codex')).toContain('unknown · stale');
    expect(side().querySelector('.rn-harnesses tr.off')!.textContent).toContain('Antigravity');
    expect(side().querySelector('.rn-harnesses tr.off')!.textContent).toContain('not installed');
    // The copy method, read only.
    expect(side().querySelector('[data-key="copies.overlay"]')!.textContent).toBe('Overlay copiesno · no overlay support on this filesystem');
    expect(t).toContain('darwin arm64');
    expect(t).toContain('gpu');
    // A connector has no CLIs; an offline machine says when it was last seen.
    await click(r.container.querySelector('[data-runner="run_b"] .rn-name'));
    expect(side().querySelector('.colhead')!.textContent).toBe('macconnector');
    expect(side().querySelector('.rn-harnesses')).toBeNull();
    expect(side().textContent).toContain('takes no work.');
    await click(r.container.querySelector('[data-runner="run_c"]'));
    expect(side().textContent).toContain('offline');
    expect(side().textContent).toContain('last seen 3 min ago');
    expect(side().textContent).toContain('not reported yet');
  });

  it('shows each folder on the machine with its copy method and why its report is stale', async () => {
    const folders = [
      { ref: 'fld_0000000000000001', name: 'app', machine: 'con_8a7b6c5d4e3f2a10', method: 'clone', fallback: 'copy', reason: 'stale', used: new Date(Date.now() - 5 * 60_000).toISOString(), missing: false },
      { ref: 'fld_0000000000000002', name: 'web', machine: 'con_8a7b6c5d4e3f2a10', missing: false },
      { ref: 'fld_0000000000000003', name: 'elsewhere', machine: 'con_0000000000000009', method: 'overlay', missing: false },
      { ref: 'fld_0000000000000004', name: 'gone', machine: 'con_8a7b6c5d4e3f2a10', method: 'clone', fallback: 'copy', used: new Date(Date.now() - 5 * 60_000).toISOString(), missing: true },
    ];
    const r = await render(<MachinesView runners={[{ ...full, machine: 'con_8a7b6c5d4e3f2a10' }]} error={null} folders={folders} />);
    expect([...r.container.querySelectorAll('.rn-folders thead th')].map((x) => x.textContent)).toEqual(['Folder', 'Method', 'Last used']);
    const rows = [...r.container.querySelectorAll('.rn-folders tbody tr')];
    expect(rows.map((x) => x.getAttribute('data-folder'))).toEqual(['fld_0000000000000001', 'fld_0000000000000002', 'fld_0000000000000004']);
    expect(rows[0].textContent).toContain('clone · else copy · stale');
    expect(rows[0].textContent).toContain('5 min ago');
    expect(rows[1].textContent).toContain('not reported');
    expect(rows[1].querySelector('td.t')!.textContent).toBe('—');
    // A missing folder says so in place of how it is copied, and no remove control.
    expect(rows[2].children[1].textContent).toBe('folder missing');
    expect(rows[2].textContent).not.toContain('clone');
    expect(rows[2].querySelector('button')).toBeNull();
  });

  it('leaves a missing folder out of New session', async () => {
    const folders = [
      { ref: 'fld_0000000000000001', name: 'app', used: new Date().toISOString(), missing: false },
      { ref: 'fld_0000000000000004', name: 'gone', used: new Date().toISOString(), missing: true },
    ];
    const paths = new Map([
      ['fld_0000000000000001', '/w/app'],
      ['fld_0000000000000004', '/w/gone'],
    ]);
    // Offered neither as a recent path nor, with no recent path, as a listed folder.
    for (const recent of [['/w/gone', '/w/app'], []]) {
      const r = await render(
        <NewSessionDialog
          loadAgents={async () => [{ id: 'claude', name: 'Claude Code', harness: 'claude' } as SavedAgent]}
          folders={folders}
          folderPaths={paths}
          recentFolders={() => recent}
          onStart={async () => {}}
          onClose={() => {}}
        />
      );
      await flush();
      const picks = [...r.container.querySelectorAll('.nd-recent button')].map((b) => b.textContent);
      expect(picks.some((t) => t?.includes('app'))).toBe(true);
      expect(picks.some((t) => t?.includes('gone'))).toBe(false);
      r.unmount();
    }
  });

  it('says a machine runs an older AgentBus', async () => {
    const r = await render(<MachinesView runners={[{ ...full, older_protocol: 10 }]} error={null} />);
    expect(r.container.querySelector('[data-runner="run_a"]')!.textContent).toContain('runs an older AgentBus');
    expect(r.container.querySelector('.pg-side')!.textContent).toContain('This machine runs an older AgentBus. It takes no work until it is updated there.');
  });

  it('shows the machine a session names, with no boilerplate about what a runner is', async () => {
    const r = await render(<MachinesView runners={[{ ...full, machine: 'con_8a7b6c5d4e3f2a10' }]} error={null} />);
    const machine = [...r.container.querySelectorAll('.pg-side .pg-kv tr')].find((x) => x.textContent!.startsWith('Machine'))!;
    expect(machine.textContent).toBe('Machinecon_8a7b6c5d4e3f2a10');
    expect(r.container.textContent).not.toContain('One runner per machine.');
    expect(r.container.textContent).not.toContain("This machine's one program");
    expect(r.container.textContent).not.toContain('A connector owns');
  });

  it('shows the queue by session fact, never a turn\'s prompt (a list view carries facts only)', async () => {
    // Every turn carries a prompt that must never reach the screen: the queue
    // is built from GET /turns (facts only), so it names a turn by its session
    // -- its title where the cockpit has it, else the id -- and its agent.
    const turns = [
      turn({ id: 'q1', session: 's1', prompt: 'MUST NOT RENDER', ahead: 2, asked: new Date(Date.now() - 120_000).toISOString() }),
      turn({ id: 'q2', session: 's2', prompt: 'MUST NOT RENDER', ahead: 0 }),
      turn({ id: 'r1', session: 's1', prompt: 'MUST NOT RENDER', state: 'working', number: 3 }),
      turn({ id: 'f1', session: 's1', prompt: 'MUST NOT RENDER', state: 'completed' }),
    ];
    const titleOf = (s: string) => (s === 's1' ? 'The login fix' : undefined);
    const r = await render(<MachinesView runners={runners} error={null} queue={{ turns, error: null, titleOf }} />);
    const q = r.container.querySelector('.rn-queue-all')!;
    // Two groups, each under its heading.
    expect([...q.querySelectorAll('.pg-ctl-h')].map((x) => x.textContent)).toEqual(['Waiting', 'Running now']);
    const waiting = q.querySelector('[aria-label="Waiting"]')!;
    expect([...waiting.querySelectorAll('[data-turn]')].map((x) => x.getAttribute('data-turn'))).toEqual(['q1', 'q2']);
    expect(waiting.querySelector('[data-turn="q1"]')!.textContent).toContain('2 earlier turns of its session');
    expect(waiting.querySelector('[data-turn="q1"]')!.textContent).toContain('2 min ago');
    expect(waiting.querySelector('[data-turn="q2"]')!.textContent).toContain('for a free runner');
    const running = q.querySelector('[aria-label="Running"]')!;
    expect(running.textContent).toContain('turn 3');
    expect(waiting.querySelector('[data-turn="q1"]')!.textContent).toContain('The login fix');
    expect(waiting.querySelector('[data-turn="q2"]')!.textContent).toContain('s2');
    // The rule, pinned: no prompt or reply from the list ever renders here.
    expect(r.container.textContent).not.toContain('MUST NOT RENDER');
    r.unmount();
    const none = await render(<MachinesView runners={runners} error={null} />);
    expect(none.container.querySelector('.rn-queue-all')!.textContent).toContain('This service keeps no queue.');
    none.unmount();
    const empty = await render(<MachinesView runners={runners} error={null} queue={{ turns: [], error: null }} />);
    expect(empty.container.querySelector('.rn-queue-all')!.textContent).toContain('No turns waiting.');
    expect(empty.container.querySelector('.rn-queue-all')!.textContent).toContain('No turns running.');
  });
});

describe('the AgentBus card', () => {
  it('names a release by its version, and a dev build by its short commit too', () => {
    expect(versionLabel({ version: '0.5.0', commit: '5fea80b5aaaabbbb', modified: false })).toBe('0.5.0');
    expect(versionLabel({ version: 'dev', commit: '12874bdeabbcdc22', modified: false })).toBe('12874bd');
    expect(versionLabel({ version: 'dev', commit: '12874bdeabbcdc22', modified: true })).toBe('12874bd+');
    expect(versionLabel({ version: 'dev' })).toBe('');
  });

  it('reads GET /api/v0/version with the token', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ version: 'dev', commit: 'abc', modified: false }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const src = new LiveDataSource({ baseUrl: 'http://127.0.0.1:8787', token: 'tok' });
    expect(await src.getVersion()).toEqual({ version: 'dev', commit: 'abc', modified: false });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8787/api/v0/version');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer tok');
    vi.unstubAllGlobals();
  });

  it('shows the version on the card at the foot, which sits outside the scrolling list', async () => {
    const src = Object.assign(new ReplayDataSource(jsonl([ev({ seq: 1, session: 'st', kind: 'session.registered', agent: 'claude', folder: '/w' })])), {
      listRunners: vi.fn(async () => runners),
      getVersion: vi.fn(async () => ({ version: 'dev', commit: '12874bdeabbcdc22', modified: false })),
    });
    const r = await render(<App dataSource={src} />);
    await flush();
    await flush();
    expect(src.getVersion).toHaveBeenCalledTimes(1);
    const col = r.container.querySelector('#agents')!;
    expect(col.querySelector('.bus-card .bc-v')!.textContent).toBe('12874bd');
    // Inline, right after the name: "AgentBus 12874bd", no line of its own.
    expect(col.querySelector('.bus-card .brand')!.textContent).toBe('AgentBus 12874bd');
    // The column is its header, the list that scrolls, then the foot: the
    // links and the card are never inside the list.
    expect([...col.children].map((x) => x.className)).toEqual(['colhead', 'colbody', 'brand-foot']);
    expect(col.querySelector('.colbody .brand-foot, .colbody .side-links, .colbody .bus-card')).toBeNull();
    expect(col.querySelector('.brand-foot .side-links')).not.toBeNull();
  });

  it('shows no version when the source has none', async () => {
    const a = await render(<AgentsColumn agents={[]} selectedAgentId={null} onSelectAgent={() => {}} />);
    expect(a.container.querySelector('.bc-v')).toBeNull();
  });
});

describe('the links at the foot of the Agents column', () => {
  it('shows Machines and Settings only when the source has them, and no Runners row', async () => {
    const onSettings = vi.fn();
    const onMachines = vi.fn();
    const a = await render(<AgentsColumn agents={[]} selectedAgentId={null} onSelectAgent={() => {}} onMachines={onMachines} onSettings={onSettings} />);
    expect(link(a.container, 'Runners')).toBeUndefined();
    expect([...a.container.querySelectorAll('.side-links .side-link')].map((x) => x.textContent)).toEqual(['Cockpit', 'Machines', 'Settings', 'Feedback']);
    const machinesLink = link(a.container, 'Machines')!;
    expect(machinesLink.getAttribute('href')).toBe('/machines');
    await click(machinesLink);
    expect(onMachines).toHaveBeenCalledTimes(1);
    const settingsLink = link(a.container, 'Settings')!;
    expect(settingsLink.getAttribute('href')).toBe('/settings');
    await click(settingsLink);
    expect(onSettings).toHaveBeenCalledTimes(1);
    a.unmount();
    const b = await render(<AgentsColumn agents={[]} selectedAgentId={null} onSelectAgent={() => {}} />);
    expect(link(b.container, 'Settings')).toBeUndefined();
    // The current page's row stays, marked; Feedback is the one link every cockpit has.
    expect([...b.container.querySelectorAll('.side-links .side-link')].map((x) => x.textContent)).toEqual(['Cockpit', 'Feedback']);
    const here = b.container.querySelector('.side-links [aria-current="page"]')!;
    expect(here.textContent).toBe('Cockpit');
    expect(here.tagName).toBe('SPAN');
  });

  it('leaves a click with a modifier key to the browser', async () => {
    const onSettings = vi.fn();
    const a = await render(<AgentsColumn agents={[]} selectedAgentId={null} onSelectAgent={() => {}} onSettings={onSettings} />);
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true });
    // The browser would open a new tab; jsdom cannot, so the test stops it here.
    const stop = (e: Event) => e.preventDefault();
    document.addEventListener('click', stop);
    link(a.container, 'Settings')!.dispatchEvent(ev);
    document.removeEventListener('click', stop);
    expect(onSettings).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(true);
  });
});

describe('the Machines page in the app', () => {
  // A source with runners and the settings routes, the policy in memory.
  const source = () => {
    const tagged = <T,>(value: T) => ({ value, etag: '"1"' });
    return Object.assign(new ReplayDataSource(jsonl([ev({ seq: 1, session: 'st', kind: 'session.registered', agent: 'claude', folder: '/w' })])), {
      listRunners: vi.fn(async () => runners.map((r) => ({ ...r, capacity: 4, capacity_set: false }))),
      setTurnsAtOnce: vi.fn(async () => runners[0]),
      getSettings: vi.fn(async () => tagged({ version: 1 })),
      getPolicy: vi.fn(async () => tagged({ allow: [], ask: [], forbid: [], agent_api: { apply: false } })),
      patchPolicy: vi.fn(async () => tagged({})),
      getInstructions: vi.fn(async () => tagged('')),
      putInstructions: vi.fn(async () => tagged('')),
    });
  };
  const onMachinesPage = (r: { container: HTMLElement }) => {
    expect(window.location.pathname + window.location.hash).toBe('/machines');
    expect(r.container.querySelector('#page[aria-label="Machines"]')).not.toBeNull();
    expect(r.container.querySelector('.side-links [aria-current="page"]')!.textContent).toBe('Machines');
    expect(r.container.querySelectorAll('#page table[aria-label="Machines"] tbody tr')).toHaveLength(3);
  };

  it('opens /machines from an old /runners link', async () => {
    window.history.replaceState(null, '', '/runners');
    const r = await render(<App dataSource={source()} />);
    await flush();
    await flush();
    onMachinesPage(r);
  });

  it('opens /machines from an old /settings#machines link', async () => {
    window.history.replaceState(null, '', '/settings#machines');
    const r = await render(<App dataSource={source()} />);
    await flush();
    await flush();
    onMachinesPage(r);
    expect(r.container.querySelector('#page[aria-label="Settings"]')).toBeNull();
  });

  it('shows Turns at once on each machine row, and the queue at /machines#queue', async () => {
    window.history.replaceState(null, '', '/machines');
    const r = await render(<App dataSource={source()} />);
    await flush();
    await flush();
    onMachinesPage(r);
    // Each machine that runs turns has its box on its own row; a connector has none.
    expect(r.container.querySelector('[data-runner="run_a"] input[aria-label="Turns at once on mac"]')).not.toBeNull();
    expect(r.container.querySelector('[data-runner="run_c"] input[aria-label="Turns at once on box"]')).not.toBeNull();
    expect(r.container.querySelector('[data-runner="run_b"] input')).toBeNull();
    // The picked machine beside the list.
    expect(r.container.querySelector('.pg-side .rn-detail')).not.toBeNull();
    // Queue is the other view, at its own address.
    await click(r.container.querySelector('.pg-list [data-part="queue"]'));
    expect(window.location.pathname + window.location.hash).toBe('/machines#queue');
    expect(r.container.querySelector('.pg-main .rn-queue-all')).not.toBeNull();
    expect(r.container.querySelector('.pg-side')).toBeNull();
    // Settings is reached from the foot, and holds no machines.
    await click(link(r.container, 'Settings'));
    await flush();
    expect(window.location.pathname).toBe('/settings');
    expect(r.container.querySelector('.pg-list [data-part="machines"]')).toBeNull();
    expect(r.container.querySelector('.rn-machines')).toBeNull();
  });
});

describe('the Sandbox tab', () => {
  it('names the rule that never runs Forbid, as the API does', async () => {
    window.history.replaceState(null, '', '/settings#sandbox');
    const tagged = <T,>(value: T) => ({ value, etag: '"1"' });
    const src = Object.assign(new ReplayDataSource(jsonl([ev({ seq: 1, session: 'st', kind: 'session.registered', agent: 'claude', folder: '/w' })])), {
      getSettings: vi.fn(async () => tagged({ version: 1 })),
      getPolicy: vi.fn(async () => tagged({ allow: [], ask: [], forbid: [], agent_api: { apply: false } })),
      patchPolicy: vi.fn(async () => tagged({})),
      getInstructions: vi.fn(async () => tagged('')),
      putInstructions: vi.fn(async () => tagged('')),
    });
    const r = await render(<App dataSource={src} />);
    await flush();
    await flush();
    const page = r.container.querySelector('#page[aria-label="Settings"]')!;
    expect(page.textContent).toContain('Forbid');
    expect(page.textContent).toContain('Forbid wins, then Ask, then Allow.');
    expect(page.textContent).not.toContain('Refuse');
  });
});

describe('signing a machine in, and removing one', () => {
  const pending = [
    {
      id: 'lgn_0123456789abcdef',
      name: 'vm',
      os: 'linux',
      arch: 'arm64',
      labels: ['agentbus'],
      capacity: 4,
      asked: new Date().toISOString(),
      expires: new Date(Date.now() + 15 * 60_000).toISOString(),
    },
  ];
  async function type(el: Element | null, value: string) {
    if (!el) throw new Error('no input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  const actions = () => ({
    approve: vi.fn(async () => {}),
    refuse: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  });

  it('lists a waiting machine apart, and approves it only with the code typed', async () => {
    const a = actions();
    const reload = vi.fn();
    const r = await render(<MachinesView runners={runners} pending={pending} reload={reload} error={null} actions={a} />);
    const row = r.container.querySelector('[data-pending="lgn_0123456789abcdef"]');
    expect(r.container.querySelector('[aria-label="Waiting for approval"]')!.textContent).toContain('vm');
    await click(row);
    const main = r.container.querySelector('.pg-side')!;
    expect(main.querySelector('.colhead')!.textContent).toBe('vmwaiting for approval');
    expect(main.textContent).toContain('linux arm64');
    expect(main.querySelector('.pg-note')!.textContent).toBe('This machine ran agentbus join. It takes no work until you approve it. Type the code it shows.');
    const approve = [...main.querySelectorAll('button')].find((b) => b.textContent === 'Approve')!;
    expect(approve.disabled).toBe(true);
    await type(main.querySelector('input[aria-label="Code shown on the machine"]'), ' bcdf-ghjk ');
    await click(approve);
    await flush();
    expect(a.approve).toHaveBeenCalledWith('lgn_0123456789abcdef', 'bcdf-ghjk');
    expect(reload).toHaveBeenCalled();
  });

  it('shows the API’s words when the code is wrong, and refuses', async () => {
    const a = actions();
    a.approve.mockRejectedValueOnce(new Error('that is not the code the machine shows'));
    const r = await render(<MachinesView runners={[]} pending={pending} error={null} actions={a} />);
    await click(r.container.querySelector('[data-pending]'));
    const main = r.container.querySelector('.pg-side')!;
    await type(main.querySelector('input'), 'BBBB-BBBB');
    await click([...main.querySelectorAll('button')].find((b) => b.textContent === 'Approve')!);
    await flush();
    expect(main.querySelector('.form-error')!.textContent).toBe('that is not the code the machine shows');
    await click([...main.querySelectorAll('button')].find((b) => b.textContent === 'Refuse')!);
    await flush();
    expect(a.refuse).toHaveBeenCalledWith('lgn_0123456789abcdef');
  });

  it('shows Remove only for a runner offline, after the cockpit\'s own confirm', async () => {
    const a = actions();
    const confirm = vi.spyOn(window, 'confirm');
    const list: RunnerInfo[] = [runners[0], runners[2]];
    const r = await render(<MachinesView runners={list} error={null} actions={a} />);
    const main = () => r.container.querySelector('.pg-side')!;
    expect([...main().querySelectorAll('button')].some((b) => b.textContent === 'Remove')).toBe(false);
    await click(r.container.querySelector('[data-runner="run_c"]'));
    expect(main().textContent).toContain('Offline. Remove takes it off this list.');
    expect(main().textContent).not.toContain('credential');
    await click([...main().querySelectorAll('button')].find((b) => b.textContent === 'Remove')!);
    // It asks first, in the cockpit's own dialog, never the browser's.
    expect(confirm).not.toHaveBeenCalled();
    expect(a.remove).not.toHaveBeenCalled();
    const ask = r.container.querySelector('.rn-remove-ask')!;
    expect(ask.getAttribute('role')).toBe('alertdialog');
    expect(ask.querySelector('.nd-title')!.textContent).toBe('Remove box?');
    await click(ask.querySelector('.confirm-go'));
    await flush();
    expect(a.remove).toHaveBeenCalledWith('run_c');
    confirm.mockRestore();
  });

  it('falls back to the first runner when the picked one leaves the list', async () => {
    const r = await render(<MachinesView runners={runners} pending={pending} error={null} />);
    await click(r.container.querySelector('[data-pending]'));
    expect(r.container.querySelector('.pg-side .colhead')!.textContent).toBe('vmwaiting for approval');
    await act(async () => r.root.render(<MachinesView runners={runners} pending={[]} error={null} />));
    expect(r.container.querySelector('.pg-side .colhead')!.textContent).toBe('macmachine');
  });

  it('shows no buttons for a source that cannot decide', async () => {
    const r = await render(<MachinesView runners={[runners[2]]} pending={pending} error={null} />);
    expect(r.container.querySelectorAll('.pg-side button')).toHaveLength(0);
  });

  it('calls the routes with the token', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const fetch = vi.fn(async (u: string, init?: RequestInit) => {
      calls.push([u, init]);
      if (u.endsWith('/api/v0/runners')) return new Response(JSON.stringify({ runners: [], pending }), { status: 200 });
      return new Response(null, { status: u.endsWith('/approve') ? 200 : 204 });
    });
    vi.stubGlobal('fetch', fetch);
    const src = new LiveDataSource({ baseUrl: 'http://127.0.0.1:8787', token: 'tok' });
    expect((await src.readRunners())!.pending[0].name).toBe('vm');
    await src.approveMachine('lgn_0123456789abcdef', 'BCDF-GHJK');
    await src.refuseMachine('lgn_0123456789abcdef');
    await src.removeRunner('run_c');
    vi.unstubAllGlobals();
    expect(calls.map(([u, i]) => `${i?.method ?? 'GET'} ${u.replace('http://127.0.0.1:8787', '')}`)).toEqual([
      'GET /api/v0/runners',
      'POST /api/v0/runners/pending/lgn_0123456789abcdef/approve',
      'POST /api/v0/runners/pending/lgn_0123456789abcdef/refuse',
      'POST /api/v0/runners/run_c/remove',
    ]);
    expect(calls[1][1]!.body).toBe('{"code":"BCDF-GHJK"}');
    expect((calls[1][1]!.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });
});
