import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentEnv,
  agentClients,
  agentClientStatus,
  McpCommand,
  removeFromAgentClients,
  setUpAgentClients,
  withMcpServer,
  withoutMcpServer,
  withoutTomlServer,
  withTomlServer,
} from '../agentClients';
import { parseJsonc } from '../windowsTerminal';
import { getConfigDir } from '../../config/paths';
import { makeTempDir, removeDir } from '../../../test/helpers';

const CMD: McpCommand = { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\npm\\clipcmd\\bin\\clipcmd.js', 'mcp'] };
const ENTRY = { command: CMD.command, args: CMD.args };

describe('withMcpServer / withoutMcpServer (JSON with comments)', () => {
  it('creates a missing or empty file', () => {
    const made = withMcpServer(undefined, 'mcpServers', ENTRY)!;
    expect(JSON.parse(made)).toEqual({ mcpServers: { clipcmd: ENTRY } });
    expect(withMcpServer('  \n', 'servers', ENTRY)).toBe(withMcpServer(undefined, 'servers', ENTRY)!.replace('mcpServers', 'servers'));
  });

  it('adds the server next to others, keeping comments and layout', () => {
    const text = [
      '{',
      '    // my servers',
      '    "mcpServers": {',
      '        "github": { "command": "gh-mcp" }, // keep me',
      '    },',
      '    "theme": "dark"',
      '}',
      '',
    ].join('\n');
    const edited = withMcpServer(text, 'mcpServers', ENTRY)!;
    expect(edited).toContain('// my servers');
    expect(edited).toContain('"github": { "command": "gh-mcp" }, // keep me');
    expect(edited).toContain('\n        "clipcmd": {\n            "command": ');
    expect(parseJsonc(edited)).toEqual({ mcpServers: { clipcmd: ENTRY, github: { command: 'gh-mcp' } }, theme: 'dark' });
    expect(withMcpServer(edited, 'mcpServers', ENTRY)).toBe(edited); // already there

    const removed = withoutMcpServer(edited, 'mcpServers')!;
    expect(removed).toBe(text);
    expect(withoutMcpServer(removed, 'mcpServers')).toBeUndefined();
  });

  it('adds the key to a file without one, and into an empty object', () => {
    const settings = '{\n  "theme": "dark"\n}\n';
    const added = withMcpServer(settings, 'mcpServers', ENTRY)!;
    expect(parseJsonc(added)).toEqual({ theme: 'dark', mcpServers: { clipcmd: ENTRY } });
    expect(added.startsWith('{\n  "mcpServers": {\n    "clipcmd": {\n      "command"')).toBe(true);
    expect(parseJsonc(withMcpServer('{}', 'mcpServers', ENTRY)!)).toEqual({ mcpServers: { clipcmd: ENTRY } });
    expect(parseJsonc(withMcpServer('{ "servers": {} }', 'servers', ENTRY)!)).toEqual({ servers: { clipcmd: ENTRY } });
    // removing the only server leaves an empty object
    expect(parseJsonc(withoutMcpServer(withMcpServer('{ "servers": {} }', 'servers', ENTRY)!, 'servers')!)).toEqual({ servers: {} });
  });

  it('replaces a stale entry (node moved) in place', () => {
    const text = '{\r\n  "mcpServers": {\r\n    "a": {},\r\n    "clipcmd": { "command": "old-node", "args": ["x"] },\r\n    "b": {}\r\n  }\r\n}\r\n';
    const edited = withMcpServer(text, 'mcpServers', ENTRY)!;
    expect(parseJsonc(edited)).toEqual({ mcpServers: { a: {}, clipcmd: ENTRY, b: {} } });
    expect(edited.includes('\n') && !/[^\r]\n/.test(edited)).toBe(true); // stays CRLF
    const removed = withoutMcpServer(edited, 'mcpServers')!;
    expect(parseJsonc(removed)).toEqual({ mcpServers: { a: {}, b: {} } });
    expect(removed).toBe('{\r\n  "mcpServers": {\r\n    "a": {},\r\n    "b": {}\r\n  }\r\n}\r\n');
  });

  it('removes the last member with the comma before it', () => {
    const text = '{\n  "servers": {\n    "a": { "type": "stdio" },\n    "clipcmd": { "command": "n" }\n  }\n}';
    expect(withoutMcpServer(text, 'servers')).toBe('{\n  "servers": {\n    "a": { "type": "stdio" }\n  }\n}');
  });

  it('leaves files it cannot edit safely alone', () => {
    expect(withMcpServer('not json', 'mcpServers', ENTRY)).toBeUndefined();
    expect(withMcpServer('[1, 2]', 'mcpServers', ENTRY)).toBeUndefined();
    expect(withMcpServer('{ "mcpServers": [] }', 'mcpServers', ENTRY)).toBeUndefined();
    expect(withoutMcpServer('{ "mcpServers": "x" }', 'mcpServers')).toBeUndefined();
  });
});

describe('withTomlServer / withoutTomlServer (Codex)', () => {
  const table = '[mcp_servers.clipcmd]\ncommand = "C:\\\\Program Files\\\\nodejs\\\\node.exe"\nargs = ["C:\\\\npm\\\\clipcmd\\\\bin\\\\clipcmd.js", "mcp"]\n';

  it('appends a table, replaces a stale one, and removes it again', () => {
    const config = 'model = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n';
    const added = withTomlServer(config, CMD);
    expect(added).toBe(`${config}\n${table}`);
    expect(withTomlServer(added, CMD)).toBe(added);
    expect(withoutTomlServer(added)).toBe(config);

    const stale = 'model = "o3"\n\n[mcp_servers.clipcmd]\ncommand = "old"\nargs = []\n\n[profiles.x]\nmodel = "y"\n';
    const replaced = withTomlServer(stale, CMD);
    expect(replaced).toBe(`model = "o3"\n\n${table}\n[profiles.x]\nmodel = "y"\n`);
    expect(withoutTomlServer(replaced)).toBe('model = "o3"\n[profiles.x]\nmodel = "y"\n');
    expect(withTomlServer(undefined, CMD)).toBe(table);
    expect(withoutTomlServer('model = "o3"\n')).toBeUndefined();
  });
});

describe('setting up the installed agents and editors', () => {
  let root: string;
  let env: AgentEnv;
  let claudeCalls: string[][];
  let claudeConfig: Record<string, unknown>;

  beforeEach(() => {
    root = makeTempDir('clipcmd-agents-');
    claudeCalls = [];
    claudeConfig = {};
    env = {
      platform: 'win32',
      home: path.join(root, 'home'),
      appData: path.join(root, 'Roaming'),
      localAppData: path.join(root, 'Local'),
      configHome: path.join(root, 'config'),
      claude: (args) => {
        claudeCalls.push(args);
        if (args[1] === 'add') claudeConfig = { mcpServers: { clipcmd: { type: 'stdio', command: args[6], args: args.slice(7), env: {} } } };
        if (args[1] === 'remove') claudeConfig = { mcpServers: {} };
        fs.mkdirSync(env.home, { recursive: true });
        fs.writeFileSync(path.join(env.home, '.claude.json'), JSON.stringify(claudeConfig));
        return { ok: true, output: '' };
      },
    };
    for (const dir of [
      path.join(env.home, '.cursor'),
      path.join(env.appData, 'Code', 'User'),
      path.join(env.home, '.junie'),
      path.join(env.home, '.codex'),
      path.join(env.home, '.gemini'),
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(env.home, '.gemini', 'settings.json'), '{\n  "theme": "GitHub"\n}\n');
  });
  afterEach(() => removeDir(root));

  const read = (...parts: string[]) => parseJsonc(fs.readFileSync(path.join(...parts), 'utf8'));

  it('adds clipcmd to each installed one only, then reports it as present', () => {
    const results = setUpAgentClients(env, CMD);
    expect(results.map((r) => [r.client.name, r.status])).toEqual([
      ['Claude Code', 'added'],
      ['VS Code', 'added'],
      ['Cursor', 'added'],
      ['JetBrains Junie', 'added'],
      ['Gemini CLI', 'added'],
      ['Codex', 'added'],
    ]);
    expect(claudeCalls).toEqual([['mcp', 'add', '--scope', 'user', 'clipcmd', '--', CMD.command, ...CMD.args]]);
    expect(read(env.appData, 'Code', 'User', 'mcp.json')).toEqual({ servers: { clipcmd: { type: 'stdio', ...ENTRY } } });
    expect(read(env.home, '.cursor', 'mcp.json')).toEqual({ mcpServers: { clipcmd: ENTRY } });
    expect(read(env.home, '.junie', 'mcp', 'mcp.json')).toEqual({ mcpServers: { clipcmd: ENTRY } });
    expect(read(env.home, '.gemini', 'settings.json')).toEqual({ theme: 'GitHub', mcpServers: { clipcmd: ENTRY } });
    expect(fs.readFileSync(path.join(env.home, '.codex', 'config.toml'), 'utf8')).toContain('[mcp_servers.clipcmd]');
    expect(fs.existsSync(path.join(env.home, '.codeium'))).toBe(false); // Windsurf is not installed
    expect(agentClientStatus(env, CMD).every((s) => s.state === 'ok')).toBe(true);

    expect(setUpAgentClients(env, CMD).map((r) => r.status)).toEqual(Array(6).fill('present'));
    expect(claudeCalls).toHaveLength(1);
  });

  it('updates entries that start another node or clipcmd', () => {
    setUpAgentClients(env, CMD);
    const moved: McpCommand = { command: 'D:\\node\\node.exe', args: CMD.args };
    expect(agentClientStatus(env, moved).map((s) => s.state)).toEqual(Array(6).fill('stale'));
    expect(setUpAgentClients(env, moved).map((r) => r.status)).toEqual(Array(6).fill('updated'));
    expect(claudeCalls.map((c) => c[1])).toEqual(['add', 'remove', 'add']);
    expect(agentClientStatus(env, moved).every((s) => s.state === 'ok')).toBe(true);
  });

  it('removes clipcmd from all of them, leaving their other settings', () => {
    setUpAgentClients(env, CMD);
    const results = removeFromAgentClients(env);
    expect(results.map((r) => [r.client.name, r.status])).toEqual([
      ['Claude Code', 'removed'],
      ['VS Code', 'removed'],
      ['Cursor', 'removed'],
      ['JetBrains Junie', 'removed'],
      ['Gemini CLI', 'removed'],
      ['Codex', 'removed'],
    ]);
    expect(read(env.home, '.gemini', 'settings.json')).toEqual({ theme: 'GitHub', mcpServers: {} });
    // Backed up as it was before the removal
    expect(read(getConfigDir(), 'backups', 'gemini-cli-settings.json')).toEqual({ theme: 'GitHub', mcpServers: { clipcmd: ENTRY } });
    expect(fs.readFileSync(path.join(env.home, '.codex', 'config.toml'), 'utf8')).not.toContain('clipcmd');
    expect(removeFromAgentClients(env)).toEqual([]);
    expect(agentClientStatus(env, CMD).every((s) => s.state === 'missing')).toBe(true);
  });

  it('reports a file it cannot edit, and leaves it as it was', () => {
    const cursor = path.join(env.home, '.cursor', 'mcp.json');
    fs.writeFileSync(cursor, '{ "mcpServers": [oops');
    const codex = path.join(env.home, '.codex', 'config.toml');
    fs.writeFileSync(codex, 'mcp_servers = { other = { command = "x" } }\n');
    const results = setUpAgentClients(env, CMD);
    const result = results.find((r) => r.client.name === 'Cursor')!;
    expect(result.status).toBe('failed');
    expect(fs.readFileSync(cursor, 'utf8')).toBe('{ "mcpServers": [oops');
    expect(results.find((r) => r.client.name === 'Codex')!.status).toBe('failed');
    expect(fs.readFileSync(codex, 'utf8')).toBe('mcp_servers = { other = { command = "x" } }\n');
  });

  it('skips Claude Code without its CLI, and finds the Store version of Claude Desktop', () => {
    env.claude = undefined;
    const packaged = path.join(env.localAppData, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude');
    fs.mkdirSync(packaged, { recursive: true });
    fs.writeFileSync(path.join(packaged, 'claude_desktop_config.json'), '{"preferences":{}}');
    const names = setUpAgentClients(env, CMD).map((r) => r.client.name);
    expect(names).not.toContain('Claude Code');
    expect(names).toContain('Claude Desktop');
    expect(read(packaged, 'claude_desktop_config.json')).toEqual({ preferences: {}, mcpServers: { clipcmd: ENTRY } });
  });

  it('knows where each client keeps its config on macOS and Linux', () => {
    const files = (platform: NodeJS.Platform) =>
      Object.fromEntries(agentClients({ ...env, platform }).map((c) => [c.name, path.relative(root, c.file)]));
    expect(files('darwin')['VS Code']).toBe(path.join('home', 'Library', 'Application Support', 'Code', 'User', 'mcp.json'));
    expect(files('darwin')['Claude Desktop']).toBe(
      path.join('home', 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
    );
    expect(files('linux')['VS Code']).toBe(path.join('config', 'Code', 'User', 'mcp.json'));
    expect(files('linux')['Cursor']).toBe(path.join('home', '.cursor', 'mcp.json'));
  });
});
