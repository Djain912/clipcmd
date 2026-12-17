/**
 * The [→ AI] button in VS Code: the daemon leaves the text for a terminal in
 * `sessions/{pid}.send` (the pid the hooks report as `sid`), and this window
 * takes it for its own terminals: into the terminal agent running there
 * (Claude Code, Codex, ...) as a paste, or into the editor's chat. A copy of
 * the CLI's cli/src/shared/agentInbox.ts take(); kept free of the vscode
 * module so it can be unit tested.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfigDir } from './daemonClient';

export interface AgentMessage {
  /** paste: into the agent running in this terminal; chat: into the editor's chat panel. */
  mode: 'paste' | 'chat';
  text: string;
  at: number;
}

/** A message older than this is stale: the click was too long ago to act on now. */
export const INBOX_MAX_AGE_MS = 15000;

export function getSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getConfigDir(env), 'sessions');
}

/** Takes the session's message, if there is a fresh one. Never throws. */
export function take(sessionsDir: string, sessionId: string, now: number = Date.now()): AgentMessage | undefined {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(sessionId)) return undefined;
  const file = path.join(sessionsDir, `${sessionId}.send`);
  if (!fs.existsSync(file)) return undefined;
  const claimed = `${file}.${process.pid}.taken`;
  try {
    fs.renameSync(file, claimed);
  } catch {
    return undefined; // another window took it
  }
  try {
    const message = JSON.parse(fs.readFileSync(claimed, 'utf8')) as Partial<AgentMessage>;
    if (
      (message.mode !== 'paste' && message.mode !== 'chat') ||
      typeof message.text !== 'string' ||
      typeof message.at !== 'number' ||
      now - message.at > INBOX_MAX_AGE_MS
    ) {
      return undefined;
    }
    return { mode: message.mode, text: message.text, at: message.at };
  } catch {
    return undefined;
  } finally {
    fs.rmSync(claimed, { force: true });
  }
}

/** Where a chat message goes in this editor. */
export type ChatTarget =
  /** VS Code's chat (Copilot), opened with the text typed in but not sent. */
  | { kind: 'vscode-chat' }
  /** Another editor's chat that extensions cannot type into: open it, the text is on the clipboard. */
  | { kind: 'open-and-paste'; command: string }
  /** No chat found: the text is on the clipboard. */
  | { kind: 'clipboard' };

/**
 * VS Code's chat takes a prefilled query; Cursor and Windsurf have their own
 * chats that extensions cannot fill, so those are opened for a paste.
 */
export function chatTarget(appName: string, commands: readonly string[]): ChatTarget {
  const has = (command: string) => commands.includes(command);
  const name = appName.toLowerCase();
  if (name.includes('cursor')) {
    for (const command of ['aichat.newchataction', 'composer.startComposerPrompt']) {
      if (has(command)) return { kind: 'open-and-paste', command };
    }
    return { kind: 'clipboard' };
  }
  if (name.includes('windsurf')) {
    for (const command of ['windsurf.prioritized.chat.open', 'windsurf.openChat']) {
      if (has(command)) return { kind: 'open-and-paste', command };
    }
    return { kind: 'clipboard' };
  }
  return has('workbench.action.chat.open') ? { kind: 'vscode-chat' } : { kind: 'clipboard' };
}

export interface InboxWatcherDeps<T> {
  /** This window's terminals. */
  terminals(): readonly T[];
  /** The terminal's shell pid: the session id clipcmd's hooks report in VS Code. */
  processId(terminal: T): Thenable<number | undefined>;
  /** Takes the session's message (agentInbox.take). */
  take(sessionId: string): AgentMessage | undefined;
  /** Puts the text into the agent running in the terminal. */
  paste(terminal: T, text: string): Promise<void>;
  /** Puts the text into the editor's chat. */
  chat(text: string): Promise<void>;
}

/**
 * Checks this window's terminals for text from the [→ AI] button; a message
 * for a terminal of another window is left for that window.
 */
export class InboxWatcher<T extends object> {
  private readonly pids = new WeakMap<T, string>();
  private busy = false;

  constructor(private readonly deps: InboxWatcherDeps<T>) {}

  /** One check; overlapping calls are skipped. Returns what was delivered (for tests). */
  async check(): Promise<AgentMessage[]> {
    if (this.busy) return [];
    this.busy = true;
    const delivered: AgentMessage[] = [];
    try {
      for (const terminal of this.deps.terminals()) {
        let sid = this.pids.get(terminal);
        if (sid === undefined) {
          const pid = await this.deps.processId(terminal);
          if (pid === undefined) continue;
          sid = String(pid);
          this.pids.set(terminal, sid);
        }
        const message = this.deps.take(sid);
        if (!message) continue;
        try {
          if (message.mode === 'paste') await this.deps.paste(terminal, message.text);
          else await this.deps.chat(message.text);
          delivered.push(message);
        } catch {
          // The text is on the clipboard too (the daemon put it there)
        }
      }
    } finally {
      this.busy = false;
    }
    return delivered;
  }
}
