/**
 * Full stack: a real terminal (outer node-pty) runs `clipcmd shell`, which
 * wraps bash in its own PTY; bash loads the hook from ~/.bashrc. Verifies the
 * daemon receives the command AND its captured output, and that the wrapper
 * exits (node-pty keeps handles open, which used to hang the CLI).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writePortFile } from '../../src/config/portFile';
import { createMcpServer, History } from '../../src/cli/commands/mcp';
import {
  BIN,
  findBash,
  makeTempDir,
  removeDir,
  REPO_ROOT,
  request,
  startTestDaemon,
  stripAnsi,
  TestDaemon,
  tryLoadNodePty,
  waitFor,
} from '../helpers';

const BASH = findBash();
const pty = tryLoadNodePty();

describe.skipIf(!BASH || !pty)('clipcmd shell (real PTY, end to end)', () => {
  let dir: string;
  let home: string;
  let daemon: TestDaemon;

  beforeEach(async () => {
    dir = makeTempDir('clipcmd-pty-cfg-');
    home = makeTempDir('clipcmd-pty-home-');
    daemon = await startTestDaemon({ configDir: dir });
    writePortFile(daemon.port, process.pid, path.join(dir, 'port'));
    const hook = fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'bash.sh'), 'utf8');
    fs.writeFileSync(path.join(home, '.bashrc'), `PS1='READY> '\n${hook}`);
    // Git Bash's bash.exe starts a login shell, which reads ~/.bash_profile (as on macOS)
    fs.writeFileSync(path.join(home, '.bash_profile'), 'source ~/.bashrc\n');
  });
  afterEach(async () => {
    await daemon.stop();
    removeDir(dir);
    removeDir(home);
  });

  it('captures command output for [COPY OUTPUT] and exits with the shell', async () => {
    const shellPath = (BASH as string).replace(/\\/g, '/');
    const term = pty!.spawn(process.execPath.replace(/\\/g, '/'), [BIN, 'shell'], {
      name: 'xterm-256color',
      cols: 120,
      rows: 30,
      cwd: home,
      env: {
        ...process.env,
        SHELL: shellPath,
        HOME: home,
        USERPROFILE: home,
        CLIPCMD_CONFIG_DIR: dir,
        HISTFILE: path.join(home, '.bash_history'),
        PS1: 'READY> ',
        PROMPT_COMMAND: '',
      } as Record<string, string>,
    });

    let screen = '';
    term.onData((data) => (screen += data));
    let exitCode: number | undefined;
    term.onExit((e) => (exitCode = e.exitCode));

    try {
      await waitFor(() => stripAnsi(screen).includes('READY>'), 20000);

      term.write('echo "pty-$((6*7))"; printf "second line\\n"\r');
      await waitFor(() => daemon.ringBuffer.size === 1, 15000);
      await waitFor(() => stripAnsi(screen).includes('[COPY CMD]'), 5000);
      // The wrapper sends the rendered output once the button line is drawn
      await waitFor(() => daemon.ringBuffer.getAll()[0].outputFromClient === true, 5000);

      const block = daemon.ringBuffer.getAll()[0];
      expect(block.command).toBe('echo "pty-$((6*7))"; printf "second line\\n"');
      expect(block.exitCode).toBe(0);
      // Exactly what was displayed: no prompt, no buttons, no escape sequences
      expect(block.output).toBe('pty-42\nsecond line');
      // All four buttons: this session's output is captured
      for (const label of ['[COPY CMD]', '[COPY OUTPUT]', '[COPY BOTH]', '[+]']) {
        expect(stripAnsi(screen)).toContain(label);
      }

      // The session's capture file exists while the shell runs...
      const sessionFiles = fs.readdirSync(path.join(dir, 'sessions'));
      expect(sessionFiles).toHaveLength(1);

      term.write('exit 5\r');
      await waitFor(() => exitCode !== undefined, 15000);
      // ...and is removed when it ends; the wrapper passes the exit code through
      expect(exitCode).toBe(5);
      expect(fs.readdirSync(path.join(dir, 'sessions'))).toEqual([]);
    } finally {
      if (exitCode === undefined) term.kill();
    }
  }, 60000);

  it('lets AI agents read a command while it runs, as the terminal shows it (clipcmd mcp)', async () => {
    const shellPath = (BASH as string).replace(/\\/g, '/');
    const term = pty!.spawn(process.execPath.replace(/\\/g, '/'), [BIN, 'shell'], {
      name: 'xterm-256color',
      cols: 120,
      rows: 30,
      cwd: home,
      env: {
        ...process.env,
        SHELL: shellPath,
        HOME: home,
        USERPROFILE: home,
        CLIPCMD_CONFIG_DIR: dir,
        HISTFILE: path.join(home, '.bash_history'),
        PS1: 'READY> ',
        PROMPT_COMMAND: '',
      } as Record<string, string>,
    });
    let screen = '';
    term.onData((data) => (screen += data));
    let exitCode: number | undefined;
    term.onExit((e) => (exitCode = e.exitCode));

    // An agent's view: clipcmd mcp on this daemon's /history
    const history = async (query: string): Promise<History> => {
      const res = await request(daemon.port, `/history?${query}`);
      return res.status === 404 ? { commands: [], running: [] } : (JSON.parse(res.body) as History);
    };
    const mcp = createMcpServer({ history, version: 'e2e', hideSecrets: () => true });
    const tool = async (name: string, args: object = {}) =>
      ((await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })) as {
        result: { content: Array<{ text: string }> };
      }).result.content[0].text;

    try {
      await waitFor(() => stripAnsi(screen).includes('READY>'), 20000);
      // Prints, redraws a progress line with \r, then waits for Enter: it keeps running
      term.write(`for i in 1 2 3; do echo "tick $i"; sleep 0.2; done; printf 'build 10%%\\r'; sleep 0.3; printf 'build 100%%\\n'; read -r _; echo "server ready"; read -r _; (exit 3)\r`);
      // Wait as an agent would: the raw bytes may never hold "build 100%" in one piece (Windows
      // pseudo-console repaints only the characters that changed)
      let id: string | undefined;
      let shown = '';
      await waitFor(async () => {
        id ??= /- (\S+) \| running \| since/.exec(await tool('list_recent_commands'))?.[1];
        return id !== undefined && (shown = await tool('get_command_output', { id })).includes('\nbuild 100%');
      }, 20000);
      expect(shown).toContain('and it is still running:');
      expect(shown).toContain('tick 1\ntick 2\ntick 3\nbuild 100%');
      expect(shown).not.toMatch(/^build 10%$/m); // the screen, not every frame (the command line has "build 10%%")
      expect(shown).toContain('The output has 4 lines. start_line 5 reads only what it prints next.');
      expect(await tool('get_command_output', { id, start_line: 5 })).toContain('nothing from line 5 on yet');
      expect(await tool('search_output', { pattern: 'tick 2', context: 0 })).toContain('  2: tick 2');

      // An agent waits for what it prints next. Enter goes in after the wait has taken its first look
      const waiting = tool('wait_for_output', { id, pattern: 'server ready' });
      setTimeout(() => term.write('\r'), 1500);
      const ready = await waiting;
      expect(ready).toContain('Matched /server ready/i after');
      expect(ready).toContain(': server ready');

      // ...and then for it to end
      const ending = tool('wait_for_output', { id, pattern: 'never printed' });
      setTimeout(() => term.write('\r'), 1500); // Enter ends it, with exit code 3
      expect(await ending).toContain('The command ended (exit 3) without a new line matching');
      await waitFor(() => daemon.ringBuffer.getAll()[0]?.outputFromClient === true, 15000);
      const failure = await tool('get_last_failure');
      expect(failure).toContain('and it failed with exit code 3:');
      expect(failure).toContain('tick 3\nbuild 100%');
      // Questions and answers between the daemon and the wrapper leave no files
      expect(fs.readdirSync(path.join(dir, 'sessions')).filter((name) => !name.endsWith('.log'))).toEqual([]);

      term.write('exit\r');
      await waitFor(() => exitCode !== undefined, 15000);
    } finally {
      if (exitCode === undefined) term.kill();
    }
  }, 90000);
});
