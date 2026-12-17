import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * How the daemon hands text to whoever owns a terminal session: the
 * `clipcmd shell` wrapper, or the VS Code extension for its terminals. The
 * daemon writes `sessions/{sid}.send`; the owner polls for it, claims it by
 * renaming, and pastes it into the terminal (`paste`) or opens the editor's
 * chat with it (`chat`). The VS Code extension has a copy of take().
 */
export interface AgentMessage {
  /** paste: into the agent running in this terminal; chat: into the editor's chat panel. */
  mode: 'paste' | 'chat';
  text: string;
  /** Milliseconds since the epoch; a message nobody took in time is dropped. */
  at: number;
}

/** A message older than this is stale: the click was too long ago to act on now. */
export const INBOX_MAX_AGE_MS = 15000;

export function inboxFile(sessionsDir: string, sessionId: string): string {
  return path.join(sessionsDir, `${sessionId}.send`);
}

/** Leaves a message for the session's owner (replacing an untaken one). */
export function deliver(sessionsDir: string, sessionId: string, message: AgentMessage): void {
  fs.mkdirSync(sessionsDir, { recursive: true });
  const file = inboxFile(sessionsDir, sessionId);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(message), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
}

/** Takes the session's message, if there is a fresh one. Never throws. */
export function take(sessionsDir: string, sessionId: string, now: number = Date.now()): AgentMessage | undefined {
  const file = inboxFile(sessionsDir, sessionId);
  const claimed = `${file}.${process.pid}.taken`;
  try {
    fs.renameSync(file, claimed);
  } catch {
    return undefined; // nothing there (the usual case), or another taker got it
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
