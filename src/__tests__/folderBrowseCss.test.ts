// Choose a folder reads in the UI's own font: no rule of the picker sets
// monospace. jsdom lays nothing out, so this reads the stylesheet.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../styles/app.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

describe('Choose a folder', () => {
  it('sets no monospace on the path or the rows', () => {
    const rules = [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)].filter((m) => /\.fd-|\.folder-dialog/.test(m[1]));
    expect(rules.length).toBeGreaterThan(0);
    for (const m of rules) expect(m[2]).not.toMatch(/--mono|monospace/);
  });

  it('gives the folder list a fixed height so its rows stay put', () => {
    const list = [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)].find((m) => m[1].trim() === '.fd-list');
    expect(list).toBeDefined();
    expect(list![2]).toMatch(/(^|;)\s*height:\s*16rem\s*(;|$)/);
    expect(list![2]).not.toMatch(/max-height/);
  });
});
