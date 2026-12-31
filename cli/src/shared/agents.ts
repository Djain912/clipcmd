/**
 * Terminal AI agents (Claude Code, Codex, Gemini CLI, ...) and the text
 * clipcmd hands them: the [→ AI] button pastes it into a running agent, and
 * `clipcmd mcp` returns it to agents that ask.
 */

import { redactSecrets } from './redact';

/** Commands that start a terminal agent. Users can add more in config.json ("agents"). */
export const KNOWN_AGENTS: readonly string[] = [
  'claude',
  'codex',
  'gemini',
  'copilot',
  'aider',
  'opencode',
  'cursor-agent',
  'amp',
  'goose',
  'qwen',
  'crush',
  'junie',
  'droid',
  'kimi',
  'kiro-cli',
  'cline',
];

/** npm/PyPI packages that start an agent through a package runner (npx @openai/codex). */
const AGENT_PACKAGES: Record<string, string> = {
  '@anthropic-ai/claude-code': 'claude',
  '@openai/codex': 'codex',
  '@google/gemini-cli': 'gemini',
  '@github/copilot': 'copilot',
  'aider-chat': 'aider',
  'opencode-ai': 'opencode',
  '@sourcegraph/amp': 'amp',
  '@qwen-code/qwen-code': 'qwen',
  '@charmland/crush': 'crush',
};

/** Runners whose first non-option word is the package to run. */
const RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx']);
/** Words that run the next word as the command. */
const PREFIXES = new Set(['&', 'env', 'command', 'exec', 'time', 'nohup', 'sudo', 'call']);

/** Splits a command line into words, honoring simple quotes. */
function words(command: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** `C:\tools\claude.exe` → `claude` */
function programName(word: string): string {
  const base = word.split(/[\\/]/).pop() ?? word;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|js|mjs|cjs|sh)$/, '');
}

/** The package a runner starts, without its version: `@openai/codex@latest` → `@openai/codex` */
function packageName(word: string): string {
  const at = word.indexOf('@', 1);
  return (at === -1 ? word : word.slice(0, at)).toLowerCase();
}

/**
 * The agent a command line starts (`claude`, `codex`, ...), or undefined.
 * Recognizes `claude --resume`, `FOO=1 codex`, `& 'C:\x\gemini.cmd'`,
 * `npx @openai/codex@latest`, `pnpm dlx @google/gemini-cli`, `uvx --from aider-chat aider`.
 */
export function agentOf(command: string, extra: readonly string[] = []): string | undefined {
  const known = new Set([...KNOWN_AGENTS, ...extra.map((name) => name.toLowerCase())]);
  const list = words(command.trim());
  let i = 0;
  while (i < list.length && (/^[A-Za-z_]\w*=/.test(list[i]) || PREFIXES.has(list[i].toLowerCase()))) i++;
  if (i >= list.length) return undefined;

  const first = programName(list[i]);
  if (known.has(first)) return first;

  // A package runner starts the package named by its first non-option word
  const rest = list.slice(i + 1).filter((word) => !word.startsWith('-'));
  const subcommand = RUNNER_SUBCOMMANDS[first];
  if (subcommand !== undefined) {
    if (!subcommand.includes(rest[0]?.toLowerCase() ?? '')) return undefined; // npm install, pnpm test, ...
    rest.shift();
  } else if (!RUNNERS.has(first)) {
    return undefined;
  }
  const word = rest[0];
  if (word === undefined) return undefined;
  const name = packageName(word);
  return AGENT_PACKAGES[name] ?? (known.has(programName(name)) ? programName(name) : undefined);
}

/** Package managers that run a package through a subcommand: `pnpm dlx @google/gemini-cli`. */
const RUNNER_SUBCOMMANDS: Record<string, readonly string[]> = {
  npm: ['exec', 'x'],
  pnpm: ['dlx', 'exec'],
  yarn: ['dlx'],
  bun: ['x'],
  pipx: ['run'],
};

/** What an agent needs to know about one finished command. */
export interface CommandRecord {
  command: string;
  pwd: string;
  exitCode: number | null;
  output: string;
}

export interface AgentText {
  text: string;
  /** Secrets hidden from the output and command. */
  hidden: number;
}

/** Removes terminal escape sequences (colors, cursor moves, links) and control characters. */
export function plainText(text: string): string {
  const shown = text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC: titles, links
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // CSI: colors, cursor
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  return collapseRepeats(shown);
}

/** How the line standing for a run of repeats starts. */
export const REPEATS = '… the line above repeats ';

/** Runs of the same line become one line and a count; runs of blank lines become one. */
function collapseRepeats(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    let end = i + 1;
    while (end < lines.length && lines[end] === lines[i]) end++;
    const count = end - i;
    if (lines[i].trim() === '' || count < 3) out.push(...lines.slice(i, lines[i].trim() === '' ? i + 1 : end));
    else out.push(lines[i], `${REPEATS}${count - 1} more times …`);
    i = end;
  }
  return out.join('\n');
}

/** Long output keeps its start (where the first error usually is) and its end. */
export function shortenOutput(output: string, maxChars: number): string {
  if (output.length <= maxChars) return output;
  const headChars = Math.floor(maxChars * 0.4);
  const tailChars = maxChars - headChars;
  const head = output.slice(0, headChars);
  const tail = output.slice(output.length - tailChars);
  const headEnd = head.lastIndexOf('\n');
  const tailStart = tail.indexOf('\n');
  const keptHead = headEnd > headChars / 2 ? head.slice(0, headEnd) : head;
  const keptTail = tailStart !== -1 && tailStart < tailChars / 2 ? tail.slice(tailStart + 1) : tail;
  const omitted = output.slice(keptHead.length, output.length - keptTail.length);
  const lines = omitted.split('\n').length - 1;
  return `${keptHead}\n… ${lines > 0 ? `${lines} lines` : `${omitted.length} characters`} omitted …\n${keptTail}`;
}

function outcome(exitCode: number | null): string {
  if (exitCode === null) return 'finished';
  return exitCode === 0 ? 'succeeded' : `failed with exit code ${exitCode}`;
}

/** A Markdown fence longer than any backtick run in the text. */
export function fenceFor(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(longest + 1);
}

/**
 * The text for an agent: where the command ran, how it ended, and the
 * command with its output in a code block. Secrets are hidden unless
 * `hideSecrets` is false.
 */
export function formatForAgent(
  record: CommandRecord,
  options: {
    hideSecrets?: boolean;
    maxOutputChars?: number;
    /** 'I': pasted as the user's own message; 'The user': a tool result for the agent. */
    who?: 'I' | 'The user';
    /** The command has not finished: its output so far. */
    running?: boolean;
  } = {}
): AgentText {
  const hideSecrets = options.hideSecrets ?? true;
  const output = shortenOutput(plainText(record.output).replace(/\s+$/, ''), options.maxOutputChars ?? 20000);
  const command = plainText(record.command);
  let body = output === '' ? `$ ${command}` : `$ ${command}\n${output}`;
  let hidden = 0;
  if (hideSecrets) {
    const redaction = redactSecrets(body);
    body = redaction.text;
    hidden = redaction.count;
  }
  const fence = fenceFor(body);
  const note = output === '' ? ' (no output was captured)' : '';
  const who = options.who ?? 'I';
  const text = `${who} ran this in ${plainText(record.pwd)} and it ${options.running ? 'is still running' : outcome(record.exitCode)}${note}:\n\n${fence}\n${body}\n${fence}\n`;
  return { text, hidden };
}
