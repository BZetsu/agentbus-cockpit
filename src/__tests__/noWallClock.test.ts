import { describe, expect, it } from 'vitest';

// No test waits on wall-clock time. A test waits for a condition it can read
// (until, untilPopstate in helpers.tsx), and time the code needs to move comes
// from a clock the test hands it (vi.useFakeTimers, then advance it). A sleep,
// a poll with a deadline, or a fake clock that follows the real one makes a
// test pass or fail by how fast the machine is. This reads every test file,
// comments left out, and fails on those shapes.
//
// It also fails on a time setting handed to product code (folderCheckTimeoutMs,
// timeoutMs, pollMs: any name ending in Ms given a value) with no fake clock:
// product code would measure it on real time. A fake clock counts when
// vi.useFakeTimers is called in the same test, or in a beforeEach (or the
// describe or file) around it.
//
// helpers.tsx holds the one real timer (a zero wait, one turn of the event
// loop) and is read like any other file: it calls no timer by name.
const files = import.meta.glob(['./*.ts', './*.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const SHAPES: [RegExp, string][] = [
  [/\bset(?:Timeout|Interval|Immediate)\s*\(/, 'a real timer: wait for a condition with until, or fake the clock and advance it'],
  [/\bvi\.wait(?:For|Until)\s*\(/, 'a poll with its own deadline: use until or untilAdvanced'],
  [/\bshouldAdvanceTime\b/, 'a fake clock that follows the real one: advance it in the test'],
  [/\bperformance\.now\s*\(/, 'a measure of real time'],
];

// Files allowed a count of these shapes, while they are fixed. The list only
// shrinks: a file with fewer than its number fails too, so the number comes
// down with the fix.
const EXCEPTIONS: Record<string, number> = {};

const SELF = './noWallClock.test.ts';

function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

// A name ending in Ms given a value: a property (pollMs: 5, or { pollMs }) or
// a JSX attribute (pollMs={5}). A type (stepMs: number) is not a value.
const SETTING = /\b(\w+Ms)(?::(?!\s*number\b)|=\{)|[{,]\s*(\w+Ms)\s*(?=[,}])/g;
// Names that say how long recorded work took. No code waits on them.
const NOT_SETTINGS = ['durationMs'];

const indent = (line: string) => line.search(/\S/);

// The lines that open the blocks around line i, the nearest first, read from
// the indentation. -1, the file itself, is last.
function around(lines: string[], i: number): number[] {
  const out: number[] = [];
  let depth = indent(lines[i]);
  for (let j = i - 1; j >= 0 && depth > 0; j--) {
    if (indent(lines[j]) < 0 || indent(lines[j]) >= depth) continue;
    depth = indent(lines[j]);
    // A line that only closes or continues a block opens none of its own.
    if (/^\s*[\])}]/.test(lines[j])) continue;
    out.push(j);
  }
  return [...out, -1];
}

// The time settings handed over where no fake clock is set.
function settingsOnRealTime(src: string): string[] {
  const lines = code(src).split('\n');
  // The block each fake clock holds for: a beforeEach's is the one around it.
  const faked = new Set<number>();
  lines.forEach((line, i) => {
    if (!/\bvi\.useFakeTimers\s*\(/.test(line)) return;
    const [home, outer] = around(lines, i);
    faked.add(home >= 0 && /\bbeforeEach\s*\(/.test(lines[home]) ? outer : home);
  });
  const out: string[] = [];
  lines.forEach((line, i) => {
    for (const m of line.matchAll(SETTING)) {
      const name = m[1] ?? m[2];
      if (NOT_SETTINGS.includes(name) || around(lines, i).some((b) => faked.has(b))) continue;
      out.push(`${i + 1}: ${line.trim()} (${name} is measured on real time: call vi.useFakeTimers in the test or a beforeEach, and advance it)`);
    }
  });
  return out;
}

function hits(src: string): string[] {
  const out: string[] = settingsOnRealTime(src);
  code(src)
    .split('\n')
    .forEach((line, i) => {
      for (const [re, why] of SHAPES) if (re.test(line)) out.push(`${i + 1}: ${line.trim()} (${why})`);
    });
  return out;
}

describe('no test waits on wall-clock time', () => {
  it('reads the test files', () => {
    expect(Object.keys(files).length).toBeGreaterThan(50);
    expect(files['./helpers.tsx']).toBeDefined();
  });

  for (const [path, src] of Object.entries(files)) {
    if (path === SELF) continue;
    it(path, () => {
      const found = hits(src);
      const allowed = EXCEPTIONS[path] ?? 0;
      if (found.length > allowed) expect.fail(`${path} waits on wall-clock time:\n${found.join('\n')}`);
      expect(found.length, `${path} has fewer exceptions now: lower its number in EXCEPTIONS`).toBe(allowed);
    });
  }

  it('catches each shape', () => {
    expect(hits('await new Promise((r) => setTimeout(r, 10));')).toHaveLength(1);
    expect(hits('const t = setInterval(tick, 10);')).toHaveLength(1);
    expect(hits('await vi.waitFor(() => expect(x).toBe(1), { timeout: 2000 });')).toHaveLength(1);
    expect(hits('vi.useFakeTimers({ shouldAdvanceTime: true });')).toHaveLength(1);
    expect(hits('const t0 = performance.now();')).toHaveLength(1);
    expect(hits('// a comment naming setTimeout(r, 10)')).toHaveLength(0);
    expect(hits('await vi.advanceTimersByTimeAsync(500);')).toHaveLength(0);
  });

  it('catches a time setting with no fake clock, by its name', () => {
    // As createWorkspace.test.ts was in #179.
    const source = "const source = () => new LiveDataSource({ baseUrl: BASE, folderCheckPollMs: 5, folderCheckTimeoutMs: 200 });";
    const found = hits(source);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain('(folderCheckPollMs is measured on real time');
    expect(found[1]).toContain('(folderCheckTimeoutMs is measured on real time');
    expect(hits(`${source}\nbeforeEach(() => vi.useFakeTimers({ now: 0 }));`)).toHaveLength(0);
    expect(hits(`${source}\nbeforeEach(() => {\n  vi.useFakeTimers();\n});`)).toHaveLength(0);

    const test = (...body: string[]) => ["  it('x', async () => {", ...body.map((l) => `    ${l}`), '  });'].join('\n');
    const panel = 'await render(<ApplyPanel pollMs={5} />);';
    expect(hits(test(panel))).toHaveLength(1);
    expect(hits(test('const pollMs = 5;', 'follow({ pollMs });'))).toHaveLength(1);
    expect(hits(test('vi.useFakeTimers();', panel))).toHaveLength(0);
    // Another test's clock, or another describe's, is not this one's.
    expect(hits([test('vi.useFakeTimers();'), test(panel)].join('\n'))).toHaveLength(1);
    const other = ["describe('a', () => {", '  beforeEach(() => vi.useFakeTimers());', '});', "describe('b', () => {", test(panel), '});'];
    expect(hits(other.join('\n'))).toHaveLength(1);

    expect(hits('function step(stepMs: number) {}')).toHaveLength(0);
    expect(hits('const row = { durationMs: 3000 };')).toHaveLength(0);
  });

  it('lists only files that exist', () => {
    for (const path of Object.keys(EXCEPTIONS)) expect(files[path], path).toBeDefined();
  });
});
