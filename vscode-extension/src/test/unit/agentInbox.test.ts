import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentMessage, INBOX_MAX_AGE_MS, InboxWatcher, chatTarget, getSessionsDir, take } from '../../agentInbox';

/** What the daemon writes (cli/src/shared/agentInbox.ts deliver()). */
function deliver(dir: string, sid: string, message: AgentMessage): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.send`), JSON.stringify(message));
}

suite('agent inbox', () => {
  let dir: string;
  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipcmd-inbox-'));
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('lives in the sessions folder of the clipcmd config dir', () => {
    assert.equal(getSessionsDir({ CLIPCMD_CONFIG_DIR: dir }), path.join(dir, 'sessions'));
  });

  test('take() returns a fresh message once and deletes it', () => {
    deliver(dir, '4242', { mode: 'paste', text: 'hello', at: 1000 });
    assert.deepEqual(take(dir, '4242', 2000), { mode: 'paste', text: 'hello', at: 1000 });
    assert.equal(take(dir, '4242', 2000), undefined);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test('take() drops stale, malformed and unsafe ones', () => {
    deliver(dir, '1', { mode: 'chat', text: 'old', at: 0 });
    assert.equal(take(dir, '1', INBOX_MAX_AGE_MS + 1), undefined);
    fs.writeFileSync(path.join(dir, '2.send'), '{"mode":"shell","text":"rm","at":1}');
    assert.equal(take(dir, '2', 1), undefined);
    fs.writeFileSync(path.join(dir, '3.send'), 'not json');
    assert.equal(take(dir, '3', 1), undefined);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(take(dir, '../x', 1), undefined);
    assert.equal(take(path.join(dir, 'missing'), '1', 1), undefined);
  });

  test("the watcher delivers to this window's terminals and leaves the rest", async () => {
    const now = Date.now();
    deliver(dir, '11', { mode: 'paste', text: 'for the agent', at: now });
    deliver(dir, '22', { mode: 'chat', text: 'for the chat', at: now });
    deliver(dir, '99', { mode: 'paste', text: 'another window', at: now });
    const pasted: Array<[string, string]> = [];
    const chats: string[] = [];
    const terminals = [{ name: 'a', pid: 11 }, { name: 'b', pid: 22 }, { name: 'starting', pid: undefined }];
    let pidLookups = 0;
    const watcher = new InboxWatcher<{ name: string; pid: number | undefined }>({
      terminals: () => terminals,
      processId: async (t) => {
        pidLookups++;
        return t.pid;
      },
      take: (sid) => take(dir, sid),
      paste: async (t, text) => {
        pasted.push([t.name, text]);
      },
      chat: async (text) => {
        chats.push(text);
      },
    });
    assert.equal((await watcher.check()).length, 2);
    assert.deepEqual(pasted, [['a', 'for the agent']]);
    assert.deepEqual(chats, ['for the chat']);
    assert.deepEqual(fs.readdirSync(dir), ['99.send']);
    assert.equal((await watcher.check()).length, 0);
    assert.equal(pidLookups, 4); // pids are remembered; the starting terminal is asked again
  });

  test('a failed delivery does not stop the others', async () => {
    deliver(dir, '1', { mode: 'paste', text: 'x', at: Date.now() });
    deliver(dir, '2', { mode: 'paste', text: 'y', at: Date.now() });
    const watcher = new InboxWatcher<{ pid: number }>({
      terminals: () => [{ pid: 1 }, { pid: 2 }],
      processId: async (t) => t.pid,
      take: (sid) => take(dir, sid),
      paste: async (t) => {
        if (t.pid === 1) throw new Error('terminal closed');
      },
      chat: async () => {},
    });
    assert.deepEqual((await watcher.check()).map((m) => m.text), ['y']);
  });

  test('chatTarget: VS Code chat, Cursor and Windsurf chats, or the clipboard', () => {
    assert.deepEqual(chatTarget('Visual Studio Code', ['workbench.action.chat.open']), { kind: 'vscode-chat' });
    assert.deepEqual(chatTarget('Visual Studio Code', []), { kind: 'clipboard' });
    assert.deepEqual(chatTarget('Cursor', ['workbench.action.chat.open', 'aichat.newchataction']), {
      kind: 'open-and-paste',
      command: 'aichat.newchataction',
    });
    assert.deepEqual(chatTarget('Cursor', ['workbench.action.chat.open']), { kind: 'clipboard' });
    assert.deepEqual(chatTarget('Windsurf', ['windsurf.openChat']), { kind: 'open-and-paste', command: 'windsurf.openChat' });
  });
});
