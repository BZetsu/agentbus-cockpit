// @vitest-environment jsdom
// Browse and New folder in New session: a "Choose a folder" dialog over the
// form. It only picks a folder: the field gets it, everything else typed in
// the form stays, and the session starts from the form's own Start.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewSessionDialog } from '../components/NewSessionDialog';
import { pathParts } from '../components/FolderBrowser';
import { badFolderName, FOLDER_BROWSE_API, FolderListing, listFolder, makeFolder } from '../data/folderBrowse';
import { LiveDataSource } from '../data/LiveDataSource';
import { RunnerInfo, SavedAgent } from '../types';
import { click, flush, render, unmountAll, until } from './helpers';

const BASE = 'http://cockpit.test';
const HOME = '/Users/me';
const AGENTS = [{ id: 'claude', name: 'Claude Code', harness: 'claude' } as SavedAgent, { id: 'codex', name: 'Codex', harness: 'codex' } as SavedAgent];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

// A machine's folders: each path's child folder names.
const TREE: Record<string, string[]> = {
  [HOME]: ['.aws', '.cache', 'Sites', 'notes'],
  [`${HOME}/.config`]: ['.git', 'gh'],
  [`${HOME}/Sites`]: ['agentbus', 'cockpit'],
  [`${HOME}/Sites/agentbus`]: [],
  [`${HOME}/Sites/agentbus/new`]: [],
  '/w/app': ['src'],
};

function listing(path: string): FolderListing {
  if (path === '/') return { path, home: HOME, folders: TREE[path] ?? [] };
  return { path, parent: path.slice(0, path.lastIndexOf('/')) || '/', home: HOME, folders: TREE[path] ?? [] };
}

async function type(el: Element | null, value: string) {
  if (!el) throw new Error('no input');
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const picker = () => document.querySelector('.folder-dialog');
const field = () => document.querySelector<HTMLInputElement>('.session-dialog input[name="folder"]')!;
const nameField = () => document.querySelector<HTMLInputElement>('.session-dialog input[name="name"]')!;
const crumbs = () => [...document.querySelectorAll<HTMLButtonElement>('.folder-dialog .fd-path .crumb')];
const children = () => [...document.querySelectorAll<HTMLButtonElement>('.folder-dialog .fd-child')].map((b) => b.textContent);
const childButton = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('.folder-dialog .fd-child')].find((b) => b.textContent === name)!;
const byText = (scope: ParentNode, sel: string, text: string) => [...scope.querySelectorAll<HTMLElement>(sel)].find((b) => b.textContent?.trim() === text) ?? null;

async function open(opts: { machines?: RunnerInfo[]; refuseMake?: string; refuseList?: { path: string; error: string } } = {}) {
  const browse = vi.fn(async (_machine: string | undefined, path?: string) => {
    if (opts.refuseList && path === opts.refuseList.path) throw new Error(opts.refuseList.error);
    return listing(path ?? HOME);
  });
  const make = vi.fn(async (_machine: string | undefined, path: string, name: string) => {
    if (opts.refuseMake) throw new Error(opts.refuseMake);
    return `${path}/${name}`;
  });
  const onStart = vi.fn(async () => {});
  const r = await render(
    <NewSessionDialog
      loadAgents={async () => AGENTS}
      onStart={onStart}
      onClose={() => {}}
      recentFolders={() => []}
      machines={opts.machines}
      browseFolder={browse}
      makeFolder={make}
    />
  );
  await flush();
  return { r, browse, make, onStart };
}

async function browse() {
  await click(document.querySelector('.session-dialog .nd-browse'));
  await until(() => !!picker() && crumbs().length > 0, 'the picker to list a folder');
}

describe('the data module', () => {
  // The clock the time limit is read from is the test's: it stands still, so
  // a slow run never reaches the limit. The zero wait between reads is real.
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => vi.useRealTimers());
  const http = { baseUrl: BASE, headers: { Authorization: 'Bearer t' }, pollMs: 0, timeoutMs: 1000 };

  // A POST of a machine action of kind (folder.list or folder.make), as the
  // mocks below see it.
  const posted = (url: string, init: RequestInit | undefined, kind: string) =>
    url.endsWith(FOLDER_BROWSE_API.actions) && (JSON.parse(String(init?.body ?? '{}')) as { kind?: string }).kind === kind;

  it('lists a folder: posts a folder.list action (no path for home), then reads it until it has answered', async () => {
    const calls: { url: string; body?: unknown }[] = [];
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (posted(url, init, FOLDER_BROWSE_API.list)) return json({ id: 'ma_1', kind: 'folder.list', machine: 'con_1', state: 'queued' }, 202);
      reads++;
      return json(
        reads === 1
          ? { id: 'ma_1', state: 'queued' }
          : { id: 'ma_1', state: 'done', result: { path: HOME, parent: '/Users', home: HOME, folders: ['b', 'a'] } }
      );
    });
    expect(await listFolder(http, { machine: 'con_1' })).toEqual({ path: HOME, parent: '/Users', home: HOME, folders: ['a', 'b'] });
    expect(calls[0]).toEqual({ url: `${BASE}/api/v0/machine-actions`, body: { kind: 'folder.list', input: {}, machine: 'con_1' } });
    expect(calls.slice(1).map((c) => c.url)).toEqual([`${BASE}/api/v0/machine-actions/ma_1`, `${BASE}/api/v0/machine-actions/ma_1`]);
  });

  it('makes a folder: posts a folder.make action with the folder shown and the name, and answers its path', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (posted(url, init, FOLDER_BROWSE_API.make)) {
        bodies.push(JSON.parse(String(init!.body)));
        return json({ id: 'ma_2', state: 'queued' }, 202);
      }
      return json({ id: 'ma_2', state: 'done', result: { path: `${HOME}/x` } });
    });
    expect(await makeFolder(http, { machine: 'con_1', path: HOME, name: 'x' })).toBe(`${HOME}/x`);
    expect(bodies).toEqual([{ kind: 'folder.make', input: { path: HOME, name: 'x' }, machine: 'con_1' }]);
  });

  it("a refused action rejects with the service's refused text", async () => {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) =>
      posted(url, init, FOLDER_BROWSE_API.make)
        ? json({ id: 'ma_3', state: 'queued' }, 202)
        : json({ id: 'ma_3', state: 'refused', refused: 'a folder of that name is already there' })
    );
    await expect(makeFolder(http, { path: HOME, name: 'x' })).rejects.toThrow('a folder of that name is already there');
  });

  it('an action read too late reads refused, and rejects in its words', async () => {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) =>
      posted(url, init, FOLDER_BROWSE_API.list)
        ? json({ id: 'j', state: 'queued' }, 202)
        : json({ id: 'j', state: 'refused', refused: 'this listing is too old; list the folder again' })
    );
    await expect(listFolder(http, { path: HOME })).rejects.toThrow('list the folder again');
  });

  it('a listing at the root has no parent, and keeps more when names were cut', async () => {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) =>
      posted(url, init, FOLDER_BROWSE_API.list)
        ? json({ id: 'j', state: 'queued' }, 202)
        : json({ id: 'j', state: 'done', result: { path: '/', home: HOME, folders: [], more: true } })
    );
    expect(await listFolder(http, { path: '/' })).toEqual({ path: '/', home: HOME, folders: [], more: true });
  });

  it('the live source reaches the routes through the module', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      urls.push(url);
      return posted(url, init, FOLDER_BROWSE_API.list)
        ? json({ id: 'c', state: 'queued' }, 202)
        : json({ id: 'c', state: 'done', result: { path: HOME, parent: '/Users', home: HOME, folders: [] } });
    });
    const src = new LiveDataSource({ baseUrl: BASE, token: 't', folderCheckPollMs: 0 });
    expect((await src.browseFolder({})).path).toBe(HOME);
    expect(urls).toEqual([`${BASE}/api/v0/machine-actions`, `${BASE}/api/v0/machine-actions/c`]);
  });

  it('refuses an empty name, or one with "/"', () => {
    expect(badFolderName('')).not.toBeNull();
    expect(badFolderName('  ')).not.toBeNull();
    expect(badFolderName('a/b')).not.toBeNull();
    expect(badFolderName('new')).toBeNull();
  });

  it('shows the home as ~, and a path outside it from /', () => {
    expect(pathParts(`${HOME}/Sites/agentbus`, HOME)).toEqual([
      { label: '~', path: HOME },
      { label: 'Sites', path: `${HOME}/Sites` },
      { label: 'agentbus', path: `${HOME}/Sites/agentbus` },
    ]);
    expect(pathParts('/w/app', HOME).map((p) => p.label)).toEqual(['/', 'w', 'app']);
  });
});

describe('Choose a folder', () => {
  it("opens at the machine's home with an empty field: no path is sent", async () => {
    const { browse: b } = await open();
    await browse();
    expect(b).toHaveBeenCalledWith(undefined, undefined);
    expect(picker()!.getAttribute('aria-label')).toBe('Choose a folder');
    expect(crumbs().map((c) => c.textContent)).toEqual(['~']);
    expect(children()).toEqual(['Sites', 'notes']);
  });

  it('leaves hidden folders out of the list; a hidden folder in the field still opens there', async () => {
    const { browse: b } = await open();
    await browse();
    expect(children()).toEqual(['Sites', 'notes']);
    await click(byText(picker()!, 'button', 'Cancel'));
    await type(field(), `${HOME}/.config`);
    await browse();
    expect(b).toHaveBeenLastCalledWith(undefined, `${HOME}/.config`);
    expect(crumbs().map((c) => c.textContent)).toEqual(['~', '.config']);
    expect(children()).toEqual(['gh']);
  });

  it('says "No folders here." in one muted line for an empty folder', async () => {
    await open();
    await type(field(), `${HOME}/Sites/agentbus`);
    await browse();
    const empty = picker()!.querySelector('.fd-empty')!;
    expect(empty.textContent).toBe('No folders here.');
    expect(empty.classList.contains('nd-note')).toBe(true);
    expect(picker()!.textContent).not.toMatch(/\bnone\b/);
  });

  it('opens at the folder already in the field, on the machine the dialog targets', async () => {
    const machines = [{ id: 'run_1', name: 'mac', machine: 'con_1', online: true, role: 'runner' } as RunnerInfo];
    const { browse: b } = await open({ machines });
    await type(field(), '/w/app');
    await browse();
    expect(b).toHaveBeenCalledWith('con_1', '/w/app');
    expect(crumbs().map((c) => c.textContent)).toEqual(['/', 'w', 'app']);
  });

  it('says in one muted line when the runner cut the list', async () => {
    const { browse: b } = await open();
    b.mockImplementation(async (_m: string | undefined, path?: string) => ({ ...listing(path ?? HOME), more: path === undefined }));
    await browse();
    expect(picker()!.querySelector('.fd-more.nd-note')!.textContent).toBe('The list is cut.');
    await click(childButton('Sites'));
    await until(() => children().includes('agentbus'), 'Sites to be listed');
    expect(picker()!.querySelector('.fd-more')).toBeNull();
  });

  it('a folder goes in, and a path part goes up to it', async () => {
    const { browse: b } = await open();
    await browse();
    await click(childButton('Sites'));
    await until(() => children().includes('agentbus'), 'Sites to be listed');
    expect(b).toHaveBeenLastCalledWith(undefined, `${HOME}/Sites`);
    await click(childButton('agentbus'));
    await until(() => crumbs().length === 3, 'agentbus to be listed');
    expect(crumbs().map((c) => c.textContent)).toEqual(['~', 'Sites', 'agentbus']);
    await click(crumbs()[1]);
    await until(() => crumbs().length === 2, 'Sites again');
    expect(b).toHaveBeenLastCalledWith(undefined, `${HOME}/Sites`);
    await click(crumbs()[0]);
    await until(() => crumbs().length === 1, 'home again');
    expect(b).toHaveBeenLastCalledWith(undefined, HOME);
  });

  it('each row has the Folder icon and its name in the UI font; the path parts too, never monospace', async () => {
    await open();
    await browse();
    const rows = [...picker()!.querySelectorAll('.fd-list .fd-child, .fd-list .fd-up')];
    expect(rows.length).toBe(3);
    for (const row of rows) {
      expect(row.querySelector('svg.lucide-folder')).not.toBeNull();
      expect(row.querySelector('.fd-name')).not.toBeNull();
      expect(row.querySelector('code')).toBeNull();
    }
    expect(picker()!.querySelector('.fd-path code, .fd-list code')).toBeNull();
    // The stylesheet side (no monospace rule) is in folderBrowseCss.test.ts.
  });

  it('".." at the top goes up one level, and is absent at the machine\'s root', async () => {
    const { browse: b } = await open();
    await type(field(), `${HOME}/Sites`);
    await browse();
    const first = picker()!.querySelector('.fd-list')!.firstElementChild!;
    expect(first.classList.contains('fd-up')).toBe(true);
    expect(first.textContent).toBe('..');
    await click(first);
    await until(() => crumbs().length === 1, 'home to be listed');
    expect(b).toHaveBeenLastCalledWith(undefined, HOME);
    expect(children()).toEqual(['Sites', 'notes']);
    // From the home it goes on up, out of it, to the root, where it is gone.
    await click(picker()!.querySelector('.fd-up'));
    await until(() => crumbs().map((c) => c.textContent).join('/') === '//Users', '/Users to be listed');
    await click(picker()!.querySelector('.fd-up'));
    await until(() => crumbs().length === 1 && crumbs()[0].textContent === '/', 'the root to be listed');
    expect(b).toHaveBeenLastCalledWith(undefined, '/');
    expect(picker()!.querySelector('.fd-up')).toBeNull();
  });

  it('Use this folder fills the field and keeps everything else in the form', async () => {
    const { onStart } = await open();
    await type(nameField(), 'my session');
    await browse();
    await click(childButton('Sites'));
    await until(() => children().includes('agentbus'), 'Sites to be listed');
    await click(byText(picker()!, 'button', 'Use this folder'));
    expect(picker()).toBeNull();
    expect(field().value).toBe(`${HOME}/Sites`);
    expect(nameField().value).toBe('my session');
    expect(document.querySelector('.session-dialog')!.textContent).toContain('Claude Code');
    expect(onStart).not.toHaveBeenCalled();
  });

  it('Cancel changes nothing', async () => {
    const { onStart } = await open();
    await type(field(), '/w/app');
    await type(nameField(), 'kept');
    await browse();
    await click(childButton('src'));
    await until(() => crumbs().length === 4, 'src to be listed');
    await click(byText(picker()!, 'button', 'Cancel'));
    expect(picker()).toBeNull();
    expect(field().value).toBe('/w/app');
    expect(nameField().value).toBe('kept');
    expect(onStart).not.toHaveBeenCalled();
  });

  it('New folder makes it inside the folder shown and moves the list into it; the field and the form wait', async () => {
    const { make, browse: b, onStart } = await open();
    await type(nameField(), 'kept');
    await browse();
    await click(childButton('Sites'));
    await until(() => children().includes('agentbus'), 'Sites to be listed');
    await click(childButton('agentbus'));
    await until(() => crumbs().length === 3, 'agentbus to be listed');
    await click(picker()!.querySelector('.fd-new'));
    await type(picker()!.querySelector('input[name="new-folder"]'), 'new');
    await click(picker()!.querySelector('.fd-make'));
    await until(() => crumbs().length === 4, 'the list to move into the new folder');
    expect(make).toHaveBeenCalledWith(undefined, `${HOME}/Sites/agentbus`, 'new');
    expect(b).toHaveBeenLastCalledWith(undefined, `${HOME}/Sites/agentbus/new`);
    expect(crumbs().map((c) => c.textContent)).toEqual(['~', 'Sites', 'agentbus', 'new']);
    // Still in the picker: the field fills only on Use this folder.
    expect(picker()).not.toBeNull();
    expect(field().value).toBe('');
    await click(byText(picker()!, 'button', 'Use this folder'));
    expect(field().value).toBe(`${HOME}/Sites/agentbus/new`);
    expect(nameField().value).toBe('kept');
    expect(onStart).not.toHaveBeenCalled();
  });

  it('refuses an empty name or one with "/" before sending', async () => {
    const { make } = await open();
    await browse();
    await click(picker()!.querySelector('.fd-new'));
    await click(picker()!.querySelector('.fd-make'));
    expect(picker()!.querySelector('.fd-make-error')).not.toBeNull();
    await type(picker()!.querySelector('input[name="new-folder"]'), 'a/b');
    await click(picker()!.querySelector('.fd-make'));
    expect(picker()!.querySelector('.fd-make-error')!.textContent).toContain('/');
    expect(make).not.toHaveBeenCalled();
  });

  it.each([
    { isComposing: true, keyCode: 0 },
    { isComposing: false, keyCode: 229 },
  ])('Enter confirming an IME candidate makes no folder (isComposing=$isComposing, keyCode=$keyCode)', async ({ isComposing, keyCode }) => {
    const { make } = await open();
    await browse();
    await click(picker()!.querySelector('.fd-new'));
    const box = picker()!.querySelector<HTMLInputElement>('input[name="new-folder"]')!;
    await type(box, '日本語');
    const confirm = new KeyboardEvent('keydown', { key: 'Enter', isComposing, keyCode, bubbles: true, cancelable: true });
    await act(async () => {
      box.dispatchEvent(confirm);
    });
    await flush();
    expect(make).not.toHaveBeenCalled();
    expect(confirm.defaultPrevented).toBe(false);
    // A separate, ordinary Enter makes the folder.
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
    });
    await flush();
    expect(make).toHaveBeenCalledWith(undefined, HOME, '日本語');
  });

  it('makes nothing while a listing loads: Make and Enter do nothing, and the box and button are greyed out', async () => {
    vi.useFakeTimers();
    // The real data module behind the dialog: the listing of home by its
    // path (a path part's click) never answers, so it stays loading.
    const urls: string[] = [];
    const kinds: string[] = [];
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      urls.push(url);
      const sent = init?.body ? (JSON.parse(String(init.body)) as { kind?: string; input?: { path?: string } }) : {};
      if (sent.kind) kinds.push(sent.kind);
      if (sent.kind === FOLDER_BROWSE_API.list) {
        const path = sent.input?.path;
        return Promise.resolve(json({ id: path === HOME ? 'hang' : `l:${path ?? ''}`, state: 'queued' }, 202));
      }
      if (sent.kind === FOLDER_BROWSE_API.make) return Promise.resolve(json({ id: 'm', state: 'queued' }, 202));
      if (url.endsWith('/hang')) return new Promise<Response>(() => {});
      if (url.endsWith('/m')) return Promise.resolve(json({ id: 'm', state: 'done', result: { path: `${HOME}/Sites/x` } }));
      const path = decodeURIComponent(url.slice(url.indexOf('/l%3A') + 5)) || HOME;
      return Promise.resolve(json({ state: 'done', result: listing(path) }));
    });
    const src = new LiveDataSource({ baseUrl: BASE, token: 't', folderCheckPollMs: 0 });
    await render(
      <NewSessionDialog
        loadAgents={async () => AGENTS}
        onStart={async () => {}}
        onClose={() => {}}
        recentFolders={() => []}
        browseFolder={(machine, path) => src.browseFolder({ machine, path })}
        makeFolder={(machine, path, name) => src.makeFolder({ machine, path, name })}
      />
    );
    await flush();
    await browse();
    await click(childButton('Sites'));
    await until(() => children().includes('agentbus'), 'Sites to be listed');
    await click(picker()!.querySelector('.fd-new'));
    const box = () => picker()!.querySelector<HTMLInputElement>('input[name="new-folder"]')!;
    await type(box(), 'x');
    await click(crumbs()[0]);
    await until(() => urls.some((u) => u.endsWith('/hang')), 'the listing of home to be asked for');
    expect(box().disabled).toBe(true);
    expect(picker()!.querySelector<HTMLButtonElement>('.fd-make')!.disabled).toBe(true);
    await click(picker()!.querySelector('.fd-make'));
    await act(async () => {
      box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    expect(kinds.filter((k) => k === FOLDER_BROWSE_API.make)).toEqual([]);
  });

  it("closes when the dialog's machine changes while it is open", async () => {
    const browseFn = vi.fn(async (_m: string | undefined, path?: string) => listing(path ?? HOME));
    const dialog = (machines: RunnerInfo[]) => (
      <NewSessionDialog
        loadAgents={async () => AGENTS}
        onStart={async () => {}}
        onClose={() => {}}
        recentFolders={() => []}
        machines={machines}
        browseFolder={browseFn}
      />
    );
    const r = await render(dialog([]));
    await flush();
    await browse();
    expect(browseFn).toHaveBeenCalledWith(undefined, undefined);
    // The machines load while the picker is open, and the dialog takes one.
    await act(async () => {
      r.root.render(dialog([{ id: 'run_1', name: 'mac', machine: 'con_1', online: true, role: 'runner' } as RunnerInfo]));
    });
    await flush();
    expect(picker()).toBeNull();
    expect(field().value).toBe('');
  });

  it("shows the service's reason by the name box when it refuses", async () => {
    await open({ refuseMake: 'a folder of that name is already there' });
    await browse();
    await click(picker()!.querySelector('.fd-new'));
    await type(picker()!.querySelector('input[name="new-folder"]'), 'notes');
    await click(picker()!.querySelector('.fd-make'));
    await until(() => !!picker()!.querySelector('.fd-make-error'), 'the refusal');
    expect(picker()!.querySelector('.fd-make-error')!.textContent).toBe('a folder of that name is already there');
    expect(picker()!.querySelector('input[name="new-folder"]')).not.toBeNull();
    expect(field().value).toBe('');
  });
});

// Each step replaces the row that had focus, or greys it out while the next
// listing loads. Focus is put back inside the picker, never left on the page
// body, where the next Tab would leave the picker for the page behind it.
describe('Choose a folder: keyboard focus', () => {
  const focused = () => document.activeElement as HTMLElement | null;
  const press = async (el: Element | null, key: string) => {
    await act(async () => {
      el!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
  };

  it('opens with focus on the first row of the list: "..", or at the root the first control in the list', async () => {
    await open();
    await browse();
    expect(focused()).toBe(picker()!.querySelector('.fd-up'));
    unmountAll();
    await open();
    await type(field(), '/');
    await browse();
    expect(picker()!.querySelector('.fd-up')).toBeNull();
    expect(focused()).toBe(picker()!.querySelector('.fd-list button'));
  });

  it('a folder gone into puts focus on ".." in its list', async () => {
    await open();
    await browse();
    const row = childButton('Sites');
    row.focus();
    await click(row);
    await until(() => children().includes('agentbus'), 'Sites to be listed');
    expect(focused()).toBe(picker()!.querySelector('.fd-up'));
  });

  it('".." and a path part put focus on the first row of the folder they list', async () => {
    await open();
    await type(field(), `${HOME}/Sites/agentbus`);
    await browse();
    const up = picker()!.querySelector<HTMLButtonElement>('.fd-up')!;
    up.focus();
    await click(up);
    await until(() => crumbs().length === 2, 'Sites to be listed');
    expect(focused()).toBe(picker()!.querySelector('.fd-up'));
    const home = crumbs()[0];
    home.focus();
    await click(home);
    await until(() => crumbs().length === 1, 'home to be listed');
    expect(focused()).toBe(picker()!.querySelector('.fd-up'));
  });

  it('Esc in the name box closes it and puts focus on New folder', async () => {
    await open();
    await browse();
    await click(picker()!.querySelector('.fd-new'));
    const box = picker()!.querySelector('input[name="new-folder"]');
    expect(focused()).toBe(box);
    await press(box, 'Escape');
    expect(picker()!.querySelector('input[name="new-folder"]')).toBeNull();
    expect(picker()).not.toBeNull();
    expect(focused()).toBe(picker()!.querySelector('.fd-new'));
  });

  it('a folder made puts focus in the list of the new folder', async () => {
    await open();
    await browse();
    await click(picker()!.querySelector('.fd-new'));
    const box = picker()!.querySelector('input[name="new-folder"]');
    await type(box, 'new');
    await press(box, 'Enter');
    await until(() => crumbs().length === 2, 'the list to move into the new folder');
    expect(focused()).toBe(picker()!.querySelector('.fd-up'));
  });

  it('a refused name keeps focus in the name box', async () => {
    await open({ refuseMake: 'a folder of that name is already there' });
    await browse();
    await click(picker()!.querySelector('.fd-new'));
    const box = picker()!.querySelector('input[name="new-folder"]');
    await type(box, 'notes');
    await press(box, 'Enter');
    await until(() => !!picker()!.querySelector('.fd-make-error'), 'the refusal');
    expect(focused()).toBe(picker()!.querySelector('input[name="new-folder"]'));
  });

  it('a folder that cannot be listed puts focus on ~, the way back', async () => {
    await open({ refuseList: { path: `${HOME}/Sites`, error: 'permission denied' } });
    await browse();
    const row = childButton('Sites');
    row.focus();
    await click(row);
    await until(() => !!picker()!.querySelector('.fd-home'), 'the error');
    expect(focused()).toBe(picker()!.querySelector('.fd-home'));
  });
});
