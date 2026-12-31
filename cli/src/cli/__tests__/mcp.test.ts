import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMcpServer, firstNewLine, History, NotRunningError } from '../commands/mcp';
import { REPEATS } from '../../shared/agents';
import { writeHistoryKey, writePortFile } from '../../config/portFile';
import { BIN, makeTempDir, qs, removeDir, request, startTestDaemon, TestDaemon, waitFor } from '../../../test/helpers';

const NOW = 10_000_000;

function fakeHistory(history: History) {
  const queries: string[] = [];
  const source = async (query: string): Promise<History> => {
    queries.push(query);
    const q = new URLSearchParams(query);
    let commands = history.commands;
    if (q.get('id')) commands = commands.filter((c) => c.id === q.get('id'));
    if (q.get('failed') === '1') commands = commands.filter((c) => c.exitCode !== null && c.exitCode !== 0);
    const running = q.get('id') ? history.running.filter((r) => r.id === q.get('id')) : history.running.map(({ output: _, ...r }) => r);
    return { commands: commands.slice(0, Number(q.get('limit') ?? 20)), running };
  };
  return { source, queries };
}

const HISTORY: History = {
  commands: [
    { id: 'c3', command: 'cd src', pwd: '/p', exitCode: 0, finishedAt: NOW - 5000, terminal: null, outputChars: 0, output: '' },
    {
      id: 'c2',
      command: 'npm test',
      pwd: '/p/app',
      exitCode: 1,
      finishedAt: NOW - 120_000,
      terminal: 'wt',
      outputChars: 41,
      output: 'FAIL x.test.ts\nGITHUB_TOKEN=abcdef123456\n',
    },
    { id: 'c1', command: 'make', pwd: '/q', exitCode: 2, finishedAt: NOW - 7_200_000, terminal: null, outputChars: 5, output: 'error' },
  ],
  running: [{ command: 'claude', pwd: '/p', startedAt: NOW - 60_000, agent: 'claude' }],
};

const call = (handle: ReturnType<typeof createMcpServer>, name: string, args: object = {}) =>
  handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }).then(
    (r) => (r as { result: { content: Array<{ text: string }>; isError?: boolean } }).result
  );

describe('clipcmd mcp (protocol)', () => {
  const { source } = fakeHistory(HISTORY);
  const handle = createMcpServer({ history: source, version: '9.9.9', now: () => NOW, hideSecrets: () => true });

  it('initializes, agreeing on a protocol version it speaks', async () => {
    const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    expect(init).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'clipcmd', version: '9.9.9' } },
    });
    const future = await handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
    expect((future as { result: { protocolVersion: string } }).result.protocolVersion).toBe('2025-11-25');
    expect(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect(await handle({ jsonrpc: '2.0', id: 3, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 3, result: {} });
  });

  it('lists five read-only tools', async () => {
    const list = (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as {
      result: { tools: Array<{ name: string; inputSchema: object; annotations: { readOnlyHint: boolean } }> };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual([
      'list_recent_commands', 'get_command_output', 'get_last_failure', 'search_output', 'wait_for_output',
    ]);
    expect(list.result.tools.every((t) => t.annotations.readOnlyHint && 'type' in t.inputSchema)).toBe(true);
  });

  it('answers errors the JSON-RPC way', async () => {
    expect(await handle({ jsonrpc: '2.0', id: 1, method: 'resources/list' })).toMatchObject({ id: 1, error: { code: -32601 } });
    expect(await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rm' } })).toMatchObject({
      error: { code: -32602 },
    });
    expect(await handle('nonsense')).toMatchObject({ id: null, error: { code: -32600 } });
  });

  it('list_recent_commands shows the history newest first, and the running agents', async () => {
    const { content } = await call(handle, 'list_recent_commands');
    expect(content[0].text).toBe(
      'Recent commands, newest first (id | result | finished | folder | output):\n' +
        '- c3 | ok | 5s ago | /p | no output\n  $ cd src\n' +
        '- c2 | exit 1 | 2 min ago | /p/app | 41 chars of output\n  $ npm test\n' +
        '- c1 | exit 2 | 2 h ago | /q | 5 chars of output\n  $ make\n\n' +
        'Still running:\n- claude (AI agent) since 1 min ago | /p\n  $ claude'
    );
    const failedInP = (await call(handle, 'list_recent_commands', { failed_only: true, folder: '/p', limit: 5 })).content[0].text;
    expect(failedInP).toContain('$ npm test');
    expect(failedInP).not.toContain('$ make');
    expect(failedInP).not.toContain('$ cd src');
  });

  it('list_recent_commands hides secrets in command lines too', async () => {
    const secretCommands = fakeHistory({
      commands: [{ ...HISTORY.commands[2], command: 'export API_KEY=sk-ant-abcdefghijklmnopqrstuvwxyz123456' }],
      running: [{ command: 'curl -H "Authorization: Bearer abcdef123456789" x', pwd: '/q', startedAt: NOW, agent: undefined }],
    }).source;
    const listed = async (hide: boolean) =>
      (await call(createMcpServer({ history: secretCommands, version: '1', now: () => NOW, hideSecrets: () => hide }), 'list_recent_commands'))
        .content[0].text;
    expect(await listed(true)).toContain('$ export API_KEY=[REDACTED]');
    expect(await listed(true)).toContain('Authorization: Bearer [REDACTED]');
    expect(await listed(true)).not.toMatch(/sk-ant-|abcdef123/);
    expect(await listed(false)).toContain('sk-ant-abcdefghijklmnopqrstuvwxyz123456');
  });

  it('get_last_failure returns the newest failure with its output, secrets hidden', async () => {
    const { content, isError } = await call(handle, 'get_last_failure');
    expect(isError).toBeUndefined();
    expect(content[0].text).toBe(
      'The user ran this in /p/app and it failed with exit code 1:\n\n```\n$ npm test\nFAIL x.test.ts\nGITHUB_TOKEN=[REDACTED]\n```\n' +
        '\nFinished 2 min ago (command id c2). clipcmd hid 1 secret as [REDACTED]. The output has 2 lines.'
    );
    expect((await call(handle, 'get_last_failure', { folder: '/q' })).content[0].text).toContain('$ make\nerror');
    expect((await call(handle, 'get_last_failure', { folder: '/none' })).content[0].text).toBe(
      "No failed commands in clipcmd's history for /none."
    );
  });

  it('get_command_output returns a command by id, or the newest with output', async () => {
    expect((await call(handle, 'get_command_output', { id: 'c1' })).content[0].text).toContain('$ make\nerror');
    expect((await call(handle, 'get_command_output')).content[0].text).toContain('$ npm test'); // cd src printed nothing
    expect(await call(handle, 'get_command_output', { id: 'gone' })).toMatchObject({ isError: true });
    expect(await call(handle, 'get_command_output', { id: '../x' })).toMatchObject({ isError: true });
  });

  it('explains when nothing was captured, and when clipcmd is not running', async () => {
    const quiet = createMcpServer({
      history: fakeHistory({ commands: [HISTORY.commands[0]], running: [] }).source,
      version: '1',
      now: () => NOW,
    });
    expect((await call(quiet, 'get_command_output')).content[0].text).toContain('clipcmd shell');
    const off = createMcpServer({
      history: async () => {
        throw new NotRunningError();
      },
      version: '1',
    });
    const result = await call(off, 'get_last_failure');
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('clipcmd start');
    expect(result.content[0].text).toContain('npm install -g clipcmd');
  });
});

describe('clipcmd mcp: running commands, parts of long output, search', () => {
  const LOG = Array.from({ length: 500 }, (_, i) => (i === 249 ? 'Error: boom at x.ts:3' : `test ${i + 1} passed`)).join('\n');
  const { source } = fakeHistory({
    commands: [
      { id: 'big', command: 'npm test', pwd: '/p', exitCode: 1, finishedAt: NOW - 60_000, terminal: null, outputChars: LOG.length, output: LOG },
      { id: 'env', command: 'env', pwd: '/p', exitCode: 0, finishedAt: NOW - 90_000, terminal: null, outputChars: 40, output: 'PATH=/bin\nGITHUB_TOKEN=abcdef123456\n' },
    ],
    running: [
      { id: 'dev', command: 'npm run dev', pwd: '/p', startedAt: NOW - 300_000, agent: null, output: 'ready on 3000\nGET / 500\nError: db down\n' },
      { id: 'cl', command: 'claude', pwd: '/p', startedAt: NOW - 60_000, agent: 'claude', output: 'Error: agent screen' },
    ],
  });
  const handle = createMcpServer({ history: source, version: '1', now: () => NOW, hideSecrets: () => true });
  const read = async (name: string, args: object = {}) => (await call(handle, name, args)).content[0].text;

  it('lists a running command with an id and reads what it printed so far', async () => {
    expect(await read('list_recent_commands')).toContain(
      'Still running:\n- dev | running | since 5 min ago | /p\n  $ npm run dev\n- claude (AI agent) since 1 min ago | /p\n  $ claude'
    );
    const dev = await read('get_command_output', { id: 'dev' });
    expect(dev).toContain('The user ran this in /p and it is still running:');
    expect(dev).toContain('$ npm run dev\nready on 3000\nGET / 500\nError: db down\n');
    expect(dev).toContain('Started 5 min ago (command id dev). The output has 3 lines. start_line 4 reads only what it prints next.');
    expect(await read('get_command_output', { id: 'dev', start_line: 4 })).toContain('The output has 3 lines: nothing from line 4 on yet.');
    expect(await call(handle, 'get_command_output', { id: 'cl' })).toMatchObject({ isError: true });
  });

  it('reads any part of long output by line, and says when output was shortened', async () => {
    expect(await read('get_command_output', { id: 'big', max_chars: 2000 })).toContain(
      'The output has 500 lines. It was shortened to its start and end: search_output, or start_line and max_lines, read the rest.'
    );
    const last = await read('get_command_output', { id: 'big', start_line: -3 });
    expect(last).toContain('Lines 498-500 of 500:\n```\ntest 498 passed\ntest 499 passed\ntest 500 passed\n```');
    expect(last).not.toContain('Next:');
    const part = await read('get_command_output', { id: 'big', start_line: 249, max_lines: 3 });
    expect(part).toBe(
      '$ npm test\nIn /p; it ended with exit 1. Finished 1 min ago (command id big).\n' +
        'Lines 249-251 of 500:\n```\ntest 249 passed\nError: boom at x.ts:3\ntest 251 passed\n```\nNext: start_line 252.'
    );
    // max_chars bounds the lines too
    expect(await read('get_command_output', { id: 'big', start_line: 1, max_lines: 5000, max_chars: 1000 })).toContain('Lines 1-67 of 500:');
  });

  it('search_output finds matching lines with their neighbours, in running and recent commands', async () => {
    expect(await read('search_output', { pattern: 'error' })).toBe(
      '2 matching lines for /error/i in 2 of the 3 most recent commands (line number, ":" for a match, "-" around it).\n```\n' +
        '$ npm run dev  (id dev | running | since 5 min ago | /p)\n  1- ready on 3000\n  2- GET / 500\n  3: Error: db down\n\n' +
        '$ npm test  (id big | exit 1 | 1 min ago | /p)\n  248- test 248 passed\n  249- test 249 passed\n  250: Error: boom at x.ts:3\n' +
        '  251- test 251 passed\n  252- test 252 passed\n```'
    );
    const two = await read('search_output', { pattern: 'test 1\\d\\d passed', id: 'big', context: 0, max_matches: 2 });
    expect(two).toContain('100 matching lines for /test 1\\d\\d passed/i in 1 of that command');
    expect(two).toContain('The first 2 are shown');
    expect(two).toContain('  100: test 100 passed\n  101: test 101 passed\n```');
    expect(await read('search_output', { pattern: 'nothing like this', id: 'big' })).toBe(
      'No line matches /nothing like this/i in the output of that command.'
    );
    expect(await read('search_output', { pattern: '([', id: 'big' })).toContain('No line matches'); // plain text when not a regex
    const token = await read('search_output', { pattern: 'token', id: 'env', context: 0 });
    expect(token).toContain('  2: GITHUB_TOKEN=[REDACTED]');
    expect(token).not.toContain('abcdef123456');
    expect(await call(handle, 'search_output', {})).toMatchObject({ isError: true });
  });
});

describe('clipcmd mcp: wait_for_output', () => {
  const setup = (output: string, extra: { closed?: () => boolean; agent?: string } = {}) => {
    const state: History = {
      commands: [],
      running: [{ id: 'dev', command: 'npm run dev', pwd: '/p', startedAt: NOW - 60_000, agent: extra.agent ?? null, output }],
    };
    const handle = createMcpServer({ history: fakeHistory(state).source, version: '1', now: () => NOW, hideSecrets: () => true, closed: extra.closed });
    const wait = async (args: object) => (await call(handle, 'wait_for_output', { id: 'dev', ...args })).content[0].text;
    const print = (more: string) => (state.running[0].output += more);
    const end = (exitCode: number) => {
      const { command, pwd, output: all = '' } = state.running.pop()!;
      state.commands.push({ id: 'dev', command, pwd, exitCode, output: all, outputChars: all.length, finishedAt: NOW - 5000, terminal: null });
    };
    return { handle, wait, print, end };
  };

  it('returns when a new line matches, not for what was already printed', async () => {
    const { wait, print } = setup('compiled successfully\n');
    const waiting = wait({ pattern: 'compiled|error' });
    setTimeout(() => print('file changed\ncompiled successfully\n'), 200);
    const found = await waiting;
    expect(found).toContain('Matched /compiled|error/i after');
    expect(found).toContain('the command is still running.');
    expect(found).toContain('  1- compiled successfully\n  2- file changed\n  3: compiled successfully');
  });

  it('times out saying where it stands; start_line 1 counts what is already printed', async () => {
    const { wait } = setup('ready on 3000\nwaiting\n');
    const timedOut = await wait({ pattern: 'ready', timeout_seconds: 1 });
    expect(timedOut).toMatch(/No new line matched \/ready\/i in [12] s, and the command is still running\./);
    expect(timedOut).toContain('Older lines do match (the last one: line 1); start_line 1 counts them.');
    expect(timedOut).toContain('Call wait_for_output again');
    expect(timedOut).toContain('  1: ready on 3000\n  2- waiting');
    expect(await wait({ pattern: 'ready', start_line: 1 })).toContain('Matched /ready/i after 0 s');
  });

  it('misses nothing printed between two waits', async () => {
    const { wait, print } = setup('start\n');
    await wait({ pattern: 'error', timeout_seconds: 1 });
    print('error: boom\nmore\n');
    expect(await wait({ pattern: 'error' })).toContain('  2: error: boom');
  });

  it('ends a wait the client cancels, without counting what it saw as received', async () => {
    const { handle, wait, print } = setup('start\n');
    const waiting = call(handle, 'wait_for_output', { id: 'dev', pattern: 'never', timeout_seconds: 50 }); // request id 7
    setTimeout(() => {
      print('ready\n');
      void handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } });
    }, 200);
    await waiting;
    expect(await wait({ pattern: 'ready' })).toContain('  2: ready');
  });

  it('looks again when a command is missing for a moment (older daemons), and says so when it is gone', async () => {
    const running = { id: 'dev', command: 'make', pwd: '/p', startedAt: NOW - 1000, agent: null, output: 'building\n' };
    const done = { id: 'dev', command: 'make', pwd: '/p', exitCode: 0, output: 'building\ndone\n', outputChars: 14, finishedAt: NOW - 5000, terminal: null };
    const none = { commands: [], running: [] };
    const answers = (...steps: History[]) =>
      createMcpServer({ history: async () => (steps.length > 1 ? steps.shift()! : steps[0]), version: '1', now: () => NOW, hideSecrets: () => true });
    const wait = async (handle: ReturnType<typeof createMcpServer>) => call(handle, 'wait_for_output', { id: 'dev', pattern: 'done' });
    const moment = await wait(answers({ commands: [], running: [running] }, none, { commands: [done], running: [] }));
    expect(moment.content[0].text).toContain('Matched /done/i');
    const gone = await wait(answers({ commands: [], running: [running] }, none));
    expect(gone).toMatchObject({ isError: true });
    expect(gone.content[0].text).toContain('its terminal was closed');
  });

  it('returns when the command ends, saying how it ended', async () => {
    const { wait, end } = setup('building\n');
    const waiting = wait({ pattern: 'done' });
    setTimeout(() => end(2), 200);
    const ended = await waiting;
    expect(ended).toContain('The command ended (exit 2) without a new line matching /done/i.');
    expect(ended).toContain('| exit 2 |');
    expect(ended).not.toContain('Call wait_for_output again');
  });

  it('answers at once for a command that had ended, and cannot be used to guess a hidden secret', async () => {
    const { wait, end } = setup('FAIL x\nGITHUB_TOKEN=abcdef123456\n');
    end(1);
    expect(await wait({ pattern: 'fail' })).toContain('Matched /fail/i after 0 s; the command has ended.');
    const probe = await wait({ pattern: 'abcdef' });
    expect(probe).toContain('without a new line matching');
    expect(probe).not.toContain('abcdef123456');
  });

  it('gives a command that just ended time for its output to arrive (VS Code sends it after)', async () => {
    const done = { id: 'dev', command: 'make', pwd: '/p', exitCode: 0, output: '', outputChars: 0, finishedAt: Date.now(), terminal: null };
    const handle = createMcpServer({ history: fakeHistory({ commands: [done], running: [] }).source, version: '1', hideSecrets: () => true });
    setTimeout(() => (done.output = 'linked ok\n'), 300);
    expect((await call(handle, 'wait_for_output', { id: 'dev', pattern: 'linked' })).content[0].text).toContain('  1: linked ok');
  });

  it('stops waiting when the client has gone', async () => {
    const { wait } = setup('idle\n', { closed: () => true });
    expect(await wait({ pattern: 'never' })).toContain('No new line matched /never/i in 0 s');
  });

  it('rejects bad input, and does not read an AI agent\'s screen', async () => {
    const { handle } = setup('x\n');
    for (const args of [{ pattern: 'x' }, { id: 'dev' }, { id: '../etc', pattern: 'x' }, { id: 'gone', pattern: 'x' }]) {
      expect(await call(handle, 'wait_for_output', args)).toMatchObject({ isError: true });
    }
    const agent = setup('x\n', { agent: 'claude' });
    expect(await call(agent.handle, 'wait_for_output', { id: 'dev', pattern: 'x' })).toMatchObject({ isError: true });
  });

  it('knows new output when it is appended, redrawn, after a cleared screen, scrolled away or repeated', () => {
    expect(firstNewLine([], ['a'])).toBe(0);
    expect(firstNewLine(['a', 'b'], ['a', 'b'])).toBe(2);
    expect(firstNewLine(['a', 'b'], ['a', 'b', 'c'])).toBe(2);
    expect(firstNewLine(['a', 'build 10%'], ['a', 'build 100%'])).toBe(1);
    expect(firstNewLine(['watching', 'error', 'x'], ['compiled'])).toBe(0);
    expect(firstNewLine(['1', '2', '3', '4'], ['3', '4', '5'])).toBe(2); // the oldest left the scrollback
    const twice = `${REPEATS}2 more times …`;
    expect(firstNewLine(['x', 'E', twice], ['x', 'E', `${REPEATS}5 more times …`])).toBe(1);
    expect(firstNewLine(['x', 'E', 'E'], ['x', 'E', twice])).toBe(1);
  });
});

describe('clipcmd mcp: edge cases', () => {
  const PEM = '-----BEGIN RSA PRIVATE KEY-----\n' + 'MIIEow'.repeat(10) + '\n'.repeat(1) + 'AAAA\n'.repeat(5) + '-----END RSA PRIVATE KEY-----';
  const entry = (id: string, output: string, extra: object = {}) => ({
    id, command: `cmd-${id}`, pwd: '/p', exitCode: 1, finishedAt: NOW - 1000, terminal: null, outputChars: output.length, output, ...extra,
  });
  const { source } = fakeHistory({
    commands: [
      entry('min', `start ${'a'.repeat(20000)}needle${'b'.repeat(30000)}\nnext line`),
      entry('pem', `before\n${PEM}\nafter key\nlast`),
      entry('empty', ''),
      entry('blank', '   \n\n  \n'),
      entry('adj', 'top\nerr one\nerr two\nmid1\nmid2\nmid3\nmid4\nmid5\nerr three\nbottom'),
      entry('rep', `${'waiting for db...\n'.repeat(300)}connected\nError: pool closed`),
      entry('uni', 'héllo ✓\n漢字 ERROR 🚀\n[x] bracket'),
    ],
    running: [
      { id: 'vsc', command: 'npm run watch', pwd: '/p', startedAt: NOW - 1000, agent: null, output: '' },
      { command: 'old-daemon-dev', pwd: '/p', startedAt: NOW - 1000, agent: null },
    ],
  });
  const handle = createMcpServer({ history: source, version: '1', now: () => NOW, hideSecrets: () => true });
  const read = async (name: string, args: object = {}) => (await call(handle, name, args)).content[0].text;

  it('one huge line (minified code) stays within max_chars, in line reads and in search', async () => {
    const part = await read('get_command_output', { id: 'min', start_line: 1, max_lines: 1, max_chars: 1000 });
    expect(part.length).toBeLessThan(1400);
    expect(part).toContain('… (49012 more characters on this line)');
    const found = await read('search_output', { pattern: 'next', id: 'min', context: 1 });
    expect(found).toContain(`  1- start ${'a'.repeat(494)}…\n  2: next line`);
  });

  it('search and line reads number the same lines, even where a private key was hidden', async () => {
    const found = await read('search_output', { pattern: 'after key', id: 'pem', context: 0 });
    const line = Number(/ {2}(\d+): after key/.exec(found)![1]);
    expect(await read('get_command_output', { id: 'pem', start_line: line, max_lines: 1 })).toContain(`Lines ${line}-${line} of`);
    expect(await read('get_command_output', { id: 'pem', start_line: line, max_lines: 1 })).toContain('\nafter key\n');
    expect(await read('get_command_output', { id: 'pem' })).not.toContain('MIIEow');
    expect(await read('search_output', { pattern: 'MIIEow', id: 'pem' })).toContain('No line matches');
  });

  it('repeated lines count once, and line numbers follow what the agent sees', async () => {
    const full = await read('get_command_output', { id: 'rep' });
    expect(full).toContain('waiting for db...\n… the line above repeats 299 more times …\nconnected\nError: pool closed');
    expect(full).toContain('The output has 4 lines.');
    expect(await read('search_output', { pattern: 'pool', id: 'rep', context: 0 })).toContain('  4: Error: pool closed');
  });

  it('neighbouring matches share their context; distant ones are split with --', async () => {
    const found = await read('search_output', { pattern: 'err', id: 'adj', context: 1 });
    expect(found).toContain(
      '  1- top\n  2: err one\n  3: err two\n  4- mid1\n  --\n  8- mid5\n  9: err three\n  10- bottom'
    );
    // Context stops at the first and the last line
    expect(await read('search_output', { pattern: 'top|bottom', id: 'adj', context: 5 })).toContain('  1: top\n  2- err one');
  });

  it('matches ignoring case, in Unicode, and takes an invalid regex as plain text', async () => {
    expect(await read('search_output', { pattern: 'error', id: 'uni', context: 0 })).toContain('  2: 漢字 ERROR 🚀');
    expect(await read('search_output', { pattern: '✓', id: 'uni', context: 0 })).toContain('  1: héllo ✓');
    expect(await read('search_output', { pattern: '[x', id: 'uni', context: 0 })).toContain('  3: [x] bracket');
  });

  it('takes numbers sent as strings, clamps out-of-range ones, and starts a far negative start_line at line 1', async () => {
    expect(await read('get_command_output', { id: 'adj', start_line: '-2', max_lines: '1' })).toContain('Lines 9-9 of 10:\n```\nerr three');
    expect(await read('get_command_output', { id: 'adj', start_line: -10000, max_lines: 2 })).toContain('Lines 1-2 of 10');
    expect(await read('get_command_output', { id: 'adj', start_line: 2, max_lines: 0 })).toContain('Lines 2-2 of 10');
    expect(await read('get_command_output', { id: 'adj', start_line: 0, max_lines: 99999 })).toContain('Lines 1-10 of 10');
    expect(await read('get_command_output', { id: 'adj', start_line: 'abc' })).toContain('The output has 10 lines.'); // ignored
  });

  it('past the end, and for commands that printed nothing, says so instead of returning nothing', async () => {
    expect(await read('get_command_output', { id: 'adj', start_line: 11 })).toContain('The output has 10 lines: nothing from line 11 on.');
    for (const id of ['empty', 'blank']) {
      expect(await read('get_command_output', { id })).toContain('clipcmd shell');
      expect(await read('get_command_output', { id, start_line: 1 })).toContain('clipcmd shell');
      expect(await read('search_output', { pattern: '.', id })).toContain('No line matches');
    }
    expect(await read('get_command_output', { id: 'vsc' })).toContain('VS Code sends it then');
  });

  it('works with a daemon from before 0.1.3 (running commands without ids)', async () => {
    expect(await read('list_recent_commands')).toContain('- running since 1s ago | /p\n  $ old-daemon-dev');
    expect(await read('search_output', { pattern: 'pool' })).toContain('Error: pool closed');
  });

  it('rejects bad input clearly', async () => {
    for (const args of [{ pattern: '' }, { pattern: 42 }, { pattern: 'x', id: '../etc' }, { pattern: 'x', id: 'gone' }]) {
      expect(await call(handle, 'search_output', args)).toMatchObject({ isError: true });
    }
    expect(await call(handle, 'get_command_output', { id: 'x'.repeat(65) })).toMatchObject({ isError: true });
  });

  it('an empty history answers plainly', async () => {
    const none = createMcpServer({ history: fakeHistory({ commands: [], running: [] }).source, version: '1', now: () => NOW });
    expect((await call(none, 'search_output', { pattern: 'x' })).content[0].text).toBe("No commands in clipcmd's history yet.");
    expect((await call(none, 'get_command_output')).content[0].text).toBe("No commands in clipcmd's history yet.");
    expect((await call(none, 'list_recent_commands')).content[0].text).toBe("No commands in clipcmd's history yet.");
  });

  it('shows secrets when hiding is turned off', async () => {
    const open = createMcpServer({ history: source, version: '1', now: () => NOW, hideSecrets: () => false });
    expect((await call(open, 'search_output', { pattern: 'MIIEow', id: 'pem', context: 0 })).content[0].text).toContain('  3: MIIEow');
  });
});

describe('clipcmd mcp (over stdio, with a daemon)', () => {
  let dir: string;
  let d: TestDaemon;

  let configDir: string;
  beforeEach(async () => {
    dir = makeTempDir();
    configDir = path.join(dir, 'cfg');
    fs.mkdirSync(configDir);
    // Like the real daemon: /history needs the key from the config dir
    const historyKey = writeHistoryKey(path.join(configDir, 'history-key'));
    d = await startTestDaemon({ configDir: dir, historyKey });
  });
  afterEach(async () => {
    await d.stop();
    removeDir(dir);
  });

  it('serves the daemon’s history to an MCP client', async () => {
    await request(d.port, `/start?${qs({ cmd: 'npm run build', pwd: '/proj', sid: 's' })}`);
    await request(d.port, '/end?exitCode=1&sid=s');
    // A dev server still running inside `clipcmd shell` (it writes the session's capture file)
    fs.mkdirSync(d.sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(d.sessionsDir, 'w.log'), '');
    await request(d.port, `/start?${qs({ cmd: 'npm run dev', pwd: '/proj', sid: 'w' })}`);
    fs.appendFileSync(path.join(d.sessionsDir, 'w.log'), 'ready\r\nError: db down\r\n');
    expect((await request(d.port, '/history')).status).toBe(403);
    const saved = process.env.CLIPCMD_CONFIG_DIR;
    process.env.CLIPCMD_CONFIG_DIR = configDir;
    try {
      writePortFile(d.port, process.pid);
    } finally {
      process.env.CLIPCMD_CONFIG_DIR = saved;
    }

    const child = spawn(process.execPath, [BIN, 'mcp'], { env: { ...process.env, CLIPCMD_CONFIG_DIR: configDir } });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    const send = (m: object) => child.stdin.write(`${JSON.stringify(m)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_last_failure', arguments: {} } });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_output', arguments: { pattern: 'db down' } } });
    // A wait still going when the client leaves must not keep the server for the whole 50 s
    await waitFor(() => /npm run dev  \(id [^ ]+ /.test(out));
    const devId = /npm run dev  \(id ([^ ]+) /.exec(out)![1];
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'wait_for_output', arguments: { id: devId, pattern: 'never', timeout_seconds: 50 } } });
    child.stdin.write('{oops\n');
    child.stdin.end();
    const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
    expect(code).toBe(0);

    // One JSON message per line; replies may come in any order
    const messages = out.trim().split('\n').map((line) => JSON.parse(line));
    const byId = (id: number | null) => messages.find((m) => m.id === id);
    expect(messages).toHaveLength(5);
    expect(byId(4).result.content[0].text).toContain('No new line matched /never/i');
    expect(byId(1)).toMatchObject({ result: { serverInfo: { name: 'clipcmd' } } });
    expect(byId(2).result.content[0].text).toContain('The user ran this in /proj and it failed with exit code 1');
    expect(byId(2).result.content[0].text).toContain('$ npm run build');
    expect(byId(3).result.content[0].text).toContain('$ npm run dev  (id ');
    expect(byId(3).result.content[0].text).toContain('| running | since ');
    expect(byId(3).result.content[0].text).toContain('  1- ready\n  2: Error: db down');
    expect(byId(null)).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  });
});
