import * as vscode from 'vscode';
import { runCli } from './cli';
import { DaemonState, DaemonStatus, daemonGet, getDaemonStatus } from './daemonClient';
import { InboxWatcher, chatTarget, getSessionsDir, take } from './agentInbox';
import { LastKind, TerminalHistory, copyLast } from './lastOutput';
import { announceToDaemon, captureTerminalOutput } from './outputCapture';

/** Tells the daemon a VS Code window can deliver output (it forgets after 5 minutes). */
const ANNOUNCE_INTERVAL_MS = 60 * 1000;

/** The website's install steps (both parts: the npm package and this extension). */
export const INSTALL_GUIDE_URL = 'https://djain912.github.io/clipcmd/#install';

const START_ACTION = 'Start Daemon';
const INSTALL_ACTION = 'How to Install';
const INSTALL_NOW = 'Install';
const SET_UP_NOW = 'Set Up';
const DONT_SHOW = "Don't Show Again";

/** Bound to Shift+Alt+C in the terminal (package.json). */
export const COPY_LAST_OUTPUT = 'clipcmd.copyLastOutput';
export const COPY_LAST_BOTH = 'clipcmd.copyLastCommandAndOutput';
export const SEND_LAST_TO_AI = 'clipcmd.sendLastToAI';

/** How often this window looks for [→ AI] text for its terminals (a file check per terminal). */
const INBOX_POLL_MS = 300;

/** globalState key: the user asked not to be told about a missing or unset-up CLI. */
const CLI_NOTICE_DISMISSED = 'clipcmd.cliNoticeDismissed';
/** globalState key: the clipcmd version that `clipcmd doctor` found set up. */
const CLI_SET_UP_VERSION = 'clipcmd.cliSetUpVersion';

/** Typed into a new terminal by the Install button: the npm package, then its shell setup. */
export const INSTALL_LINES = ['npm install -g clipcmd', 'clipcmd init'];
export const SET_UP_LINES = ['clipcmd init'];

/** What checkCli found: the CLI is ready, missing, installed but not set up, or the user muted the notice. */
export type CliCheck = 'ok' | 'missing' | 'not-set-up' | 'dismissed';

export interface CheckCliOptions {
  /** Runs commands in a new terminal (tests replace it so nothing is installed for real). */
  runInTerminal?: (lines: string[]) => void;
}

/** Returned by activate(), so tests and other extensions can run the check. */
export interface ClipcmdApi {
  checkCli(options?: CheckCliOptions): Promise<CliCheck>;
}

/** States that `clipcmd start` fixes (not a hung daemon, which it would not replace). */
const STARTABLE: ReadonlySet<DaemonState> = new Set(['not-running', 'stale', 'unreachable', 'invalid-port-file']);

export function activate(context: vscode.ExtensionContext) {
  // Hooks cannot see command output; VS Code's shell integration can.
  const history = new TerminalHistory();
  const copy = (kind: LastKind) => () =>
    copyLast(history, vscode.window.activeTerminal, kind, {
      writeText: (text) => vscode.env.clipboard.writeText(text),
      status: (message) => vscode.window.setStatusBarMessage(message, 4000),
    });
  context.subscriptions.push(
    vscode.commands.registerCommand('clipcmd.checkDaemon', checkDaemon),
    vscode.commands.registerCommand('clipcmd.startDaemon', startDaemon),
    vscode.commands.registerCommand(COPY_LAST_OUTPUT, copy('output')),
    vscode.commands.registerCommand(COPY_LAST_BOTH, copy('both')),
    vscode.commands.registerCommand(SEND_LAST_TO_AI, sendLastToAI)
  );
  context.subscriptions.push(captureTerminalOutput({ window: vscode.window, history }));
  announceToDaemon();
  const timer = setInterval(announceToDaemon, ANNOUNCE_INTERVAL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });

  // The [→ AI] button: text for the agent in one of this window's terminals, or for the chat
  const inbox = new InboxWatcher<vscode.Terminal>({
    terminals: () => vscode.window.terminals,
    processId: (terminal) => terminal.processId,
    take: (sid) => take(getSessionsDir(), sid),
    paste: pasteIntoTerminal,
    chat: openInChat,
  });
  const inboxTimer = setInterval(() => void inbox.check(), INBOX_POLL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(inboxTimer) });

  void allowClipcmdLinks();
  void handleCopyKeyInTerminal();

  // This extension is one half of clipcmd: say so when the other half is missing
  void checkCli(context.globalState);
  const api: ClipcmdApi = { checkCli: (options) => checkCli(context.globalState, options) };
  return api;
}

/**
 * The extension only captures output; the copy buttons come from the clipcmd
 * npm package and the shell hook that `clipcmd init` installs. When either is
 * missing, a notification says so and offers to fix it in a terminal. It
 * returns at once; the notification stays until answered.
 */
export async function checkCli(state: vscode.Memento, options: CheckCliOptions = {}): Promise<CliCheck> {
  if (state.get<boolean>(CLI_NOTICE_DISMISSED)) return 'dismissed';
  const run = options.runInTerminal ?? runInNewTerminal;
  const version = await runCli(['--version'], cliPath());
  if (version.notFound) {
    void vscode.window
      .showWarningMessage(
        'clipcmd needs its npm package: this extension captures output, but the copy buttons come from the clipcmd command (Node.js 20 or newer). Install it now?',
        INSTALL_NOW,
        INSTALL_ACTION,
        DONT_SHOW
      )
      .then((choice) => answer(choice, INSTALL_LINES));
    return 'missing';
  }
  // Installed: is it set up for a shell? (`clipcmd doctor` fails without a hook.) Doctor
  // starts PowerShell and a test process, so it runs once per clipcmd version, not per window.
  const installed = version.stdout.trim();
  if (installed !== '' && state.get<string>(CLI_SET_UP_VERSION) === installed) return 'ok';
  const doctor = await runCli(['doctor'], cliPath());
  if (/No shell hook installed/.test(doctor.stdout + doctor.stderr)) {
    void vscode.window
      .showWarningMessage(
        'clipcmd is installed but not set up for your shell yet, so no copy buttons appear. Run `clipcmd init` now?',
        SET_UP_NOW,
        DONT_SHOW
      )
      .then((choice) => answer(choice, SET_UP_LINES));
    return 'not-set-up';
  }
  await state.update(CLI_SET_UP_VERSION, installed);
  return 'ok';

  function answer(choice: string | undefined, lines: string[]): void {
    if (choice === INSTALL_NOW || choice === SET_UP_NOW) run(lines);
    else if (choice === INSTALL_ACTION) void vscode.env.openExternal(vscode.Uri.parse(INSTALL_GUIDE_URL));
    else if (choice === DONT_SHOW) void state.update(CLI_NOTICE_DISMISSED, true);
  }
}

/** Opens a terminal and types the commands; each runs after the one before. */
function runInNewTerminal(lines: string[]): void {
  const terminal = vscode.window.createTerminal({ name: 'clipcmd setup' });
  terminal.show();
  for (const line of lines) terminal.sendText(line);
}

/**
 * The copy buttons are clipcmd:// links. VS Code asks before opening a
 * terminal link with a scheme it does not know; allow ours once.
 */
export async function allowClipcmdLinks(): Promise<void> {
  const config = vscode.workspace.getConfiguration('terminal.integrated');
  const schemes = config.get<string[]>('allowedLinkSchemes') ?? [];
  if (schemes.includes('clipcmd')) return;
  try {
    await config.update('allowedLinkSchemes', [...schemes, 'clipcmd'], vscode.ConfigurationTarget.Global);
  } catch {
    // Settings not writable (e.g. policy); VS Code will ask on the first click instead.
  }
}

/**
 * The terminal sends key presses to the shell, except for commands listed in
 * terminal.integrated.commandsToSkipShell; add Copy Last Output once, so its
 * Shift+Alt+C works while the terminal has focus. Not if the user removed it
 * there (a "-clipcmd.copyLastOutput" entry).
 */
export async function handleCopyKeyInTerminal(): Promise<void> {
  const config = vscode.workspace.getConfiguration('terminal.integrated');
  const user = config.inspect<string[]>('commandsToSkipShell')?.globalValue ?? [];
  if (user.includes(COPY_LAST_OUTPUT) || user.includes(`-${COPY_LAST_OUTPUT}`)) return;
  try {
    await config.update('commandsToSkipShell', [...user, COPY_LAST_OUTPUT], vscode.ConfigurationTarget.Global);
  } catch {
    // Settings not writable (e.g. policy); the command still works from the Command Palette.
  }
}

/**
 * Types the text into the agent running in the terminal (Claude Code, Codex,
 * ...) as a paste: the terminal wraps it in bracketed paste when the agent
 * asked for that, so each line does not send. Nothing is submitted.
 */
async function pasteIntoTerminal(terminal: vscode.Terminal, text: string): Promise<void> {
  await vscode.env.clipboard.writeText(text);
  terminal.show(false);
  // The paste goes to the active terminal
  for (let i = 0; i < 20 && vscode.window.activeTerminal !== terminal; i++) await new Promise((r) => setTimeout(r, 50));
  await vscode.commands.executeCommand('workbench.action.terminal.paste');
  vscode.window.setStatusBarMessage(`$(check) clipcmd: pasted into ${terminal.name}; press Enter to send it`, 6000);
}

/**
 * Puts the text into the editor's chat: VS Code's chat (Copilot) takes it
 * typed in but not sent; Cursor's and Windsurf's chats are opened for a paste.
 */
async function openInChat(text: string): Promise<void> {
  await vscode.env.clipboard.writeText(text);
  const target = chatTarget(vscode.env.appName, await vscode.commands.getCommands(true));
  if (target.kind === 'vscode-chat') {
    try {
      await vscode.commands.executeCommand('workbench.action.chat.open', { query: text, isPartialQuery: true });
      vscode.window.setStatusBarMessage('$(check) clipcmd: added to the chat; press Enter to send it', 6000);
      return;
    } catch {
      // fall through to the clipboard
    }
  } else if (target.kind === 'open-and-paste') {
    try {
      await vscode.commands.executeCommand(target.command);
    } catch {
      // the clipboard still has it
    }
  }
  void vscode.window.showInformationMessage('clipcmd: the command and its output are on the clipboard; paste them into your AI chat.');
}

/** "Send Last Command to AI": the [→ AI] button of the active terminal's newest command. */
export async function sendLastToAI(): Promise<string> {
  const pid = await vscode.window.activeTerminal?.processId;
  if (pid === undefined) {
    vscode.window.setStatusBarMessage('$(info) clipcmd: no terminal is open', 4000);
    return 'no terminal';
  }
  const result = await daemonGet(`/send?sid=${pid}`, 5000);
  if (!result) {
    void checkDaemon();
    return 'daemon not running';
  }
  if (result.status >= 400) {
    vscode.window.setStatusBarMessage(`$(info) clipcmd: ${result.body}`, 5000);
  } else if (!/^Sent to /.test(result.body)) {
    // Copied only: say where it is
    vscode.window.setStatusBarMessage(`$(check) clipcmd: ${result.body}`, 5000);
  }
  return result.body;
}

function cliPath(): string {
  return vscode.workspace.getConfiguration('clipcmd').get<string>('cliPath') ?? '';
}

/**
 * Reports the daemon status in a notification and returns it, so the command
 * is also usable from other extensions and tests via executeCommand. When
 * starting the daemon would help, the warning offers to.
 */
export async function checkDaemon(): Promise<DaemonStatus> {
  const status = await getDaemonStatus();
  // Not awaited: the notification resolves only when dismissed.
  if (status.available) {
    void vscode.window.showInformationMessage(status.message);
  } else if (STARTABLE.has(status.state)) {
    void vscode.window.showWarningMessage(status.message, START_ACTION).then((choice) => {
      if (choice === START_ACTION) void startDaemon();
    });
  } else {
    void vscode.window.showWarningMessage(status.message);
  }
  return status;
}

export interface StartResult {
  ok: boolean;
  message: string;
}

/**
 * Runs `clipcmd start` and reports the outcome. If the CLI is missing, says
 * how to install it.
 */
export async function startDaemon(): Promise<StartResult> {
  const result = await runCli(['start'], cliPath());
  if (result.notFound) {
    const message =
      'The clipcmd CLI was not found. Install it with `npm install -g clipcmd`, then run `clipcmd init` in your terminal ' +
      '(or set "clipcmd.cliPath" to its location).';
    void vscode.window.showWarningMessage(message, INSTALL_ACTION).then((choice) => {
      if (choice === INSTALL_ACTION) void vscode.env.openExternal(vscode.Uri.parse(INSTALL_GUIDE_URL));
    });
    return { ok: false, message };
  }
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim() || `exit code ${result.code}`;
    const message = `clipcmd could not start the daemon: ${detail}`;
    void vscode.window.showWarningMessage(message);
    return { ok: false, message };
  }
  const message = result.stdout.trim() || 'clipcmd daemon started.';
  void vscode.window.showInformationMessage(message);
  return { ok: true, message };
}

export function deactivate() {}
