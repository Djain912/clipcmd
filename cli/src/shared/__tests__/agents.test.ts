import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentOf, formatForAgent, plainText, shortenOutput } from '../agents';
import { deliver, inboxFile, INBOX_MAX_AGE_MS, take } from '../agentInbox';
import { SECRET_MASK } from '../redact';

describe('agentOf', () => {
  it.each([
    ['claude', 'claude'],
    ['claude --resume', 'claude'],
    ['codex exec "fix it"', 'codex'],
    ['FOO=1 BAR=2 gemini', 'gemini'],
    ["& 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd' --continue", 'claude'],
    ['/usr/local/bin/aider --model sonnet', 'aider'],
    ['Copilot.exe', 'copilot'],
    ['npx @openai/codex@latest', 'codex'],
    ['npx -y @anthropic-ai/claude-code', 'claude'],
    ['pnpm dlx @google/gemini-cli', 'gemini'],
    ['npm exec @github/copilot', 'copilot'],
    ['uvx --from aider-chat aider', 'aider'],
    ['pipx run aider-chat', 'aider'],
    ['bunx opencode-ai', 'opencode'],
    ['cursor-agent', 'cursor-agent'],
  ])('%s starts %s', (command, agent) => {
    expect(agentOf(command)).toBe(agent);
  });

  it.each([
    'npm install -g @openai/codex',
    'npm run claude',
    'pnpm test',
    'git commit -m "claude"',
    'echo codex',
    'cat claude.md',
    'claudette',
    'npx',
    '',
  ])('%s does not start an agent', (command) => {
    expect(agentOf(command)).toBeUndefined();
  });

  it('knows agents added in the config', () => {
    expect(agentOf('my-agent --fast')).toBeUndefined();
    expect(agentOf('my-agent --fast', ['My-Agent'])).toBe('my-agent');
  });
});

describe('formatForAgent', () => {
  it('says where the command ran, how it ended, and shows it with its output', () => {
    const { text, hidden } = formatForAgent({
      command: 'npm run build',
      pwd: 'C:\\proj',
      exitCode: 2,
      output: 'error TS2304: Cannot find name x.\n\n',
    });
    expect(text).toBe(
      'I ran this in C:\\proj and it failed with exit code 2:\n\n```\n$ npm run build\nerror TS2304: Cannot find name x.\n```\n'
    );
    expect(hidden).toBe(0);
  });

  it('handles success, an unknown exit code, and no output', () => {
    expect(formatForAgent({ command: 'ls', pwd: '/', exitCode: 0, output: 'a' }).text).toContain('it succeeded:');
    expect(formatForAgent({ command: 'ls', pwd: '/', exitCode: null, output: 'a' }).text).toContain('it finished:');
    expect(formatForAgent({ command: 'ls', pwd: '/', exitCode: 0, output: '' }).text).toBe(
      'I ran this in / and it succeeded (no output was captured):\n\n```\n$ ls\n```\n'
    );
  });

  it('uses a longer fence when the output has one', () => {
    const { text } = formatForAgent({ command: 'cat README.md', pwd: '/', exitCode: 0, output: '```js\nx\n```' });
    expect(text).toContain('\n````\n$ cat README.md\n```js\nx\n```\n````\n');
  });

  it('hides secrets in the command and output unless told not to', () => {
    const record = { command: 'export TOKEN=abcdef123', pwd: '/', exitCode: 0, output: 'key ghp_' + 'a'.repeat(36) };
    const hiddenText = formatForAgent(record);
    expect(hiddenText.hidden).toBe(2);
    expect(hiddenText.text).toContain(`export TOKEN=${SECRET_MASK}`);
    expect(hiddenText.text).toContain(`key ${SECRET_MASK}`);
    expect(formatForAgent(record, { hideSecrets: false }).text).toContain('abcdef123');
  });
});

describe('plainText', () => {
  it('collapses runs of the same line and of blank lines', () => {
    expect(plainText('a\nw\nw\nw\nw\n\n\n\nb\nx\nx')).toBe('a\nw\n… the line above repeats 3 more times …\n\nb\nx\nx');
  });
});

describe('shortenOutput', () => {
  it('keeps short output as it is', () => {
    expect(shortenOutput('abc', 10)).toBe('abc');
  });

  it('keeps the start and the end of long output', () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
    const short = shortenOutput(lines.join('\n'), 400);
    expect(short.startsWith('line 0\nline 1\n')).toBe(true);
    expect(short.endsWith('line 998\nline 999')).toBe(true);
    expect(short).toMatch(/\n… \d+ lines omitted …\n/);
    expect(short.length).toBeLessThan(500);
  });
});

describe('agent inbox', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipcmd-inbox-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('hands a message to the session once', () => {
    expect(take(dir, 's1')).toBeUndefined();
    deliver(dir, 's1', { mode: 'paste', text: 'hello', at: 1000 });
    expect(take(dir, 's2', 1000)).toBeUndefined();
    expect(take(dir, 's1', 1000)).toEqual({ mode: 'paste', text: 'hello', at: 1000 });
    expect(take(dir, 's1', 1000)).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('drops a stale or malformed message', () => {
    deliver(dir, 's1', { mode: 'chat', text: 'old', at: 1000 });
    expect(take(dir, 's1', 1000 + INBOX_MAX_AGE_MS + 1)).toBeUndefined();
    fs.writeFileSync(inboxFile(dir, 's1'), '{"mode":"run","text":"rm -rf /","at":1000}');
    expect(take(dir, 's1', 1000)).toBeUndefined();
    fs.writeFileSync(inboxFile(dir, 's1'), 'not json');
    expect(take(dir, 's1', 1000)).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('keeps only the newest of two clicks', () => {
    deliver(dir, 's1', { mode: 'paste', text: 'first', at: 1000 });
    deliver(dir, 's1', { mode: 'paste', text: 'second', at: 1001 });
    expect(take(dir, 's1', 1001)?.text).toBe('second');
  });
});
