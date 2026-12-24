/**
 * `clipcmd doctor` command
 * Checks everything clipcmd depends on and says how to fix what is missing.
 * Exits 1 if something is broken (warnings alone exit 0).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConfigManager } from '../../config/config';
import { getConfigFile, getLogFile } from '../../config/paths';
import { getHookFilePath, getConfigPath, isInstalled } from '../../installer/installer';
import { blocksProfileScripts, getPowerShellInfo } from '../../installer/powershell';
import {
  cliEntry,
  desktopEntry,
  getHandlerScriptPath,
  getRegisteredCommand,
  isProtocolHandlerInstalled,
  linuxDesktopFile,
  urlScheme,
} from '../../installer/protocolHandler';
import { isPowerShell, SUPPORTED_SHELLS, SupportedShell } from '../../installer/shellDetector';
import { findWindowsTerminalSettings, parseJsonc } from '../../installer/windowsTerminal';
import { EXTENSION_INSTALL, getVscodeStatus } from '../../installer/vscode';
import { agentClientStatus, defaultAgentEnv, findOnPath, jetBrainsInstalled } from '../../installer/agentClients';
import { describePid, getDaemonState } from '../../shared/daemonClient';
import { getShortcutTemplatePath } from '../../shared/windowsShortcuts';
import { loadNodePty } from '../../shared/nodePty';
import { isStoppedByUser } from './start';

export type Level = 'ok' | 'warn' | 'fail' | 'info';

export interface Check {
  level: Level;
  title: string;
  fix?: string;
}

const LABEL: Record<Level, string> = { ok: ' OK ', warn: 'WARN', fail: 'FAIL', info: 'INFO' };

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** Shells worth checking on this platform (PowerShell hooks only exist where PowerShell does). */
function relevantShells(): SupportedShell[] {
  return SUPPORTED_SHELLS.filter((shell) => process.platform === 'win32' || shell !== 'powershell');
}

export async function runChecks(): Promise<Check[]> {
  const checks: Check[] = [];

  const [major] = process.versions.node.split('.').map(Number);
  checks.push(
    major >= 20
      ? { level: 'ok', title: `Node.js ${process.versions.node}` }
      : { level: 'fail', title: `Node.js ${process.versions.node} is too old`, fix: 'Install Node.js 20 or newer.' }
  );

  const warnings: string[] = [];
  const config = ConfigManager.load((w) => warnings.push(w));
  checks.push(
    warnings.length === 0
      ? { level: 'ok', title: `Config ${fs.existsSync(getConfigFile()) ? getConfigFile() : '(defaults)'}` }
      : { level: 'warn', title: `Config problems: ${warnings.join('; ')}`, fix: `Edit ${getConfigFile()}.` }
  );

  const state = await getDaemonState();
  if (state.state === 'running') {
    checks.push({ level: 'ok', title: `Daemon running on port ${state.port}${describePid(state.pid)}` });
  } else if (isStoppedByUser()) {
    checks.push({ level: 'warn', title: 'Daemon stopped with `clipcmd stop`', fix: 'Run `clipcmd start`.' });
  } else {
    checks.push({
      level: 'warn',
      title: `Daemon not running (${state.state})`,
      fix: `It starts with your next terminal, or run \`clipcmd start\`. Log: ${getLogFile()}`,
    });
  }

  const hooked = relevantShells().filter((shell) => {
    try {
      return isInstalled(shell);
    } catch {
      return false;
    }
  });
  checks.push(
    hooked.length > 0
      ? { level: 'ok', title: `Shell hook installed for: ${hooked.join(', ')}` }
      : { level: 'fail', title: 'No shell hook installed', fix: 'Run `clipcmd init` in the shell you use.' }
  );
  for (const shell of hooked) {
    // A hook from an older clipcmd lacks features (and fixes) of this version
    const current = fs.readFileSync(getHookFilePath(shell), 'latin1').replace(/\r\n/g, '\n').trimEnd();
    let installed = '';
    try {
      installed = fs.readFileSync(getConfigPath(shell), 'latin1');
    } catch {
      // unreadable: reported as outdated
    }
    if (!installed.replace(/\r\n/g, '\n').includes(current)) {
      checks.push({ level: 'warn', title: `The ${shell} hook is from another clipcmd version`, fix: `Run \`clipcmd init ${shell}\`.` });
    }
    if (isPowerShell(shell) && process.platform === 'win32') {
      const policy = getPowerShellInfo(shell).executionPolicy;
      if (blocksProfileScripts(policy)) {
        checks.push({
          level: 'fail',
          title: `PowerShell execution policy ${policy} blocks the profile`,
          fix: 'Run in PowerShell: Set-ExecutionPolicy -Scope CurrentUser RemoteSigned',
        });
      }
    }
  }
  // The bash, zsh and fish hooks talk to the daemon with curl; without it no buttons appear
  if (hooked.some((shell) => !isPowerShell(shell)) && !findOnPath('curl')) {
    checks.push({
      level: 'fail',
      title: 'curl is not installed: the bash, zsh and fish hooks need it, so no buttons appear',
      fix: 'Install curl (Debian/Ubuntu: sudo apt install curl; Fedora: sudo dnf install curl), then open a new terminal.',
    });
  }

  checks.push(await checkPty());
  const clipboard = await checkClipboard();
  if (clipboard) checks.push(clipboard);

  const scheme = urlScheme();
  if (isProtocolHandlerInstalled()) {
    const command = getRegisteredCommand(scheme);
    if (process.platform === 'win32' && !command?.includes(getHandlerScriptPath())) {
      checks.push({ level: 'fail', title: `${scheme}:// is not registered to clipcmd`, fix: 'Run `clipcmd init`.' });
    } else if (process.platform === 'linux' && readText(linuxDesktopFile(scheme)) !== desktopEntry(scheme)) {
      // It runs node and clipcmd by absolute path, which change with upgrades
      checks.push({
        level: 'warn',
        title: `The ${scheme}:// link handler runs another Node.js or clipcmd installation`,
        fix: 'Run `clipcmd init` to update it.',
      });
    } else {
      checks.push({ level: 'ok', title: `Buttons copy silently (${scheme}:// links)` });
    }
  } else {
    checks.push({
      level: 'warn',
      title: 'Buttons open a browser tab (no clipcmd:// handler)',
      fix: 'Run `clipcmd init` to register silent clipcmd:// links.',
    });
  }

  // The links the buttons get, as the daemon picks them
  const links = config.links === 'auto' ? (isProtocolHandlerInstalled() ? 'clipcmd' : 'http') : config.links;
  const konsole = checkKonsole(links === 'clipcmd' ? `${scheme}://` : 'http://');
  if (konsole) checks.push(konsole);

  if (process.platform === 'win32') {
    // Windows Terminal (a Store app) cannot open clipcmd:// links; buttons outside VS Code are shortcuts
    if (isProtocolHandlerInstalled()) {
      checks.push(
        fs.existsSync(getShortcutTemplatePath())
          ? { level: 'ok', title: 'Buttons copy through shortcut links (Windows Terminal needs them)' }
          : {
              level: 'fail',
              title: 'Buttons cannot copy in Windows Terminal (the shortcut template is missing)',
              fix: 'Run `clipcmd init`.',
            }
      );
    }
    for (const file of findWindowsTerminalSettings()) {
      let allowed = false;
      try {
        const settings = parseJsonc(fs.readFileSync(file, 'utf8')) as { safeUriSchemes?: unknown };
        allowed = Array.isArray(settings.safeUriSchemes) && settings.safeUriSchemes.includes(scheme);
      } catch {
        // unreadable
      }
      checks.push(
        allowed
          ? { level: 'ok', title: `Windows Terminal allows ${scheme}:// links` }
          : {
              level: 'warn',
              title: `Windows Terminal asks before opening ${scheme}:// links`,
              fix: `Run \`clipcmd init\`, or add "safeUriSchemes": ["${scheme}"] to ${file}.`,
            }
      );
    }
  }

  const vscode = getVscodeStatus();
  if (vscode.extension) {
    checks.push({ level: 'ok', title: 'VS Code extension installed' });
  } else if (vscode.installed) {
    checks.push({
      level: 'warn',
      title: 'VS Code is installed, but the clipcmd extension is not: [COPY OUTPUT] and [COPY BOTH] do not work in its terminal',
      fix: `Run \`${EXTENSION_INSTALL}\`, or search "clipcmd" in VS Code's Extensions view.`,
    });
  } else {
    checks.push({
      level: 'info',
      title: 'VS Code extension not installed (only needed in VS Code\'s terminal)',
      fix: `If you use VS Code: \`${EXTENSION_INSTALL}\``,
    });
  }

  checks.push(...checkAgents());

  return checks;
}

/** AI agents and editors that can read the terminal history through `clipcmd mcp`. */
function checkAgents(): Check[] {
  const env = defaultAgentEnv();
  const status = agentClientStatus(env);
  const checks: Check[] = [];
  const names = (state: string) => status.filter((s) => s.state === state).map((s) => s.client.name);
  if (names('ok').length > 0) checks.push({ level: 'ok', title: `AI agents can read your terminal history: ${names('ok').join(', ')}` });
  if (names('stale').length > 0) {
    checks.push({
      level: 'warn',
      title: `AI agents start clipcmd's MCP server from an old location: ${names('stale').join(', ')}`,
      fix: 'Run `clipcmd init` to update them (Node.js or clipcmd moved).',
    });
  }
  if (names('missing').length > 0) {
    checks.push({
      level: 'info',
      title: `clipcmd's MCP server is not set up in: ${names('missing').join(', ')}`,
      fix: 'Run `clipcmd init` to add it.',
    });
  }
  if (jetBrainsInstalled(env)) {
    checks.push({
      level: 'info',
      title: 'JetBrains AI Assistant: add clipcmd under Settings > Tools > AI Assistant > Model Context Protocol (MCP)',
      fix: `Command: ${process.execPath}, arguments: ${cliEntry()} mcp`,
    });
  }
  return checks;
}

/** `key=value` from a `[section]` of an INI file (KDE's config format). */
function iniValue(text: string | undefined, section: string, key: string): string | undefined {
  let inSection = false;
  for (const line of (text ?? '').split(/\r?\n/)) {
    const header = /^\s*\[(.*)\]\s*$/.exec(line);
    if (header) inSection = header[1] === section;
    else if (inSection && line.startsWith(`${key}=`)) return line.slice(key.length + 1).trim();
  }
  return undefined;
}

/**
 * Inside Konsole: its profile shows OSC 8 links as plain text until "Allow escape
 * sequences for links" is on, and then accepts only the link formats it lists
 * (http://, https:// and file:// by default), so the buttons do nothing.
 * shortcut: reads the default profile only (not one picked for a single tab, not a
 * Parent profile); add those if users switch profiles.
 */
export function checkKonsole(needed: string, env: NodeJS.ProcessEnv = process.env): Check | undefined {
  if (!env.KONSOLE_DBUS_SESSION && !env.KONSOLE_VERSION) return undefined;
  const home = os.homedir();
  const rc = readText(path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'konsolerc'));
  const name = iniValue(rc, 'Desktop Entry', 'DefaultProfile');
  const profiles = path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'konsole');
  const profile = name ? readText(path.resolve(profiles, name)) : undefined; // none: Konsole's built-in profile
  const allowed = iniValue(profile, 'Interaction Options', 'AllowEscapedLinks') === 'true';
  const listed = (iniValue(profile, 'Interaction Options', 'EscapedLinksSchema') ?? 'http://;https://;file://')
    .split(';')
    .includes(needed);
  if (allowed && listed) return { level: 'ok', title: `Konsole opens the buttons (${needed} links)` };
  const steps = [
    !allowed && 'tick "Allow escape sequences for links"',
    !listed && `add ${needed} to "Allowed link formats" (separated by ;)`,
  ].filter(Boolean);
  return {
    level: 'warn',
    title: 'Konsole shows the buttons as plain text, so clicking them does nothing',
    fix: `In Konsole: Settings > Edit Current Profile > Mouse > Miscellaneous, ${steps.join(', then ')}. Then run a new command.`,
  };
}

/**
 * On Linux, copying goes through xsel (clipboardy ships one for x86-64 only)
 * and needs a desktop session: X11, or XWayland under Wayland. Reading the
 * clipboard tests that without changing it.
 */
async function checkClipboard(): Promise<Check | undefined> {
  if (process.platform !== 'linux') return undefined;
  try {
    const { default: clipboard } = await import('clipboardy');
    let timer: NodeJS.Timeout | undefined;
    // xsel waits for the clipboard's owner without a time limit
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('no answer within 5s')), 5000);
    });
    await Promise.race([clipboard.read(), timeout]).finally(() => clearTimeout(timer));
    return { level: 'ok', title: 'Clipboard available' };
  } catch (err) {
    return {
      level: 'warn',
      title: `Buttons cannot copy here, the clipboard is not available (${err instanceof Error ? err.message.split('\n')[0] : String(err)})`,
      fix: 'Install xsel (Debian/Ubuntu: sudo apt install xsel) and run clipcmd in a desktop session (X11, or Wayland with XWayland).',
    };
  }
}

interface MiniPty {
  spawn(file: string, args: string[], options: object): { onExit(cb: () => void): void; kill(): void };
}

/** Output capture needs node-pty, and node-pty must be able to start a process. */
async function checkPty(): Promise<Check> {
  let pty: MiniPty;
  try {
    pty = loadNodePty<MiniPty>();
  } catch {
    return {
      level: 'warn',
      title: 'node-pty is missing: [COPY OUTPUT] only works in VS Code',
      fix: 'Reinstall clipcmd (`npm install -g clipcmd`); on Linux this needs python3, make and a C++ compiler.',
    };
  }
  try {
    // node-pty on Windows mangles backslashes in the executable path
    const child = pty.spawn(process.execPath.replace(/\\/g, '/'), ['-e', ''], { cols: 80, rows: 24, cwd: os.homedir(), env: process.env });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('the test process did not finish within 10s'));
      }, 10000);
      child.onExit(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    return { level: 'ok', title: 'Output capture available (node-pty)' };
  } catch (err) {
    return {
      level: 'warn',
      title: `node-pty cannot start processes (${err instanceof Error ? err.message : String(err)}): [COPY OUTPUT] only works in VS Code`,
      fix: 'Reinstall clipcmd (`npm install -g clipcmd`) as the user who runs it.',
    };
  }
}

export function formatChecks(checks: Check[]): string {
  const lines = checks.map((c) => `[${LABEL[c.level]}] ${c.title}${c.fix ? `\n       ${c.fix}` : ''}`);
  const fails = checks.filter((c) => c.level === 'fail').length;
  const warns = checks.filter((c) => c.level === 'warn').length;
  const summary =
    fails + warns === 0 ? 'Everything looks good.' : `${fails} problem(s), ${warns} warning(s).`;
  return `clipcmd doctor\n\n${lines.join('\n')}\n\n${summary}\n`;
}

export async function run(_args: string[]): Promise<number> {
  const checks = await runChecks();
  process.stdout.write(formatChecks(checks));
  return checks.some((c) => c.level === 'fail') ? 1 : 0;
}
