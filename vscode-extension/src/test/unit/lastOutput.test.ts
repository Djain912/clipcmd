import * as assert from 'node:assert/strict';
import { clipboardText, copyLast, TerminalHistory } from '../../lastOutput';

suite('Copy Last Output', () => {
  function fakes() {
    const copied: string[] = [];
    const messages: string[] = [];
    return {
      copied,
      messages,
      deps: {
        writeText: async (text: string) => {
          copied.push(text);
        },
        status: (message: string) => messages.push(message),
      },
    };
  }

  test('keeps the newest output per terminal, skipping commands that printed nothing', () => {
    const history = new TerminalHistory();
    const one = {};
    const two = {};
    history.record(one, 'npm test', 'FAIL a.test.ts');
    history.record(two, 'ls', 'a b');
    history.record(one, 'cd src', '');
    history.record(one, 'clear', '  \n');
    assert.deepEqual(history.latest(one), { command: 'npm test', output: 'FAIL a.test.ts' });
    assert.deepEqual(history.latest(two), { command: 'ls', output: 'a b' });
    assert.equal(history.latest({}), undefined);
  });

  test('formats like the daemon: the output, or "$ command" and the output', () => {
    const finished = { command: 'git status', output: 'On branch main' };
    assert.equal(clipboardText(finished, 'output'), 'On branch main');
    assert.equal(clipboardText(finished, 'both'), '$ git status\nOn branch main');
  });

  test('copies from the active terminal and says what it copied', async () => {
    const history = new TerminalHistory();
    const terminal = {};
    history.record(terminal, 'npm   run build --workspace packages/some-long-package-name', 'error TS2304');
    const f = fakes();
    assert.equal(await copyLast(history, terminal, 'output', f.deps), true);
    assert.equal(await copyLast(history, terminal, 'both', f.deps), true);
    assert.deepEqual(f.copied, [
      'error TS2304',
      '$ npm   run build --workspace packages/some-long-package-name\nerror TS2304',
    ]);
    assert.deepEqual(f.messages, [
      '$(check) clipcmd: copied output of npm run build --workspace packages/some…',
      '$(check) clipcmd: copied command + output of npm run build --workspace packages/some…',
    ]);
  });

  test('copies nothing without a terminal or output, and says so', async () => {
    const f = fakes();
    assert.equal(await copyLast(new TerminalHistory(), undefined, 'output', f.deps), false);
    assert.equal(await copyLast(new TerminalHistory(), {}, 'both', f.deps), false);
    assert.deepEqual(f.copied, []);
    assert.deepEqual(f.messages, [
      '$(info) clipcmd: no terminal is open',
      '$(info) clipcmd: no command in this terminal has printed anything yet',
    ]);
  });
});
