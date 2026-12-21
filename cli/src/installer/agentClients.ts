import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getConfigDir } from '../config/paths';
import { cliEntry } from './protocolHandler';
import { parseJsonc } from './windowsTerminal';

/**
 * Adds clipcmd's MCP server (`clipcmd mcp`) to the AI agents and editors
 * installed for this user, so their agents can read the commands run in the
 * terminal and what they printed:
 * - JSON config files: Claude Desktop, VS Code, Cursor, Windsurf, JetBrains
 *   Junie, GitHub Copilot for JetBrains, Gemini CLI;
 * - Codex: a table in ~/.codex/config.toml;
 * - Claude Code: `claude mcp add --scope user` (running sessions rewrite its
 *   config file, so it is not edited directly).
 * Each one is set up only when its config folder exists, i.e. the app is
 * installed. Files are edited as text, so comments and layout stay; the
 * result is checked before it is written, and the original is backed up.
 */

export const SERVER_NAME = 'clipcmd';

/** How an MCP client starts clipcmd's server: node and the CLI by absolute path (no PATH or .cmd shims needed). */
export interface McpCommand {
  command: string;
  args: string[];
}

export function mcpCommand(): McpCommand {
  return { command: process.execPath, args: [cliEntry(), 'mcp'] };
}

/** Where to look for the clients. Tests point everything at a scratch folder. */
export interface AgentEnv {
  platform: NodeJS.Platform;
  home: string;
  /** %APPDATA% (Windows) */
  appData: string;
  /** %LOCALAPPDATA% (Windows) */
  localAppData: string;
  /** XDG_CONFIG_HOME (Linux) */
  configHome: string;
  /** Runs the `claude` CLI; undefined when Claude Code is not installed. */
  claude?: (args: string[]) => { ok: boolean; output: string };
}

/**
 * The real locations, or with CLIPCMD_AGENT_HOME set (the test suite does)
 * all of them inside that folder, and never the real `claude` CLI.
 */
export function defaultAgentEnv(env: NodeJS.ProcessEnv = process.env): AgentEnv {
  const fake = env.CLIPCMD_AGENT_HOME;
  if (fake) {
    return {
      platform: process.platform,
      home: path.join(fake, 'home'),
      appData: path.join(fake, 'AppData', 'Roaming'),
      localAppData: path.join(fake, 'AppData', 'Local'),
      configHome: path.join(fake, 'config'),
    };
  }
  const home = os.homedir();
  const claude = findOnPath('claude', env);
  return {
    platform: process.platform,
    home,
    appData: env.APPDATA ?? path.join(home, 'AppData', 'Roaming'),
    localAppData: env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'),
    configHome: env.XDG_CONFIG_HOME ?? path.join(home, '.config'),
    claude: claude ? (args) => runProgram(claude, args) : undefined,
  };
}

export type ClientKind = 'json' | 'toml' | 'claude-cli';

export interface AgentClient {
  name: string;
  kind: ClientKind;
  /** The config file (for 'claude-cli', the file the CLI writes, read to check). */
  file: string;
  /** Set up only when this folder exists. */
  installedDir: string;
  /** JSON: the top-level object holding the servers. */
  key?: 'mcpServers' | 'servers';
  /** JSON: VS Code-style entries say "type": "stdio". */
  typed?: boolean;
}

/** The user-level settings folder of a VS Code-like editor. */
function editorUserDir(env: AgentEnv, product: string): string {
  if (env.platform === 'win32') return path.join(env.appData, product, 'User');
  if (env.platform === 'darwin') return path.join(env.home, 'Library', 'Application Support', product, 'User');
  return path.join(env.configHome, product, 'User');
}

function claudeDesktopFile(env: AgentEnv): { file: string; dir: string } {
  if (env.platform === 'darwin') {
    const dir = path.join(env.home, 'Library', 'Application Support', 'Claude');
    return { file: path.join(dir, 'claude_desktop_config.json'), dir };
  }
  if (env.platform === 'win32') {
    // The Store (MSIX) app reads its own copy when it has one
    const packaged = path.join(env.localAppData, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude');
    const packagedFile = path.join(packaged, 'claude_desktop_config.json');
    if (fs.existsSync(packagedFile)) return { file: packagedFile, dir: packaged };
    const dir = path.join(env.appData, 'Claude');
    return { file: path.join(dir, 'claude_desktop_config.json'), dir: fs.existsSync(dir) ? dir : packaged };
  }
  const dir = path.join(env.configHome, 'Claude');
  return { file: path.join(dir, 'claude_desktop_config.json'), dir };
}

/** Every client clipcmd knows, installed or not. */
export function agentClients(env: AgentEnv): AgentClient[] {
  const desktop = claudeDesktopFile(env);
  const copilotJetBrains =
    env.platform === 'win32'
      ? path.join(env.localAppData, 'github-copilot', 'intellij')
      : path.join(env.platform === 'darwin' ? path.join(env.home, '.config') : env.configHome, 'github-copilot', 'intellij');
  const clients: AgentClient[] = [
    { name: 'Claude Code', kind: 'claude-cli', file: path.join(env.home, '.claude.json'), installedDir: env.home },
    { name: 'Claude Desktop', kind: 'json', file: desktop.file, installedDir: desktop.dir, key: 'mcpServers' },
  ];
  for (const [name, product] of [
    ['VS Code', 'Code'],
    ['VS Code Insiders', 'Code - Insiders'],
    ['VSCodium', 'VSCodium'],
  ] as const) {
    const dir = editorUserDir(env, product);
    clients.push({ name, kind: 'json', file: path.join(dir, 'mcp.json'), installedDir: dir, key: 'servers', typed: true });
  }
  clients.push(
    { name: 'Cursor', kind: 'json', file: path.join(env.home, '.cursor', 'mcp.json'), installedDir: path.join(env.home, '.cursor'), key: 'mcpServers' },
    {
      name: 'Windsurf',
      kind: 'json',
      file: path.join(env.home, '.codeium', 'windsurf', 'mcp_config.json'),
      installedDir: path.join(env.home, '.codeium', 'windsurf'),
      key: 'mcpServers',
    },
    {
      name: 'JetBrains Junie',
      kind: 'json',
      file: path.join(env.home, '.junie', 'mcp', 'mcp.json'),
      installedDir: path.join(env.home, '.junie'),
      key: 'mcpServers',
    },
    {
      name: 'GitHub Copilot for JetBrains',
      kind: 'json',
      file: path.join(copilotJetBrains, 'mcp.json'),
      installedDir: copilotJetBrains,
      key: 'servers',
    },
    {
      name: 'Gemini CLI',
      kind: 'json',
      file: path.join(env.home, '.gemini', 'settings.json'),
      installedDir: path.join(env.home, '.gemini'),
      key: 'mcpServers',
    },
    { name: 'Codex', kind: 'toml', file: path.join(env.home, '.codex', 'config.toml'), installedDir: path.join(env.home, '.codex') }
  );
  return clients;
}

export function isInstalledClient(client: AgentClient, env: AgentEnv): boolean {
  if (client.kind === 'claude-cli') return env.claude !== undefined;
  try {
    return fs.statSync(client.installedDir).isDirectory();
  } catch {
    return false;
  }
}

/** JetBrains IDEs keep AI Assistant's MCP servers in their own settings; that one is set up by hand. */
export function jetBrainsInstalled(env: AgentEnv): boolean {
  const dir =
    env.platform === 'win32'
      ? path.join(env.appData, 'JetBrains')
      : env.platform === 'darwin'
        ? path.join(env.home, 'Library', 'Application Support', 'JetBrains')
        : path.join(env.configHome, 'JetBrains');
  return fs.existsSync(dir);
}

function entryFor(client: AgentClient, command: McpCommand): Record<string, unknown> {
  return client.typed ? { type: 'stdio', command: command.command, args: command.args } : { command: command.command, args: command.args };
}

// ------------------------------------------------------------ JSON editing

interface Node {
  start: number;
  end: number;
  members?: Map<string, { keyStart: number; value: Node }>;
}

/** Positions of the values in a JSON-with-comments text (undefined if it does not parse). */
function scan(text: string): Node | undefined {
  let i = 0;
  const skip = () => {
    for (;;) {
      while (i < text.length && /[\s﻿]/.test(text[i])) i++;
      if (text.startsWith('//', i)) {
        while (i < text.length && text[i] !== '\n') i++;
      } else if (text.startsWith('/*', i)) {
        const close = text.indexOf('*/', i + 2);
        if (close === -1) throw new Error('comment');
        i = close + 2;
      } else return;
    }
  };
  const string = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) throw new Error('string');
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (): Node => {
    skip();
    const start = i;
    const c = text[i];
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']';
      const members = c === '{' ? new Map<string, { keyStart: number; value: Node }>() : undefined;
      i++;
      for (;;) {
        skip();
        if (text[i] === close) break;
        if (members) {
          const keyStart = i;
          if (text[i] !== '"') throw new Error('key');
          const key = string();
          skip();
          if (text[i] !== ':') throw new Error('colon');
          i++;
          members.set(key, { keyStart, value: value() });
        } else {
          value();
        }
        skip();
        if (text[i] === ',') i++;
        else if (text[i] !== close) throw new Error('separator');
      }
      i++;
      return { start, end: i, members };
    }
    if (c === '"') {
      string();
      return { start, end: i };
    }
    const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
    if (!m) throw new Error('value');
    i += m[0].length;
    return { start, end: i };
  };
  try {
    const root = value();
    skip();
    return i === text.length ? root : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The file's indent unit (two spaces when it has none). */
function indentOf(text: string): string {
  return /\n([ \t]+)["}\]]/.exec(text)?.[1] ?? '  ';
}

/** Equal as JSON, ignoring the server we add or remove. */
function sameOtherwise(a: unknown, b: unknown, key: string): boolean {
  const strip = (v: unknown) => {
    if (!isRecord(v)) return v;
    const copy: Record<string, unknown> = { ...v };
    if (isRecord(copy[key])) {
      const servers = { ...(copy[key] as Record<string, unknown>) };
      delete servers[SERVER_NAME];
      copy[key] = Object.keys(servers).length === 0 ? undefined : servers;
    }
    return JSON.stringify(copy);
  };
  return strip(a) === strip(b);
}

/**
 * Pure transform: the config text with clipcmd's server in `key`, the same
 * text when it is already there, or undefined when the file cannot be edited
 * safely (not JSON, `key` is not an object).
 */
export function withMcpServer(text: string | undefined, key: string, entry: Record<string, unknown>): string | undefined {
  if (text === undefined || text.trim() === '') {
    return `${JSON.stringify({ [key]: { [SERVER_NAME]: entry } }, null, 2)}\n`;
  }
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch {
    return undefined;
  }
  const root = scan(text);
  if (!isRecord(parsed) || !root?.members) return undefined;
  const servers = parsed[key];
  if (servers !== undefined && !isRecord(servers)) return undefined;
  if (isRecord(servers) && JSON.stringify(servers[SERVER_NAME]) === JSON.stringify(entry)) return text;

  const unit = indentOf(text);
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const block = (depth: number) =>
    JSON.stringify(entry, null, unit)
      .split('\n')
      .join(nl + unit.repeat(depth));
  let edited: string;
  const container = root.members.get(key);
  const existing = container?.value.members?.get(SERVER_NAME);
  if (container && existing) {
    // A stale entry (e.g. node moved): replace its value
    edited = text.slice(0, existing.value.start) + block(2) + text.slice(existing.value.end);
  } else if (container?.value.members) {
    const open = container.value.start + 1;
    const empty = container.value.members.size === 0;
    const member = `${nl}${unit.repeat(2)}"${SERVER_NAME}": ${block(2)}`;
    edited = empty
      ? `${text.slice(0, open)}${member}${nl}${unit}${text.slice(container.value.end - 1)}`
      : `${text.slice(0, open)}${member},${text.slice(open)}`;
  } else {
    const open = root.start + 1;
    const empty = root.members.size === 0;
    const member = `${nl}${unit}"${key}": {${nl}${unit.repeat(2)}"${SERVER_NAME}": ${block(2)}${nl}${unit}}`;
    edited = empty ? `${text.slice(0, open)}${member}${nl}${text.slice(root.end - 1)}` : `${text.slice(0, open)}${member},${text.slice(open)}`;
  }

  try {
    const check = parseJsonc(edited);
    if (!isRecord(check) || !isRecord(check[key])) return undefined;
    if (JSON.stringify((check[key] as Record<string, unknown>)[SERVER_NAME]) !== JSON.stringify(entry)) return undefined;
    return sameOtherwise(parsed, check, key) ? edited : undefined;
  } catch {
    return undefined;
  }
}

/** Pure transform: the config text without clipcmd's server (undefined if it is not there or the edit is unsafe). */
export function withoutMcpServer(text: string, key: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch {
    return undefined;
  }
  const root = scan(text);
  const container = root?.members?.get(key)?.value;
  const member = container?.members?.get(SERVER_NAME);
  if (!isRecord(parsed) || !container || !member) return undefined;

  let start: number;
  let end: number;
  if (container.members!.size === 1) {
    // The only server: leave an empty object
    start = container.start + 1;
    end = container.end - 1;
  } else {
    const comma = /^\s*,/.exec(text.slice(member.value.end));
    if (comma) {
      start = member.keyStart;
      end = member.value.end + comma[0].length;
      const lineStart = text.lastIndexOf('\n', start - 1) + 1;
      if (/^[ \t]*$/.test(text.slice(lineStart, start))) {
        // The member starts its line: remove the whole line
        start = lineStart;
        end += /^[ \t]*(?:\r?\n)?/.exec(text.slice(end))![0].length;
      } else {
        end += /^[ \t]*/.exec(text.slice(end))![0].length;
      }
    } else {
      // The last member: remove it from the comma before it
      start = text.lastIndexOf(',', member.keyStart);
      end = member.value.end;
      if (start <= container.start) return undefined;
    }
  }
  const edited = text.slice(0, start) + text.slice(end);
  try {
    const check = parseJsonc(edited);
    if (!isRecord(check) || (isRecord(check[key]) && SERVER_NAME in (check[key] as object))) return undefined;
    return sameOtherwise(parsed, check, key) ? edited : undefined;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------ TOML (Codex)

const TOML_TABLE = `[mcp_servers.${SERVER_NAME}]`;

function tomlTable(command: McpCommand): string {
  return `${TOML_TABLE}\ncommand = ${JSON.stringify(command.command)}\nargs = [${command.args.map((a) => JSON.stringify(a)).join(', ')}]\n`;
}

/** The [mcp_servers.clipcmd] table as written in the file, if any. */
function tomlSpan(text: string): { start: number; end: number } | undefined {
  const re = /^[ \t]*\[mcp_servers\.(?:clipcmd|"clipcmd")\][ \t]*(?:#.*)?$/m;
  const m = re.exec(text);
  if (!m) return undefined;
  const rest = text.slice(m.index + m[0].length);
  const next = /^[ \t]*\[/m.exec(rest);
  return { start: m.index, end: next ? m.index + m[0].length + next.index : text.length };
}

export function withTomlServer(text: string | undefined, command: McpCommand): string {
  const table = tomlTable(command);
  const current = text ?? '';
  const span = tomlSpan(current);
  if (span) {
    const existing = current.slice(span.start, span.end).trimEnd();
    if (existing === table.trimEnd()) return current;
    const tail = current.slice(span.end);
    return current.slice(0, span.start) + table + (tail.startsWith('\n') || tail === '' ? '' : '\n') + tail;
  }
  if (current.trim() === '') return table;
  return `${current.replace(/\s*$/, '')}\n\n${table}`;
}

export function withoutTomlServer(text: string): string | undefined {
  const span = tomlSpan(text);
  if (!span) return undefined;
  const before = text.slice(0, span.start).replace(/\n{2,}$/, '\n');
  return before + text.slice(span.end).replace(/^\n+/, '');
}

// ------------------------------------------------------------ set up / remove

export type SetupStatus = 'added' | 'updated' | 'present' | 'removed' | 'absent' | 'failed';

export interface SetupResult {
  client: AgentClient;
  status: SetupStatus;
  /** Why it failed. */
  detail?: string;
}

function readMaybe(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function backup(client: AgentClient, text: string): void {
  const dir = path.join(getConfigDir(), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const name = `${client.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${path.basename(client.file)}`;
  fs.writeFileSync(path.join(dir, name), text, 'utf8');
}

/** clipcmd's entry in Claude Code's user config, read only. */
function claudeCodeEntry(client: AgentClient): unknown {
  try {
    const parsed = JSON.parse(fs.readFileSync(client.file, 'utf8')) as { mcpServers?: Record<string, unknown> };
    return parsed.mcpServers?.[SERVER_NAME];
  } catch {
    return undefined;
  }
}

function setUpOne(client: AgentClient, env: AgentEnv, command: McpCommand): SetupResult {
  if (client.kind === 'claude-cli') {
    const current = claudeCodeEntry(client) as { command?: string; args?: string[] } | undefined;
    if (current?.command === command.command && JSON.stringify(current.args) === JSON.stringify(command.args)) {
      return { client, status: 'present' };
    }
    if (current) env.claude!(['mcp', 'remove', '--scope', 'user', SERVER_NAME]);
    const result = env.claude!(['mcp', 'add', '--scope', 'user', SERVER_NAME, '--', command.command, ...command.args]);
    return result.ok ? { client, status: current ? 'updated' : 'added' } : { client, status: 'failed', detail: result.output };
  }

  const text = readMaybe(client.file);
  let edited: string | undefined;
  if (client.kind === 'toml') {
    // `mcp_servers = { ... }` inline: a [mcp_servers.clipcmd] table would redefine it
    if (text !== undefined && /^[ \t]*mcp_servers[ \t]*=/m.test(text)) {
      return { client, status: 'failed', detail: `${client.file} defines mcp_servers inline; add clipcmd there` };
    }
    edited = withTomlServer(text, command);
  } else {
    edited = withMcpServer(text, client.key!, entryFor(client, command));
    if (edited === undefined) return { client, status: 'failed', detail: `could not edit ${client.file} safely` };
  }
  if (edited === text) return { client, status: 'present' };
  try {
    if (text !== undefined) backup(client, text);
    fs.mkdirSync(path.dirname(client.file), { recursive: true });
    fs.writeFileSync(client.file, edited, 'utf8');
  } catch (err) {
    return { client, status: 'failed', detail: err instanceof Error ? err.message : String(err) };
  }
  const had = text !== undefined && (client.kind === 'toml' ? tomlSpan(text) !== undefined : hasJsonServer(text, client.key!));
  return { client, status: had ? 'updated' : 'added' };
}

function hasJsonServer(text: string, key: string): boolean {
  try {
    const parsed = parseJsonc(text);
    return isRecord(parsed) && isRecord(parsed[key]) && SERVER_NAME in (parsed[key] as object);
  } catch {
    return false;
  }
}

/** Adds clipcmd's MCP server to every installed client. */
export function setUpAgentClients(env: AgentEnv = defaultAgentEnv(), command: McpCommand = mcpCommand()): SetupResult[] {
  return agentClients(env)
    .filter((client) => isInstalledClient(client, env))
    .map((client) => setUpOne(client, env, command));
}

/** Removes clipcmd's MCP server from every client that has it. */
export function removeFromAgentClients(env: AgentEnv = defaultAgentEnv()): SetupResult[] {
  const results: SetupResult[] = [];
  for (const client of agentClients(env)) {
    if (client.kind === 'claude-cli') {
      if (!env.claude || claudeCodeEntry(client) === undefined) continue;
      const result = env.claude(['mcp', 'remove', '--scope', 'user', SERVER_NAME]);
      results.push(result.ok ? { client, status: 'removed' } : { client, status: 'failed', detail: result.output });
      continue;
    }
    const text = readMaybe(client.file);
    if (text === undefined) continue;
    const edited = client.kind === 'toml' ? withoutTomlServer(text) : withoutMcpServer(text, client.key!);
    if (edited === undefined) {
      if (client.kind === 'json' && hasJsonServer(text, client.key!)) {
        results.push({ client, status: 'failed', detail: `could not edit ${client.file} safely` });
      }
      continue;
    }
    try {
      backup(client, text);
      fs.writeFileSync(client.file, edited, 'utf8');
      results.push({ client, status: 'removed' });
    } catch (err) {
      results.push({ client, status: 'failed', detail: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

/** For `clipcmd doctor`: each installed client, and whether it starts this clipcmd. */
export function agentClientStatus(
  env: AgentEnv = defaultAgentEnv(),
  command: McpCommand = mcpCommand()
): Array<{ client: AgentClient; state: 'ok' | 'missing' | 'stale' }> {
  return agentClients(env)
    .filter((client) => isInstalledClient(client, env))
    .map((client) => {
      let entry: unknown;
      if (client.kind === 'claude-cli') entry = claudeCodeEntry(client);
      else {
        const text = readMaybe(client.file);
        if (text !== undefined && client.kind === 'toml') {
          const span = tomlSpan(text);
          entry = span ? text.slice(span.start, span.end) : undefined;
          if (entry !== undefined) {
            return { client, state: (entry as string).trimEnd() === tomlTable(command).trimEnd() ? ('ok' as const) : ('stale' as const) };
          }
        } else if (text !== undefined) {
          try {
            const parsed = parseJsonc(text);
            entry = isRecord(parsed) && isRecord(parsed[client.key!]) ? (parsed[client.key!] as Record<string, unknown>)[SERVER_NAME] : undefined;
          } catch {
            entry = undefined;
          }
        }
      }
      if (!isRecord(entry)) return { client, state: 'missing' as const };
      const same = entry.command === command.command && JSON.stringify(entry.args) === JSON.stringify(command.args);
      return { client, state: same ? ('ok' as const) : ('stale' as const) };
    });
}

/** The snippet to add by hand where clipcmd could not (and for JetBrains AI Assistant). */
export function manualSnippet(command: McpCommand = mcpCommand()): string {
  return JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: command.command, args: command.args } } }, null, 2);
}

// ------------------------------------------------------------ helpers

/** An executable on PATH (with Windows' PATHEXT), or undefined. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, name + ext.toLowerCase());
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

/** Runs a program; Windows .cmd/.bat files need cmd.exe, with every argument quoted. */
function runProgram(file: string, args: string[]): { ok: boolean; output: string } {
  const batch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(file);
  const result = batch
    ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${[file, ...args].map((a) => `"${a}"`).join(' ')}"`], {
        encoding: 'utf8',
        windowsHide: true,
        windowsVerbatimArguments: true,
        timeout: 60000,
      })
    : spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return {
    ok: result.status === 0,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? result.error.message : ''}`.trim(),
  };
}
