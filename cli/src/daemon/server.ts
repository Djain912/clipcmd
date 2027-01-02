import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { RingBuffer, Block } from './ringBuffer';
import { MultiSelectQueue } from './multiSelectQueue';
import { CaptureSource, isValidSessionId } from './capture';
import { ClipboardWriter } from './clipboard';
import { buildButtonsString, buildOsc8Button, LinkScheme } from './osc8';
import { EXTENSION_INSTALL, EXTENSION_URL } from '../installer/vscode';
import type { ButtonLinks } from '../shared/windowsShortcuts';
import { removePortFileIfOwned, writePortFile } from '../config/portFile';
import { getSessionsDir } from '../config/paths';
import { agentOf, formatForAgent } from '../shared/agents';
import { COPY_FAILED } from '../shared/copyFeedback';
import { askRunningOutput, deliver } from '../shared/agentInbox';

/** The `term` hooks send from the Claude desktop app's terminal (TERM_PROGRAM). */
export const CLAUDE_DESKTOP_TERM = 'claude-desktop';

/** Session used by hooks that do not send a `sid` parameter. */
export const DEFAULT_SESSION_ID = 'default';

/** How many ports above the preferred one to try before giving up. */
const PORT_SCAN_RANGE = 10;

/** A VS Code window counts as present this long after its last /client call. */
const CLIENT_TTL_MS = 5 * 60 * 1000;

/** /output bodies larger than this are rejected. */
const MAX_OUTPUT_BODY_BYTES = 16 * 1024 * 1024;

/** A command line that only ends the shell: it never finishes, so it is not tracked as running. */
const EXIT_COMMAND = /^\s*(?:exit|logout)(?:\s+-?\d+)?\s*;?\s*$/i;

type RouteHandler = (
  query: URLSearchParams,
  res: http.ServerResponse,
  req: http.IncomingMessage
) => Promise<void> | void;

class BadRequestError extends Error {}

export interface DaemonServerOptions {
  /** Interface to bind. Defaults to the IPv4 loopback so the daemon is never reachable from the network. */
  host?: string;
  /** Write the Port_File after binding (default true). */
  writePortFile?: boolean;
  /** When set, /history answers only requests with this X-Clipcmd-Key header. */
  historyKey?: string;
  /** Receives operational errors. */
  log?: (message: string) => void;
  /** Called after /shutdown has closed the server. */
  onShutdown?: () => void;
  /** Cap on concurrently in-progress sessions; the oldest is finalized when exceeded. */
  maxActiveSessions?: number;
  /** Link style for the buttons, decided per command (default 'http'). */
  linkScheme?: () => LinkScheme;
  /** Output kept per block when it arrives via /output. */
  maxOutputBytes?: number;
  /** Clock, for tests. */
  now?: () => number;
  /** Button shortcuts (see shared/windowsShortcuts.ts); Windows only. */
  buttonLinks?: ButtonLinks;
  /** A how-to-click tip for a session's first buttons (given its terminal), or undefined for none. */
  clickTip?: (term: string | undefined) => string | undefined;
  /** Confirms a successful click to the user ("Copied command"); see shared/copyFeedback.ts. */
  onCopied?: (message: string) => void;
  /** Start each button line with ✓ or ✗ exit N (default true). */
  exitMarker?: boolean;
  /** Add the [→ AI] button after commands with output (default true). */
  agentButton?: boolean;
  /** Hide secrets in what goes to AI agents (default true). */
  hideSecrets?: boolean;
  /** More commands that start a terminal agent (config "agents"). */
  agents?: readonly string[];
  /** Folder of the sessions' inbox files (default: ~/.config/clipcmd/sessions). */
  sessionsDir?: () => string;
}

/** Formats one block as `$ {command}\n{output}`. */
function commandWithOutput(block: Block): string {
  return `$ ${block.command}\n${block.output}`;
}

type CopyType = 'cmd' | 'output' | 'both';

function isCopyType(type: string | null): type is CopyType {
  return type === 'cmd' || type === 'output' || type === 'both';
}

/** The text a copy of this type puts on the clipboard. */
function textFor(block: Block, type: CopyType): string {
  return type === 'cmd' ? block.command : type === 'output' ? block.output : commandWithOutput(block);
}

/** A command line short enough for a confirmation tag. */
function shortCommand(command: string): string {
  const line = command.replace(/\s+/g, ' ').trim();
  return line.length > 40 ? `${line.slice(0, 39)}\u2026` : line;
}

export class DaemonServer {
  private server: http.Server | null = null;
  private port: number = 0;

  /**
   * In-progress Blocks keyed by shell session. Each terminal runs its own
   * /start → /end cycle, so a single shared slot would let one terminal
   * finalize another's command. Map order is start order (oldest first).
   */
  private readonly currentBlocks = new Map<string, Block>();
  /** Commands on their way from running to finished (their last output is being read): lookups wait for them. */
  private readonly finishing = new Set<Promise<unknown>>();

  /**
   * Sessions inside `clipcmd shell`. Its session file goes away when the
   * session ends, which tells the daemon that the session's running command
   * (`exit`, an agent in a closed tab, ...) is not running anymore.
   */
  private readonly wrappedSessions = new Set<string>();

  /** Sessions that were already told how to enable output capture. */
  private readonly hintedSessions = new Set<string>();

  /** Sessions that already got their first buttons (and maybe the click tip). */
  private readonly tippedSessions = new Set<string>();

  /** When a VS Code window running the clipcmd extension last checked in. */
  private vscodeSeenAt = -Infinity;

  /**
   * When an extension that does not know the exit marker (0.0.3 and older)
   * last checked in. It would leave a marked button line in copied output,
   * so VS Code terminals get unmarked lines while it is around.
   */
  private markerlessVscodeSeenAt = -Infinity;

  /**
   * When an extension that can take text for an agent (0.0.5 and newer) last
   * checked in, and when one that cannot did: that one would also leave an
   * [→ AI] button line in copied output, so VS Code terminals get no [→ AI]
   * button while it is around.
   */
  private agentVscodeSeenAt = -Infinity;
  private agentlessVscodeSeenAt = -Infinity;

  private readonly routes: Record<string, RouteHandler> = {
    '/start': (q, r) => this.handleStart(q, r),
    '/end': (q, r) => this.handleEnd(q, r),
    '/copy': (q, r, req) => this.handleCopy(q, r, req),
    '/copy-last': (q, r, req) => this.handleCopyLast(q, r, req),
    '/select': (q, r, req) => this.handleSelect(q, r, req),
    '/copy-selected': (q, r, req) => this.handleCopySelected(q, r, req),
    '/send': (q, r, req) => this.handleSend(q, r, req),
    '/history': (q, r, req) => this.handleHistory(q, r, req),
    '/output': (q, r, req) => this.handleOutput(q, r, req),
    '/client': (q, r) => this.handleClient(q, r),
    '/health': (q, r) => this.handleHealth(q, r),
    '/shutdown': (q, r) => this.handleShutdown(q, r),
  };

  private readonly host: string;
  private readonly shouldWritePortFile: boolean;
  private readonly log: (message: string) => void;
  private readonly onShutdown: () => void;
  private readonly maxActiveSessions: number;
  private readonly linkScheme: () => LinkScheme;
  private readonly maxOutputBytes: number;
  private readonly now: () => number;
  private readonly buttonLinks: ButtonLinks | undefined;
  private readonly clickTip: (term: string | undefined) => string | undefined;
  private readonly onCopied: (message: string) => void;
  private readonly exitMarker: boolean;
  private readonly agentButton: boolean;
  private readonly hideSecrets: boolean;
  private readonly agents: readonly string[];
  private readonly sessionsDir: () => string;
  private readonly historyKey: string | undefined;

  constructor(
    private readonly ringBuffer: RingBuffer,
    private readonly multiSelectQueue: MultiSelectQueue,
    private readonly capture: CaptureSource,
    private readonly clipboard: ClipboardWriter,
    private readonly preferredPort: number,
    options: DaemonServerOptions = {}
  ) {
    this.host = options.host ?? '127.0.0.1';
    this.shouldWritePortFile = options.writePortFile ?? true;
    this.log = options.log ?? (() => {});
    this.onShutdown = options.onShutdown ?? (() => {});
    this.maxActiveSessions = options.maxActiveSessions ?? 64;
    this.linkScheme = options.linkScheme ?? (() => 'http');
    this.maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024;
    this.now = options.now ?? Date.now;
    this.buttonLinks = options.buttonLinks;
    this.clickTip = options.clickTip ?? (() => undefined);
    this.onCopied = options.onCopied ?? (() => {});
    this.exitMarker = options.exitMarker ?? true;
    this.agentButton = options.agentButton ?? true;
    this.hideSecrets = options.hideSecrets ?? true;
    this.agents = options.agents ?? [];
    this.sessionsDir = options.sessionsDir ?? getSessionsDir;
    this.historyKey = options.historyKey;
  }

  /** Tells the user the click worked; a failing confirmation never fails the copy. */
  private confirm(message: string): void {
    try {
      this.onCopied(message);
    } catch (err) {
      this.log(`Copy confirmation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Writes the clipboard; a failure is logged and its reason returned. */
  private async writeClipboard(text: string): Promise<string | undefined> {
    try {
      await this.clipboard.write(text);
      return undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`Clipboard write failed: ${message}`);
      return message;
    }
  }

  /** Answers a copy that failed, on screen too: a click shows nothing of the response. */
  private copyFailed(req: http.IncomingMessage, res: http.ServerResponse, message: string): void {
    reply(req, res, 500, `Clipboard write failed: ${message}`);
    this.confirm(`${COPY_FAILED}: could not write to the clipboard`);
  }

  /**
   * Starts the HTTP server, scanning from preferredPort up to preferredPort+10
   * for a free port. Writes the active port to Port_File as `{port}:{pid}`.
   */
  async start(): Promise<void> {
    if (this.server) {
      throw new Error('Daemon server is already started');
    }
    const server = http.createServer((req, res) => this.handleRequest(req, res));

    const lastPort = Math.min(this.preferredPort + PORT_SCAN_RANGE, 65535);
    let lastError: unknown;
    for (let candidate = this.preferredPort; candidate <= lastPort; candidate++) {
      try {
        await listen(server, candidate, this.host);
        this.port = (server.address() as AddressInfo).port;
        break;
      } catch (err) {
        lastError = err;
        const code = (err as NodeJS.ErrnoException).code;
        // EACCES covers Windows' reserved (Hyper-V) port ranges; anything else is fatal.
        if (code !== 'EADDRINUSE' && code !== 'EACCES') break;
      }
    }

    if (!this.port) {
      const reason = lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(
        `Failed to bind to any port in range ${this.preferredPort}–${lastPort}: ${reason}`
      );
    }

    this.server = server;
    if (this.shouldWritePortFile) {
      writePortFile(this.port, process.pid);
    }
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      send(res, 400, 'Malformed request URL');
      return;
    }

    const handler = this.routes[url.pathname];
    if (!handler) {
      send(res, 404, 'Not Found');
      return;
    }

    // /output carries a body (captured output can be megabytes); everything else is GET
    const method = url.pathname === '/output' ? 'POST' : 'GET';
    if (req.method !== method) {
      res.setHeader('Allow', method);
      send(res, 405, 'Method Not Allowed');
      return;
    }

    const rejection = this.rejectForeignRequest(req);
    if (rejection) {
      send(res, 403, rejection);
      return;
    }

    for (const key of new Set(url.searchParams.keys())) {
      if (url.searchParams.getAll(key).length > 1) {
        send(res, 400, `Duplicate query parameter: ${key}`);
        return;
      }
    }

    Promise.resolve()
      .then(() => handler(url.searchParams, res, req))
      .catch((err: unknown) => {
        if (err instanceof BadRequestError) {
          send(res, 400, err.message);
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        this.log(`Error handling ${url.pathname}: ${message}`);
        send(res, 500, `Internal Server Error: ${message}`);
      });
  }

  /**
   * Web pages can make a browser send requests to 127.0.0.1 (CSRF), and a
   * DNS-rebinding page can even read the responses. Legitimate callers are the
   * shell hooks and the clipcmd:// handler (no browser headers), the VS Code
   * extension, and a user clicking an http button (a top-level navigation
   * with `Sec-Fetch-Site: none`), so reject anything that came from a web page.
   */
  private rejectForeignRequest(req: http.IncomingMessage): string | undefined {
    const host = req.headers.host?.toLowerCase();
    if (host !== undefined) {
      const allowed = [`127.0.0.1:${this.port}`, `localhost:${this.port}`];
      if (!allowed.includes(host)) {
        return 'Forbidden: unexpected Host header';
      }
    }

    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'none') {
      return 'Forbidden: requests from web pages are not allowed';
    }

    if (req.headers.origin !== undefined) {
      return 'Forbidden: cross-origin requests are not allowed';
    }

    return undefined;
  }

  /** Reads the optional `sid` parameter identifying the shell session. */
  private sessionId(query: URLSearchParams): string {
    const sid = query.get('sid');
    if (sid === null || sid === '') return DEFAULT_SESSION_ID;
    if (!isValidSessionId(sid)) {
      throw new BadRequestError('Invalid sid: expected 1-64 characters from [A-Za-z0-9_.-]');
    }
    return sid;
  }

  /**
   * /start — create a new in-progress Block for the session. If the session
   * already has one, finalize it first.
   */
  private async handleStart(query: URLSearchParams, res: http.ServerResponse): Promise<void> {
    // URLSearchParams has already percent-decoded the values; decoding again
    // would corrupt commands containing '%' (e.g. `printf '%41'`).
    const cmd = query.get('cmd');
    const pwd = query.get('pwd');

    if (!cmd || !pwd) {
      send(res, 400, 'Missing required query parameters: cmd and pwd');
      return;
    }

    const sid = this.sessionId(query);
    const term = query.get('term') ?? undefined;
    if (term !== undefined && !/^[a-z0-9-]{1,32}$/.test(term)) {
      send(res, 400, 'Invalid term: expected 1-32 characters from [a-z0-9-]');
      return;
    }
    const seq = parseSeq(query.get('seq'));

    if (this.currentBlocks.has(sid)) {
      await this.finalizeSession(sid, null);
    }
    while (this.currentBlocks.size >= this.maxActiveSessions) {
      // Shells that exit mid-command never send /end; don't let them pile up.
      const oldest = this.currentBlocks.keys().next().value as string;
      await this.finalizeSession(oldest, null);
    }
    // `exit` ends the shell, so no /end follows (if it does, it shows nothing)
    if (EXIT_COMMAND.test(cmd)) {
      send(res, 200, 'OK');
      return;
    }

    const block: Block = {
      id: randomUUID(),
      command: cmd,
      pwd,
      timestamp: this.now(),
      exitCode: null,
      output: '',
      inProgress: true,
      sessionId: sid,
      term,
      seq,
    };

    this.capture.startCapture(block.id, sid);
    this.currentBlocks.set(sid, block);
    if (this.capture.isCapturing?.(sid)) this.wrappedSessions.add(sid);

    send(res, 200, 'OK');
  }

  /**
   * Forgets the running commands of `clipcmd shell` sessions that ended: the
   * wrapper removes its session file when its shell exits or its terminal is
   * closed. Their commands never finish, and an agent running there must not
   * get [→ AI] text (it would be lost).
   */
  private dropEndedSessions(): void {
    for (const sid of this.wrappedSessions) {
      if (this.capture.isCapturing?.(sid)) continue;
      this.wrappedSessions.delete(sid);
      const block = this.currentBlocks.get(sid);
      if (!block) continue;
      this.currentBlocks.delete(sid);
      Promise.resolve()
        .then(() => this.capture.endCapture(block.id))
        .catch(() => undefined);
    }
  }

  /**
   * /end — finalize the session's in-progress Block and return the buttons
   * in the response body; the shell hook prints them to the terminal.
   */
  private async handleEnd(query: URLSearchParams, res: http.ServerResponse): Promise<void> {
    const exitCodeStr = query.get('exitCode');

    if (exitCodeStr === null || exitCodeStr === '') {
      send(res, 400, 'Missing required query parameter: exitCode');
      return;
    }

    if (!/^-?\d{1,10}$/.test(exitCodeStr)) {
      send(res, 400, 'Invalid exitCode: must be an integer');
      return;
    }

    const sid = this.sessionId(query);
    const block = await this.finalizeSession(sid, Number(exitCodeStr));

    // No block in progress (e.g. the daemon restarted mid-command): nothing to show.
    if (!block) {
      send(res, 200, '');
      return;
    }

    const withOutput = this.outputAvailable(block);
    // The Claude desktop app's terminal opens only web links: it shows file://
    // links in its file pane and ignores clipcmd:// ones.
    const scheme = block.term === CLAUDE_DESKTOP_TERM ? 'http' : this.linkScheme();
    // Windows Terminal cannot open clipcmd:// links, and it cannot always be
    // detected (no WT_SESSION when it is the default terminal and adopts a
    // window started from the Start menu). Buttons are shortcuts everywhere on
    // Windows except VS Code, which opens file:// links as documents.
    const links = this.buttonLinks;
    const wrap =
      scheme === 'clipcmd' && block.term !== 'vscode' && links
        ? (button: string, url: string) => links.urlFor(block.id, button, url) ?? url
        : undefined;
    const marker =
      this.exitMarker && !(block.term === 'vscode' && this.now() - this.markerlessVscodeSeenAt < CLIENT_TTL_MS);
    const agent =
      this.agentButton &&
      withOutput &&
      agentOf(block.command, this.agents) === undefined &&
      !(block.term === 'vscode' && this.now() - this.agentlessVscodeSeenAt < CLIENT_TTL_MS);
    let body = buildButtonsString(block, this.port, { scheme, withOutput, wrap, marker, agent });
    if (!this.tippedSessions.has(sid)) {
      if (this.tippedSessions.size >= 1024) this.tippedSessions.clear();
      this.tippedSessions.add(sid);
      const tip = this.clickTip(block.term);
      if (tip) body += `\x1b[2m${tip}\x1b[0m\n`;
    }
    if (!withOutput && !this.hintedSessions.has(sid)) {
      if (this.hintedSessions.size >= 1024) this.hintedSessions.clear();
      this.hintedSessions.add(sid);
      body += `\x1b[2m${captureHint(block.term)}\x1b[0m\n`;
    }
    send(res, 200, body);
  }

  /**
   * Output is captured when the session runs inside `clipcmd shell`, or when
   * it runs in VS Code's terminal and the clipcmd extension is there to send
   * the output (it arrives via /output right after /end).
   */
  private outputAvailable(block: Block): boolean {
    if (block.sessionId && this.capture.isCapturing?.(block.sessionId)) return true;
    return block.term === 'vscode' && this.now() - this.vscodeSeenAt < CLIENT_TTL_MS;
  }

  /**
   * /copy — write a Block's command, raw output, or both to the clipboard.
   */
  private async handleCopy(
    query: URLSearchParams,
    res: http.ServerResponse,
    req: http.IncomingMessage
  ): Promise<void> {
    const id = query.get('id');
    const type = query.get('type');

    if (!id || !type) {
      reply(req, res, 400, 'Missing required query parameters: id and type');
      return;
    }

    if (!isCopyType(type)) {
      reply(req, res, 400, 'Invalid type: must be "cmd", "output" or "both"');
      return;
    }

    const block = this.ringBuffer.get(id);
    if (!block) {
      reply(req, res, 404, 'That command is no longer in clipcmd\'s history.');
      return;
    }

    const failed = await this.writeClipboard(textFor(block, type));
    if (failed !== undefined) return this.copyFailed(req, res, failed);
    const what = type === 'cmd' ? 'command' : type === 'output' ? 'output' : 'command and output';
    reply(req, res, 200, `Copied ${what} to clipboard`);
    this.confirm(type === 'cmd' ? 'Copied command' : type === 'output' ? 'Copied output' : 'Copied command + output');
  }

  /**
   * /copy-last?sid=..&type=output — the hooks' keyboard shortcut (Alt+Shift+C).
   * Copies from the session's newest finished command; for output (and both),
   * the newest one that printed something, so a `cd` or `clear` in between
   * does not get in the way. 404 with a reason when there is nothing to copy.
   */
  private async handleCopyLast(
    query: URLSearchParams,
    res: http.ServerResponse,
    req: http.IncomingMessage
  ): Promise<void> {
    const type = query.get('type') ?? 'output';
    if (!isCopyType(type)) {
      reply(req, res, 400, 'Invalid type: must be "cmd", "output" or "both"');
      return;
    }
    const sid = this.sessionId(query);
    const blocks = this.ringBuffer
      .getAll()
      .filter((b) => b.sessionId === sid)
      .reverse();
    const block = type === 'cmd' ? blocks[0] : blocks.find((b) => b.output.trim() !== '');
    if (!block) {
      const reason =
        blocks.length === 0
          ? 'No command has finished in this terminal yet.'
          : this.outputAvailable(blocks[0])
            ? 'The recent commands in this terminal printed nothing.'
            : 'This terminal does not capture command output.';
      reply(req, res, 404, reason);
      return;
    }

    const failed = await this.writeClipboard(textFor(block, type));
    if (failed !== undefined) return this.copyFailed(req, res, failed);
    const what = type === 'cmd' ? 'command' : type === 'output' ? 'output' : 'command + output';
    reply(req, res, 200, `Copied ${what} of ${block.command}`);
    this.confirm(`Copied ${what}: ${shortCommand(block.command)}`);
  }

  /**
   * /select — the [+] button. Toggles a Block in the selection and puts the
   * whole selection on the clipboard right away, so collecting several
   * commands needs no separate "copy" step.
   */
  private async handleSelect(
    query: URLSearchParams,
    res: http.ServerResponse,
    req: http.IncomingMessage
  ): Promise<void> {
    const id = query.get('id');

    if (!id) {
      reply(req, res, 400, 'Missing required query parameter: id');
      return;
    }

    if (!this.ringBuffer.get(id)) {
      reply(req, res, 404, 'That command is no longer in clipcmd\'s history.');
      return;
    }

    this.multiSelectQueue.toggle(id);
    const added = this.multiSelectQueue.has(id);
    const blocks = this.selectedBlocks();

    if (blocks.length > 0) {
      const failed = await this.writeClipboard(formatSelection(blocks));
      if (failed !== undefined) return this.copyFailed(req, res, failed);
    }

    const count = `${blocks.length} command${blocks.length === 1 ? '' : 's'}`;
    reply(req, res, 200, added ? `Added to collection: ${count} copied` : `Removed from collection: ${count} left`);
    this.confirm(added ? `Collected: ${count} copied` : `Removed: ${count} left`);
  }

  /** Selected blocks in chronological order. */
  private selectedBlocks(): Block[] {
    const selected = new Set(this.multiSelectQueue.getAll());
    return this.ringBuffer.getAll().filter((block) => selected.has(block.id));
  }

  /**
   * /copy-selected — copy every selected Block as `$ {command}\n{output}\n\n`
   * in chronological order, then clear the selection.
   */
  private async handleCopySelected(
    _query: URLSearchParams,
    res: http.ServerResponse,
    req: http.IncomingMessage
  ): Promise<void> {
    const blocks = this.selectedBlocks();

    const failed = await this.writeClipboard(formatSelection(blocks));
    if (failed !== undefined) return this.copyFailed(req, res, failed);
    this.multiSelectQueue.clear();
    reply(req, res, 200, `Copied ${blocks.length} block${blocks.length === 1 ? '' : 's'} to clipboard`);
    this.confirm(`Copied ${blocks.length} command${blocks.length === 1 ? '' : 's'}`);
  }

  /**
   * /send?id=.. — the [→ AI] button; /send?sid=.. sends the session's newest
   * command with output (the VS Code command). Puts the command and its output
   * (secrets hidden) on the clipboard, then hands it on:
   * 1. to a terminal agent (claude, codex, ...) running where clipcmd can type
   *    into it: inside `clipcmd shell`, or in VS Code with the extension.
   *    The agent gets it as a paste, so nothing is submitted.
   * 2. else, for a VS Code terminal with the extension, to the editor's chat;
   * 3. else it stays on the clipboard, to paste into any chat.
   */
  private async handleSend(
    query: URLSearchParams,
    res: http.ServerResponse,
    req: http.IncomingMessage
  ): Promise<void> {
    const id = query.get('id');
    let block: Block | undefined;
    if (id) {
      block = this.ringBuffer.get(id);
      if (!block) {
        reply(req, res, 404, 'That command is no longer in clipcmd\'s history.');
        return;
      }
    } else if (query.has('sid')) {
      const sid = this.sessionId(query);
      block = this.ringBuffer
        .getAll()
        .reverse()
        .find((b) => b.sessionId === sid && b.output.trim() !== '' && agentOf(b.command, this.agents) === undefined);
      if (!block) {
        reply(req, res, 404, 'No command with output has finished in this terminal yet.');
        return;
      }
    } else {
      reply(req, res, 400, 'Missing required query parameter: id or sid');
      return;
    }

    const { text, hidden } = formatForAgent(block, { hideSecrets: this.hideSecrets });
    const target = this.agentFor(block);
    const now = this.now();
    // Only a backup when there is somewhere to send the text
    const failed = await this.writeClipboard(text);

    const secrets = hidden > 0 ? ` (${hidden} secret${hidden === 1 ? '' : 's'} hidden)` : '';
    try {
      if (target) {
        deliver(this.sessionsDir(), target.sessionId as string, { mode: 'paste', text, at: now });
        reply(req, res, 200, `Sent to ${target.agent}${secrets}`);
        this.confirm(`Sent to ${target.agent}${secrets}`);
        return;
      }
      if (this.sendsToChat(block)) {
        deliver(this.sessionsDir(), block.sessionId as string, { mode: 'chat', text, at: now });
        reply(req, res, 200, `Sent to the chat in VS Code${secrets}`);
        return; // the extension confirms in VS Code
      }
    } catch (err) {
      this.log(`Could not hand the text to the agent: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (failed !== undefined) return this.copyFailed(req, res, failed);
    reply(req, res, 200, `Copied for AI: paste it into your agent's chat${secrets}`);
    this.confirm(`Copied for AI${secrets}: paste into your agent`);
  }

  /** The extension of this VS Code terminal can take text for its chat. */
  private sendsToChat(block: Block): boolean {
    return block.term === 'vscode' && block.sessionId !== undefined && this.now() - this.agentVscodeSeenAt < CLIENT_TTL_MS;
  }

  /**
   * The running terminal agent that should get this command: one that clipcmd
   * can type into, preferably working in the folder the command ran in (or
   * a folder above it), else the most recently started one.
   */
  private agentFor(block: Block): { agent: string; sessionId: string } | undefined {
    this.dropEndedSessions();
    const vscodeTakes = this.now() - this.agentVscodeSeenAt < CLIENT_TTL_MS;
    const candidates: Array<{ agent: string; block: Block }> = [];
    for (const running of this.currentBlocks.values()) {
      const agent = agentOf(running.command, this.agents);
      if (!agent || !running.sessionId) continue;
      const reachable = this.capture.isCapturing?.(running.sessionId) || (running.term === 'vscode' && vscodeTakes);
      if (reachable) candidates.push({ agent, block: running });
    }
    if (candidates.length === 0) return undefined;
    const inFolder = candidates.filter((c) => isSameOrInside(block.pwd, c.block.pwd));
    const pool = inFolder.length > 0 ? inFolder : candidates;
    const best = pool.reduce((a, b) => (b.block.timestamp >= a.block.timestamp ? b : a));
    return { agent: best.agent, sessionId: best.block.sessionId as string };
  }

  /**
   * /history — finished commands, newest first, as JSON (for `clipcmd mcp`).
   * ?limit=N (default 20), ?failed=1 for failures only, ?id=.. for one
   * command, finished or still running. Output is included for ?id=.., or
   * with ?output=1 for up to 10 finished commands.
   */
  private async handleHistory(query: URLSearchParams, res: http.ServerResponse, req: http.IncomingMessage): Promise<void> {
    if (this.historyKey !== undefined && req.headers['x-clipcmd-key'] !== this.historyKey) {
      send(res, 403, 'Missing or wrong X-Clipcmd-Key (see ~/.config/clipcmd/history-key)');
      return;
    }
    const id = query.get('id');
    const limitParam = query.get('limit');
    if (limitParam !== null && !/^\d{1,4}$/.test(limitParam)) {
      send(res, 400, 'Invalid limit');
      return;
    }
    const limit = Math.max(1, Math.min(Number(limitParam ?? 20), 1000));
    const withOutput = id !== null || (query.get('output') === '1' && limit <= 10);
    await Promise.allSettled(this.finishing);
    this.dropEndedSessions();
    let blocks = this.ringBuffer.getAll().reverse();
    if (id !== null) blocks = blocks.filter((b) => b.id === id);
    if (query.get('failed') === '1') blocks = blocks.filter((b) => b.exitCode !== null && b.exitCode !== 0);
    const commands = blocks.slice(0, limit).map((b) => ({
      id: b.id,
      command: b.command,
      pwd: b.pwd,
      exitCode: b.exitCode,
      finishedAt: b.timestamp,
      session: b.sessionId ?? null,
      terminal: b.term ?? null,
      outputChars: b.output.length,
      ...(withOutput ? { output: b.output } : {}),
    }));
    const running = await Promise.all(
      [...this.currentBlocks.values()]
        .filter((b) => id === null || b.id === id)
        .map(async (b) => ({
          id: b.id,
          command: b.command,
          pwd: b.pwd,
          startedAt: b.timestamp,
          session: b.sessionId ?? null,
          terminal: b.term ?? null,
          agent: agentOf(b.command, this.agents) ?? null,
          ...(id !== null ? { output: await this.runningOutput(b) } : {}),
        }))
    );
    if (id !== null && commands.length === 0 && running.length === 0) {
      send(res, 404, JSON.stringify({ error: 'That command is no longer in clipcmd\'s history.' }), 'application/json');
      return;
    }
    send(res, 200, JSON.stringify({ commands, running }), 'application/json');
  }

  /**
   * What a command still running has shown so far. Only `clipcmd shell` has
   * that (VS Code sends output when a command ends): as its screen shows it when
   * it answers, else the raw bytes it recorded.
   */
  private async runningOutput(block: Block): Promise<string> {
    const sid = block.sessionId;
    if (!sid || !this.capture.isCapturing?.(sid)) return '';
    const shown = block.seq === undefined ? undefined : await askRunningOutput(this.sessionsDir(), sid, block.seq);
    return shown ?? this.capture.peekCapture?.(block.id) ?? '';
  }

  /**
   * POST /output — output captured outside the daemon, as plain text:
   * - `clipcmd shell` sends ?sid=..&seq=.. (the hook's command counter), which
   *   identifies the command exactly, even if it arrives just before /end.
   * - the VS Code extension sends ?sid=..&cmd=.. and the command text is
   *   matched against the most recent commands.
   */
  private async handleOutput(
    query: URLSearchParams,
    res: http.ServerResponse,
    req: http.IncomingMessage
  ): Promise<void> {
    const cmd = query.get('cmd');
    const sid = query.get('sid');
    const seqParam = query.get('seq');
    const seq = parseSeq(seqParam);
    if (sid !== null && !isValidSessionId(sid)) {
      send(res, 400, 'Invalid sid');
      return;
    }
    if (seqParam !== null && (seq === undefined || !sid)) {
      send(res, 400, 'Invalid seq (it also needs sid)');
      return;
    }
    if (!cmd && seq === undefined) {
      send(res, 400, 'Missing required query parameter: cmd or seq');
      return;
    }

    let body: string;
    try {
      body = await readBody(req, MAX_OUTPUT_BODY_BYTES);
    } catch {
      send(res, 413, 'Output too large');
      return;
    }

    await Promise.allSettled(this.finishing);
    const block =
      seq !== undefined ? this.findBlockBySeq(sid as string, seq) : this.findBlockForOutput((cmd as string).trim(), sid);
    if (!block) {
      send(res, 404, 'No matching command');
      return;
    }
    block.output = Buffer.byteLength(body) > this.maxOutputBytes ? tailBytes(body, this.maxOutputBytes) : body;
    block.outputFromClient = true;
    send(res, 200, 'OK');
  }

  /** The session's in-progress or finalized block with this command counter. */
  private findBlockBySeq(sid: string, seq: number): Block | undefined {
    const current = this.currentBlocks.get(sid);
    if (current?.seq === seq) return current;
    return this.ringBuffer
      .getAll()
      .reverse()
      .find((b) => b.sessionId === sid && b.seq === seq);
  }

  /**
   * The newest block with this command: from the same session when the
   * session id matches, otherwise from any VS Code session in the last
   * minute (the terminal's process id is not always the shell's, e.g. Git
   * Bash's launcher).
   */
  private findBlockForOutput(cmd: string, sid: string | null): Block | undefined {
    const blocks = this.ringBuffer.getAll().reverse();
    const matches = (b: Block) => b.command.trim() === cmd;
    if (sid) {
      const own = blocks.find((b) => b.sessionId === sid);
      if (own && matches(own)) return own;
    }
    const cutoff = this.now() - 60000;
    return blocks.find((b) => b.term === 'vscode' && b.timestamp >= cutoff && matches(b));
  }

  /**
   * /client?kind=vscode — the VS Code extension announces itself; `marker=1`
   * says it recognizes button lines that start with the exit marker, `agent=1`
   * that it takes text for agents (and recognizes the [→ AI] button).
   */
  private handleClient(query: URLSearchParams, res: http.ServerResponse): void {
    if (query.get('kind') !== 'vscode') {
      send(res, 400, 'Invalid kind');
      return;
    }
    this.vscodeSeenAt = this.now();
    if (query.get('marker') !== '1') this.markerlessVscodeSeenAt = this.vscodeSeenAt;
    if (query.get('agent') === '1') this.agentVscodeSeenAt = this.vscodeSeenAt;
    else this.agentlessVscodeSeenAt = this.vscodeSeenAt;
    send(res, 200, JSON.stringify({ status: 'ok' }), 'application/json');
  }

  private handleHealth(_query: URLSearchParams, res: http.ServerResponse): void {
    send(res, 200, JSON.stringify({ status: 'ok' }), 'application/json');
  }

  private handleShutdown(_query: URLSearchParams, res: http.ServerResponse): void {
    res.writeHead(200, responseHeaders('text/plain; charset=utf-8'));
    res.end('Shutting down', () => {
      void this.stop().then(() => this.onShutdown());
    });
  }

  /**
   * Finalizes a session's in-progress Block: attaches captured output and the
   * exit code, pushes it to the ring buffer (evicting the oldest if full), and
   * drops any evicted Block from the multi-select queue.
   */
  private async finalizeSession(sid: string, exitCode: number | null): Promise<Block | undefined> {
    const block = this.currentBlocks.get(sid);
    if (!block) return undefined;
    // Remove first so an overlapping request cannot finalize the same Block twice.
    this.currentBlocks.delete(sid);

    const filed = this.fileBlock(block, exitCode);
    this.finishing.add(filed);
    try {
      return await filed;
    } finally {
      this.finishing.delete(filed);
    }
  }

  private async fileBlock(block: Block, exitCode: number | null): Promise<Block> {
    let captured = '';
    try {
      captured = await this.capture.endCapture(block.id);
    } catch (err) {
      this.log(`Output capture failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Rendered text from /output (it can arrive before /end) beats raw bytes
    if (!block.outputFromClient) block.output = captured;
    block.exitCode = exitCode;
    block.inProgress = false;

    const evicted = this.ringBuffer.push(block);
    if (evicted) {
      this.multiSelectQueue.remove(evicted.id);
      this.buttonLinks?.forget(evicted.id);
    }
    return block;
  }

  getPort(): number {
    return this.port;
  }

  /** Stops listening, drops open connections, and removes our Port_File. */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Browsers keep idle keep-alive sockets open, which would stall close().
      server.closeAllConnections();
    });
    if (this.shouldWritePortFile) {
      removePortFileIfOwned(process.pid);
    }
  }
}

/** `dir` is `folder` or inside it (case-insensitive for Windows paths). */
function isSameOrInside(dir: string, folder: string): boolean {
  const windows = /^[A-Za-z]:[\\/]|\\/.test(folder);
  const norm = (p: string) => {
    const unified = windows ? p.replace(/\//g, '\\').toLowerCase() : p;
    return unified.replace(/[\\/]+$/, '');
  };
  const d = norm(dir);
  const f = norm(folder);
  const sep = windows ? '\\' : '/';
  return d === f || d.startsWith(f + sep) || f === '';
}

function parseSeq(value: string | null): number | undefined {
  return value !== null && /^\d{1,9}$/.test(value) ? Number(value) : undefined;
}

/** Selection format: `$ {command}\n{output}\n\n` per block. */
function formatSelection(blocks: Block[]): string {
  return blocks.map((block) => `${commandWithOutput(block)}\n\n`).join('');
}

/** One line, starting with 'clipcmd:' so the VS Code extension leaves it out of copied output. */
function captureHint(term: string | undefined): string {
  if (term === 'vscode') {
    return `clipcmd: install the ${buildOsc8Button('clipcmd VS Code extension', EXTENSION_URL)} to also copy command output here: ${EXTENSION_INSTALL}`;
  }
  // Not automatic there: see the shell hooks
  if (term === CLAUDE_DESKTOP_TERM) {
    return "clipcmd: for output buttons here, type `clipcmd shell` (the Claude app then stops tracking this tab's commands).";
  }
  return 'clipcmd: to also copy command output, run this shell inside `clipcmd shell`.';
}

function tailBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString('utf8');
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function listen(server: http.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // Detach both listeners on either outcome; a failed attempt must not leave
    // a stale 'listening' callback behind for the next port in the scan.
    const onError = (err: Error) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, host);
    } catch (err) {
      // listen() throws synchronously for out-of-range ports
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
      reject(err);
    }
  });
}

function responseHeaders(contentType: string): http.OutgoingHttpHeaders {
  return {
    'Content-Type': contentType,
    // Every request has a side effect; a cached response would skip the copy.
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
}

function send(
  res: http.ServerResponse,
  status: number,
  body: string,
  contentType = 'text/plain; charset=utf-8'
): void {
  if (res.headersSent) return;
  res.writeHead(status, responseHeaders(contentType));
  res.end(body);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * Plain text for scripts; for a browser (an http button was clicked where no
 * clipcmd:// handler is registered) a small page that closes its own tab.
 * Browsers allow window.close() for a tab opened from another app because
 * its history has a single entry.
 */
function reply(req: http.IncomingMessage, res: http.ServerResponse, status: number, message: string): void {
  if (!(req.headers.accept ?? '').includes('text/html')) {
    send(res, status, message);
    return;
  }
  const ok = status < 400;
  const html =
    '<!doctype html><meta charset="utf-8"><title>clipcmd</title>' +
    '<body style="font:16px system-ui,sans-serif;display:grid;place-items:center;height:90vh;margin:0">' +
    `<p>${ok ? '&#10003; ' : ''}${escapeHtml(message)}</p>` +
    (ok ? '<script>setTimeout(function(){window.close()},600)</script>' : '');
  send(res, status, html, 'text/html; charset=utf-8');
}
