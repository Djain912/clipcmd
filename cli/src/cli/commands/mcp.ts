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
import { formatForAgent } from '../../shared/agents';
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
  command: string;
  pwd: string;
  startedAt: number;
  agent: string | null;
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
  'Ask the user to run `clipcmd start` (new terminals also start it).';

const NO_OUTPUT_HINT =
  'Output is only captured in terminals running inside `clipcmd shell` (the default for PowerShell, bash, zsh ' +
  'and fish when clipcmd is set up) and in VS Code with the clipcmd extension.';

const TOOLS = [
  {
    name: 'list_recent_commands',
    title: 'List recent terminal commands',
    description:
      "Lists the commands the user recently ran in their terminals, newest first, with each one's exit code, " +
      'folder, when it finished and how much it printed. Use it to find the command the user means ' +
      '("the build that just failed"), then get_command_output for its output.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many commands (default 20).' },
        failed_only: { type: 'boolean', description: 'Only commands that failed (non-zero exit code).' },
        folder: { type: 'string', description: 'Only commands run in this folder or below it.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_command_output',
    title: 'Get a terminal command and its output',
    description:
      'Returns a command the user ran in a terminal and everything it printed, with its folder and exit code. ' +
      'Without an id, returns the most recent command that printed something.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'A command id from list_recent_commands.' },
        max_chars: {
          type: 'integer',
          minimum: 1000,
          maximum: 1000000,
          description: 'Longer output keeps its start and end (default 20000 characters).',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_last_failure',
    title: 'Get the last failed terminal command',
    description:
      'Returns the most recent command that failed (non-zero exit code) in the user\'s terminals, with its output. ' +
      'Use it when the user says something like "fix this error" or "why did that fail".',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'Only commands run in this folder or below it.' },
        max_chars: { type: 'integer', minimum: 1000, maximum: 1000000, description: 'Default 20000 characters.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

const INSTRUCTIONS =
  "clipcmd records the commands the user runs in their terminals and what they printed. When the user refers to a " +
  'command, an error or output they saw in a terminal, use get_last_failure, get_command_output or ' +
  'list_recent_commands instead of asking them to paste it.';

type Json = Record<string, unknown>;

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

function text(content: string, isError = false): Json {
  return { content: [{ type: 'text', text: content }], ...(isError ? { isError: true } : {}) };
}

function intArg(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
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
}): (message: unknown) => Promise<Json | undefined> {
  const now = options.now ?? Date.now;
  const hideSecrets = options.hideSecrets ?? (() => ConfigManager.load().hideSecrets);

  const describe = (c: HistoryCommand, maxChars: number): string => {
    const { text: body, hidden } = formatForAgent(
      { command: c.command, pwd: c.pwd, exitCode: c.exitCode, output: c.output ?? '' },
      { hideSecrets: hideSecrets(), maxOutputChars: maxChars, who: 'The user' }
    );
    const notes = [`Finished ${ago(now() - c.finishedAt)} (command id ${c.id}).`];
    if (hidden > 0) notes.push(`clipcmd hid ${hidden} secret${hidden === 1 ? '' : 's'} as [REDACTED].`);
    if (!c.output) notes.push(NO_OUTPUT_HINT);
    return `${body}\n${notes.join(' ')}`;
  };

  const tools: Record<string, (args: Json) => Promise<Json>> = {
    async list_recent_commands(args) {
      // Command lines carry secrets too (`export API_KEY=...`, `curl -H "Authorization: ..."`)
      const hide = hideSecrets();
      const cmd = (line: string) => (hide ? redactSecrets(line).text : line);
      const limit = intArg(args.limit, 20, 1, 100);
      const folder = typeof args.folder === 'string' ? args.folder : undefined;
      const failed = args.failed_only === true ? '&failed=1' : '';
      // Ask for more when filtering by folder here
      const { commands, running } = await options.history(`limit=${folder ? 1000 : limit}${failed}`);
      const shown = commands.filter((c) => inFolder(c.pwd, folder)).slice(0, limit);
      const lines = shown.map(
        (c) => `- ${c.id} | ${status(c.exitCode)} | ${ago(now() - c.finishedAt)} | ${c.pwd} | ${size(c.outputChars)}\n  $ ${cmd(c.command)}`
      );
      const runningLines = running
        .filter((r) => inFolder(r.pwd, folder))
        .map((r) => `- ${r.agent ? `${r.agent} (AI agent)` : 'running'} since ${ago(now() - r.startedAt)} | ${r.pwd}\n  $ ${cmd(r.command)}`);
      if (lines.length === 0 && runningLines.length === 0) {
        return text(`No ${failed ? 'failed commands' : 'commands'} in clipcmd's history yet${folder ? ` for ${folder}` : ''}.`);
      }
      let out = lines.length > 0 ? `Recent commands, newest first (id | result | finished | folder | output):\n${lines.join('\n')}` : 'No finished commands match.';
      if (runningLines.length > 0) out += `\n\nStill running:\n${runningLines.join('\n')}`;
      return text(out);
    },

    async get_command_output(args) {
      const maxChars = intArg(args.max_chars, 20000, 1000, 1000000);
      let command: HistoryCommand | undefined;
      if (typeof args.id === 'string' && args.id !== '') {
        if (!/^[A-Za-z0-9-]{1,64}$/.test(args.id)) return text('Invalid command id.', true);
        command = (await options.history(`id=${args.id}`)).commands[0];
        if (!command) return text(`No command with id ${args.id} in clipcmd's history (it keeps the most recent ones).`, true);
      } else {
        const { commands } = await options.history('limit=1000');
        const latest = commands.find((c) => c.outputChars > 0) ?? commands[0];
        if (!latest) return text("No commands in clipcmd's history yet.");
        command = (await options.history(`id=${latest.id}`)).commands[0] ?? latest;
      }
      return text(describe(command, maxChars));
    },

    async get_last_failure(args) {
      const maxChars = intArg(args.max_chars, 20000, 1000, 1000000);
      const folder = typeof args.folder === 'string' ? args.folder : undefined;
      const { commands } = await options.history('failed=1&limit=1000');
      const latest = commands.find((c) => inFolder(c.pwd, folder));
      if (!latest) return text(`No failed commands in clipcmd's history${folder ? ` for ${folder}` : ''}.`);
      const command = (await options.history(`id=${latest.id}`)).commands[0] ?? latest;
      return text(describe(command, maxChars));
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
    if (!isRequest) return undefined; // notifications: initialized, cancelled, ...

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
          return result(await tool(args));
        } catch (err) {
          if (err instanceof NotRunningError) return result(text(NOT_RUNNING, true));
          return result(text(`clipcmd could not read the history: ${err instanceof Error ? err.message : String(err)}`, true));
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
  const handle = createMcpServer({ history: daemonHistory, version });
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
  await Promise.all(pending);
  return 0;
}
