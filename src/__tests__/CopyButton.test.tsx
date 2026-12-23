// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CopyButton } from '../components/Icons';
import { click, render } from './helpers';

describe('CopyButton', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  function stubClipboard(): ReturnType<typeof vi.fn> {
    const writeText = vi.fn(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    return writeText;
  }

  it('copies the given markdown source to the clipboard', async () => {
    const writeText = stubClipboard();
    const md = '**Bold** and `code`\n\n- item';
    const r = await render(<CopyButton text={md} />);
    await click(r.container.querySelector('button'));
    expect(writeText).toHaveBeenCalledWith(md);
    r.unmount();
  });

  it('shows the copied label after a click', async () => {
    // The label goes after a while: the clock is the test's, so not before it is read.
    vi.useFakeTimers();
    stubClipboard();
    const r = await render(<CopyButton text="x" copiedLabel="Copied" />);
    await click(r.container.querySelector('button'));
    expect(r.container.querySelector('.copy-ok')?.textContent).toBe('Copied');
    r.unmount();
  });
});
