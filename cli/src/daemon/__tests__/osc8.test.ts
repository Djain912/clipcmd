import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { buildButtonsString, buildOsc8Button, BUTTONS_LINE, exitMarker, linkFor, printButtons } from '../osc8';
import type { Block } from '../ringBuffer';

const block: Block = {
  id: '4f1c1d9e-0000-4000-8000-000000000001',
  command: 'ls',
  pwd: '/',
  timestamp: 0,
  exitCode: 0,
  output: '',
  inProgress: false,
};

/** [label, url] pairs of every OSC 8 link in a button line. */
function links(line: string): string[][] {
  return [...line.matchAll(/\x1b\]8;;([^\x07]+)\x07([^\x1b]+)\x1b\]8;;\x07/g)].map((m) => [m[2], m[1]]);
}

describe('OSC 8 buttons', () => {
  const savedScheme = process.env.CLIPCMD_URL_SCHEME;
  afterEach(() => {
    vi.restoreAllMocks();
    if (savedScheme === undefined) delete process.env.CLIPCMD_URL_SCHEME;
    else process.env.CLIPCMD_URL_SCHEME = savedScheme;
  });

  it('builds exactly \\x1b]8;;{url}\\x07{label}\\x1b]8;;\\x07', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (label, url) => {
        expect(buildOsc8Button(label, url)).toBe(`\x1b]8;;${url}\x07${label}\x1b]8;;\x07`);
      })
    );
  });

  it('builds four buttons on one line targeting the right endpoints (http links)', () => {
    const line = buildButtonsString(block, 9666);
    expect(line.endsWith('\n')).toBe(true);
    expect(line.split('\n')).toHaveLength(2);
    expect(links(line)).toEqual([
      ['[COPY CMD]', `http://127.0.0.1:9666/copy?id=${block.id}&type=cmd`],
      ['[COPY OUTPUT]', `http://127.0.0.1:9666/copy?id=${block.id}&type=output`],
      ['[COPY BOTH]', `http://127.0.0.1:9666/copy?id=${block.id}&type=both`],
      ['[+]', `http://127.0.0.1:9666/select?id=${block.id}`],
    ]);
  });

  it('uses clipcmd:// links when the protocol handler is in use', () => {
    delete process.env.CLIPCMD_URL_SCHEME; // the suite runs with a throwaway scheme
    expect(links(buildButtonsString(block, 9666, { scheme: 'clipcmd' }))).toEqual([
      ['[COPY CMD]', `clipcmd://copy?id=${block.id}&type=cmd`],
      ['[COPY OUTPUT]', `clipcmd://copy?id=${block.id}&type=output`],
      ['[COPY BOTH]', `clipcmd://copy?id=${block.id}&type=both`],
      ['[+]', `clipcmd://select?id=${block.id}`],
    ]);
    process.env.CLIPCMD_URL_SCHEME = 'clipcmd-test';
    expect(linkFor('select', 'id=x', 1, 'clipcmd')).toBe('clipcmd-test://select?id=x');
  });

  it('leaves out the output buttons when no output is captured', () => {
    expect(links(buildButtonsString(block, 1, { withOutput: false })).map(([label]) => label)).toEqual([
      '[COPY CMD]',
      '[+]',
    ]);
  });

  it('starts the line with a colored exit marker: green ✓ or red ✗ exit N', () => {
    expect(buildButtonsString(block, 1, { color: true }).startsWith('\x1b[32m\u2713\x1b[39m \x1b]8;;')).toBe(true);
    const failed = buildButtonsString({ ...block, exitCode: 2 }, 1, { color: true });
    expect(failed.startsWith('\x1b[31m\u2717 exit 2\x1b[39m \x1b]8;;')).toBe(true);
    expect(buildButtonsString({ ...block, exitCode: -1 }, 1, { color: false }).startsWith('\u2717 exit -1 \x1b]8;;')).toBe(true);
    // Unknown exit code, or the marker turned off: the line starts with the first button
    expect(buildButtonsString({ ...block, exitCode: null }, 1).startsWith('\x1b]8;;')).toBe(true);
    expect(buildButtonsString(block, 1, { marker: false }).startsWith('\x1b]8;;')).toBe(true);
    expect(links(buildButtonsString({ ...block, exitCode: 1 }, 1)).map(([label]) => label)).toEqual([
      '[COPY CMD]',
      '[COPY OUTPUT]',
      '[COPY BOTH]',
      '[+]',
    ]);
  });

  it('leaves the marker uncolored when NO_COLOR is set', () => {
    const saved = process.env.NO_COLOR;
    try {
      process.env.NO_COLOR = '1';
      expect(buildButtonsString(block, 1).startsWith('\u2713 \x1b]8;;')).toBe(true);
      process.env.NO_COLOR = '';
      expect(buildButtonsString(block, 1).startsWith('\x1b[32m')).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = saved;
    }
  });

  it('exitMarker() for success, failure and an unknown exit code', () => {
    expect(exitMarker(0, false)).toBe('\u2713 ');
    expect(exitMarker(130, false)).toBe('\u2717 exit 130 ');
    expect(exitMarker(null, true)).toBe('');
  });

  it('BUTTONS_LINE recognizes every button line as displayed, and nothing else', () => {
    const displayed = (line: string) => line.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;]*m/g, '').replace(/\n$/, '');
    for (const exitCode of [0, 1, 255, null]) {
      for (const withOutput of [true, false]) {
        for (const marker of [true, false]) {
          expect(BUTTONS_LINE.test(displayed(buildButtonsString({ ...block, exitCode }, 1, { withOutput, marker })))).toBe(true);
        }
      }
    }
    // A console without the glyphs shows a substitute (Windows PowerShell's code page 437)
    expect(BUTTONS_LINE.test('? exit 1 [COPY CMD] [COPY OUTPUT] [COPY BOTH] [+]')).toBe(true);
    expect(BUTTONS_LINE.test('\u221a [COPY CMD] [+]  ')).toBe(true);
    for (const other of ['[COPY CMD]', 'see [COPY CMD] [+]', '[COPY CMD] [+] and more', 'ok exit 1 [COPY CMD] [+]', '\u2713  [COPY CMD] [+]']) {
      expect(BUTTONS_LINE.test(other)).toBe(false);
    }
  });

  it('printButtons writes the same string to stderr', () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    printButtons(block, 1234);
    expect(spy).toHaveBeenCalledWith(buildButtonsString(block, 1234));
  });
});
