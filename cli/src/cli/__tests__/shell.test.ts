import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Terminal } from '@xterm/headless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  asPaste,
  EXIT_CANNOT_START,
  extractText,
  findButtonsLine,
  joinSplitAltKeys,
  OutputCapture,
  PasteModeTracker,
  PtyModule,
  PtyProcess,
  resolveShell,
  run,
  shellArgs,
  ShellDeps,
} from '../commands/shell';
import { makeTempDir, removeDir, waitFor } from '../../../test/helpers';
import type { AgentMessage } from '../../shared/agentInbox';

const ESC = '\x1b';
const BEL = '\x07';
const mark = (kind: 'start' | 'end', seq: number) => `${ESC}]9999;clipcmd;${kind};${seq}${BEL}`;
/** What the daemon prints after a command (visible text of the OSC 8 buttons). */
const BUTTONS = `${ESC}]8;;clipcmd://copy?id=1&type=cmd${BEL}[COPY CMD]${ESC}]8;;${BEL} ${ESC}]8;;clipcmd://copy?id=1&type=output${BEL}[COPY OUTPUT]${ESC}]8;;${BEL} ${ESC}]8;;clipcmd://copy?id=1&type=both${BEL}[COPY BOTH]${ESC}]8;;${BEL} ${ESC}]8;;clipcmd://select?id=1${BEL}[+]${ESC}]8;;${BEL}\r\n`;

class FakePty implements PtyProcess {
  written: string[] = [];
  resizes: Array<[number, number]> = [];
  kills = 0;
  private dataListener: (data: string) => void = () => {};
  private exitListener: (e: { exitCode: number }) => void = () => {};
  onData(listener: (data: string) => void) {
    this.dataListener = listener;
  }
  onExit(listener: (e: { exitCode: number }) => void) {
    this.exitListener = listener;
  }
  write(data: string) {
    this.written.push(data);
  }
  resize(cols: number, rows: number) {
    this.resizes.push([cols, rows]);
  }
  kill() {
    this.kills++;
  }
  emitData(data: string) {
    this.dataListener(data);
  }
  exit(code: number) {
    this.exitListener({ exitCode: code });
  }
}

function fakeStdin(isTTY = true) {
  const stdin = new EventEmitter() as EventEmitter & Record<string, unknown>;
  stdin.isTTY = isTTY;
  stdin.rawModes = [] as boolean[];
  stdin.setRawMode = (mode: boolean) => (stdin.rawModes as boolean[]).push(mode);
  stdin.resume = vi.fn();
  stdin.pause = vi.fn();
  return stdin;
}

function fakeStdout() {
  const stdout = new EventEmitter() as EventEmitter & Record<string, unknown>;
  stdout.columns = 120;
  stdout.rows = 40;
  stdout.chunks = [] as string[];
  stdout.write = (chunk: string) => (stdout.chunks as string[]).push(chunk);
  return stdout;
}

/** Writes to a headless terminal and resolves once parsed. */
function feed(capture: OutputCapture, data: string): Promise<void> {
  return new Promise((resolve) => capture.write(data, resolve));
}

describe('OutputCapture (cutting command output out of the mirrored session)', () => {
  let term: Terminal;
  let sent: Array<[number, string]>;
  let capture: OutputCapture;

  beforeEach(() => {
    term = new Terminal({ cols: 40, rows: 6, scrollback: 1000, allowProposedApi: true });
    sent = [];
    capture = new OutputCapture(term, (seq, text) => sent.push([seq, text]), Date.now, 20, 400);
  });
  afterEach(() => term.dispose());

  it('captures the text between start and the button line', async () => {
    await feed(capture, `PS> echo hi\r\n${mark('start', 1)}hello\r\nworld\r\n${mark('end', 1)}${BUTTONS}PS> `);
    await waitFor(() => sent.length === 1, 2000);
    expect(sent).toEqual([[1, 'hello\nworld']]);
  });

  describe('running(): what a command still running shows (for clipcmd mcp)', () => {
    it('is the screen as the terminal shows it: progress frames and cursor jumps resolved', async () => {
      expect(capture.running()).toBeUndefined();
      await feed(capture, `PS> npm run dev\r\n${mark('start', 4)}ready\r\nbuilding 10%\rbuilding 60%\rbuilding 100%`);
      expect(capture.running()).toEqual({ seq: 4, text: 'ready\nbuilding 100%' });
      // A partial repaint at an absolute position, as Windows' pseudo-console sends it
      await feed(capture, '\x1b[3;10H55%\x1b[K');
      expect(capture.running()).toEqual({ seq: 4, text: 'ready\nbuilding 55%' });
      await feed(capture, `\r\n${mark('end', 4)}`);
      expect(capture.running()).toBeUndefined(); // finished: its output goes to the daemon as before
      await waitFor(() => sent.length === 1, 2000); // no button line: sent once the wait is over
      expect(sent).toEqual([[4, 'ready\nbuilding 55%']]);
    });

    it('keeps what is left when the start scrolled out of the scrollback', async () => {
      await feed(capture, `$ seq 3000\r\n${mark('start', 2)}`);
      await feed(capture, Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join('\r\n'));
      const { seq, text } = capture.running()!;
      expect(seq).toBe(2);
      expect(text.split('\n').at(-1)).toBe('line 3000');
      expect(text.split('\n').length).toBeGreaterThan(900); // the 1000-line scrollback, not just the screen
    });

    it('has nothing while a full-screen app holds the alternate screen', async () => {
      await feed(capture, `\x1b[?1049h${mark('start', 5)}vim screen`);
      expect(capture.running()).toBeUndefined();
    });
  });

  it('handles markers that overtook the text (Windows pseudo-console reordering)', async () => {
    // Both markers arrive before the command echo and output are drawn
    await feed(capture, `PS> ${mark('start', 3)}${mark('end', 3)}`);
    await feed(capture, `echo hi\r\nhello\r\n`);
    await feed(capture, `${BUTTONS}PS> `);
    await waitFor(() => sent.length === 1, 2000);
    expect(sent).toEqual([[3, 'hello']]);
  });

  it('waits for output that is still arriving when the end marker comes', async () => {
    await feed(capture, `PS> x\r\n${mark('start', 1)}${mark('end', 1)}`);
    await new Promise((r) => setTimeout(r, 60));
    expect(sent).toEqual([]);
    await feed(capture, `late line\r\n${BUTTONS}PS> `);
    await waitFor(() => sent.length === 1, 2000);
    expect(sent).toEqual([[1, 'late line']]);
  });

  it('keeps all output of a command that scrolled far past the screen', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
    await feed(capture, `PS> x\r\n${mark('start', 1)}${lines.join('\r\n')}\r\n${mark('end', 1)}${BUTTONS}PS> `);
    await waitFor(() => sent.length === 1, 2000);
    expect(sent[0][1]).toBe(lines.join('\n'));
  });

  it('joins wrapped lines, drops colors, and keeps only the final state of redraws', async () => {
    const long = 'x'.repeat(100); // 40 columns: wraps over three rows
    await feed(
      capture,
      `PS> x\r\n${mark('start', 1)}${long}\r\n${ESC}[31mred${ESC}[0m\r\nprogress 10%\rprogress 100%\r\n${mark('end', 1)}${BUTTONS}PS> `
    );
    await waitFor(() => sent.length === 1, 2000);
    expect(sent[0][1]).toBe(`${long}\nred\nprogress 100%`);
  });

  it('includes a last line without a newline', async () => {
    await feed(capture, `PS> x\r\n${mark('start', 1)}no newline${mark('end', 1)}\r\n${BUTTONS}PS> `);
    await waitFor(() => sent.length === 1, 2000);
    expect(sent[0][1]).toBe('no newline');
  });

  it('gives up waiting for the buttons (daemon stopped) and stops before the prompt', async () => {
    await feed(capture, `PS> x\r\n${mark('start', 1)}out\r\n${mark('end', 1)}PS> `);
    await waitFor(() => sent.length === 1, 3000);
    expect(sent).toEqual([[1, 'out']]);
  });

  it('ignores an end marker for a different command and other OSC 9999 users', async () => {
    await feed(capture, `${ESC}]9999;other;thing${BEL}PS> x\r\n${mark('start', 2)}a\r\n${mark('end', 1)}`);
    await new Promise((r) => setTimeout(r, 100));
    expect(sent).toEqual([]);
  });

  it('a new command flushes a previous one that never got its buttons', async () => {
    await feed(capture, `PS> x\r\n${mark('start', 1)}first\r\n${mark('end', 1)}PS> y\r\n${mark('start', 2)}`);
    expect(sent).toEqual([[1, 'first']]);
  });

  it('stops at a button line that starts with the colored exit marker', async () => {
    const marked = `${ESC}[31m\u2717 exit 1${ESC}[39m ${BUTTONS}`;
    await feed(capture, `PS> npm test\r\n${mark('start', 1)}FAIL a.test.ts\r\n${mark('end', 1)}${marked}PS> `);
    await waitFor(() => sent.length === 1);
    expect(sent).toEqual([[1, 'FAIL a.test.ts']]);
  });

  it('findButtonsLine / extractText helpers', async () => {
    await feed(capture, `a\r\n${BUTTONS}b`);
    expect(findButtonsLine(term, 0, 3)).toBe(1);
    expect(findButtonsLine(term, 2, 3)).toBe(-1);
    expect(extractText(term, 0, 3)).toBe('a\n[COPY CMD] [COPY OUTPUT] [COPY BOTH] [+]\nb');
    expect(extractText(term, 0, 3, true)).toBe('[COPY CMD] [COPY OUTPUT] [COPY BOTH] [+]\nb');
  });

  it('findButtonsLine reads a button line wrapped over several rows as one', async () => {
    // 40 columns: the marked line takes two rows, and the second row is a continuation
    await feed(capture, `out\r\n\u2717 exit 1 ${BUTTONS}PS> `);
    expect(term.buffer.normal.getLine(2)?.isWrapped).toBe(true);
    expect(findButtonsLine(term, 0, 4)).toBe(1);
    expect(findButtonsLine(term, 2, 4)).toBe(-1); // starts above the range
  });
});

describe('clipcmd shell (PTY wrapper)', () => {
  let dir: string;
  const saved = process.env.CLIPCMD_CONFIG_DIR;

  beforeEach(() => {
    dir = makeTempDir();
    process.env.CLIPCMD_CONFIG_DIR = dir;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CLIPCMD_CONFIG_DIR;
    else process.env.CLIPCMD_CONFIG_DIR = saved;
    removeDir(dir);
    vi.restoreAllMocks();
  });

  function setup(overrides: Partial<ShellDeps> = {}) {
    const pty = new FakePty();
    const spawn = vi.fn((_file: string, _args: string[], _opts: { env: Record<string, string>; cols: number; rows: number }) => pty);
    const stdin = fakeStdin();
    const stdout = fakeStdout();
    const sent: Array<[string, number, string]> = [];
    const deps: ShellDeps = {
      loadPty: () => ({ spawn }) as unknown as PtyModule,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      env: { SHELL: '/bin/zsh', KEEP: 'me' },
      platform: 'linux',
      cwd: dir,
      ancestors: () => [],
      sendOutput: (sid, seq, text) => sent.push([sid, seq, text]),
      ensureDaemon: vi.fn(async () => undefined),
      takeMessage: () => undefined,
      answerRunningOutput: () => undefined,
      inboxPollMs: 10,
      onHangup: () => () => undefined,
      ...overrides,
    };
    // run() spawns the shell after awaiting ensureDaemon
    const spawned = () => waitFor(() => spawn.mock.calls.length > 0, 2000);
    return { pty, spawn, stdin, stdout, deps, sent, spawned };
  }

  it(`exits ${EXIT_CANNOT_START} with install instructions when node-pty is missing (Req 12.3)`, async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps } = setup({
      loadPty: () => {
        throw new Error("Cannot find module 'node-pty'");
      },
    });
    expect(await run([], deps)).toBe(EXIT_CANNOT_START);
    expect(err.mock.calls[0][0]).toContain('node-pty is not installed');
  });

  it(`exits ${EXIT_CANNOT_START} when stdin is not a TTY or the shell is unknown`, async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await run([], setup({ stdin: fakeStdin(false) as unknown as NodeJS.ReadStream }).deps)).toBe(EXIT_CANNOT_START);
    expect(err.mock.calls[0][0]).toContain('interactive terminal');
    expect(await run(['cmd'], setup().deps)).toBe(EXIT_CANNOT_START);
    expect(err.mock.calls[1][0]).toContain('Unsupported shell');
  });

  it('mirrors the terminal, sends each command output to the daemon, and cleans up', async () => {
    const { pty, spawn, stdin, stdout, deps, sent, spawned } = setup();
    const done = run([], deps);
    await spawned();

    const [file, args, opts] = spawn.mock.calls[0];
    expect(file).toBe('/bin/zsh');
    expect(args).toEqual([]);
    expect(opts.cols).toBe(120);
    expect(opts.rows).toBe(40);
    expect(opts.env.KEEP).toBe('me');
    const sessionId = opts.env.CLIPCMD_SESSION;
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    // The session file tells the daemon this session's output is captured
    const sessionFile = path.join(dir, 'sessions', `${sessionId}.log`);
    expect(fs.existsSync(sessionFile)).toBe(true);

    pty.emitData(`% ls\r\n${mark('start', 1)}file.txt\r\n${mark('end', 1)}`);
    pty.emitData(`${BUTTONS}% `);
    await waitFor(() => sent.length === 1, 2000);
    expect(sent).toEqual([[sessionId, 1, 'file.txt']]);
    // Markers never reach the real terminal
    expect((stdout.chunks as string[]).join('')).not.toContain(']9999;');
    expect((stdout.chunks as string[]).join('')).toContain('file.txt');

    stdin.emit('data', Buffer.from('ls\r'));
    expect(pty.written).toEqual(['ls\r']);
    expect(stdin.rawModes).toEqual([true]);

    stdout.columns = 90;
    stdout.rows = 20;
    stdout.emit('resize');
    expect(pty.resizes).toEqual([[90, 20]]);

    pty.exit(7);
    expect(await done).toBe(7);
    expect(stdin.rawModes).toEqual([true, false]);
    expect(fs.existsSync(sessionFile)).toBe(false);
    expect(stdin.listenerCount('data')).toBe(0);
    expect(stdout.listenerCount('resize')).toBe(0);
  });

  it('starts the requested shell, without a second PowerShell banner', async () => {
    const { pty, spawn, deps, spawned } = setup({ platform: 'win32', env: {} });
    const done = run(['powershell'], deps);
    await spawned();
    expect(spawn.mock.calls[0][0]).toBe('powershell.exe');
    expect(spawn.mock.calls[0][1]).toEqual(['-NoLogo']);
    pty.exit(0);
    await done;
  });

  it('reports spawn failures without leaving a session file', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps } = setup({
      loadPty: () =>
        ({
          spawn: () => {
            throw new Error('File not found');
          },
        }) as unknown as PtyModule,
    });
    expect(await run([], deps)).toBe(EXIT_CANNOT_START);
    expect(err.mock.calls[0][0]).toContain('Failed to start shell: File not found');
    expect(fs.readdirSync(path.join(dir, 'sessions'))).toEqual([]);
  });

  it('on Windows, passes on Alt+key as the terminal sent it, not split into Escape and the key', async () => {
    const { pty, stdin, deps, spawned } = setup({ platform: 'win32', env: {} });
    const done = run(['powershell'], deps);
    await spawned();
    // Alt+Shift+C from a terminal without win32-input-mode, as the console delivers it
    stdin.emit('data', Buffer.from(`${ESC}[0;0;27;1;0;1_${ESC}[0;0;67;1;0;1_`));
    // Windows Terminal's own key event for it stays as it is
    stdin.emit('data', Buffer.from(`${ESC}[67;46;67;1;18;1_${ESC}[67;46;67;0;18;1_`));
    expect(pty.written).toEqual([`${ESC}C`, `${ESC}[67;46;67;1;18;1_${ESC}[67;46;67;0;18;1_`]);
    pty.exit(0);
    await done;
  });

  it('pastes text from the [→ AI] button into the agent running in the session', async () => {
    const inbox: Array<AgentMessage | undefined> = [];
    const asked: string[] = [];
    const { pty, spawn, deps, spawned } = setup({
      takeMessage: (sid) => {
        asked.push(sid);
        return inbox.shift();
      },
    });
    const done = run([], deps);
    await spawned();
    const sessionId = spawn.mock.calls[0][2].env.CLIPCMD_SESSION;

    // The shell prompt has no bracketed paste: the text would run as commands, so it is not typed
    inbox.push({ mode: 'paste', text: 'rm -rf /\n', at: 0 });
    await waitFor(() => inbox.length === 0, 2000);
    await new Promise((r) => setTimeout(r, 50));
    expect(pty.written).toEqual([]);

    // An agent starts and turns bracketed paste on
    pty.emitData(`${ESC}[?2004h> `);
    inbox.push({ mode: 'chat', text: 'for VS Code only', at: 0 });
    inbox.push({ mode: 'paste', text: 'I ran this:\n$ npm test\nFAIL', at: 0 });
    await waitFor(() => pty.written.length === 1, 2000);
    expect(pty.written).toEqual([`${ESC}[200~I ran this:\r$ npm test\rFAIL${ESC}[201~`]);
    expect(new Set(asked)).toEqual(new Set([sessionId]));

    // A leftover message is removed when the shell exits
    const leftover = path.join(dir, 'sessions', `${sessionId}.send`);
    fs.writeFileSync(leftover, '{}');
    pty.exit(0);
    await done;
    expect(fs.existsSync(leftover)).toBe(false);
  });

  it('removes its session files at once when the terminal is closed, and stops the shell', async () => {
    let hangup: (() => void) | undefined;
    let listening = false;
    const { pty, spawn, deps, spawned } = setup({
      onHangup: (listener) => {
        hangup = listener;
        listening = true;
        return () => (listening = false);
      },
    });
    const done = run([], deps);
    await spawned();
    const sessionId = spawn.mock.calls[0][2].env.CLIPCMD_SESSION;
    const sessionFile = path.join(dir, 'sessions', `${sessionId}.log`);
    const inboxFile = path.join(dir, 'sessions', `${sessionId}.send`);
    fs.writeFileSync(inboxFile, '{}');
    expect(fs.existsSync(sessionFile)).toBe(true);
    expect(listening).toBe(true);

    hangup!();
    // Before the shell has exited: the system may end this process any moment
    expect(fs.existsSync(sessionFile)).toBe(false);
    expect(fs.existsSync(inboxFile)).toBe(false);
    expect(pty.kills).toBe(1);

    pty.exit(129);
    expect(await done).toBe(129);
    expect(listening).toBe(false);
  });

  it('passes the detected PowerShell to node-pty on Windows', async () => {
    const { pty, spawn, deps, spawned } = setup({
      platform: 'win32',
      env: { ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe' },
      ancestors: () => ['cmd.exe', 'pwsh.exe', 'WindowsTerminal.exe'],
    });
    const done = run([], deps);
    await spawned();
    expect(spawn.mock.calls[0][0]).toBe('pwsh.exe');
    pty.exit(0);
    expect(await done).toBe(0);
  });

  it('starts the daemon before the shell, and still starts the shell if that fails', async () => {
    const order: string[] = [];
    const { pty, spawn, deps, spawned } = setup({
      ensureDaemon: async () => {
        order.push('daemon');
        throw new Error('no daemon');
      },
    });
    spawn.mockImplementation(() => {
      order.push('shell');
      return pty;
    });
    const done = run([], deps);
    await spawned();
    expect(order).toEqual(['daemon', 'shell']);
    pty.exit(0);
    expect(await done).toBe(0);
  });

  it('does not start the daemon when it cannot run the shell', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps } = setup({ stdin: fakeStdin(false) as unknown as NodeJS.ReadStream });
    expect(await run([], deps)).toBe(EXIT_CANNOT_START);
    expect(deps.ensureDaemon).not.toHaveBeenCalled();
  });

  it('starts a login shell with --login (the hooks pass it for login shells)', async () => {
    const { pty, spawn, deps, spawned } = setup();
    const done = run(['--login', 'zsh'], deps);
    await spawned();
    expect(spawn.mock.calls[0][0]).toBe('/bin/zsh');
    expect(spawn.mock.calls[0][1]).toEqual(['-l']);
    pty.exit(0);
    await done;
  });
});

describe('PasteModeTracker', () => {
  it('follows bracketed paste mode, also when combined or split across chunks', () => {
    const tracker = new PasteModeTracker();
    expect(tracker.enabled).toBe(false);
    tracker.update(`hello${ESC}[?2004h`);
    expect(tracker.enabled).toBe(true);
    tracker.update(`${ESC}[?2004l${ESC}[?1049;2004h`);
    expect(tracker.enabled).toBe(true);
    tracker.update(`${ESC}[?1049l`); // another mode
    expect(tracker.enabled).toBe(true);
    tracker.update(`text ${ESC}[?20`);
    tracker.update(`04l more`);
    expect(tracker.enabled).toBe(false);
    tracker.update(`${ESC}[`);
    tracker.update(`?2004h`);
    expect(tracker.enabled).toBe(true);
  });
});

describe('asPaste', () => {
  it('wraps the text the way a terminal pastes it', () => {
    expect(asPaste('a\nb\r\nc')).toBe(`${ESC}[200~a\rb\rc${ESC}[201~`);
  });

  it('cannot end the paste early or type control keys', () => {
    const pasted = asPaste(`x${ESC}[201~\x03\x04rm -rf ~\x1b[200~`);
    expect(pasted).toBe(`${ESC}[200~x[201~rm -rf ~[200~${ESC}[201~`);
    expect(pasted.split(ESC)).toHaveLength(3);
  });
});

describe('joinSplitAltKeys (Alt+key the Windows console split in two)', () => {
  /** A win32-input-mode key event: ESC [ Vk ; Sc ; Uc ; Kd ; Cs ; Rc _ */
  const key = (vk: number, sc: number, char: number, down: 0 | 1, mods = 0) => `${ESC}[${vk};${sc};${char};${down};${mods};1_`;
  const splitAlt = (char: string) => key(0, 0, 27, 1) + key(0, 0, char.charCodeAt(0), 1);

  it('turns Escape (no virtual key) + a key back into ESC + the character', () => {
    expect(joinSplitAltKeys(splitAlt('C'))).toBe(`${ESC}C`);
    expect(joinSplitAltKeys(splitAlt('f') + splitAlt('.'))).toBe(`${ESC}f${ESC}.`);
  });

  it('also joins the pair when key-up events come with it', () => {
    const withUps = key(0, 0, 27, 1) + key(0, 0, 27, 0) + key(88, 45, 120, 1) + key(88, 45, 120, 0);
    expect(joinSplitAltKeys(withUps)).toBe(`${ESC}x`);
  });

  it('keeps the keys around the pair', () => {
    const typed = key(88, 45, 120, 1) + key(88, 45, 120, 0);
    expect(joinSplitAltKeys(typed + splitAlt('C') + typed)).toBe(`${typed}${ESC}C${typed}`);
  });

  it('leaves real key events, a lone Escape, and plain input alone', () => {
    // Windows Terminal: Alt+Shift+C as one event with its virtual key and modifiers
    const real = key(67, 46, 67, 1, 18) + key(67, 46, 67, 0, 18);
    expect(joinSplitAltKeys(real)).toBe(real);
    // A real Escape press (virtual key 27), then C
    const escapeThenC = key(27, 1, 27, 1) + key(27, 1, 27, 0) + key(67, 46, 67, 1, 16);
    expect(joinSplitAltKeys(escapeThenC)).toBe(escapeThenC);
    // Escape alone, Escape with its key-up only
    expect(joinSplitAltKeys(key(0, 0, 27, 1))).toBe(key(0, 0, 27, 1));
    expect(joinSplitAltKeys(key(0, 0, 27, 1) + key(0, 0, 27, 0))).toBe(key(0, 0, 27, 1) + key(0, 0, 27, 0));
    for (const plain of ['ls\r', `${ESC}C`, `${ESC}[A`, '']) expect(joinSplitAltKeys(plain)).toBe(plain);
  });
});

describe('resolveShell / shellArgs', () => {
  it('uses SHELL, falling back to /bin/sh on POSIX', () => {
    expect(resolveShell({ SHELL: '/usr/bin/fish' }, 'darwin')).toBe('/usr/bin/fish');
    expect(resolveShell({}, 'linux')).toBe('/bin/sh');
    expect(resolveShell({ SHELL: '/bin/bash' }, 'linux', 'zsh')).toBe('zsh');
    expect(resolveShell({ SHELL: '/usr/local/bin/zsh' }, 'linux', 'zsh')).toBe('/usr/local/bin/zsh');
  });

  it('passes forward slashes to node-pty on Windows (it strips backslashes)', () => {
    expect(resolveShell({ SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe' }, 'win32')).toBe(
      'C:/Program Files/Git/bin/bash.exe'
    );
    expect(resolveShell({ ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe' }, 'win32')).toBe('C:/WINDOWS/system32/cmd.exe');
    expect(resolveShell({}, 'win32')).toBe('powershell.exe');
  });

  it('prefers the requested or detected shell on Windows', () => {
    const env = { ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe', SHELL: 'C:\\Git\\bin\\bash.exe' };
    expect(resolveShell(env, 'win32', 'powershell')).toBe('powershell.exe');
    expect(resolveShell(env, 'win32', 'pwsh')).toBe('pwsh.exe');
    expect(resolveShell(env, 'win32', 'bash')).toBe('C:/Git/bin/bash.exe');
  });

  it('suppresses the PowerShell banner only for PowerShell', () => {
    expect(shellArgs('powershell.exe')).toEqual(['-NoLogo']);
    expect(shellArgs('C:/Program Files/PowerShell/7/pwsh.exe')).toEqual(['-NoLogo']);
    expect(shellArgs('/bin/bash')).toEqual([]);
  });

  it('starts login shells with -l, except PowerShell and unknown shells', () => {
    expect(shellArgs('/bin/bash', true)).toEqual(['-l']);
    expect(shellArgs('/usr/bin/fish', true)).toEqual(['-l']);
    expect(shellArgs('powershell.exe', true)).toEqual(['-NoLogo']);
    expect(shellArgs('/bin/sh', true)).toEqual([]);
  });
});
