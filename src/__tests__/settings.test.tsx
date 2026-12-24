// @vitest-environment jsdom
import React, { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { ReplayDataSource } from '../data/ReplayDataSource';
import { ARCHIVE_IDLE_LINE, BUDGET_LINE, PUT_AWAY_LINE, SETTINGS_CONTROLS, SettingsPage, shortWhen } from '../components/SettingsPage';
import { pageOf, SETTINGS_TABS } from '../page';
import { LiveDataSource } from '../data/LiveDataSource';
import { changeOf, flatPolicy, homeFilesOf, isEmpty, lines, nestPolicy, Policy, SettingsApi, SettingsInfo } from '../data/settings';
import { click, ev, flush, jsonl, panelOpen, render, unmountAll, until } from './helpers';

// The policy as GET /api/v0/settings/permissions sends it on 0.6's
// defaults, every value filled, with forbid set.
function policy(): Policy {
  return {
    allow: [],
    ask: [],
    forbid: ['git push'],
    isolation: 'auto',
    home_files: [],
    limits: { max_cost_usd_per_tree: 0 },
    agent_api: { apply: false },
    workspaces: { put_away_after_minutes: 30, archive_idle_days: 7 },
    context: { history_budget: 0.4 },
  };
}

async function setValue(el: Element | null, value: string) {
  if (!el) throw new Error('no field');
  const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// pick opens a part of the page, or anything else by its selector. A tab is
// a link: its click is cancelable, as a browser sends it.
async function pick(c: HTMLElement, sel: string) {
  const el = c.querySelector(sel);
  if (!el) throw new Error('nothing to click');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
  });
}

function button(c: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...c.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
}

// The Cockpit row in the foot nav: the way back from a page, in place of the
// old separate back link.
const cockpitLink = (c: HTMLElement): HTMLElement | undefined =>
  [...c.querySelectorAll('.side-link')].find((el) => el.textContent?.trim() === 'Cockpit') as HTMLElement | undefined;

// A settings API in memory that refuses a stale ETag with 412, as the service
// does. As there, each part has its own ETag, a hash of its content: the
// policy's and the instructions' never stand in for each other. Every answer
// carries the settings version (Settings-Version), one counter for all parts:
// a write answers the version its change made, or the current one when it
// changes nothing. A PATCH writes only the keys it is sent. `changed()`
// stands for a change made elsewhere: it moves the version on.
function fakeApi(info: Partial<SettingsInfo> = {}) {
  const state = {
    info: { version: 3, ...info } as SettingsInfo,
    policy: policy(),
    instructions: 'Be brief.',
  };
  const hash = (s: string) => {
    let h = 0;
    for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
    return (h >>> 0).toString(16);
  };
  const etags = {
    policy: () => `"p-${hash(JSON.stringify(state.policy))}"`,
    instructions: () => `"i-${hash(state.instructions)}"`,
  };
  const changed = () => {
    state.info.version++;
    state.info.changed = '2026-11-12T10:00:00Z';
  };
  const check = (got: string, want: string) => {
    if (got !== want) throw Object.assign(new Error('changed'), { status: 412 });
  };
  const version = () => state.info.version;
  const api = {
    getSettings: vi.fn(async () => ({ value: { ...state.info }, etag: `"${version()}"`, version: version() })),
    getPolicy: vi.fn(async () => ({ value: structuredClone(state.policy), etag: etags.policy(), version: version() })),
    patchPolicy: vi.fn(async (change: Policy, e: string) => {
      check(e, etags.policy());
      const next = nestPolicy({ ...flatPolicy(state.policy), ...flatPolicy(structuredClone(change)) });
      if (JSON.stringify(next) !== JSON.stringify(state.policy)) {
        state.policy = next;
        changed();
      }
      return { value: structuredClone(state.policy), etag: etags.policy(), version: version() };
    }),
    getInstructions: vi.fn(async () => ({ value: state.instructions, etag: etags.instructions(), version: version() })),
    putInstructions: vi.fn(async (t: string, e: string) => {
      check(e, etags.instructions());
      if (t !== state.instructions) {
        state.instructions = t;
        changed();
      }
      return { value: t, etag: etags.instructions(), version: version() };
    }),
  } satisfies SettingsApi;
  return { api, state, etags, changed };
}

afterEach(() => {
  unmountAll();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('a change of the policy', () => {
  it('holds only the keys whose value differs, nested as a policy', () => {
    const read = policy();
    const draft = { ...policy(), isolation: 'copy', limits: { ...read.limits as object, max_depth: 3 }, forbid: ['git push'] };
    expect(changeOf(read, draft)).toEqual({ isolation: 'copy', limits: { max_depth: 3 } });
    expect(isEmpty(changeOf(read, policy()))).toBe(true);
    // A list counts as one value: any change sends the whole list.
    expect(changeOf(read, { ...policy(), forbid: ['git push', 'rm'] })).toEqual({ forbid: ['git push', 'rm'] });
    // A key left out of the draft is not a change.
    expect(changeOf(read, { isolation: 'auto' })).toEqual({});
  });

  it('reads and writes dotted keys', () => {
    expect(flatPolicy({ limits: { max_depth: 2 }, allow: [] })).toEqual({ 'limits.max_depth': 2, allow: [] });
    expect(nestPolicy({ 'limits.max_depth': 2, 'limits.max_jobs_per_turn': 1, allow: ['x'] })).toEqual({
      limits: { max_depth: 2, max_jobs_per_turn: 1 }, allow: ['x'],
    });
  });

  it('reads one entry per line, and the home files as a list', () => {
    expect(lines(' ~/.aws/config \n\n~/.config/gcloud\n')).toEqual(['~/.aws/config', '~/.config/gcloud']);
    expect(homeFilesOf({ home_files: ['~/.aws/config'] })).toEqual(['~/.aws/config']);
    expect(homeFilesOf({})).toEqual([]);
  });
});

describe('the settings routes', () => {
  it('reads the ETag, sends it back in If-Match, and changes keys with PATCH', async () => {
    const seen: { method: string; ifMatch: string | null; body: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      expect(h.get('Authorization')).toBe('Bearer tok');
      seen.push({ method: init?.method ?? 'GET', ifMatch: h.get('If-Match'), body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (input.endsWith('/api/v0/settings/permissions') && init?.method === 'PATCH' && h.get('If-Match') !== '"v1"') {
        return new Response(JSON.stringify({ error: 'the setting changed' }), { status: 412 });
      }
      return new Response(JSON.stringify(input.endsWith('instructions') ? { text: 'hi' } : policy()), {
        status: 200, headers: { ETag: '"v1"' },
      });
    }));
    const src = new LiveDataSource({ baseUrl: 'http://127.0.0.1:8787', token: 'tok' });
    const got = await src.getPolicy();
    expect(got.etag).toBe('"v1"');
    await src.patchPolicy({ forbid: ['git push'] }, got.etag);
    expect(seen[1]).toEqual({ method: 'PATCH', ifMatch: '"v1"', body: { forbid: ['git push'] } });
    await expect(src.patchPolicy({ forbid: ['git push'] }, '"v0"')).rejects.toMatchObject({ status: 412 });
    expect((await src.getInstructions()).value).toBe('hi');
    // No ETag is an error, never a write that overwrites whatever is there.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(policy()), { status: 200 })));
    await expect(src.getPolicy()).rejects.toThrow('agentbus sent no ETag (an older AgentBus, or a proxy that drops it)');
    vi.unstubAllGlobals();
  });
});

describe('the Settings page', () => {
  // Settings holds only what you set: no lead line, nothing live (machines,
  // queue, plan usage), no read-only box, a heading only beside another, and
  // the right column only where a rule needs explaining.
  it('holds only what you set: no lead line, nothing live or read-only, and no tab names another', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    const names: Record<string, string> = {
      sandbox: 'Sandbox', agents: 'Agents', limits: 'Limits',
      context: 'Context', advanced: 'Advanced',
    };
    const sides: string[] = [];
    for (const tab of SETTINGS_TABS) {
      await pick(container, `[data-part="${tab}"]`);
      await flush();
      expect(container.querySelector('.pg-lead'), tab).toBeNull();
      // Nothing live: no machines, no queue, no plan usage, no meter.
      expect(container.querySelector('.rn-machines, .rn-queue-all, [aria-label="Plan usage"], [role="meter"]'), tab).toBeNull();
      expect(container.textContent, tab).not.toMatch(/Turns at once|Plan usage|Always off/);
      // No read-only box.
      expect(container.querySelector('textarea[readonly], input[readonly], [aria-label="Saved policy"]'), tab).toBeNull();
      expect(container.querySelector('textarea:disabled, input:disabled'), tab).toBeNull();
      // The tab's own columns, not the tab list or the foot nav.
      const text = [...container.querySelectorAll('.pg-main, .pg-side')].map((x) => x.textContent).join(' ');
      for (const other of SETTINGS_TABS.filter((t) => t !== tab)) {
        expect(new RegExp(`\\b${names[other]}\\b`).test(text), `${tab} names ${names[other]}`).toBe(false);
      }
      expect(container.querySelector('.pg-main a[href^="/settings"], .pg-side a[href^="/settings"]'), tab).toBeNull();
      // A heading never stands alone.
      expect(container.querySelectorAll('.pg-main .pg-ctl-h').length, tab).not.toBe(1);
      if (container.querySelector('.pg-side')) sides.push(tab);
    }
    // Every tab has its "How it applies" column, in one shape.
    expect(sides).toEqual([...SETTINGS_TABS]);
  });

  it('holds no Keys tab: keys are the Secrets page, its own address', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    expect(container.querySelector('[data-part="keys"]')).toBeNull();
    expect(container.textContent).not.toMatch(/API key|OpenRouter key/);
    expect(pageOf('/secrets')).toBe('secrets');
  });

  it('shows no versions, but when the settings last changed in the header', async () => {
    const { api } = fakeApi({ version: 3, changed: '2026-11-12T09:00:00Z' });
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    const text = container.textContent ?? '';
    expect(text).toContain(`Last changed ${shortWhen('2026-11-12T09:00:00Z')}`);
    expect(text).not.toMatch(/[Vv]ersion/);
    expect(text).not.toContain('Defaults');
  });

  it('says nothing of changes when the settings never changed', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    expect(container.textContent).not.toContain('Last changed');
    expect(container.textContent).toContain('Sandbox');
  });

  it('has six tabs by name alone, a plain control for every setting, and no Grants', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    const parts = [...container.querySelectorAll('.pg-list [data-part]')].map((x) => x.getAttribute('data-part'));
    expect(parts).toEqual(['agents', 'limits', 'context', 'sandbox', 'advanced']);
    // Each tab by its name alone: no line under it.
    const heads = [...container.querySelectorAll('.pg-list [data-part]')].map((x) => x.textContent);
    expect(heads).toEqual(['Agents', 'Limits', 'Context', 'Sandbox', 'Advanced']);
    expect(container.querySelector('.pg-list .pr-m2')).toBeNull();
    // No OS differences anywhere on the page.
    for (const g of parts) {
      await pick(container, `[data-part="${g}"]`);
      expect(container.textContent).not.toMatch(/macOS|Linux|Mac\b/);
    }
    expect(container.querySelector('[data-part="grants"]')).toBeNull();
    expect(container.textContent).not.toContain('Grants');
    expect(container.querySelector('[data-part="config"]')).toBeNull();
    // Every key of the policy has a control, and each control a key. The
    // rules split into a Commands box and a Tools box per list, but both
    // halves write the one stored list, so the policy key counts once.
    // isolation and home_files are in Advanced only.
    const advancedOnly = ['isolation', 'home_files'];
    expect([...SETTINGS_CONTROLS].sort()).toEqual(Object.keys(flatPolicy(policy())).filter((k) => !advancedOnly.includes(k)).sort());
    const groups: Record<string, string[]> = {
      sandbox: ['allow', 'ask', 'forbid', 'allow.tool', 'ask.tool', 'forbid.tool'],
      agents: ['agent_api.apply'],
      limits: ['limits.max_cost_usd_per_tree', 'workspaces.put_away_after_minutes', 'workspaces.archive_idle_days'],
      context: ['context.history_budget', 'instructions'],
    };
    for (const [g, keys] of Object.entries(groups)) {
      await pick(container, `[data-part="${g}"]`);
      const shown = [...container.querySelectorAll('.pg-main .pg-ctl')];
      expect(shown.map((x) => x.getAttribute('data-key'))).toEqual(keys);
      // Each has a name and one plain line.
      for (const x of shown) {
        expect(x.querySelector('.pg-ctl-n')!.textContent).not.toBe('');
        expect(x.querySelector('.pg-note')!.textContent).not.toBe('');
      }
    }
    // The three count limits retired: only cost per request tree is left.
    await pick(container, '[data-part="limits"]');
    expect(container.querySelector('input[name="limits.max_depth"]')).toBeNull();
    expect((container.querySelector('input[name="limits.max_cost_usd_per_tree"]') as HTMLInputElement).value).toBe('0');
    // The rules split into a Commands group and a Tools group.
    await pick(container, '[data-part="sandbox"]');
    expect(container.querySelector('.pg-side')!.textContent).toContain('Forbid applies in every session. Allow and Ask apply only in Sandbox sessions: Direct and Copy sessions never ask.');
    expect(container.textContent).not.toContain('Permissions');
    expect([...container.querySelectorAll('.pg-main .pg-ctl-h')].map((x) => x.textContent)).toEqual(['Commands', 'Tools']);
    expect((container.querySelector('textarea[name="forbid"]') as HTMLTextAreaElement).value).toBe('git push');
    // An empty box says none, never an example that reads as a value, and
    // no default marker stands beside it.
    expect((container.querySelector('textarea[name="forbid.tool"]') as HTMLTextAreaElement).placeholder).toBe('none');
    expect(container.querySelector('.pg-dflt')).toBeNull();
    // Agents may apply is on Agents, not Sandbox.
    expect(container.querySelector('[data-key="agent_api.apply"]')).toBeNull();
  });

  it('leaves out a setting the service does not have', async () => {
    const { api, state } = fakeApi();
    delete (state.policy as Record<string, unknown>).context;
    delete (state.policy as Record<string, unknown>).workspaces;
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="context"]');
    expect(container.querySelector('[data-key="context.history_budget"]')).toBeNull();
    expect(container.querySelector('textarea[name="instructions"]')).not.toBeNull();
    await pick(container, '[data-part="limits"]');
    expect(container.querySelector('[data-key="workspaces.put_away_after_minutes"]')).toBeNull();
    expect(container.querySelector('[data-key="workspaces.archive_idle_days"]')).toBeNull();
    expect(container.querySelector('.pg-side')!.textContent).not.toMatch(/archive/i);
  });

  it('puts Agents may apply on Agents, with one line, true in every mode', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="agents"]');
    expect(container.querySelector('[data-key="agent_api.apply"] .pg-note')!.textContent).toBe(
      "An agent may apply a turn's changes to your folder, in every mode. You always may."
    );
    expect(container.querySelector('.pg-dflt')).toBeNull();
    expect(container.querySelector('.pg-side .colhead')!.textContent).toBe('How it applies');
    await pick(container, '[data-part="sandbox"]');
    expect(container.querySelector('[data-key="agent_api.apply"]')).toBeNull();
  });

  it('says plainly that the default rules hold nothing', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="sandbox"]');
    const t = container.textContent!;
    expect(t).toContain('with the default rules nothing is held.');
    expect(t).toContain('held for you only when you narrow Allow');
    expect(t).not.toContain('is held for you.');
  });

  // The one stored list holds commands and tool rules together; a tool rule
  // carries the tool: prefix (B16). The page splits it into a Commands box and
  // a Tools box, strips the prefix for the Tools box, and adds it back on save.
  // The person never types the prefix.
  it('splits each rule list into Commands and Tools by the tool: prefix, and adds it back on save', async () => {
    const { api, state } = fakeApi();
    state.policy.allow = ['go test', 'tool:list_turns', 'tool:get_turn'];
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="sandbox"]');
    // Commands box: the plain command. Tools box: the tool rules without tool:.
    expect((container.querySelector('textarea[name="allow"]') as HTMLTextAreaElement).value).toBe('go test');
    expect((container.querySelector('textarea[name="allow.tool"]') as HTMLTextAreaElement).value).toBe('list_turns\nget_turn');
    // A mixed list read back is not an unsaved change.
    expect(container.querySelector('[data-part="sandbox"]')!.textContent).not.toContain('Unsaved');
    // Add a tool in the Tools box (no prefix typed) and save.
    await setValue(container.querySelector('textarea[name="allow.tool"]'), 'list_turns\nget_turn\nmcp_github_*');
    await click(button(container, 'Save'));
    await flush();
    // Saved as the one list: commands as typed, then tools with tool: added.
    expect(api.patchPolicy.mock.calls[0][0]).toEqual({ allow: ['go test', 'tool:list_turns', 'tool:get_turn', 'tool:mcp_github_*'] });
    expect(state.policy.allow).toEqual(['go test', 'tool:list_turns', 'tool:get_turn', 'tool:mcp_github_*']);
    // Editing the Commands box keeps the tools, and writes only its list.
    await setValue(container.querySelector('textarea[name="forbid"]'), 'rm -rf');
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy.mock.calls[1][0]).toEqual({ forbid: ['rm -rf'] });
  });

  // A Tools line the person writes with the tool: prefix (the form the policy
  // documents and Advanced shows) is stored with one prefix, never doubled.
  it('does not double a tool: prefix the person types into a Tools box', async () => {
    const { api, state } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="sandbox"]');
    // forbid starts ['git push']: commands box 'git push', tools box empty.
    await setValue(container.querySelector('textarea[name="forbid.tool"]'), 'tool:web_fetch\nedit');
    await click(button(container, 'Save'));
    await flush();
    // Both land as one tool: prefix, so the gateway matches them.
    expect(api.patchPolicy.mock.calls[0][0]).toEqual({ forbid: ['git push', 'tool:web_fetch', 'tool:edit'] });
    expect(state.policy.forbid).toEqual(['git push', 'tool:web_fetch', 'tool:edit']);
  });

  // The rule for every control: a save writes only the keys the person
  // changed, never a full copy with the defaults filled in, which would keep
  // every default at today's value after a later build changes it.
  it('saves only the keys the person changed, never a full copy', async () => {
    const { api, state, etags } = fakeApi();
    const read = etags.policy();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="sandbox"]');
    await setValue(container.querySelector('textarea[name="forbid"]'), 'git push\nrm');
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy).toHaveBeenCalledTimes(1);
    expect(api.patchPolicy.mock.calls[0]).toEqual([{ forbid: ['git push', 'rm'] }, read]);
    expect(state.policy.forbid).toEqual(['git push', 'rm']);
    expect(container.textContent).toContain('Saved.');

    await pick(container, '[data-part="limits"]');
    await setValue(container.querySelector('input[name="limits.max_cost_usd_per_tree"]'), '2.5');
    const saved = etags.policy();
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy.mock.calls[1]).toEqual([{ limits: { max_cost_usd_per_tree: 2.5 } }, saved]);

    // Advanced too: the JSON is whole, the save is only what changed in it.
    await pick(container, '[data-part="advanced"]');
    const area = container.querySelector('textarea[name="policy"]') as HTMLTextAreaElement;
    const edited = JSON.parse(area.value);
    edited.forbid = ['rm'];
    edited.isolation = 'git';
    await setValue(area, JSON.stringify(edited));
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy.mock.calls[2][0]).toEqual({ forbid: ['rm'], isolation: 'git' });
    // Never once a full copy: no call held a key the person did not change.
    for (const [change] of api.patchPolicy.mock.calls) {
      expect(Object.keys(flatPolicy(change)).length).toBeLessThanOrEqual(2);
      expect(change).not.toHaveProperty('home_files');
    }
  });

  it('refuses a number that is not one, and names why', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="limits"]');
    const at = 'workspaces.put_away_after_minutes';
    expect(container.querySelector(`[data-key="${at}"] .pg-note`)!.textContent).toBe(PUT_AWAY_LINE);
    await setValue(container.querySelector(`input[name="${at}"]`), '1.5');
    expect(container.querySelector(`[data-key="${at}"] .form-error`)!.textContent).toBe('A whole number, 0 or more.');
    expect(button(container, 'Save')!.disabled).toBe(true);
    await setValue(container.querySelector(`input[name="${at}"]`), '-1');
    expect(button(container, 'Save')!.disabled).toBe(true);
    await setValue(container.querySelector(`input[name="${at}"]`), '45');
    expect(container.querySelector(`[data-key="${at}"] .form-error`)).toBeNull();
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy.mock.calls[0][0]).toEqual({ workspaces: { put_away_after_minutes: 45 } });
  });

  it('sets how many idle days archive a session: a stored 7 as it is, 0 for off', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="limits"]');
    const at = 'workspaces.archive_idle_days';
    const row = container.querySelector(`[data-key="${at}"]`)!;
    expect(row.querySelector('.pg-note')!.textContent).toBe(ARCHIVE_IDLE_LINE);
    expect(row.textContent).toContain('days');
    expect((row.querySelector('input') as HTMLInputElement).value).toBe('7');
    expect(container.querySelector('.pg-side')!.textContent).toContain('A message brings an archived session back.');
    await setValue(container.querySelector(`input[name="${at}"]`), '0');
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy.mock.calls[0][0]).toEqual({ workspaces: { archive_idle_days: 0 } });
  });

  it('archiving idle sessions is off by default: 0, as the other limits show off', async () => {
    const { api, state } = fakeApi();
    (state.policy as { workspaces: { archive_idle_days: number } }).workspaces.archive_idle_days = 0;
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="limits"]');
    const row = container.querySelector('[data-key="workspaces.archive_idle_days"]')!;
    const input = row.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('0');
    // An empty box shows the default.
    expect(input.placeholder).toBe('0');
    expect(row.querySelector('.pg-note')!.textContent).toContain('0 is off, and it stays off unless you set a number of days.');
    expect(container.querySelector('.pg-side')!.textContent).toContain('With a number of days set, idle sessions are looked for once a day.');
  });

  it('takes a number only as plain digits, in every number box', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    const boxes = [
      { part: 'limits', key: 'workspaces.put_away_after_minutes', error: 'A whole number, 0 or more.', ok: ['45', '0'] },
      { part: 'limits', key: 'workspaces.archive_idle_days', error: 'A whole number, 0 or more.', ok: ['30', '0'] },
      { part: 'limits', key: 'limits.max_cost_usd_per_tree', error: 'A number, 0 or more.', ok: ['2.5', '.5', '5.'] },
      { part: 'context', key: 'context.history_budget', error: 'A share from 1 to 100.', ok: ['30', '0.5', '.5', '100'] },
    ];
    for (const box of boxes) {
      await pick(container, `[data-part="${box.part}"]`);
      const input = () => container.querySelector(`input[name="${box.key}"]`);
      const error = () => container.querySelector(`[data-key="${box.key}"] .form-error`);
      for (const text of ['0x10', '1e2', '0b11', ' 0x10 ', '']) {
        await setValue(input(), text);
        expect(error()?.textContent, `${box.key} ${JSON.stringify(text)}`).toBe(box.error);
        expect(button(container, 'Save')!.disabled).toBe(true);
      }
      for (const text of box.ok) {
        await setValue(input(), text);
        expect(error(), `${box.key} ${JSON.stringify(text)}`).toBeNull();
      }
    }
  });

  it('still refuses a share out of range', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="context"]');
    for (const text of ['0', '-5', '101']) {
      await setValue(container.querySelector('input[name="context.history_budget"]'), text);
      expect(container.querySelector('[data-key="context.history_budget"] .form-error')!.textContent, text).toBe('A share from 1 to 100.');
    }
  });

  it('shows a small saved number as plain digits, so it can be edited', async () => {
    const { api, state } = fakeApi();
    (state.policy as { limits: { max_cost_usd_per_tree: number } }).limits.max_cost_usd_per_tree = 0.0000001;
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="limits"]');
    const at = 'limits.max_cost_usd_per_tree';
    expect((container.querySelector(`input[name="${at}"]`) as HTMLInputElement).value).toBe('0.0000001');
    await setValue(container.querySelector(`input[name="${at}"]`), '0.0000002');
    expect(container.querySelector(`[data-key="${at}"] .form-error`)).toBeNull();
  });

  it('refuses JSON that does not parse, and saves nothing when nothing changed', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="advanced"]');
    const area = container.querySelector('textarea[name="policy"]');
    await setValue(area, '{ not json');
    await click(button(container, 'Save'));
    await flush();
    expect(container.textContent).toContain('The policy is not valid JSON.');
    // The same policy with a key left out: nothing to send.
    const { forbid: _, ...rest } = policy();
    await setValue(area, JSON.stringify(rest));
    await click(button(container, 'Save'));
    await flush();
    expect(container.textContent).toContain('Nothing changed. A key left out keeps its value.');
    expect(api.patchPolicy).not.toHaveBeenCalled();
  });

  it('keeps an unsaved draft of another part when one part saves', async () => {
    const { api, state } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="context"]');
    await setValue(container.querySelector('textarea[name="instructions"]'), 'Draft, not saved.');
    await pick(container, '[data-part="limits"]');
    await setValue(container.querySelector('input[name="limits.max_cost_usd_per_tree"]'), '3');
    await pick(container, '[data-part="sandbox"]');
    await setValue(container.querySelector('textarea[name="forbid"]'), 'git push\nrm');
    await click(button(container, 'Save'));
    await flush();
    expect(state.policy.forbid).toEqual(['git push', 'rm']);
    await pick(container, '[data-part="context"]');
    expect((container.querySelector('textarea[name="instructions"]') as HTMLTextAreaElement).value).toBe('Draft, not saved.');
    await pick(container, '[data-part="limits"]');
    expect((container.querySelector('input[name="limits.max_cost_usd_per_tree"]') as HTMLInputElement).value).toBe('3');
    expect((state.policy.limits as Record<string, number>).max_cost_usd_per_tree).toBe(0);
    // The page read the state again: the header shows when the settings changed.
    expect(container.textContent).toContain('Last changed');
  });

  it('a draft kept across another part\'s save never writes back what that save changed', async () => {
    const { api, state } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    // An Advanced draft, then a Permissions save under it.
    await pick(container, '[data-part="advanced"]');
    await setValue(container.querySelector('textarea[name="policy"]'), JSON.stringify({ ...policy(), forbid: ['git push', 'rm'] }));
    await pick(container, '[data-part="sandbox"]');
    await setValue(container.querySelector('textarea[name="ask"]'), 'git pull');
    await click(button(container, 'Save'));
    await flush();
    expect(state.policy.ask).toEqual(['git pull']);
    await pick(container, '[data-part="advanced"]');
    expect((container.querySelector('textarea[name="policy"]') as HTMLTextAreaElement).value).toContain('"rm"');
    await click(button(container, 'Save'));
    await flush();
    // Only what was edited in Advanced: the ask list saved before stays.
    expect(api.patchPolicy).toHaveBeenLastCalledWith({ forbid: ['git push', 'rm'] }, expect.any(String));
    expect(state.policy.ask).toEqual(['git pull']);
    expect(state.policy.forbid).toEqual(['git push', 'rm']);
    // A group draft, then an Advanced save of another key in that group.
    await pick(container, '[data-part="sandbox"]');
    await setValue(container.querySelector('textarea[name="allow"]'), 'go test');
    await pick(container, '[data-part="advanced"]');
    await setValue(container.querySelector('textarea[name="policy"]'), JSON.stringify({ ...state.policy, forbid: ['x'] }));
    await click(button(container, 'Save'));
    await flush();
    expect(state.policy.forbid).toEqual(['x']);
    await pick(container, '[data-part="sandbox"]');
    expect((container.querySelector('textarea[name="allow"]') as HTMLTextAreaElement).value).toBe('go test');
    expect((container.querySelector('textarea[name="forbid"]') as HTMLTextAreaElement).value).toBe('x');
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy).toHaveBeenLastCalledWith({ allow: ['go test'] }, expect.any(String));
    expect(state.policy.forbid).toEqual(['x']);
  });

  it('shows which parts hold unsaved changes, and opens Save only then', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    const dirty = () => [...container.querySelectorAll('.pg-list [data-part]')].filter((x) => x.querySelector('.pr-dirty')).map((x) => x.getAttribute('data-part'));
    expect(dirty()).toEqual([]);
    await pick(container, '[data-part="sandbox"]');
    expect(button(container, 'Save')!.disabled).toBe(true);
    expect(container.querySelector('.pg-dirty')).toBeNull();
    await setValue(container.querySelector('textarea[name="forbid"]'), 'git push\nrm');
    expect(dirty()).toEqual(['sandbox']);
    expect(container.querySelector('.pg-main .pg-dirty')!.textContent).toBe('Unsaved changes');
    expect(button(container, 'Save')!.disabled).toBe(false);
    // Put back as it was: nothing to save again.
    await setValue(container.querySelector('textarea[name="forbid"]'), 'git push');
    expect(dirty()).toEqual([]);
    expect(button(container, 'Save')!.disabled).toBe(true);
    await pick(container, '[data-part="context"]');
    expect(button(container, 'Save')!.disabled).toBe(true);
    await setValue(container.querySelector('textarea[name="instructions"]'), 'New words.');
    expect(dirty()).toEqual(['context']);
    await click(button(container, 'Save'));
    await flush();
    expect(dirty()).toEqual([]);
    expect(button(container, 'Save')!.disabled).toBe(true);
  });

  it('asks before leaving with unsaved changes, and stays or leaves on the answer', async () => {
    const { api } = fakeApi();
    const { usePage } = await import('../page');
    window.history.replaceState(null, '', '/settings');
    const Pages: React.FC = () => {
      const [page, go] = usePage();
      return page === 'settings' ? <SettingsPage api={api} onBack={() => go('cockpit')} /> : <div id="cockpit-shown" />;
    };
    const { container } = await render(<Pages />);
    await flush();
    await pick(container, '[data-part="sandbox"]');
    const ask = () => document.querySelector('[role="alertdialog"]');
    // A link's click, as a browser sends it: cancelable, so the page keeps it.
    const back = () =>
      act(async () => {
        cockpitLink(container)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      });
    await setValue(container.querySelector('textarea[name="forbid"]'), 'git push\nrm');
    // A reload or a closed tab asks through the browser.
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    await back();
    expect(ask()!.textContent).toContain('Your changes to Sandbox are not saved.');
    await click([...ask()!.querySelectorAll('button')].find((x) => x.textContent === 'Cancel')!);
    expect(ask()).toBeNull();
    // Escape is Cancel too.
    await back();
    await act(async () => {
      ask()!.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(ask()).toBeNull();
    expect(window.location.pathname).toBe('/settings');
    expect(container.querySelector('#cockpit-shown')).toBeNull();
    // The browser's Back asks too, and the address stays on the page meanwhile.
    window.history.pushState(null, '', '/');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(window.location.pathname).toBe('/settings');
    expect(ask()).not.toBeNull();
    const entries = window.history.length;
    await click([...ask()!.querySelectorAll('button')].find((x) => x.textContent === 'Leave without saving')!);
    // Leaving goes back to where Back went (the browser's move ends in a
    // later task), adding no entry of its own.
    await until(() => container.querySelector('#cockpit-shown') !== null, 'the cockpit, once Back has moved');
    expect(window.location.pathname).toBe('/');
    expect(window.history.length).toBe(entries);
    expect(ask()).toBeNull();
    // Gone from the page, the guard is gone too.
    const later = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(later);
    expect(later.defaultPrevented).toBe(false);
  });

  it('asked to leave while a save lands, it leaves once nothing is unsaved', async () => {
    const { api } = fakeApi();
    const { usePage } = await import('../page');
    window.history.replaceState(null, '', '/settings');
    const Pages: React.FC = () => {
      const [page, go] = usePage();
      return page === 'settings' ? <SettingsPage api={api} onBack={() => go('cockpit')} /> : <div id="cockpit-shown" />;
    };
    const { container } = await render(<Pages />);
    await flush();
    await pick(container, '[data-part="sandbox"]');
    await setValue(container.querySelector('textarea[name="forbid"]'), 'git push\nrm');
    // The write waits until released.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const write = api.patchPolicy.getMockImplementation()!;
    api.patchPolicy.mockImplementationOnce(async (change: Policy, e: string) => {
      await held;
      return write(change, e);
    });
    await click(button(container, 'Save'));
    await act(async () => {
      cockpitLink(container)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await act(async () => release());
    await flush();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.querySelector('#cockpit-shown')).not.toBeNull();
  });

  it('leaves at once when nothing is unsaved', async () => {
    const { api } = fakeApi();
    const { usePage } = await import('../page');
    window.history.replaceState(null, '', '/settings');
    const Pages: React.FC = () => {
      const [page, go] = usePage();
      return page === 'settings' ? <SettingsPage api={api} onBack={() => go('cockpit')} /> : <div id="cockpit-shown" />;
    };
    const { container } = await render(<Pages />);
    await flush();
    await act(async () => {
      cockpitLink(container)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.querySelector('#cockpit-shown')).not.toBeNull();
  });

  it('lays out as the mockup: the parts, the picked one, its detail', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    expect(container.querySelector('.pg-list .on')!.getAttribute('data-part')).toBe('agents');
    expect(container.querySelector('.pg-main .colhead')!.textContent).toContain('Agents');
    expect(container.querySelector('.pg-side .colhead')!.textContent).toBe('How it applies');
    // Advanced has the same right column as every tab.
    await pick(container, '[data-part="advanced"]');
    expect(container.querySelector('.pg-side .colhead')!.textContent).toBe('How it applies');
    expect(container.querySelector('[aria-label="Saved policy"]')).toBeNull();
    expect((container.querySelector('textarea[name="policy"]') as HTMLTextAreaElement).value).toContain('"forbid"');
  });

  // Folder is the isolation key in two choices: "none" is Your folder, any
  // other value a copy made that way, its method a detail of A copy.

  it('no tab shows the home files, and nothing of Config shows anywhere', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    expect(container.querySelector('[data-part="config"]')).toBeNull();
    expect(container.textContent).not.toContain('Config');
    for (const part of SETTINGS_TABS) {
      await pick(container, `[data-part="${part}"]`);
      expect(container.querySelector('[data-key="home_files"]')).toBeNull();
      expect(container.querySelector('textarea[name="home_files"]')).toBeNull();
      expect(container.textContent).not.toContain('Copied from your home');
      expect(container.textContent).not.toContain('Use my config');
    }
  });

  it('a save of another tab never sends home_files, and keeps what the service holds', async () => {
    const { api, state } = fakeApi();
    state.policy = { ...state.policy, home_files: ['~/.aws/config'] } as Policy;
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    for (const [part, key, value] of [['sandbox', 'forbid', 'git push\nrm'], ['limits', 'limits.max_cost_usd_per_tree', '4']] as const) {
      await pick(container, `[data-part="${part}"]`);
      await setValue(container.querySelector(`[name="${key}"]`), value);
      await click(button(container, 'Save'));
      await flush();
    }
    expect(api.patchPolicy).toHaveBeenCalledTimes(2);
    for (const [change] of api.patchPolicy.mock.calls) expect(change).not.toHaveProperty('home_files');
    expect(state.policy.home_files).toEqual(['~/.aws/config']);
  });

  it('home_files is still editable in Advanced', async () => {
    const { api, state } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="advanced"]');
    const area = container.querySelector('textarea[name="policy"]') as HTMLTextAreaElement;
    const edited = JSON.parse(area.value);
    edited.home_files = ['~/.aws/config', '~/.gitconfig'];
    await setValue(area, JSON.stringify(edited));
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy.mock.calls[0][0]).toEqual({ home_files: ['~/.aws/config', '~/.gitconfig'] });
    expect(state.policy.home_files).toEqual(['~/.aws/config', '~/.gitconfig']);
  });

  it('saves the instructions on Context, alone', async () => {
    const { api, state, etags } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    const instructionsEtag = etags.instructions();
    await pick(container, '[data-part="context"]');
    expect((container.querySelector('textarea[name="instructions"]') as HTMLTextAreaElement).value).toBe('Be brief.');
    await setValue(container.querySelector('textarea[name="instructions"]'), 'Be kind.');
    await click(button(container, 'Save'));
    await flush();
    expect(api.putInstructions).toHaveBeenCalledWith('Be kind.', instructionsEtag);
    expect(api.patchPolicy).not.toHaveBeenCalled();
    expect(state.instructions).toBe('Be kind.');
  });

  it('Agents may apply saves only its key', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="agents"]');
    await click(container.querySelector('[data-key="agent_api.apply"] button, [data-key="agent_api.apply"] [role="switch"]'));
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy.mock.calls[0][0]).toEqual({ agent_api: { apply: true } });
  });

  it('opens the tab its address names, and choosing a tab changes the address', async () => {
    window.history.replaceState(null, '', '/settings#limits');
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    expect(container.querySelector('.pg-list .on')!.getAttribute('data-part')).toBe('limits');
    await pick(container, '[data-part="sandbox"]');
    expect(window.location.pathname + window.location.hash).toBe('/settings#sandbox');
    expect(container.querySelector('.pg-list [data-part="sandbox"]')!.getAttribute('href')).toBe('/settings#sandbox');
    // A new hash opens its tab.
    await act(async () => {
      window.history.replaceState(null, '', '/settings#context');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(container.querySelector('.pg-list .on')!.getAttribute('data-part')).toBe('context');
    // No name, or one not known, opens the first tab, Agents.
    window.history.replaceState(null, '', '/settings#nope');
    const { container: c2 } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    expect(c2.querySelector('.pg-list .on')!.getAttribute('data-part')).toBe('agents');
    window.history.replaceState(null, '', '/');
  });
});

describe('the Settings page in the app', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  const source = () => {
    const replay = new ReplayDataSource(jsonl([
      ev({ seq: 1, session: 'st', kind: 'session.registered', agent: 'claude', folder: '/w' }),
      ev({ seq: 2, session: 'st', kind: 'turn.started', turn: 'T1', exchange: 'x1', text: 'hi', agent: 'claude', folder: '/w' }),
      ev({ seq: 3, session: 'st', kind: 'turn.completed', turn: 'T1', exchange: 'x1', outcome: 'finished' }),
    ]));
    return Object.assign(replay, fakeApi().api);
  };
  // A click as a browser sends it, cancelable, for a link.
  const follow = async (el: Element | undefined) => {
    await act(async () => {
      el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
  };
  const link = (c: HTMLElement, text: string) =>
    [...c.querySelectorAll('a')].find((a) => a.textContent?.trim() === text) as HTMLAnchorElement | undefined;

  it('opens at /settings from the Settings link, and Cockpit and Back return', async () => {
    const r = await render(<App dataSource={source()} />);
    await flush();
    await flush();
    const go = link(r.container, 'Settings');
    expect(go?.getAttribute('href')).toBe('/settings');
    await follow(go);
    await flush();
    expect(window.location.pathname).toBe('/settings');
    expect(r.container.querySelector('#page[aria-label="Settings"]')).not.toBeNull();
    expect(r.container.querySelector('#agents, #sessions')).toBeNull();
    // Esc on a page of its own does nothing.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(r.container.querySelector('#page[aria-label="Settings"]')).not.toBeNull();
    await follow(link(r.container, 'Cockpit'));
    await flush();
    expect(window.location.pathname).toBe('/');
    expect(r.container.querySelector('#page')).toBeNull();
    // Forward to Settings again, then the browser's Back.
    await follow(link(r.container, 'Settings'));
    await flush();
    await act(async () => {
      window.history.replaceState(null, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await flush();
    expect(r.container.querySelector('#page')).toBeNull();
    expect(link(r.container, 'Settings')).toBeDefined();
  });

  it('opens straight on the page at /settings, as a reload or a bookmark does', async () => {
    window.history.replaceState(null, '', '/settings');
    const r = await render(<App dataSource={source()} />);
    await flush();
    await flush();
    expect(r.container.querySelector('#page[aria-label="Settings"]')).not.toBeNull();
    expect(r.container.textContent).toContain('Sandbox');
  });

  it('shows the cockpit at /settings when the source keeps no settings', async () => {
    window.history.replaceState(null, '', '/settings');
    const replay = new ReplayDataSource(jsonl([ev({ seq: 1, session: 'st', kind: 'session.registered', agent: 'claude', folder: '/w' })]));
    const r = await render(<App dataSource={replay} />);
    await flush();
    expect(r.container.querySelector('#page')).toBeNull();
    expect(link(r.container, 'Settings')).toBeUndefined();
  });

  it('keeps Esc working in the cockpit shown at /settings when the source keeps no settings', async () => {
    window.history.replaceState(null, '', '/settings');
    const replay = new ReplayDataSource(jsonl([
      ev({ seq: 1, session: 'st', kind: 'session.registered', agent: 'claude', folder: '/w' }),
      ev({ seq: 2, session: 'st', kind: 'turn.started', turn: 'T1', exchange: 'x1', text: 'hi', agent: 'claude', folder: '/w' }),
      ev({ seq: 3, session: 'st', kind: 'turn.completed', turn: 'T1', exchange: 'x1', outcome: 'finished' }),
    ]));
    const r = await render(<App dataSource={replay} />);
    await flush();
    await flush();
    await click(r.container.querySelector('#convo .tb'));
    await flush();
    expect(panelOpen(r.container)).toBe(true);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(panelOpen(r.container)).toBe(false);
  });
});


describe('the history budget on Context', () => {
  it('shows the policy key as a share of the window with one plain line, and saves it like any key', async () => {
    const { api, state } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="context"]');
    const row = container.querySelector('[data-key="context.history_budget"]')!;
    expect(row.querySelector('.pg-ctl-n')!.textContent).toBe('History budget');
    expect(row.querySelector('.pg-note')!.textContent).toBe(BUDGET_LINE);
    const input = row.querySelector('input[name="context.history_budget"]') as HTMLInputElement;
    expect(input.value).toBe('40');
    expect(button(container, 'Save')!.disabled).toBe(true);
    // Out of range: said, and not saved.
    await setValue(input, '0');
    expect(row.querySelector('.form-error')!.textContent).toBe('A share from 1 to 100.');
    expect(button(container, 'Save')!.disabled).toBe(true);
    await setValue(input, '30');
    await click(button(container, 'Save'));
    await flush();
    // Only that key, through the policy; the instructions are not sent.
    expect(api.patchPolicy.mock.calls[0][0]).toEqual({ context: { history_budget: 0.3 } });
    expect(api.putInstructions).not.toHaveBeenCalled();
    expect((state.policy.context as Record<string, number>).history_budget).toBe(0.3);
  });

  it('saves the budget and the instructions together when both changed', async () => {
    const { api, state, etags } = fakeApi();
    // Each part is written with its own ETag, as read.
    const policyEtag = etags.policy();
    const instructionsEtag = etags.instructions();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="context"]');
    await setValue(container.querySelector('input[name="context.history_budget"]'), '50');
    await setValue(container.querySelector('textarea[name="instructions"]'), 'Short.');
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy).toHaveBeenCalledWith({ context: { history_budget: 0.5 } }, policyEtag);
    expect(api.putInstructions).toHaveBeenCalledWith('Short.', instructionsEtag);
    expect((state.policy.context as Record<string, number>).history_budget).toBe(0.5);
    expect(state.instructions).toBe('Short.');
    expect(container.textContent).not.toContain('Changed elsewhere');
  });
});

describe('Save and Reset on Settings', () => {
  it('shows Reset only with unsaved changes, and Reset puts back what is stored', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    await pick(container, '[data-part="limits"]');
    const box = () => container.querySelector('input[name="limits.max_cost_usd_per_tree"]') as HTMLInputElement;
    expect(button(container, 'Reset')).toBeUndefined();
    expect(button(container, 'Save')!.disabled).toBe(true);
    await setValue(box(), '12');
    expect(button(container, 'Reset')).toBeDefined();
    expect(button(container, 'Save')!.disabled).toBe(false);
    await click(button(container, 'Reset'));
    await flush();
    expect(box().value).toBe('0');
    expect(button(container, 'Reset')).toBeUndefined();
    expect(container.querySelector('[data-part="limits"]')!.textContent).not.toContain('Unsaved');
    expect(api.patchPolicy).not.toHaveBeenCalled();
    // The same pair on Advanced and Context, labelled the same.
    await pick(container, '[data-part="context"]');
    await setValue(container.querySelector('textarea[name="instructions"]'), 'Other.');
    await click(button(container, 'Reset'));
    await flush();
    expect((container.querySelector('textarea[name="instructions"]') as HTMLTextAreaElement).value).toBe('Be brief.');
  });

  it('shows no default marker, and an empty number box shows its default as the placeholder', async () => {
    const { api } = fakeApi();
    const { container } = await render(<SettingsPage api={api} onBack={() => {}} />);
    await flush();
    for (const tab of SETTINGS_TABS) {
      await pick(container, `[data-part="${tab}"]`);
      expect(container.textContent, tab).not.toMatch(/\(default/);
    }
    await pick(container, '[data-part="limits"]');
    expect((container.querySelector('input[name="limits.max_cost_usd_per_tree"]') as HTMLInputElement).placeholder).toBe('0');
  });
});

// The page shows one snapshot: the policy and the instructions, read
// together. A read replaces the whole snapshot, and only while nothing is
// unsaved. With edits, nothing from the service touches the page.
describe('one snapshot of the settings', () => {
  // page renders the page with the stream's state: how many settings.changed
  // named each setting, and the highest version one named.
  async function page(api: SettingsApi) {
    const r = await render(<SettingsPage api={api} onBack={() => {}} changes={{}} />);
    await flush();
    let n = 0;
    const changed = async (settingsVersion?: number, name = 'permissions') => {
      n++;
      await act(async () => {
        r.root.render(<SettingsPage api={api} onBack={() => {}} changes={{ [name]: n }} settingsVersion={settingsVersion} />);
      });
      await flush();
    };
    return { container: r.container, changed };
  }
  const field = (c: HTMLElement, name: string) =>
    c.querySelector(`textarea[name="${name}"], input[name="${name}"]`) as HTMLTextAreaElement | HTMLInputElement;
  const stale = (c: HTMLElement) => c.querySelector('.pg-stale')?.textContent ?? null;

  it('first load with one part failing shows the error alone, and Read again loads it', async () => {
    const { api } = fakeApi();
    api.getInstructions.mockRejectedValueOnce(new Error('agentbus: instructions unreadable'));
    const { container } = await page(api);
    await pick(container, '[data-part="sandbox"]');
    expect(container.textContent).toContain('agentbus: instructions unreadable');
    // Nothing of the half that answered.
    expect(field(container, 'forbid')).toBeNull();
    await click(button(container, 'Read again'));
    await flush();
    expect(field(container, 'forbid').value).toBe('git push');
    expect(container.textContent).not.toContain('instructions unreadable');
  });

  it('a later read that fails shows one error and keeps the snapshot whole', async () => {
    const { api } = fakeApi();
    const { container, changed } = await page(api);
    await pick(container, '[data-part="sandbox"]');
    api.getPolicy.mockRejectedValueOnce(new Error('agentbus: busy'));
    await changed(4);
    expect(container.textContent).toContain('agentbus: busy');
    expect(field(container, 'forbid').value).toBe('git push');
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === 'Read again')).toHaveLength(1);
  });

  it('drops a late read whose version is lower than the snapshot', async () => {
    const { api, state, changed: elsewhere } = fakeApi();
    const { container, changed } = await page(api);
    await pick(container, '[data-part="sandbox"]');
    // A read that answers late, with version 4.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    state.policy.forbid = ['four'];
    elsewhere();
    const four = { value: structuredClone(state.policy), etag: '"p-4"', version: 4 };
    api.getPolicy.mockImplementationOnce(async () => {
      await held;
      return four;
    });
    await changed(4);
    // A later read answers first, with version 5.
    state.policy.forbid = ['five'];
    elsewhere();
    await changed(5);
    expect(field(container, 'forbid').value).toBe('five');
    await act(async () => release());
    await flush();
    expect(field(container, 'forbid').value).toBe('five');
  });

  it('with no edits, a newer version reads the whole snapshot; one already held reads nothing', async () => {
    const { api, state, changed: elsewhere } = fakeApi();
    const { container, changed } = await page(api);
    await pick(container, '[data-part="context"]');
    state.instructions = 'From an agent.';
    elsewhere();
    await changed(4, 'instructions');
    expect(field(container, 'instructions').value).toBe('From an agent.');
    expect(api.getPolicy).toHaveBeenCalledTimes(2);
    expect(api.getInstructions).toHaveBeenCalledTimes(2);
    expect(stale(container)).toBeNull();
    // The same version again (or lower) is no news.
    await changed(4);
    await changed(3);
    expect(api.getPolicy).toHaveBeenCalledTimes(2);
  });

  it('on an older AgentBus, any change reads the whole snapshot', async () => {
    const { api, state } = fakeApi();
    for (const k of ['getSettings', 'getPolicy', 'getInstructions'] as const) {
      const f = api[k].getMockImplementation()!;
      api[k].mockImplementation(async () => {
        const { version: _, ...rest } = await (f as () => Promise<{ value: unknown; etag: string; version?: number }>)();
        return rest as never;
      });
    }
    const { container, changed } = await page(api);
    await pick(container, '[data-part="sandbox"]');
    state.policy.forbid = ['newer'];
    await changed();
    expect(field(container, 'forbid').value).toBe('newer');
  });

  it('with edits, nothing from the service touches the page: one line says it changed', async () => {
    const { api, state, changed: elsewhere } = fakeApi();
    const { container, changed } = await page(api);
    await pick(container, '[data-part="limits"]');
    await setValue(field(container, 'limits.max_cost_usd_per_tree'), '3');
    state.policy.forbid = ['theirs'];
    state.instructions = 'Theirs.';
    elsewhere();
    await changed(4);
    expect(stale(container)).toContain('Changed elsewhere.');
    expect(button(container, 'Reload')).toBeDefined();
    expect(api.getPolicy).toHaveBeenCalledTimes(1);
    // Editing goes on as it was, on every tab.
    expect(field(container, 'limits.max_cost_usd_per_tree').value).toBe('3');
    await setValue(field(container, 'limits.max_cost_usd_per_tree'), '4');
    expect(field(container, 'limits.max_cost_usd_per_tree').value).toBe('4');
    await pick(container, '[data-part="sandbox"]');
    expect(field(container, 'forbid').value).toBe('git push');
    await pick(container, '[data-part="context"]');
    expect(field(container, 'instructions').value).toBe('Be brief.');
  });

  it('an edit set back to the stored value is no edit, so a newer version reads', async () => {
    const { api, state, changed: elsewhere } = fakeApi();
    const { container, changed } = await page(api);
    await pick(container, '[data-part="sandbox"]');
    await setValue(field(container, 'forbid'), 'mine');
    await setValue(field(container, 'forbid'), 'git push');
    expect(container.querySelector('.pr-dirty')).toBeNull();
    state.policy.forbid = ['theirs'];
    elsewhere();
    await changed(4);
    expect(field(container, 'forbid').value).toBe('theirs');
    expect(stale(container)).toBeNull();
  });

  it('Reload with edits asks first; Reload drops them and reads, Cancel keeps them', async () => {
    const { api, state, changed: elsewhere } = fakeApi();
    const { container, changed } = await page(api);
    await pick(container, '[data-part="sandbox"]');
    await setValue(field(container, 'forbid'), 'mine');
    state.policy.forbid = ['theirs'];
    elsewhere();
    await changed(4);
    await click(button(container, 'Reload'));
    const ask = document.querySelector('.reload-ask');
    expect(ask?.textContent).toContain('Sandbox');
    expect(api.getPolicy).toHaveBeenCalledTimes(1);
    await click([...document.querySelectorAll('.reload-ask button')].find((b) => b.textContent === 'Cancel'));
    expect(document.querySelector('.reload-ask')).toBeNull();
    expect(field(container, 'forbid').value).toBe('mine');
    await click(button(container, 'Reload'));
    await click([...document.querySelectorAll('.reload-ask button')].find((b) => b.textContent === 'Reload'));
    await flush();
    expect(field(container, 'forbid').value).toBe('theirs');
    expect(stale(container)).toBeNull();
    expect(container.querySelector('.pr-dirty')).toBeNull();
  });

  it('a save refused with 412 shows "Changed elsewhere" and keeps the edit', async () => {
    const { api, state, changed: elsewhere } = fakeApi();
    const { container } = await page(api);
    state.policy = { ...state.policy, isolation: 'copy' };
    elsewhere();
    await pick(container, '[data-part="sandbox"]');
    await setValue(field(container, 'forbid'), 'git push\nrm');
    await click(button(container, 'Save'));
    await flush();
    expect(stale(container)).toContain('Changed elsewhere.');
    expect(state.policy.forbid).toEqual(['git push']);
    expect(field(container, 'forbid').value).toBe('git push\nrm');
    expect(api.getPolicy).toHaveBeenCalledTimes(1);
  });

  it('a save reads the whole snapshot and clears only its own part; its echo is no news', async () => {
    const { api, state } = fakeApi();
    const { container, changed } = await page(api);
    await pick(container, '[data-part="limits"]');
    await setValue(field(container, 'limits.max_cost_usd_per_tree'), '3');
    await pick(container, '[data-part="sandbox"]');
    await setValue(field(container, 'forbid'), 'git push\nrm');
    await click(button(container, 'Save'));
    await flush();
    expect(state.policy.forbid).toEqual(['git push', 'rm']);
    expect(api.getPolicy).toHaveBeenCalledTimes(2);
    expect(api.getInstructions).toHaveBeenCalledTimes(2);
    const dirty = [...container.querySelectorAll('[data-part]')].filter((x) => x.querySelector('.pr-dirty')).map((x) => x.getAttribute('data-part'));
    expect(dirty).toEqual(['limits']);
    // The stream's settings.changed for this save names its version.
    await changed(state.info.version);
    expect(stale(container)).toBeNull();
  });

  it('locks nothing while a read is in flight; a Save waits only for its own write', async () => {
    const { api, state, etags } = fakeApi();
    const { container, changed } = await page(api);
    // A read that never answers.
    api.getPolicy.mockImplementationOnce(() => new Promise(() => {}));
    await changed(); // no version: reads
    await pick(container, '[data-part="limits"]');
    await setValue(field(container, 'limits.max_cost_usd_per_tree'), '3');
    // A Context write that is held.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    api.putInstructions.mockImplementationOnce(async (t: string) => {
      await held;
      state.instructions = t;
      return { value: t, etag: etags.instructions(), version: state.info.version };
    });
    await pick(container, '[data-part="context"]');
    await setValue(field(container, 'instructions'), 'Held.');
    await click(button(container, 'Save'));
    expect(button(container, 'Saving…')!.disabled).toBe(true);
    expect((field(container, 'instructions') as HTMLTextAreaElement).disabled).toBe(true);
    // Limits saves while Context's write runs and the read hangs.
    await pick(container, '[data-part="limits"]');
    expect(button(container, 'Save')!.disabled).toBe(false);
    await click(button(container, 'Save'));
    await flush();
    expect((state.policy.limits as Record<string, number>).max_cost_usd_per_tree).toBe(3);
    await act(async () => release());
    await flush();
    expect(state.instructions).toBe('Held.');
  });
  it('a read that lands after an edit began touches nothing, and says a newer version exists', async () => {
    const { api, state, changed: elsewhere } = fakeApi();
    const { container, changed } = await page(api);
    await pick(container, '[data-part="sandbox"]');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const read = api.getPolicy.getMockImplementation()!;
    api.getPolicy.mockImplementationOnce(async () => {
      await held;
      return read();
    });
    state.policy.forbid = ['theirs'];
    elsewhere();
    await changed(4); // clean: reads, and the read hangs
    await setValue(field(container, 'forbid'), 'mine');
    await act(async () => release());
    await flush();
    expect(field(container, 'forbid').value).toBe('mine');
    expect(stale(container)).toContain('Changed elsewhere.');
    // Saved now, the edit goes with the ETag it was typed over: refused.
    await click(button(container, 'Save'));
    await flush();
    expect(state.policy.forbid).toEqual(['theirs']);
  });

  it("an event with another writer's version is news, even after the page's own save", async () => {
    const { api, state } = fakeApi();
    const { container, changed } = await page(api);
    await pick(container, '[data-part="limits"]');
    await setValue(field(container, 'limits.max_cost_usd_per_tree'), '3');
    // The post-save read hangs.
    api.getPolicy.mockImplementationOnce(() => new Promise(() => {}));
    await pick(container, '[data-part="sandbox"]');
    await setValue(field(container, 'forbid'), 'git push\nrm');
    await click(button(container, 'Save'));
    await flush();
    const own = state.info.version;
    await changed(own); // the echo of the save
    expect(stale(container)).toBeNull();
    await changed(own + 1); // another writer
    expect(stale(container)).toContain('Changed elsewhere.');
  });

  it('tags the snapshot with the lower version, so a change between the two reads still reads again', async () => {
    const { api, state, changed: elsewhere } = fakeApi();
    // The policy is read at version 3; a change lands at 4; the instructions
    // are read at 5.
    const read = api.getPolicy.getMockImplementation()!;
    const readIns = api.getInstructions.getMockImplementation()!;
    let policyRead!: () => void;
    const policyDone = new Promise<void>((r) => (policyRead = r));
    api.getPolicy.mockImplementationOnce(async () => {
      const r = await read();
      state.policy.forbid = ['at four'];
      elsewhere();
      elsewhere();
      policyRead();
      return r;
    });
    api.getInstructions.mockImplementationOnce(async () => {
      await policyDone;
      return readIns();
    });
    const { container, changed } = await page(api);
    await pick(container, '[data-part="sandbox"]');
    expect(field(container, 'forbid').value).toBe('git push');
    await changed(4);
    expect(field(container, 'forbid').value).toBe('at four');
  });

  it('Advanced refuses to write a key that moved since it was typed', async () => {
    const { api, state } = fakeApi();
    const { container } = await page(api);
    await pick(container, '[data-part="advanced"]');
    await setValue(field(container, 'policy'), JSON.stringify({ ...policy(), limits: { max_cost_usd_per_tree: 3 } }));
    await pick(container, '[data-part="limits"]');
    await setValue(field(container, 'limits.max_cost_usd_per_tree'), '2');
    await click(button(container, 'Save'));
    await flush();
    expect((state.policy.limits as Record<string, number>).max_cost_usd_per_tree).toBe(2);
    await pick(container, '[data-part="advanced"]');
    await click(button(container, 'Save'));
    await flush();
    expect(stale(container)).toContain('Changed elsewhere.');
    expect((state.policy.limits as Record<string, number>).max_cost_usd_per_tree).toBe(2);
  });

  it('Advanced with only its layout changed saves nothing and holds no edit', async () => {
    const { api } = fakeApi();
    const { container } = await page(api);
    await pick(container, '[data-part="advanced"]');
    await setValue(field(container, 'policy'), JSON.stringify(policy()));
    expect(container.querySelector('[data-part="advanced"] .pr-dirty')).not.toBeNull();
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-part="advanced"] .pr-dirty')).toBeNull();
  });
  it("a group control's edit started on an older snapshot is refused, never saved over a change", async () => {
    const { api, state, changed: elsewhere } = fakeApi();
    const { container } = await page(api);
    await pick(container, '[data-part="limits"]');
    await setValue(field(container, 'limits.max_cost_usd_per_tree'), '3');
    // Another writer sets the limit just after a Sandbox save; the read
    // after that save brings it in, under the Limits edit.
    const write = api.patchPolicy.getMockImplementation()!;
    api.patchPolicy.mockImplementationOnce(async (change: Policy, e: string) => {
      const r = await write(change, e);
      state.policy.limits = { max_cost_usd_per_tree: 5 };
      elsewhere();
      return r;
    });
    await pick(container, '[data-part="sandbox"]');
    await setValue(field(container, 'forbid'), 'git push\nrm');
    await click(button(container, 'Save'));
    await flush();
    await pick(container, '[data-part="limits"]');
    expect(field(container, 'limits.max_cost_usd_per_tree').value).toBe('3');
    expect(stale(container)).toBeNull();
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy).toHaveBeenCalledTimes(1);
    expect(stale(container)).toContain('Changed elsewhere.');
    expect((state.policy.limits as Record<string, number>).max_cost_usd_per_tree).toBe(5);
  });

  it('an instructions edit started on an older snapshot is refused with 412', async () => {
    const { api, state, changed: elsewhere } = fakeApi();
    const { container } = await page(api);
    await pick(container, '[data-part="context"]');
    await setValue(field(container, 'instructions'), 'Mine.');
    state.instructions = 'Theirs.';
    elsewhere();
    await pick(container, '[data-part="sandbox"]');
    await setValue(field(container, 'forbid'), 'git push\nrm');
    await click(button(container, 'Save'));
    await flush();
    await pick(container, '[data-part="context"]');
    await click(button(container, 'Save'));
    await flush();
    expect(api.putInstructions).toHaveBeenCalledTimes(1);
    expect(stale(container)).toContain('Changed elsewhere.');
    expect(state.instructions).toBe('Theirs.');
  });

  it('shows the saved value until the snapshot reads it back, so it can be set back', async () => {
    const { api, state } = fakeApi();
    const { container } = await page(api);
    await pick(container, '[data-part="limits"]');
    await setValue(field(container, 'limits.max_cost_usd_per_tree'), '3');
    // The read after the save answers late.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const read = api.getPolicy.getMockImplementation()!;
    api.getPolicy.mockImplementationOnce(async () => {
      await held;
      return read();
    });
    await click(button(container, 'Save'));
    await flush();
    expect(field(container, 'limits.max_cost_usd_per_tree').value).toBe('3');
    expect(container.querySelector('.pr-dirty')).toBeNull();
    // Set back to 0: an edit, and it saves.
    await setValue(field(container, 'limits.max_cost_usd_per_tree'), '0');
    expect(container.querySelector('[data-part="limits"] .pr-dirty')).not.toBeNull();
    await act(async () => release());
    await flush();
    await click(button(container, 'Save'));
    await flush();
    expect(api.patchPolicy).toHaveBeenLastCalledWith({ limits: { max_cost_usd_per_tree: 0 } }, expect.any(String));
    expect((state.policy.limits as Record<string, number>).max_cost_usd_per_tree).toBe(0);
    expect(field(container, 'limits.max_cost_usd_per_tree').value).toBe('0');
    expect(stale(container)).toBeNull();
  });

  it('a read that answers clears the read error, even while edits hold the snapshot', async () => {
    const { api } = fakeApi();
    const { container } = await page(api);
    await pick(container, '[data-part="limits"]');
    await setValue(field(container, 'limits.max_cost_usd_per_tree'), '3');
    await pick(container, '[data-part="sandbox"]');
    await setValue(field(container, 'forbid'), 'git push\nrm');
    api.getPolicy.mockRejectedValueOnce(new Error('agentbus: busy'));
    await click(button(container, 'Save'));
    await flush();
    expect(container.textContent).toContain('agentbus: busy');
    await click(button(container, 'Read again'));
    await flush();
    expect(container.textContent).not.toContain('agentbus: busy');
    await pick(container, '[data-part="limits"]');
    expect(field(container, 'limits.max_cost_usd_per_tree').value).toBe('3');
  });
});

describe('the Settings-Version header', () => {
  it('reads it on a settings answer, and leaves it out when an older AgentBus sends none', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(policy()), { status: 200, headers: { ETag: '"p-1"', 'Settings-Version': '42' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const live = new LiveDataSource({ baseUrl: 'http://x', token: 't' });
    expect((await live.getPolicy()).version).toBe(42);
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ text: 'hi' }), { status: 200, headers: { ETag: '"i-1"' } }));
    const ins = await live.getInstructions();
    expect(ins).toEqual({ value: 'hi', etag: '"i-1"' });
    vi.unstubAllGlobals();
  });
});
