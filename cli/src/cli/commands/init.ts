import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isPowerShell, resolveShellArg, UnsupportedShellError } from '../../installer/shellDetector';
import { getConfigPath, install, MalformedHookBlockError } from '../../installer/installer';
import { blocksProfileScripts, getPowerShellInfo } from '../../installer/powershell';
import { registerProtocolHandler, urlScheme } from '../../installer/protocolHandler';
import { allowSchemeInWindowsTerminal } from '../../installer/windowsTerminal';
import { EXTENSION_INSTALL, getVscodeStatus } from '../../installer/vscode';
import type { SupportedShell } from '../../installer/shellDetector';
import { jetBrainsInstalled, defaultAgentEnv, manualSnippet, setUpAgentClients } from '../../installer/agentClients';

/**
 * Returns the shell-specific instruction for reloading the config file.
 */
function reloadInstruction(shell: SupportedShell): string {
  switch (shell) {
    case 'zsh':
      return 'Restart your terminal or run: source ~/.zshrc';
    case 'bash':
      return 'Restart your terminal or run: source ~/.bashrc';
    case 'fish':
      return 'Restart your terminal or run: source ~/.config/fish/config.fish';
    case 'powershell':
    case 'pwsh':
      return 'Restart your terminal or run: . $PROFILE';
  }
}

/**
 * Implements `clipcmd init [shell]`.
 *
 * Detects the user's shell (or uses the one given), then installs the hook,
 * replacing an existing clipcmd block so re-running after an upgrade
 * refreshes it.
 */
export async function run(argv: string[]): Promise<number> {
  const agents = !argv.includes('--no-agents');
  const args = argv.filter((arg) => arg !== '--no-agents');
  let shell: SupportedShell;
  try {
    shell = resolveShellArg(args);
  } catch (err) {
    if (err instanceof UnsupportedShellError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }

  if (isPowerShell(shell)) {
    // Under these policies PowerShell refuses to run the profile and prints an
    // error in every new window. Changing the policy is the user's call.
    const { executionPolicy } = getPowerShellInfo(shell);
    if (blocksProfileScripts(executionPolicy)) {
      console.error(
        `PowerShell's execution policy is ${executionPolicy}, so it would not run the clipcmd hook ` +
          'from your profile. To allow local scripts for your account, run in PowerShell:\n' +
          '  Set-ExecutionPolicy -Scope CurrentUser RemoteSigned\n' +
          'then run `clipcmd init` again.'
      );
      return 1;
    }
  }

  let result;
  try {
    result = install(shell);
  } catch (err) {
    if (err instanceof MalformedHookBlockError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }

  const configPath = getConfigPath(shell);
  switch (result) {
    case 'unchanged':
      console.log(`clipcmd hook for ${shell} is already up to date in ${configPath}.`);
      break;
    case 'updated':
      console.log(`clipcmd hook for ${shell} updated in ${configPath}.`);
      break;
    case 'installed':
      console.log(`clipcmd hook installed successfully for ${shell} in ${configPath}.`);
      break;
  }
  setUpSilentLinks();
  if (agents) setUpAgents();
  // The other half: VS Code's terminal needs the extension for the output buttons
  const vscode = getVscodeStatus();
  if (vscode.installed && !vscode.extension) {
    console.log(
      'VS Code: also install the clipcmd extension, so [COPY OUTPUT] and [COPY BOTH] work in its terminal:\n' +
        `  ${EXTENSION_INSTALL}`
    );
  }
  if (result !== 'unchanged') console.log(reloadInstruction(shell));
  const warning = shell === 'bash' ? loginShellWarning() : undefined;
  if (warning) console.log(warning);
  return 0;
}

/**
 * Make the copy buttons work without opening a browser: register the
 * clipcmd:// handler and, on Windows, allow the scheme in Windows Terminal,
 * which otherwise asks for confirmation on every click.
 */
function setUpSilentLinks(): void {
  const scheme = urlScheme();
  const error = registerProtocolHandler(scheme);
  if (error) {
    console.log(`${error}\nButtons will open in your browser instead.`);
    return;
  }
  console.log(`Copy buttons now copy silently (${scheme}:// links, registered for your user).`);
  console.log(`Hold ${process.platform === 'darwin' ? 'Cmd' : 'Ctrl'} and click a button to copy.`);
  if (process.platform !== 'win32') return;

  for (const { file, status } of allowSchemeInWindowsTerminal(scheme)) {
    if (status === 'added') {
      console.log(`Windows Terminal: allowed ${scheme}:// links without confirmation ("safeUriSchemes" in ${file}).`);
    } else if (status === 'failed') {
      console.log(
        `Windows Terminal: could not edit ${file} safely. Add "safeUriSchemes": ["${scheme}"] to it\n` +
          'yourself, or Windows Terminal will ask before opening each button.'
      );
    }
  }
}

/**
 * Let AI agents read the terminal history: add `clipcmd mcp` to the agents
 * and editors installed for this user (`--no-agents` skips this).
 */
function setUpAgents(): void {
  const env = defaultAgentEnv();
  const results = setUpAgentClients(env);
  const changed = results.filter((r) => r.status === 'added' || r.status === 'updated').map((r) => r.client.name);
  const present = results.filter((r) => r.status === 'present').map((r) => r.client.name);
  if (changed.length > 0) {
    const [they, them] = changed.length === 1 ? ['it', 'it'] : ['they', 'them'];
    console.log(
      `AI agents: added clipcmd's MCP server to ${changed.join(', ')}, so ${they} can read your recent commands and output. Restart ${them} to load it.`
    );
  } else if (present.length > 0) {
    console.log(`AI agents: clipcmd's MCP server is already set up in ${present.join(', ')}.`);
  }
  for (const failure of results.filter((r) => r.status === 'failed')) {
    console.log(`${failure.client.name}: ${failure.detail ?? 'could not add the MCP server'}. Add this yourself:\n${manualSnippet()}`);
  }
  if (jetBrainsInstalled(env)) {
    console.log(
      'JetBrains AI Assistant: add it under Settings > Tools > AI Assistant > Model Context Protocol (MCP) with:\n' +
        manualSnippet()
    );
  }
}

/**
 * Terminals that start bash as a login shell (macOS Terminal, Git Bash, SSH)
 * read the first of ~/.bash_profile, ~/.bash_login and ~/.profile, not
 * ~/.bashrc. Warn when that file does not appear to load ~/.bashrc, since the
 * hook would then never run.
 */
export function loginShellWarning(home: string = os.homedir()): string | undefined {
  let profile = '';
  let content: string | undefined;
  for (const name of ['.bash_profile', '.bash_login', '.profile']) {
    profile = path.join(home, name);
    try {
      content = fs.readFileSync(profile, 'utf8');
      break;
    } catch {
      // bash tries the next one
    }
  }
  if (content === undefined || content.includes('bashrc')) return undefined;
  return (
    `Note: ${profile} does not load ~/.bashrc, so login shells will not run the hook.\n` +
    `Add this line to ${profile}:\n  [ -f ~/.bashrc ] && . ~/.bashrc`
  );
}
