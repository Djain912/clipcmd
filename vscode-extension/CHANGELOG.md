# Changelog

## Unreleased

- README: the new 29-second video of clipcmd.

## 0.0.5 — 2026-12-21

- **`[→ AI]` in VS Code's terminal** (clipcmd CLI with `[→ AI]`): a command and its output go into the terminal agent running in another VS Code terminal (Claude Code, Codex, Gemini CLI, ...) as a paste, or into the chat (Copilot) when no agent runs, typed in for you to send. In Cursor and Windsurf, their chat opens with the text on the clipboard.
- **clipcmd: Send Last Command and Output to AI** does the same for the active terminal's newest command.
- Recognizes the button line with `[→ AI]`, so it is never copied as part of the output.
- Checks whether the clipcmd npm package is set up (`clipcmd doctor`) once per clipcmd version instead of in every new window: doctor starts PowerShell and a test process.
- README: the new 35-second video of clipcmd 0.1.0.

## 0.0.4 — 2026-12-13

- **Shift+Alt+C copies the last output** of the active terminal (**clipcmd: Copy Last Output**); **clipcmd: Copy Last Command and Output** copies `$ command` and its output. The extension adds the command to `terminal.integrated.commandsToSkipShell` once, so the key reaches VS Code in every shell.
- Recognizes clipcmd's button line with the ✓ / ✗ exit marker (clipcmd 0.0.5), so the marker is never copied as part of the output, and VS Code terminals show the marker too.

## 0.0.3 — 2026-10-05

- The extension points out the missing half: when VS Code starts without the clipcmd npm package, a notification offers to install it (`npm install -g clipcmd` and `clipcmd init` in a new terminal); when the package is installed but not set up for a shell, it offers to run `clipcmd init`. "Don't Show Again" turns it off.
- "How to Install" opens the install steps on the website, and the Marketplace page links to it.

## 0.0.2 — 2026-10-02

- README: an animated demo and a 25-second video at the top, and a clear note that clipcmd comes in two parts: install the clipcmd npm package and this extension. No code changes.

## 0.0.1 — 2026-09-30

First public release.

- `[COPY OUTPUT]` and `[COPY BOTH]` work in VS Code's terminal: each command's output is read from VS Code's shell integration, cleaned to plain text (colors removed, progress bars at their final state) and handed to the clipcmd daemon.
- `clipcmd://` button links open without a confirmation prompt.
- **clipcmd: Check Daemon** reports the daemon's state and offers **Start Daemon** when that would fix it.
- **clipcmd: Start Daemon** runs `clipcmd start`, or explains how to install the CLI when it is missing.
- `clipcmd.cliPath` setting (machine-scoped) for a `clipcmd` that is not on `PATH`.
