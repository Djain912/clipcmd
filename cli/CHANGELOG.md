# Changelog

All notable changes to the `clipcmd` CLI. This project follows [Semantic Versioning](https://semver.org/).

## 0.1.6 — 2027-01-02

- bash, zsh and fish: the Claude desktop app's terminal is no longer continued in `clipcmd shell` by itself, which stopped the app from tracking its commands. It shows `[COPY CMD]` and `[+]`, and a hint: type `clipcmd shell` for the output buttons. Run `clipcmd init` again to update the hook.
- A copy that fails because the clipboard cannot be written now says so: a red "Copy failed" tag on Windows, a notification on macOS and Linux. Before, the click showed nothing. (`"copyFeedback": false` turns this off too.)

## 0.1.5 — 2026-12-31

- **AI agents can wait for terminal output.** `clipcmd mcp` has a new tool, `wait_for_output`: it returns when a running command prints a line matching a pattern (a dev server says it is ready, a watcher reports an error) or when the command ends, so the agent no longer reads the same output again and again. Only lines printed from the call on count, also after a watcher clears the screen or old lines leave the scrollback, and nothing printed between two waits is missed. It waits at most 50 seconds per call. Output arrives while a command runs only in terminals inside `clipcmd shell`; elsewhere the wait ends when the command does.
- **A command no longer disappears for a moment as it ends.** While the daemon read its last output, `clipcmd mcp` could answer that there was no such command. The daemon keeps running across upgrades: `clipcmd stop` and then `clipcmd start` picks up the fix.

## 0.1.4 — 2026-12-24

- **Listed in the official MCP Registry** as `io.github.Djain912/clipcmd` ([server.json](https://github.com/Djain912/clipcmd/blob/main/server.json)), so MCP clients and directories that read the registry can find clipcmd. `package.json` gains the `mcpName` the registry checks, and each CLI release now updates the listing.
- **`clipcmd mcp` says how to install clipcmd** when no daemon is running, for MCP clients that start it through npx without a global install.
- **Konsole: `clipcmd doctor` says why the buttons do nothing.** Konsole shows terminal links as plain text until its profile allows them, and then only for the link formats it lists (`http://`, `https://`, `file://` by default). Run in Konsole, doctor now checks the default profile and names the two settings to change. The README no longer lists Konsole as working out of the box.

## 0.1.3 — 2026-12-22

- **AI agents read long and running output cheaply.** `clipcmd mcp` has a new tool, `search_output`: the lines matching a pattern, numbered, with the lines around them, in one command or the recent ones. `get_command_output` reads any part of the output by line (`start_line`, `max_lines`; `-50` for the last 50 lines), and also reads commands still running in `clipcmd shell` (dev servers, watchers), so an agent can follow just the new lines. Long output is now shortened at 10,000 characters by default (was 20,000), with a note on how to read the rest.
- The output of a command still running is read off `clipcmd shell`'s terminal emulator, so agents see what the screen shows: a progress bar or spinner as its current frame, not every frame. A `clipcmd shell` started before this version does not answer: after a second the agent gets the raw output instead (open a new terminal after upgrading).
- Output for AI agents (`[→ AI]` and `clipcmd mcp`): runs of the same line become one line and a count (a line printed 300 times costs 60 tokens instead of 1,500).
- README: a new 29-second video: an agent reading 7,138 tokens of test log, the copy buttons, `[→ AI]`, and `search_output` finding the failure in 338 tokens.

## 0.1.2 — 2026-12-21

- **The daemon starts again after a shutdown or reboot.** If the computer shut down while the daemon was running, its lock and port files could name a process number that another process got afterwards, so every start gave up with "Another daemon is already running" and `clipcmd status` said "alive but not responding". Now a daemon that does not answer on its port no longer holds the lock once it is past startup (this also covers Windows Fast Startup, which keeps the boot time), and a process number recorded before the last boot is ignored.
- **`clipcmd doctor` checks curl and the clipboard.** The bash, zsh and fish hooks need `curl` (a fresh Ubuntu desktop does not have it), so without it no buttons appeared and doctor said all was well. On Linux, doctor also checks that the clipboard works (xsel and a desktop session).
- `clipcmd mcp` answers a client that asks for an unknown protocol version with its newest one (`2025-11-25`), as the MCP specification asks.
- `clipcmd uninstall --all` backs up each AI agent's config before removing clipcmd from it, as `init` does before adding it.
- `clipcmd init` warns when a bash login shell will not run the hook because `~/.bash_login` or `~/.profile` (the first one bash reads) does not load `~/.bashrc`; it only checked `~/.bash_profile`.
- `init` and `doctor` see the VS Code extension on a host reached with Remote - SSH, WSL or a dev container (`~/.vscode-server`).
- README: the `[→ AI]` section says what secret hiding can miss.

## 0.1.1 — 2026-12-20

- README: the new 35-second video of 0.1.0 (the `[→ AI]` button, the copy buttons, Alt+Shift+C, the MCP server and `clipcmd init`). No code changes.

## 0.1.0 — 2026-12-17

- **`[→ AI]` sends a command and its output to your AI agent.** It is typed into the prompt of a terminal agent (Claude Code, Codex, Gemini CLI, Copilot CLI, Aider, ...) running in another tab, preferring one in the same folder, as a paste that you send. Agents running in `clipcmd shell` or in VS Code (with the extension) can receive it. Without an agent, VS Code's chat gets it, and anywhere else the clipboard, formatted for a chat (`I ran this in ~/app and it failed with exit code 1: ...`). Secrets (API keys, tokens, `Authorization:` headers, passwords in URLs, private keys, `API_KEY=...`) are replaced with `[REDACTED]`. Settings: `"agentButton"`, `"hideSecrets"` and `"agents"` (more agent commands). Daemon route: `GET /send?id=…` or `?sid=…`.
- **`clipcmd mcp`: AI agents can read your terminal.** An MCP server with three tools: `list_recent_commands`, `get_command_output` and `get_last_failure`, with secrets hidden. `clipcmd init` adds it to the agents and editors installed for your account: Claude Code, Claude Desktop, VS Code, Cursor, Windsurf, JetBrains Junie, GitHub Copilot for JetBrains, Gemini CLI and Codex (and prints the steps for JetBrains AI Assistant). It edits their config in place, keeping comments and other servers, with a backup. `--no-agents` skips it, `clipcmd uninstall --all` removes it, `clipcmd doctor` reports it. Daemon route: `GET /history`, which needs the key in `~/.config/clipcmd/history-key`.
- **Closed terminals are forgotten.** `clipcmd shell` cleans up right away when its terminal tab or window is closed (SIGHUP; on Windows the console's close event), so the daemon no longer takes that session for a live one: `[→ AI]` skips an agent in a closed tab instead of sending the text there, and agents no longer see its command as still running. `exit` and `logout` are not listed as running commands either.
- **Claude desktop app**: the buttons work in its terminal. They were `file:///` shortcut links on Windows, which it opens in its file pane ("This file is outside this session's folders"). Now they are web links to the daemon, the only kind it opens: click, then OK.

## 0.0.6 — 2026-12-14

- Windows: Alt shortcuts work in PowerShell inside `clipcmd shell` when the terminal does not speak win32-input-mode (Windows Terminal does). Before, the console split Alt+key into Escape and the key, so Alt+Shift+C cleared the line and typed a C, and Alt+. typed a dot.
- PowerShell: a command line that does not parse (`Write-Output hi )`) gets a red ✗ exit 1 instead of a green ✓. It never ran, but PowerShell leaves `$?` true after a syntax error. Your prompt still sees `$?` as PowerShell sets it.

## 0.0.5 — 2026-12-13

- **Alt+Shift+C copies the last output** without the mouse, in PowerShell, bash, zsh and fish (in VS Code, the clipcmd extension handles the key). Commands that printed nothing are skipped. A key you bound yourself is left alone, and so is vi mode; `"copyKey": false` or `CLIPCMD_COPY_KEY=0` turns it off. Daemon route: `GET /copy-last?sid=…&type=output|both|cmd`.
- **The button line shows how the command ended**: a green ✓, or a red ✗ with the exit code (`✗ exit 1`). `"exitMarker": false` turns it off, `NO_COLOR` drops the colors. Windows PowerShell prints the marks correctly in legacy console code pages too. While a VS Code extension from before this change (0.0.3 or older) is running, which would copy the marked line as part of the output, VS Code terminals keep the plain line.
- `clipcmd shell` finds a button line that wrapped over several rows of a narrow terminal.
- bash 4 and newer: key bindings that run a command (`bind -x`, e.g. fzf's Ctrl+R and Ctrl+T) are no longer recorded as commands.

## 0.0.4 — 2026-10-05

- clipcmd points out the missing half. In VS Code's terminal without the extension, the hint under the buttons gives the install command (`code --install-extension djain912.clipcmd`) and a Ctrl+click link to the Marketplace. `clipcmd init` says when VS Code is installed without the extension, and `clipcmd doctor` warns about it.
- The npm page links to the website, https://djain912.github.io/clipcmd/.

## 0.0.3 — 2026-10-02

- README: clipcmd comes in two parts, and the npm page now says so up front: install this package and the clipcmd VS Code extension (step buttons, a highlighted note, and the extension as its own Quick start step). No code changes.

## 0.0.2 — 2026-09-30

- The README opens with an animated demo and links to a 25-second video of clipcmd in use. No code changes.

## 0.0.1 — 2026-09-30

First public release.

- Four buttons after every command: `[COPY CMD]`, `[COPY OUTPUT]`, `[COPY BOTH]` and `[+]` (collect several commands).
- Hooks for PowerShell (Windows PowerShell 5.1 and PowerShell 7), bash (including Git Bash and bash-preexec), zsh and fish. They keep your prompt, `$?`, exit codes and other shell integrations (VS Code, oh-my-posh, starship) working.
- Output capture everywhere: interactive terminal sessions continue inside `clipcmd shell`, which records exactly what each command displayed; the VS Code extension captures output in VS Code's terminal.
- Silent copying: `clipcmd init` registers a `clipcmd://` link handler for your user account on Windows, Linux and macOS, and allows it in Windows Terminal, so a click copies without opening a browser or asking for confirmation.
- On Windows (except in VS Code), buttons are `file:///` links to small shortcuts that run the link handler, because Windows Terminal (a Store app) cannot open link handlers registered for a single user, and cannot always be recognized. `clipcmd doctor` checks the shortcut template they need.
- The first few sessions print a one-line tip under the buttons: hold Ctrl (Cmd on macOS) and click a button to copy.
- Each click is confirmed: a small "✓ Copied command" tag next to the mouse pointer on Windows (built once with the C# compiler that ships with Windows; it never takes focus and shows even with Do Not Disturb on), a notification on macOS and Linux. `"copyFeedback": false` turns it off.
- The daemon starts by itself with your first terminal (also after a reboot or a crash); `clipcmd stop` keeps it off until `clipcmd start`.
- `clipcmd doctor` checks the setup and explains how to fix problems.
- `clipcmd uninstall --all` removes everything clipcmd added.
- The daemon only listens on 127.0.0.1 and rejects cross-site browser requests and DNS rebinding.
- `clipcmd init` keeps the encoding of your shell config files (UTF-8, UTF-8 with BOM, UTF-16, legacy code pages) byte-for-byte outside the clipcmd block.
