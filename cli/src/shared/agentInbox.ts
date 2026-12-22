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

/**
 * The output of a command still running, as its terminal shows it: the daemon
 * asks the session's `clipcmd shell` (which mirrors the screen in a terminal
 * emulator) with `sessions/{sid}.peek` and it answers in `sessions/{sid}.running`.
 * Raw PTY bytes cannot be read back without that screen: Windows' pseudo-console
 * repaints progress bars and the like with cursor jumps.
 */
export function runningOutputFiles(sessionsDir: string, sessionId: string): { request: string; answer: string } {
  return { request: path.join(sessionsDir, `${sessionId}.peek`), answer: path.join(sessionsDir, `${sessionId}.running`) };
}

/**
 * Asks the session's wrapper. '' when it runs another command or none (it just finished, or a
 * full-screen app has the screen); undefined when it does not answer in time.
 */
export async function askRunningOutput(sessionsDir: string, sessionId: string, seq: number, timeoutMs = 1000): Promise<string | undefined> {
  const { request, answer } = runningOutputFiles(sessionsDir, sessionId);
  try {
    fs.rmSync(answer, { force: true });
    fs.writeFileSync(request, '', { mode: 0o600 });
  } catch {
    return undefined;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    let reply: { seq?: unknown; text?: unknown };
    try {
      reply = JSON.parse(fs.readFileSync(answer, 'utf8')) as { seq?: unknown; text?: unknown };
    } catch {
      continue; // not answered yet
    }
    fs.rmSync(answer, { force: true });
    return reply.seq === seq && typeof reply.text === 'string' ? reply.text : '';
  }
  fs.rmSync(request, { force: true }); // a wrapper from before clipcmd 0.1.3 never answers
  return undefined;
}

/** The wrapper's side, on each poll: answers a request if there is one. Never throws. */
export function answerRunningOutput(sessionsDir: string, sessionId: string, running: () => { seq: number; text: string } | undefined): void {
  const { request, answer } = runningOutputFiles(sessionsDir, sessionId);
  try {
    fs.rmSync(request); // throws when there is no request (the usual case)
  } catch {
    return;
  }
  try {
    const now = running();
    const temp = `${answer}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ seq: now?.seq ?? null, text: now?.text ?? '' }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, answer);
  } catch {
    // best-effort: the daemon falls back to the raw capture
  }
}
