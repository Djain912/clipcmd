/**
 * "Copy Last Output" (Shift+Alt+C in the terminal): the newest output of the
 * active terminal, from what VS Code's shell integration delivered. Kept here,
 * without the vscode module, so it can be unit tested.
 */

/** What to copy: the output, or `$ command` and the output. */
export type LastKind = 'output' | 'both';

interface Finished {
  command: string;
  output: string;
}

/** The newest command of each terminal that printed something. */
export class TerminalHistory {
  // Keyed by the vscode.Terminal object, so closed terminals are forgotten
  private readonly last = new WeakMap<object, Finished>();

  /** Called for every finished command; one that printed nothing (`cd`, `clear`) is skipped. */
  record(terminal: object, command: string, output: string): void {
    if (output.trim() !== '') this.last.set(terminal, { command, output });
  }

  latest(terminal: object): Finished | undefined {
    return this.last.get(terminal);
  }
}

/** The clipboard text, formatted like the daemon's [COPY OUTPUT] / [COPY BOTH]. */
export function clipboardText(finished: Finished, kind: LastKind): string {
  return kind === 'output' ? finished.output : `$ ${finished.command}\n${finished.output}`;
}

export interface CopyLastDeps {
  writeText(text: string): Thenable<void>;
  /** A short status bar message. */
  status(message: string): void;
}

/** A command line short enough for the status bar. */
function shortCommand(command: string): string {
  const line = command.replace(/\s+/g, ' ').trim();
  return line.length > 40 ? `${line.slice(0, 39)}…` : line;
}

/** Copies the terminal's newest output; false (with a status message) when there is none. */
export async function copyLast(
  history: TerminalHistory,
  terminal: object | undefined,
  kind: LastKind,
  deps: CopyLastDeps
): Promise<boolean> {
  const finished = terminal && history.latest(terminal);
  if (!finished) {
    deps.status(
      terminal
        ? '$(info) clipcmd: no command in this terminal has printed anything yet'
        : '$(info) clipcmd: no terminal is open'
    );
    return false;
  }
  await deps.writeText(clipboardText(finished, kind));
  deps.status(`$(check) clipcmd: copied ${kind === 'output' ? 'output' : 'command + output'} of ${shortCommand(finished.command)}`);
  return true;
}
