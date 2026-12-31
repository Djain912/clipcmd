/**
 * `clipcmd mcp` — a Model Context Protocol server (stdio) that lets AI agents
 * look at the commands the user ran in their terminals and what they
 * printed, so "fix the error I just got" works without copying anything.
 * Works with any MCP client: Claude Code, Claude Desktop, VS Code (Copilot),
 * Cursor, Windsurf, JetBrains AI Assistant and Junie, Gemini CLI, Codex.
 * `clipcmd init` adds it to the ones it finds.
 *
 * The history comes from the clipcmd daemon (/history). Secrets in the
 * output are hidden unless config.json says "hideSecrets": false.
 */
import * as readline from 'node:readline';
import { ConfigManager } from '../../config/config';
import { readHistoryKey, readPortFile } from '../../config/portFile';
import { fenceFor, formatForAgent, plainText, REPEATS } from '../../shared/agents';
import { redactSecrets } from '../../shared/redact';
import { httpGet } from '../../shared/daemonClient';

/** Protocol versions this server speaks; the newest is offered when the client asks for another. */
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

interface HistoryCommand {
  id: string;
  command: string;
  pwd: string;
  exitCode: number | null;
  finishedAt: number;
  terminal: string | null;
  outputChars: number;
  output?: string;
}

interface RunningCommand {
  /** Missing from daemons before clipcmd 0.1.3 */
  id?: string;
  command: string;
  pwd: string;
  startedAt: number;
  agent: string | null;
  output?: string;
}

export interface History {
  commands: HistoryCommand[];
  running: RunningCommand[];
}

/** Reads the daemon's history; throws NotRunningError when there is no daemon. */
export type HistorySource = (query: string) => Promise<History>;

export class NotRunningError extends Error {}

/** The real source: the running daemon. */
export const daemonHistory: HistorySource = async (query) => {
  const info = readPortFile();
  if (!info) throw new NotRunningError();
  let result;
  try {
    result = await httpGet(info.port, `/history?${query}`, 5000, 64 * 1024 * 1024, { 'X-Clipcmd-Key': readHistoryKey() ?? '' });
  } catch {
    throw new NotRunningError();
  }
  if (result.status === 404) return { commands: [], running: [] };
  if (result.status !== 200) throw new Error(`clipcmd's daemon answered ${result.status}: ${result.body}`);
  return JSON.parse(result.body) as History;
};

const NOT_RUNNING =
  'clipcmd is not running, so there is no terminal history to read. ' +
  'Ask the user to run `clipcmd start` (new terminals also start it). ' +
  // An MCP client can launch this server through npx without a global install
  'If clipcmd is not installed: `npm install -g clipcmd`, then `clipcmd init`.';

const NO_OUTPUT_HINT =
  'Output is only captured in terminals running inside `clipcmd shell` (the default for PowerShell, bash, zsh ' +
  'and fish when clipcmd is set up) and in VS Code with the clipcmd extension.';

const RUNNING_NO_OUTPUT_HINT =
  'Nothing printed yet, or it runs where output only arrives when it finishes (VS Code sends it then; ' +
  'terminals inside `clipcmd shell` show it while it runs).';

/** wait_for_output's longest wait: MCP clients commonly give up on a call after 60 s. */
const MAX_WAIT_SECONDS = 50;
const WAIT_POLL_MS = 500;
/** A command that just ended: what its terminal showed replaces the raw capture a moment later. */
const SETTLE_MS = 1500;

const ID_ARG = { type: 'string', description: 'From list_recent_commands.' };
const MAX_CHARS_ARG = { type: 'integer', minimum: 1000, maximum: 1000000, description: 'Default 10000.' };
const FOLDER_ARG = { type: 'string', description: 'Only commands run in this folder or below.' };
const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

const TOOLS = [
  {
    name: 'list_recent_commands',
    title: 'List recent terminal commands',
    description:
      "The user's recent terminal commands, newest first: id, exit code, age, folder, output size; then the ones " +
      'still running (dev servers, watchers). Find the command the user means, then read it with ' +
      'get_command_output or search_output.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 20.' },
        failed_only: { type: 'boolean', description: 'Only failed commands.' },
        folder: FOLDER_ARG,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_command_output',
    title: 'Read a terminal command and its output',
    description:
      'A terminal command and what it printed (so far, if still running); no id: the newest with output. Long ' +
      'output is cut to its start and end; start_line and max_lines read any part (start_line -50: the last 50 ' +
      'lines; N+1 after reading N lines: only new output).',
    inputSchema: {
      type: 'object',
      properties: {
        id: ID_ARG,
        start_line: { type: 'integer', description: 'From 1; negative counts from the end.' },
        max_lines: { type: 'integer', minimum: 1, maximum: 5000, description: 'Default 200.' },
        max_chars: MAX_CHARS_ARG,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_last_failure',
    title: 'Get the last failed terminal command',
    description: 'The user\'s most recent failed terminal command and its output, for "fix this error" or "why did that fail".',
    inputSchema: {
      type: 'object',
      properties: { folder: FOLDER_ARG, max_chars: MAX_CHARS_ARG },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'search_output',
    title: 'Search terminal output',
    description:
      'Numbered lines matching a pattern in terminal output, with the lines around them: in one command (id), or ' +
      'the 10 newest and the running ones. Cheaper than reading long logs, e.g. "error|fail|exception"; then ' +
      'get_command_output with start_line reads around a match.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex, case-insensitive, or plain text.' },
        id: ID_ARG,
        context: { type: 'integer', minimum: 0, maximum: 20, description: 'Lines around each match (default 2).' },
        max_matches: { type: 'integer', minimum: 1, maximum: 500, description: 'Default 50.' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'wait_for_output',
    title: 'Wait for terminal output',
    description:
      'Waits until a running command (dev server, watcher, long build) prints a line matching a pattern, or ends: ' +
      'use it instead of reading again and again, e.g. "ready|compiled|error" after changing code. Only lines ' +
      'printed from this call on count (or since your last wait on that command). Output arrives while running ' +
      'from terminals inside `clipcmd shell`; elsewhere this returns when the command ends.',
    inputSchema: {
      type: 'object',
      properties: {
        id: ID_ARG,
        pattern: { type: 'string', description: 'Regex, case-insensitive, or plain text.' },
        timeout_seconds: { type: 'integer', minimum: 1, maximum: MAX_WAIT_SECONDS, description: 'Default 30. Call again to keep waiting.' },
        start_line: { type: 'integer', minimum: 1, description: 'Count lines from this one on; 1: also what is already printed.' },
      },
      required: ['id', 'pattern'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

const INSTRUCTIONS =
  "The user's terminal commands and what they printed, including commands still running. When the user mentions " +
  'a command, error or output from a terminal, read it here instead of asking them to paste it or running it again.';

type Json = Record<string, unknown>;

/** A finished or running command, as the tools show it. */
interface Target {
  id: string;
  command: string;
  pwd: string;
  exitCode: number | null;
  output: string;
  running: boolean;
  at: number;
  agent?: string | null;
}

/** Lines this long are cut in search results (minified code, base64): the match is near their start most often. */
const MAX_LINE_CHARS = 500;

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function size(chars: number): string {
  if (chars === 0) return 'no output';
  return chars < 1024 ? `${chars} chars of output` : `${(chars / 1024).toFixed(chars < 10240 ? 1 : 0)} KB of output`;
}

function status(exitCode: number | null): string {
  return exitCode === null ? '?' : exitCode === 0 ? 'ok' : `exit ${exitCode}`;
}

/** Same rule as the daemon: a folder matches itself and everything below it. */
function inFolder(dir: string, folder: string | undefined): boolean {
  if (!folder) return true;
  const windows = /^[A-Za-z]:[\\/]|\\/.test(folder) || /^[A-Za-z]:[\\/]|\\/.test(dir);
  const norm = (p: string) => (windows ? p.replace(/\//g, '\\').toLowerCase() : p).replace(/[\\/]+$/, '');
  const d = norm(dir);
  const f = norm(folder);
  return f === '' || d === f || d.startsWith(f + (windows ? '\\' : '/'));
}

/** A pattern argument: a regex, or plain text when it is not a valid one. Case-insensitive. */
function patternArg(value: string): RegExp {
  try {
    return new RegExp(value, 'i');
  } catch {
    return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
}

/**
 * The index of the first line of `after` that `before` had not shown. Output grows at the
 * end, its last lines get redrawn (progress bars), watchers clear the screen and old lines
 * fall out of the terminal's scrollback: so it is the longest stretch of `before` that
 * `after` starts with.
 */
export function firstNewLine(before: string[], after: string[]): number {
  let kept = 0;
  for (let from = 0; from < before.length - kept; from++) {
    let n = 0;
    while (from + n < before.length && before[from + n] === after[n]) n++;
    kept = Math.max(kept, n);
  }
  // A higher repeat count means the line above it was printed again
  return kept > 0 && after[kept]?.startsWith(REPEATS) ? kept - 1 : kept;
}

function text(content: string, isError = false): Json {
  return { content: [{ type: 'text', text: content }], ...(isError ? { isError: true } : {}) };
}

/** A whole number argument; some clients send numbers as strings ("50"). */
function numberArg(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function intArg(value: unknown, fallback: number, min: number, max: number): number {
  const n = numberArg(value);
  return n === undefined ? fallback : Math.min(max, Math.max(min, n));
}

function finished(c: HistoryCommand): Target {
  return { id: c.id, command: c.command, pwd: c.pwd, exitCode: c.exitCode, output: c.output ?? '', running: false, at: c.finishedAt };
}

function running(r: RunningCommand): Target {
  return { id: r.id ?? '', command: r.command, pwd: r.pwd, exitCode: null, output: r.output ?? '', running: true, at: r.startedAt, agent: r.agent };
}

/**
 * The protocol logic, separate from stdio so it can be tested: returns the
 * response for one JSON-RPC message (undefined for notifications).
 */
export function createMcpServer(options: {
  history: HistorySource;
  hideSecrets?: () => boolean;
  version: string;
  now?: () => number;
  /** True once the client has gone: nothing waits any longer. */
  closed?: () => boolean;
}): (message: unknown) => Promise<Json | undefined> {
  const now = options.now ?? Date.now;
  const closed = options.closed ?? (() => false);
  /** What each waited-for command had printed when last looked at, so nothing falls between two waits. */
  const waited = new Map<string, string[]>();
  /** Requests the client has given up on (the user stopped the agent): their waits end. */
  const cancelled = new Set<unknown>();
  const hideSecrets = options.hideSecrets ?? (() => ConfigManager.load().hideSecrets);

  /** A finished or running command with its output, or undefined when it is not in the history. */
  const lookup = async (id: string): Promise<Target | undefined> => {
    const { commands, running: live } = await options.history(`id=${id}`);
    return commands[0] ? finished(commands[0]) : live[0] ? running(live[0]) : undefined;
  };

  /** The output as the agent sees it, by line: plain text, secrets hidden. Search and line reads number these. */
  const linesOf = (t: Target, hide: boolean): string[] => {
    const out = plainText(t.output).replace(/\s+$/, '');
    if (out === '') return [];
    return (hide ? redactSecrets(out).text : out).split('\n');
  };

  const when = (t: Target) => `${t.running ? 'Started' : 'Finished'} ${ago(now() - t.at)} (command id ${t.id}).`;

  const describe = (t: Target, maxChars: number): string => {
    const hide = hideSecrets();
    const { text: body, hidden } = formatForAgent(
      { command: t.command, pwd: t.pwd, exitCode: t.exitCode, output: t.output },
      { hideSecrets: hide, maxOutputChars: maxChars, who: 'The user', running: t.running }
    );
    const notes = [when(t)];
    if (hidden > 0) notes.push(`clipcmd hid ${hidden} secret${hidden === 1 ? '' : 's'} as [REDACTED].`);
    const lines = linesOf(t, hide);
    if (lines.length === 0) {
      notes.push(t.running ? RUNNING_NO_OUTPUT_HINT : NO_OUTPUT_HINT);
    } else {
      notes.push(`The output has ${lines.length} line${lines.length === 1 ? '' : 's'}.`);
      if (lines.join('\n').length > maxChars) notes.push('It was shortened to its start and end: search_output, or start_line and max_lines, read the rest.');
      if (t.running) notes.push(`start_line ${lines.length + 1} reads only what it prints next.`);
    }
    return `${body}\n${notes.join(' ')}`;
  };

  /** Lines start_line.. of the output, at most maxLines and about maxChars. */
  const describeLines = (t: Target, startLine: number, maxLines: number, maxChars: number): string => {
    const hide = hideSecrets();
    const lines = linesOf(t, hide);
    const total = lines.length;
    const from = startLine < 0 ? Math.max(1, total + startLine + 1) : Math.max(1, startLine);
    const head = `$ ${hide ? redactSecrets(plainText(t.command)).text : plainText(t.command)}\nIn ${t.pwd}; it ${
      t.running ? 'is still running' : status(t.exitCode) === 'ok' ? 'succeeded' : `ended with ${status(t.exitCode)}`
    }. ${when(t)}`;
    if (total === 0) return `${head}\n${t.running ? RUNNING_NO_OUTPUT_HINT : NO_OUTPUT_HINT}`;
    if (from > total) {
      return `${head}\nThe output has ${total} line${total === 1 ? '' : 's'}: nothing from line ${from} on${t.running ? ' yet' : ''}.`;
    }
    const shown: string[] = [];
    let chars = 0;
    for (const line of lines.slice(from - 1, from - 1 + maxLines)) {
      if (shown.length > 0 && chars + line.length + 1 > maxChars) break;
      // One line longer than everything allowed (minified code, base64): its start
      shown.push(line.length > maxChars ? `${line.slice(0, maxChars)}… (${line.length - maxChars} more characters on this line)` : line);
      chars += line.length + 1;
    }
    const to = from + shown.length - 1;
    const body = shown.join('\n');
    const fence = fenceFor(body);
    const next = to < total ? ` Next: start_line ${to + 1}.` : t.running ? ` start_line ${to + 1} reads what it prints next.` : '';
    return `${head}\nLines ${from}-${to} of ${total}:\n${fence}\n${body}\n${fence}\n${next.trim()}`.trimEnd();
  };

  /** A command's header, then the lines at `around` with `context` lines each side; ":" marks a match. */
  const section = (t: Target, hide: boolean, lines: string[], matches: Set<number>, around: number[], context: number): string => {
    const command = hide ? redactSecrets(plainText(t.command)).text : plainText(t.command);
    const out = [`$ ${command}  (id ${t.id} | ${t.running ? 'running' : status(t.exitCode)} | ${t.running ? 'since ' : ''}${ago(now() - t.at)} | ${t.pwd})`];
    let last = -1;
    for (const hit of around) {
      const from = Math.max(hit - context, last + 1);
      if (last >= 0 && from > last + 1) out.push('  --');
      for (let i = from; i <= Math.min(hit + context, lines.length - 1); i++) {
        const line = lines[i].length > MAX_LINE_CHARS ? `${lines[i].slice(0, MAX_LINE_CHARS)}…` : lines[i];
        out.push(`  ${i + 1}${matches.has(i) ? ':' : '-'} ${line}`);
        last = i;
      }
    }
    return out.join('\n');
  };

  const fenced = (body: string): string => {
    const fence = fenceFor(body);
    return `${fence}\n${body}\n${fence}`;
  };

  /** `gone` turns true once nobody will read the answer. */
  const tools: Record<string, (args: Json, gone: () => boolean) => Promise<Json>> = {
    async list_recent_commands(args) {
      // Command lines carry secrets too (`export API_KEY=...`, `curl -H "Authorization: ..."`)
      const hide = hideSecrets();
      const cmd = (line: string) => (hide ? redactSecrets(line).text : line);
      const limit = intArg(args.limit, 20, 1, 100);
      const folder = typeof args.folder === 'string' ? args.folder : undefined;
      const failed = args.failed_only === true ? '&failed=1' : '';
      // Ask for more when filtering by folder here
      const { commands, running: live } = await options.history(`limit=${folder ? 1000 : limit}${failed}`);
      const shown = commands.filter((c) => inFolder(c.pwd, folder)).slice(0, limit);
      const lines = shown.map(
        (c) => `- ${c.id} | ${status(c.exitCode)} | ${ago(now() - c.finishedAt)} | ${c.pwd} | ${size(c.outputChars)}\n  $ ${cmd(c.command)}`
      );
      const runningLines = live
        .filter((r) => inFolder(r.pwd, folder))
        .map((r) =>
          r.agent || !r.id
            ? `- ${r.agent ? `${r.agent} (AI agent)` : 'running'} since ${ago(now() - r.startedAt)} | ${r.pwd}\n  $ ${cmd(r.command)}`
            : `- ${r.id} | running | since ${ago(now() - r.startedAt)} | ${r.pwd}\n  $ ${cmd(r.command)}`
        );
      if (lines.length === 0 && runningLines.length === 0) {
        return text(`No ${failed ? 'failed commands' : 'commands'} in clipcmd's history yet${folder ? ` for ${folder}` : ''}.`);
      }
      let out = lines.length > 0 ? `Recent commands, newest first (id | result | finished | folder | output):\n${lines.join('\n')}` : 'No finished commands match.';
      if (runningLines.length > 0) out += `\n\nStill running:\n${runningLines.join('\n')}`;
      return text(out);
    },

    async get_command_output(args) {
      const maxChars = intArg(args.max_chars, 10000, 1000, 1000000);
      let target: Target | undefined;
      if (typeof args.id === 'string' && args.id !== '') {
        if (!/^[A-Za-z0-9-]{1,64}$/.test(args.id)) return text('Invalid command id.', true);
        target = await lookup(args.id);
        if (!target) return text(`No command with id ${args.id} in clipcmd's history (it keeps the most recent ones).`, true);
      } else {
        const { commands } = await options.history('limit=1000');
        const latest = commands.find((c) => c.outputChars > 0) ?? commands[0];
        if (!latest) return text("No commands in clipcmd's history yet.");
        target = (await lookup(latest.id)) ?? finished(latest);
      }
      if (target.agent) return text(`That is an AI agent (${target.agent}) running in a terminal; clipcmd does not read its screen.`, true);
      const start = numberArg(args.start_line);
      if (start !== undefined || numberArg(args.max_lines) !== undefined) {
        return text(describeLines(target, start || 1, intArg(args.max_lines, 200, 1, 5000), maxChars));
      }
      return text(describe(target, maxChars));
    },

    async get_last_failure(args) {
      const maxChars = intArg(args.max_chars, 10000, 1000, 1000000);
      const folder = typeof args.folder === 'string' ? args.folder : undefined;
      const { commands } = await options.history('failed=1&limit=1000');
      const latest = commands.find((c) => inFolder(c.pwd, folder));
      if (!latest) return text(`No failed commands in clipcmd's history${folder ? ` for ${folder}` : ''}.`);
      return text(describe((await lookup(latest.id)) ?? finished(latest), maxChars));
    },

    async search_output(args) {
      if (typeof args.pattern !== 'string' || args.pattern === '') return text('pattern is required.', true);
      const pattern = patternArg(args.pattern);
      const context = intArg(args.context, 2, 0, 20);
      const maxMatches = intArg(args.max_matches, 50, 1, 500);
      let targets: Target[];
      if (typeof args.id === 'string' && args.id !== '') {
        if (!/^[A-Za-z0-9-]{1,64}$/.test(args.id)) return text('Invalid command id.', true);
        const target = await lookup(args.id);
        if (!target) return text(`No command with id ${args.id} in clipcmd's history (it keeps the most recent ones).`, true);
        targets = [target];
      } else {
        const { commands, running: live } = await options.history('limit=10&output=1');
        const liveTargets = await Promise.all(live.filter((r) => r.id && !r.agent).map((r) => lookup(r.id as string)));
        targets = [...liveTargets.filter((t): t is Target => t !== undefined), ...commands.map(finished)];
      }
      targets = targets.filter((t) => !t.agent);

      const hide = hideSecrets();
      const sections: string[] = [];
      let total = 0;
      let shown = 0;
      for (const t of targets) {
        const lines = linesOf(t, hide);
        const hits = lines.flatMap((line, i) => (pattern.test(line) ? [i] : []));
        if (hits.length === 0) continue;
        total += hits.length;
        const used = hits.slice(0, maxMatches - shown);
        if (used.length === 0) continue;
        shown += used.length;
        sections.push(section(t, hide, lines, new Set(hits), used, context));
      }
      if (targets.length === 0) return text("No commands in clipcmd's history yet.");
      const where = targets.length === 1 ? 'that command' : `the ${targets.length} most recent commands`;
      if (total === 0) return text(`No line matches /${pattern.source}/i in the output of ${where}.`);
      const more = total > shown ? ` The first ${shown} are shown: narrow the pattern, pass an id, or raise max_matches.` : '';
      const fence = fenceFor(sections.join('\n'));
      return text(
        `${total} matching line${total === 1 ? '' : 's'} for /${pattern.source}/i in ${sections.length} of ${where} ` +
          `(line number, ":" for a match, "-" around it).${more}\n${fence}\n${sections.join('\n\n')}\n${fence}`
      );
    },

    async wait_for_output(args, gone) {
      if (typeof args.pattern !== 'string' || args.pattern === '') return text('pattern is required.', true);
      const id = typeof args.id === 'string' ? args.id : '';
      if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) return text('id is required: list_recent_commands shows the running commands with their ids.', true);
      const pattern = patternArg(args.pattern);
      const startLine = numberArg(args.start_line);
      const seconds = intArg(args.timeout_seconds, 30, 1, MAX_WAIT_SECONDS);
      const began = Date.now();
      const hide = hideSecrets();
      let before: string[] | undefined;
      let missed = false;
      const pause = () => new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));

      for (;;) {
        const t = await lookup(id);
        if (!t) {
          if (before === undefined) return text(`No command with id ${id} in clipcmd's history (it keeps the most recent ones).`, true);
          // A daemon from before 0.1.5 loses a command for a moment as it ends: look once more
          if (!missed) {
            missed = true;
            await pause();
            continue;
          }
          return text('That command is gone from the history: its terminal was closed, or newer commands replaced it.', true);
        }
        if (t.agent) return text(`That is an AI agent (${t.agent}) running in a terminal; clipcmd does not read its screen.`, true);
        const lines = linesOf(t, hide);
        // A command that had already ended has nothing more to come: all of it counts
        before ??= waited.get(id) ?? (t.running ? lines : []);

        if (t.running || now() - t.at >= SETTLE_MS) {
          const first = startLine === undefined ? firstNewLine(before, lines) : Math.max(1, startLine) - 1;
          const matches = lines.flatMap((line, i) => (pattern.test(line) ? [i] : []));
          const found = matches.filter((i) => i >= first);
          const outOfTime = Date.now() - began >= seconds * 1000;
          if (found.length > 0 || !t.running || outOfTime || gone()) {
            // What nobody received does not count as seen
            if (gone()) waited.set(id, before);
            else if (lines.length > 0) waited.set(id, lines);
            const what = `/${pattern.source}/i`;
            // Without a match: the last lines, to see where it stands (a question waiting for an answer, a crash)
            const around = found.length > 0 ? found.slice(0, 10) : lines.length > 0 ? [lines.length - 1] : [];
            const body = fenced(section(t, hide, lines, new Set(found.length > 0 ? found : matches), around, found.length > 0 ? 2 : 9));
            const took = `${Math.round((Date.now() - began) / 1000)} s`;
            if (found.length > 0) {
              const more = found.length > 10 ? ` ${found.length - 10} more lines match: search_output shows them.` : '';
              return text(`Matched ${what} after ${took}; the command ${t.running ? 'is still running' : 'has ended'}.${more}\n${body}`);
            }
            const notes: string[] = [];
            if (lines.length === 0) notes.push(t.running ? RUNNING_NO_OUTPUT_HINT : NO_OUTPUT_HINT);
            if (matches.length > 0) notes.push(`Older lines do match (the last one: line ${matches[matches.length - 1] + 1}); start_line 1 counts them.`);
            if (t.running) notes.push('Call wait_for_output again to keep waiting: nothing printed in between is missed.');
            const result = t.running
              ? `No new line matched ${what} in ${took}, and the command is still running.`
              : `The command ended (${status(t.exitCode)}) without a new line matching ${what}.`;
            return text([result, ...notes, body].join('\n'));
          }
        }
        await pause();
      }
    },
  };

  return async (message: unknown) => {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: Json };
    const isRequest = id !== undefined && id !== null;
    const result = (value: Json): Json => ({ jsonrpc: '2.0', id, result: value });
    const error = (code: number, text: string): Json => ({ jsonrpc: '2.0', id: isRequest ? id : null, error: { code, message: text } });

    if (typeof method !== 'string') return isRequest ? error(-32600, 'Invalid Request') : undefined;
    if (!isRequest) {
      if (method === 'notifications/cancelled') cancelled.add(params?.requestId);
      return undefined; // notifications get no response
    }

    switch (method) {
      case 'initialize': {
        const asked = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
        return result({
          // An unknown version: answer with our newest, as the MCP spec asks
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'clipcmd', title: 'clipcmd terminal history', version: options.version },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return result({});
      case 'tools/list':
        return result({ tools: TOOLS });
      case 'tools/call': {
        const name = typeof params?.name === 'string' ? params.name : '';
        const tool = tools[name];
        if (!tool) return error(-32602, `Unknown tool: ${name}`);
        const args = typeof params?.arguments === 'object' && params.arguments !== null ? (params.arguments as Json) : {};
        try {
          return result(await tool(args, () => closed() || cancelled.has(id)));
        } catch (err) {
          if (err instanceof NotRunningError) return result(text(NOT_RUNNING, true));
          return result(text(`clipcmd could not read the history: ${err instanceof Error ? err.message : String(err)}`, true));
        } finally {
          cancelled.delete(id);
        }
      }
      default:
        return error(-32601, `Method not found: ${method}`);
    }
  };
}

export async function run(args: string[]): Promise<number> {
  if (args.length > 0 && args[0] !== '--stdio') {
    process.stderr.write(
      'Usage: clipcmd mcp\nRuns the clipcmd MCP server on stdin/stdout, for AI agents (clipcmd init sets them up).\n'
    );
    return 2;
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { version } = require('../../../package.json') as { version: string };
  let ended = false;
  const handle = createMcpServer({ history: daemonHistory, version, closed: () => ended });
  const write = (message: Json) => process.stdout.write(`${JSON.stringify(message)}\n`);

  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  lines.on('line', (line) => {
    if (line.trim() === '') return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const batch = Array.isArray(message) ? message : [message];
    const work = Promise.all(batch.map((m) => handle(m))).then((responses) => {
      const out = responses.filter((r): r is Json => r !== undefined);
      if (out.length > 0) {
        if (Array.isArray(message)) process.stdout.write(`${JSON.stringify(out)}\n`);
        else write(out[0]);
      }
    });
    pending.add(work);
    void work.finally(() => pending.delete(work));
  });
  await new Promise<void>((resolve) => lines.once('close', resolve));
  ended = true; // a wait_for_output still waiting answers at once
  await Promise.all(pending);
  return 0;
}
