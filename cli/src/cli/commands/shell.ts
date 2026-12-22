/**
 * `clipcmd shell [shell]` command
 * Runs a shell inside a node-pty pseudo-terminal and captures each command's
 * output for [COPY OUTPUT] / [COPY BOTH].
 *
 * The session is mirrored into a headless terminal emulator (the one VS Code
 * uses), so the captured text is what the command actually displayed: cursor
 * movement, colors and progress-bar redraws are resolved, wrapped lines are
 * joined. The shell hooks mark where each command's output starts and ends
 * with an invisible escape sequence (OSC 9999;clipcmd;start|end;<seq>), and
 * the text in between is sent to the daemon.
 *
 * It also delivers the [→ AI] button's text: when an AI agent runs in this
 * session (claude, codex, ...), the daemon leaves the text in the session's
 * inbox and the wrapper pastes it into the agent's input box.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Terminal } from '@xterm/headless';
import type { IMarker } from '@xterm/headless';
import { getSessionsDir } from '../../config/paths';
import { AgentMessage, answerRunningOutput, inboxFile, runningOutputFiles, take } from '../../shared/agentInbox';
import { loadNodePty } from '../../shared/nodePty';
import { ensureDaemon, isStoppedByUser } from './start';
import { readPortFile } from '../../config/portFile';
// The button line the hooks print after each command
import { BUTTONS_LINE } from '../../daemon/osc8';
import {
  getWindowsAncestorNames,
  parseShell,
  pickShellFromAncestors,
  SupportedShell,
  UnsupportedShellError,
} from '../../installer/shellDetector';

/** Exit code when the wrapper could not start at all (the PowerShell hook then carries on unwrapped). */
export const EXIT_CANNOT_START = 126;

/** OSC identifier of the hooks' output markers. */
export const MARKER_OSC = 9999;

/** The subset of node-pty's IPty used here. */
export interface PtyProcess {
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill?(signal?: string): void;
}

export interface PtyModule {
  spawn(
    file: string,
    args: string[],
    options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }
  ): PtyProcess;
}

export interface ShellDeps {
  loadPty: () => PtyModule;
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  cwd: string;
  /** Windows: names of ancestor processes, nearest first (to find the calling PowerShell). */
  ancestors: () => string[];
  /** Delivers a finished command's output to the daemon. */
  sendOutput: (sessionId: string, seq: number, text: string) => void;
  /** Starts the daemon if needed, so no `clipcmd start` is required after a reboot. */
  ensureDaemon: () => Promise<unknown>;
  /** Takes text the daemon left for this session (the [→ AI] button). */
  takeMessage: (sessionId: string) => AgentMessage | undefined;
  /** Answers the daemon when it asks what the running command has shown so far (for `clipcmd mcp`). */
  answerRunningOutput: (sessionId: string, running: () => { seq: number; text: string } | undefined) => void;
  /** How often to look for that text and those questions. */
  inboxPollMs: number;
  /**
   * Calls the listener when the terminal is closed under the session (SIGHUP;
   * on Windows the console's close event); returns a function that stops it.
   */
  onHangup: (listener: () => void) => () => void;
}

const defaultDeps = (): ShellDeps => ({
  loadPty: () => loadNodePty<PtyModule>(),
  stdin: process.stdin,
  stdout: process.stdout,
  env: process.env,
  platform: process.platform,
  cwd: process.cwd(),
  ancestors: getWindowsAncestorNames,
  sendOutput: postOutput,
  ensureDaemon: async () => (isStoppedByUser() ? undefined : ensureDaemon(3000)),
  takeMessage: (sessionId) => take(getSessionsDir(), sessionId),
  answerRunningOutput: (sessionId, running) => answerRunningOutput(getSessionsDir(), sessionId, running),
  inboxPollMs: 250,
  onHangup: (listener) => {
    const handler = () => {
      listener();
      // The terminal is gone: end even if the shell lingers
      setTimeout(() => process.exit(129), 1000).unref();
    };
    process.on('SIGHUP', handler);
    return () => process.off('SIGHUP', handler);
  },
});

/**
 * Follows the wrapped program's bracketed paste mode (DECSET 2004). Agents
 * (Claude Code, Codex, Gemini CLI, aider, ...) turn it on so a paste lands
 * in their input box as text, newlines included, instead of being submitted.
 */
export class PasteModeTracker {
  enabled = false;
  /** The end of the last chunk, in case a sequence is split across chunks. */
  private tail = '';

  update(data: string): void {
    const text = this.tail + data;
    const re = /\x1b\[\?([\d;]+)([hl])/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[1].split(';').includes('2004')) this.enabled = m[2] === 'h';
    }
    const lastEsc = text.lastIndexOf('\x1b');
    this.tail = lastEsc !== -1 && text.length - lastEsc < 24 && !/[hl]/.test(text.slice(lastEsc + 2)) ? text.slice(lastEsc) : '';
  }
}

/**
 * Text as a terminal pastes it: inside the bracketed-paste markers, with
 * newlines as Enter (\r). Escape and other control characters are removed,
 * so the text cannot end the paste early and type keys of its own.
 */
export function asPaste(text: string): string {
  const clean = text
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .replace(/\n/g, '\r');
  return `\x1b[200~${clean}\x1b[201~`;
}

/**
 * Picks the shell to launch: an explicit argument, then SHELL, then (Windows)
 * the shell clipcmd was started from, then the system default. node-pty on
 * Windows mangles backslashes in the executable path (`C:\Program Files\...`
 * becomes `C:Program Files...`), so Windows paths use forward slashes.
 */
export function resolveShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, detected?: SupportedShell): string {
  if (platform === 'win32') {
    const fromDetected =
      detected === 'powershell'
        ? 'powershell.exe'
        : detected === 'pwsh'
          ? 'pwsh.exe'
          : detected && env.SHELL && parseShell(env.SHELL) === detected
            ? env.SHELL
            : detected
              ? `${detected}.exe`
              : undefined;
    const shell = fromDetected || env.SHELL || env.ComSpec || env.COMSPEC || 'powershell.exe';
    return shell.replace(/\\/g, '/');
  }
  if (detected && !(env.SHELL && parseShell(env.SHELL) === detected)) return detected;
  return env.SHELL || '/bin/sh';
}

/**
 * Arguments for the wrapped shell: PowerShell already showed its banner in the
 * outer console; `login` starts a login shell, like the one being replaced.
 */
export function shellArgs(file: string, login = false): string[] {
  const shell = parseShell(file);
  if (shell === 'powershell' || shell === 'pwsh') return ['-NoLogo'];
  return login && shell ? ['-l'] : [];
}

/**
 * Text of buffer lines [first, end) as displayed: wrapped rows are joined
 * into one line, trailing spaces trimmed, blank lines at either end dropped.
 * With `skipFirst`, the first (logical) line is left out.
 */
export function extractText(term: Terminal, first: number, end: number, skipFirst = false): string {
  const buffer = term.buffer.normal;
  const lines: string[] = [];
  for (let y = Math.max(0, first); y < end; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  if (skipFirst) lines.shift();
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n');
}

/**
 * First row of the last button line in [first, end), or -1. A narrow
 * terminal wraps the button line over several rows; they are read as one.
 */
export function findButtonsLine(term: Terminal, first: number, end: number): number {
  const buffer = term.buffer.normal;
  let text = '';
  let continued = false; // the row below continues this one
  for (let y = end - 1; y >= Math.max(0, first); y--) {
    const line = buffer.getLine(y);
    if (!line) {
      text = '';
      continued = false;
      continue;
    }
    // Only the last row of a line may end in trailing spaces that are not part of it
    text = line.translateToString(!continued) + text;
    if (line.isWrapped) {
      continued = true;
      continue;
    }
    if (BUTTONS_LINE.test(text)) return y;
    text = '';
    continued = false;
  }
  return -1;
}

interface Capture {
  seq: number;
  marker: IMarker;
  /** The start marker overtook the command line's echo, whose row must be skipped. */
  skipEcho: boolean;
}

/**
 * Cuts each command's output out of the mirrored session.
 *
 * Windows' pseudo-console forwards escape sequences immediately but holds
 * text until its next screen refresh, so the start/end markers can overtake
 * the text around them. The markers therefore only say *when* to look; the
 * output ends at the button line the hook prints after it (text order is
 * always preserved), and a start marker that arrives mid-line means the
 * command's echo has not been drawn yet.
 */
export class OutputCapture {
  private current: Capture | undefined;
  private finishing: { capture: Capture; deadline: number } | undefined;
  private lastData = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly term: Terminal,
    private readonly send: (seq: number, text: string) => void,
    private readonly now: () => number = Date.now,
    /** Wait this long without new data before cutting, so the button line is the last one. */
    private readonly quietMs = 40,
    /** Give up waiting for the button line after this long (e.g. the daemon stopped). */
    private readonly maxWaitMs = 1500
  ) {
    term.parser.registerOscHandler(MARKER_OSC, (data) => this.onMarker(data));
  }

  /** Feed PTY output; `done` runs once it has been parsed. */
  write(data: string, done?: () => void): void {
    this.lastData = this.now();
    this.term.write(data, () => {
      this.check();
      done?.();
    });
  }

  private onMarker(data: string): boolean {
    const [tag, kind, seqText] = data.split(';');
    if (tag !== 'clipcmd') return false;
    const seq = Number(seqText);
    if (kind === 'start') {
      this.flush(true); // a previous command still waiting for its buttons
      this.current?.marker.dispose();
      const buffer = this.term.buffer.normal;
      // undefined while a full-screen app holds the alternate screen
      const marker = this.term.registerMarker(0);
      this.current = marker ? { seq, marker, skipEcho: buffer.cursorX > 0 } : undefined;
    } else if (kind === 'end' && this.current?.seq === seq) {
      this.finishing = { capture: this.current, deadline: this.now() + this.maxWaitMs };
      this.current = undefined;
      this.schedule();
    }
    return true;
  }

  private schedule(): void {
    if (this.timer || !this.finishing) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.check();
      this.schedule();
    }, this.quietMs);
  }

  /** Cut the pending command once its button line arrived and output went quiet. */
  check(): void {
    const pending = this.finishing;
    if (!pending) return;
    const quiet = this.now() - this.lastData >= this.quietMs;
    const expired = this.now() >= pending.deadline;
    if (!quiet && !expired) return;
    if (!expired && this.buttonsLine(pending.capture) < 0) return;
    this.flush();
  }

  /**
   * Cut the pending command now with whatever the mirror holds. With
   * `atNextCommand`, the next command's start marker triggered it: the line
   * above the cursor is then that command's prompt and echo.
   */
  flush(atNextCommand = false): void {
    const pending = this.finishing;
    if (!pending) return;
    this.finishing = undefined;
    const { capture } = pending;
    const buffer = this.term.buffer.normal;
    const first = capture.marker.isDisposed || capture.marker.line < 0 ? 0 : capture.marker.line;
    const cursorLine = buffer.baseY + buffer.cursorY;
    const buttons = this.buttonsLine(capture);
    // Without a button line, stop before the prompt (and echo) the cursor is on
    const end = buttons >= 0 ? buttons : atNextCommand && buffer.cursorX === 0 ? cursorLine - 1 : cursorLine;
    const text = extractText(this.term, first, end, capture.skipEcho);
    capture.marker.dispose();
    try {
      this.send(capture.seq, text);
    } catch {
      // Capture is best-effort; never break the interactive session over it.
    }
  }

  /** What the command still running has displayed so far, as the terminal shows it. */
  running(): { seq: number; text: string } | undefined {
    const capture = this.current;
    if (!capture) return undefined;
    const buffer = this.term.buffer.normal;
    // A marker scrolled out of the scrollback is disposed: then all that is left
    const first = capture.marker.isDisposed || capture.marker.line < 0 ? 0 : capture.marker.line;
    return { seq: capture.seq, text: extractText(this.term, first, buffer.baseY + buffer.cursorY + 1, capture.skipEcho) };
  }

  private buttonsLine(capture: Capture): number {
    const buffer = this.term.buffer.normal;
    const first = capture.marker.isDisposed || capture.marker.line < 0 ? 0 : capture.marker.line;
    return findButtonsLine(this.term, first, buffer.baseY + buffer.cursorY + 1);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.flush();
  }
}

/** POST the output to the daemon; best-effort, never throws. */
export function postOutput(sessionId: string, seq: number, text: string): void {
  const info = readPortFile();
  if (!info) return;
  const req = http.request(
    {
      host: '127.0.0.1',
      port: info.port,
      method: 'POST',
      path: `/output?sid=${encodeURIComponent(sessionId)}&seq=${seq}`,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      agent: false,
      timeout: 3000,
    },
    (res) => res.resume()
  );
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
  req.end(text);
}

/** Removes our markers before output reaches the real terminal. */
const MARKER_RE = new RegExp(`\\x1b\\]${MARKER_OSC};clipcmd;[^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)`, 'g');

/**
 * A key as a win32-input-mode event: ESC [ Vk ; Sc ; Uc ; Kd ; Cs ; Rc _
 * (virtual key, scan code, character, 1 = down / 0 = up, modifiers, repeat).
 */
const winKey = (vk: string, char: string, down: 0 | 1) => `\\x1b\\[${vk};\\d+;${char};${down};\\d+;\\d+_`;

/**
 * An Alt+key the Windows console split in two: an Escape with no virtual key
 * (made from the terminal's ESC byte, not a real Escape press), then the key,
 * each optionally followed by its key-up.
 */
const SPLIT_ALT_KEY = new RegExp(
  `${winKey('0', '27', 1)}(?:${winKey('0', '27', 0)})?${winKey('\\d+', '(\\d+)', 1)}(?:${winKey('\\d+', '\\1', 0)})?`,
  'g'
);

/**
 * Windows: the wrapped shell's pseudo-console asks for win32-input-mode
 * (ESC[?9001h, which reaches the console clipcmd runs in), so keys arrive here
 * as win32-input-mode events. A terminal that cannot send those itself sends
 * Alt+C as the two bytes ESC C, and the console passes that on as two events,
 * Escape and then C: PSReadLine clears the line and types a C. Turn each such
 * pair back into ESC + the character, exactly what the terminal sent, which the
 * wrapped shell's pseudo-console reads as Alt+key again. Real key events
 * (Windows Terminal's) carry a virtual key and are left alone.
 */
export function joinSplitAltKeys(input: string): string {
  if (!input.includes('\x1b[0;')) return input;
  return input.replace(SPLIT_ALT_KEY, (_pair, char: string) => `\x1b${String.fromCharCode(Number(char))}`);
}

export async function run(args: string[], deps: ShellDeps = defaultDeps()): Promise<number> {
  const login = args.includes('--login');
  const shellArg = args.find((arg) => arg !== '--login');
  let requested: SupportedShell | undefined;
  if (shellArg !== undefined) {
    requested = parseShell(shellArg);
    if (!requested) {
      console.error(new UnsupportedShellError(shellArg).message);
      return EXIT_CANNOT_START;
    }
  }

  let nodePty: PtyModule;
  try {
    nodePty = deps.loadPty();
  } catch {
    console.error(
      'node-pty is not installed. To enable PTY mode, reinstall clipcmd so its optional\n' +
        'dependency is built, e.g.:\n  npm install -g clipcmd\n' +
        'or, inside a project checkout:\n  npm install node-pty'
    );
    return EXIT_CANNOT_START;
  }

  // Guard: stdin must be a TTY so we can put it in raw mode
  if (!deps.stdin.isTTY || typeof deps.stdin.setRawMode !== 'function') {
    console.error('clipcmd shell requires an interactive terminal (stdin is not a TTY).');
    return EXIT_CANNOT_START;
  }

  // The hooks need a daemon; start one if this is the first shell since boot.
  // A failure is not fatal: the shell still works, just without buttons.
  try {
    await deps.ensureDaemon();
  } catch {
    // ignore
  }

  // The hooks inside the wrapped shell report this id as `sid`. (The shell's
  // own pid is not usable: under Git Bash it differs from the Windows pid.)
  const sessionId = randomUUID();
  // The session file tells the daemon this session's output is captured.
  const sessionsDir = getSessionsDir();
  fs.mkdirSync(sessionsDir, { recursive: true });
  const sessionFile = path.join(sessionsDir, `${sessionId}.log`);
  fs.writeFileSync(sessionFile, '');

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(deps.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.CLIPCMD_SESSION = sessionId;

  const cols = deps.stdout.columns || 80;
  const rows = deps.stdout.rows || 24;

  let pty: PtyProcess;
  try {
    // PowerShell sets no SHELL, so on Windows find the shell we were started from
    const detected =
      requested ?? (deps.platform === 'win32' && !deps.env.SHELL ? pickShellFromAncestors(deps.ancestors()) : undefined);
    const file = resolveShell(deps.env, deps.platform, detected);
    pty = nodePty.spawn(file, shellArgs(file, login), { name: 'xterm-256color', cols, rows, cwd: deps.cwd, env });
  } catch (err) {
    fs.rmSync(sessionFile, { force: true });
    console.error(`Failed to start shell: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CANNOT_START;
  }

  // Mirror of the session, used to read back what each command displayed
  const mirror = new Terminal({ cols, rows, scrollback: 10000, allowProposedApi: true });
  const capture = new OutputCapture(mirror, (seq, text) => deps.sendOutput(sessionId, seq, text));

  const pasteMode = new PasteModeTracker();
  pty.onData((data: string) => {
    deps.stdout.write(data.replace(MARKER_RE, ''));
    capture.write(data);
    pasteMode.update(data);
  });

  // The [→ AI] button: paste into the agent running here. Without bracketed
  // paste the program would run each line, so the text then stays on the
  // clipboard only (the daemon put it there too).
  const inbox = setInterval(() => {
    const message = deps.takeMessage(sessionId);
    if (message?.mode === 'paste' && pasteMode.enabled) pty.write(asPaste(message.text));
    deps.answerRunningOutput(sessionId, () => capture.running());
  }, deps.inboxPollMs);
  inbox.unref?.();

  // Put stdin in raw mode so all keystrokes pass through unmodified
  deps.stdin.setRawMode(true);
  deps.stdin.resume();

  const toShell = deps.platform === 'win32' ? joinSplitAltKeys : (input: string) => input;
  const onInput = (data: Buffer) => {
    pty.write(toShell(data.toString('utf8')));
  };
  deps.stdin.on('data', onInput);

  // Forward terminal resizes (SIGWINCH on POSIX; 'resize' also fires on Windows)
  const onResize = () => {
    const newCols = deps.stdout.columns || 80;
    const newRows = deps.stdout.rows || 24;
    pty.resize(newCols, newRows);
    mirror.resize(newCols, newRows);
  };
  deps.stdout.on('resize', onResize);

  // Closing the terminal (its window, or the tab's X) ends this process before
  // the shell exits, so the session files go right away. A session file left
  // behind would make the daemon take this session for a live one, and send
  // [→ AI] text to an agent that is gone.
  const removeSessionFiles = () => {
    fs.rmSync(sessionFile, { force: true });
    fs.rmSync(inboxFile(sessionsDir, sessionId), { force: true });
    for (const file of Object.values(runningOutputFiles(sessionsDir, sessionId))) fs.rmSync(file, { force: true });
  };
  const stopHangup = deps.onHangup(() => {
    removeSessionFiles();
    try {
      pty.kill?.();
    } catch {
      // already gone
    }
  });

  return new Promise<number>((resolve) => {
    pty.onExit(({ exitCode }) => {
      stopHangup();
      clearInterval(inbox);
      deps.stdout.off('resize', onResize);
      deps.stdin.off('data', onInput);
      try {
        deps.stdin.setRawMode(false);
      } catch {
        // Ignore errors during cleanup
      }
      deps.stdin.pause();
      capture.dispose();
      mirror.dispose();
      removeSessionFiles();
      resolve(exitCode);
    });
  });
}
