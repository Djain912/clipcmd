# clipcmd

Copy buttons after every terminal command: the command, its output, or both, in one click.

[![npm version](https://img.shields.io/npm/v/clipcmd)](https://www.npmjs.com/package/clipcmd)
[![CI](https://github.com/Djain912/clipcmd/actions/workflows/ci.yml/badge.svg)](https://github.com/Djain912/clipcmd/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org)

<p align="center">
  <a href="https://glama.ai/mcp/servers/Djain912/clipcmd"><img src="https://glama.ai/mcp/servers/Djain912/clipcmd/badges/card.svg" width="480" alt="clipcmd MCP server on Glama"></a>
</p>

<p align="center">
  <a href="https://hol.org/guard/extensions/mcp.clipcmd"><img src="https://img.shields.io/badge/HOL_Guard%20|%20clipcmd-2E5AAC?style=for-the-badge&logo=shield&logoColor=white" width="300" alt="Reviewed by HOL Guard"></a>
</p>

<p align="center">
  The MCP server is listed on <a href="https://glama.ai/mcp/servers/Djain912/clipcmd">Glama</a>, and its <a href="https://hol.org/guard/extensions/mcp.clipcmd">HOL Guard extension</a> is reviewed and merged.
</p>

![clipcmd in 29 seconds: an AI agent reads 7,138 tokens of test log to find one failing line; then the copy buttons, Alt+Shift+C, [→ AI] sending the failure to Claude Code, the MCP server cutting it to 338 tokens with search_output, and clipcmd init for every agent and shell](https://raw.githubusercontent.com/Djain912/clipcmd/main/docs/demo.gif)

[**▶ Download the 29-second video with sound (MP4, 3.3 MB)**](https://github.com/Djain912/clipcmd/raw/main/docs/clipcmd-launch.mp4)

[![Step 1: install the clipcmd npm package](https://img.shields.io/badge/Step%201-Install%20the%20npm%20package-CB3837?style=for-the-badge&logo=npm&logoColor=white)](#quick-start)
[![Step 2: install the clipcmd VS Code extension](https://img.shields.io/badge/Step%202-Install%20the%20VS%20Code%20extension-007ACC?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0id2hpdGUiIGQ9Ik0yMC41IDExSDE5VjdjMC0xLjEtLjktMi0yLTJoLTRWMy41QzEzIDIuMTIgMTEuODggMSAxMC41IDFTOCAyLjEyIDggMy41VjVINGMtMS4xIDAtMS45OS45LTEuOTkgMnYzLjhIMy41YzEuNDkgMCAyLjcgMS4yMSAyLjcgMi43cy0xLjIxIDIuNy0yLjcgMi43SDJWMjBjMCAxLjEuOSAyIDIgMmgzLjh2LTEuNWMwLTEuNDkgMS4yMS0yLjcgMi43LTIuNyAxLjQ5IDAgMi43IDEuMjEgMi43IDIuN1YyMkgxN2MxLjEgMCAyLS45IDItMnYtNGgxLjVjMS4zOCAwIDIuNS0xLjEyIDIuNS0yLjVTMjEuODggMTEgMjAuNSAxMXoiLz48L3N2Zz4%3D)](https://marketplace.visualstudio.com/items?itemName=djain912.clipcmd)

> ### ⚠️ clipcmd comes in two parts — install both
>
> 1. **This npm package, `clipcmd`** — the command, the background daemon and the shell hooks. It puts the buttons under every command, in every terminal: `npm install -g clipcmd`, then `clipcmd init`.
> 2. **The [clipcmd extension for VS Code](https://marketplace.visualstudio.com/items?itemName=djain912.clipcmd)** — makes `[COPY OUTPUT]` and `[COPY BOTH]` work in VS Code's terminal (without it, VS Code only shows `[COPY CMD]` and `[+]`). Install it from the Marketplace, search **clipcmd** in VS Code's Extensions view, or run `code --install-extension djain912.clipcmd`.

| Button          | Copies |
|-----------------|--------|
| `[COPY CMD]`    | the command line |
| `[COPY OUTPUT]` | what the command printed, as plain text |
| `[COPY BOTH]`   | `$ command` followed by its output — ready to paste into an issue or a chat |
| `[+]`           | adds the command (with its output) to a collection and copies the whole collection; click `[+]` on several commands to gather them, click again to remove one |
| `[→ AI]`        | sends the command and its output to your AI agent: typed into Claude Code, Codex, Gemini CLI, ... running in another terminal, or into VS Code's chat, ready for you to send ([more](#send-commands-to-ai-agents)) |

And AI agents in VS Code, Cursor, JetBrains IDEs, Claude Code, Claude Desktop, Codex and Gemini CLI can read your recent commands and their output themselves, through clipcmd's MCP server — `clipcmd init` sets it up ([more](#let-ai-agents-read-your-terminal-clipcmd-mcp)).

Works in PowerShell (Windows PowerShell 5.1 and PowerShell 7), bash (including Git Bash), zsh and fish, on Windows, macOS and Linux.

---

## Quick start

You need [Node.js](https://nodejs.org) 20 or newer (`node -v` tells you which one you have).

| Part | What it does | Install |
|---|---|---|
| **npm package** `clipcmd` | The buttons, in every terminal | `npm install -g clipcmd`, then `clipcmd init` |
| **VS Code extension** `djain912.clipcmd` | `[COPY OUTPUT]` and `[COPY BOTH]` in VS Code's terminal | [Marketplace](https://marketplace.visualstudio.com/items?itemName=djain912.clipcmd), or `code --install-extension djain912.clipcmd` |

1. **Install the npm package:**

   ```bash
   npm install -g clipcmd
   ```

2. **Set it up for your shell.** Run this in the shell you use (PowerShell, bash, zsh or fish), once per shell:

   ```bash
   clipcmd init
   ```

   It detects the shell (from `$SHELL`, or on Windows the PowerShell you run it from); name it to choose: `clipcmd init bash`, `zsh`, `fish`, `powershell` (Windows PowerShell 5.1) or `pwsh` (PowerShell 7).

3. **Install the VS Code extension** — any one of:
   - open the [clipcmd page on the Marketplace](https://marketplace.visualstudio.com/items?itemName=djain912.clipcmd) and click **Install**;
   - in VS Code, open the Extensions view (**Ctrl+Shift+X**, **Cmd+Shift+X** on macOS), search **clipcmd**, and click **Install**;
   - or run:

     ```bash
     code --install-extension djain912.clipcmd
     ```

4. **Open a new terminal** window or tab. The background daemon starts by itself with your first terminal (also after a reboot).
5. Run any command, for example `git status`. The buttons appear under its output.
6. Hold **Ctrl** (**Cmd** on macOS) and click a button. A small **✓ Copied** confirmation appears; paste anywhere.

Something not working? Run `clipcmd doctor`: it checks everything and says how to fix it.

---

## Using clipcmd

**Click with Ctrl held down** (Cmd on macOS). Terminals open links only on Ctrl+click, so a plain click does nothing. The copy is silent — no browser tab, no window — and a small **✓ Copied command** tag next to the mouse pointer confirms it on Windows (it never takes focus, and shows even with Do Not Disturb on); macOS and Linux show a short notification. If the clipboard cannot be written, it says **Copy failed** instead. `"copyFeedback": false` in the [configuration](#configuration) turns it off.

**Which buttons you get.** `[COPY CMD]` and `[+]` always work. `[COPY OUTPUT]` and `[COPY BOTH]` need the command's output, which clipcmd captures:

- in normal terminal windows (Windows Terminal, iTerm2, GNOME Terminal, ...): automatically, because your shell runs inside `clipcmd shell` (see [Output capture](#output-capture));
- in VS Code: with the [clipcmd extension](https://marketplace.visualstudio.com/items?itemName=djain912.clipcmd) installed, or by running `clipcmd shell` in the terminal yourself.

Where output is not captured, only `[COPY CMD]` and `[+]` are shown, and the terminal says once how to enable the others.

**Did it work?** The button line starts with a green **✓** when the command succeeded and a red **✗ exit 1** (its exit code) when it failed. `"exitMarker": false` turns this off; `NO_COLOR` keeps the marker but drops the colors.

```
✗ exit 1 [COPY CMD] [COPY OUTPUT] [COPY BOTH] [+]
```

**Copy without the mouse: Alt+Shift+C** copies the output of the last command that printed something — commands like `cd` that print nothing are skipped — while you keep typing. It works in PowerShell (with PSReadLine), bash, zsh and fish, in every terminal; in VS Code the clipcmd extension handles it (**clipcmd: Copy Last Output**, and **clipcmd: Copy Last Command and Output** in the Command Palette). zsh shows what it copied under the prompt, the other shells ring the bell when there is nothing to copy. On macOS, Option+Shift+C types `Ç` unless your terminal sends Option as Meta (iTerm2: Profiles → Keys; Terminal: "Use Option as Meta key").

clipcmd leaves the key alone when you have bound it yourself (except with `bind -x` in bash 3.2, macOS's built-in bash, which cannot list such bindings), and in vi mode (where Esc C changes the rest of the line). `"copyKey": false` or `CLIPCMD_COPY_KEY=0` turns it off. To use another key, bind clipcmd's function after the clipcmd block in your shell config (`output` can be `both` for `$ command` and its output, or `cmd`):

| Shell | Binding (Ctrl+X then C as an example) |
|-------|---------|
| PowerShell | `Set-PSReadLineKeyHandler -Chord 'Ctrl+x,c' -ScriptBlock { __Clipcmd-CopyLast 'output' }` |
| bash | `bind -x '"\C-xc": _clipcmd_copy_last output'` |
| zsh | `bindkey '^Xc' clipcmd-copy-last-output` (or `clipcmd-copy-last-both`, `clipcmd-copy-last-cmd`) |
| fish | `bind \cxc '_clipcmd_copy_last output'` (fish 4: `bind ctrl-x,c ...`) |

**Collect several commands with `[+]`.** Ctrl+click `[+]` after each command you want. Every click puts the whole collection on the clipboard right away, oldest command first:

```
$ command one
output of command one

$ command two
output of command two

```

Clicking `[+]` on a collected command removes it (and re-copies the rest). To copy the collection and start a new one, open `/copy-selected` on the daemon (port from `clipcmd status`), e.g. `http://127.0.0.1:9666/copy-selected`.

### Send commands to AI agents

Ctrl+click **`[→ AI]`** after a command that printed something, and clipcmd hands the command, its folder, how it ended and its output to your AI. Nothing is sent before you press Enter:

- **A terminal agent** (Claude Code, Codex, Gemini CLI, GitHub Copilot CLI, Aider, OpenCode, Cursor Agent, Amp, Goose, Qwen Code, Junie, ...) running in another terminal tab: the text is typed into its prompt, as a paste. With several agents running, the one working in the same folder wins. This works in terminals running inside `clipcmd shell` (automatic in regular terminal windows) and in VS Code with the clipcmd extension.
- **No terminal agent, in VS Code**: the text goes into the chat (Copilot), typed in. Cursor and Windsurf open their chat with the text on the clipboard.
- **Anywhere else**: the text is on the clipboard, formatted for a chat:

  ````
  I ran this in /home/me/app and it failed with exit code 1:

  ```
  $ npm test
  FAIL src/app.test.ts ...
  ```
  ````

**Known secret formats are hidden.** API keys and tokens (OpenAI, Anthropic, GitHub, AWS, Stripe, Slack, npm, Hugging Face, JWTs, ...), `Authorization:` headers, passwords in URLs, private keys and values like `API_KEY=...` or `--password ...` are replaced with `[REDACTED]`, and clipcmd says how many it hid. This works by recognizing formats, so a secret in an unusual format can get through: glance at the text before you send it. `"hideSecrets": false` turns that off; `"agentButton": false` hides the button. Commands that start an agent do not get the button; add your own agent commands with `"agents": ["my-agent"]`.

In VS Code, **clipcmd: Send Last Command and Output to AI** in the Command Palette does the same for the active terminal's newest command.

### Let AI agents read your terminal: `clipcmd mcp`

`clipcmd init` adds clipcmd's [MCP](https://modelcontextprotocol.io) server to the AI agents and editors installed for your account:

| App | Where |
|-----|-------|
| Claude Code | `claude mcp add --scope user clipcmd` |
| Claude Desktop | `claude_desktop_config.json` |
| VS Code (Copilot agent mode), VS Code Insiders, VSCodium | the user `mcp.json` |
| Cursor | `~/.cursor/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| JetBrains IDEs: Junie, GitHub Copilot for JetBrains | `~/.junie/mcp/mcp.json`, Copilot's `mcp.json` |
| Gemini CLI | `~/.gemini/settings.json` |
| Codex | `~/.codex/config.toml` |

Restart the app, then just ask: *"why did my build fail?"*, *"fix the error from my last command"*, *"what is my dev server logging?"*. The agent reads your terminal instead of running the command again or asking you to paste, with secrets hidden as above:

- `get_last_failure`: the newest failed command and its output.
- `list_recent_commands`: your recent commands with their exit codes and folders, and the ones still running.
- `get_command_output`: a command and its output, or any part of it by line. For a command still running (a dev server, a watcher) it is the output so far, and the agent can read just the new lines later. Terminals inside `clipcmd shell` have it while the command runs; VS Code sends the output when the command finishes.
- `search_output`: only the lines matching a pattern, with the lines around them, so a 5,000-line test log costs a few hundred tokens instead of tens of thousands.
- `wait_for_output`: waits until a running command prints a line matching a pattern, or ends, so the agent does not read your dev server again and again (*"tell me when it has recompiled"*). Only what is printed from the call on counts. It waits at most 50 seconds at a time and can be called again without missing anything.

Output reaches the agent as plain text: no colors, a progress bar as its last frame, a line repeated 300 times as one line and a count. Agents see only what clipcmd keeps: your last `ringBufferSize` commands, in the daemon's memory.

Files are edited in place (comments and other servers stay; the original goes to `~/.config/clipcmd/backups/`), and only for apps that are installed; `clipcmd doctor` lists them. **JetBrains AI Assistant** keeps its servers in the IDE: add one under *Settings → Tools → AI Assistant → Model Context Protocol (MCP)* with the command `clipcmd init` prints. **Any other MCP client**: the command is `clipcmd mcp` (stdio). `clipcmd init --no-agents` skips all this; `clipcmd uninstall --all` removes it.

**History.** The daemon keeps your last 200 commands in memory (`ringBufferSize`), so buttons of older commands, and of commands from before the daemon last restarted, no longer copy (no ✓ Copied appears).

---

## How It Works

`clipcmd` runs a small background **daemon** on `127.0.0.1`. A **hook** in your shell config tells it about every command and prints the buttons when the command finishes. The buttons are [OSC 8 hyperlinks](https://gist.github.com/egmontkob/eb114294efbcd5adb1944c9f3cb5feda); `clipcmd init` registers a `clipcmd://` link handler for your user account, so a click just tells the daemon what to copy:

- **Windows**: under `HKCU\Software\Classes\clipcmd` (no admin rights); a click runs a tiny script with `wscript.exe`, which shows no window. `clipcmd init` also adds `"clipcmd"` to Windows Terminal's `safeUriSchemes` so it does not ask before each click (the original `settings.json` is backed up to `~/.config/clipcmd/backups/`).
- **Windows Terminal**: it is a Microsoft Store app, and Windows does not let Store apps open link handlers registered for a single user (a `clipcmd://` link would only offer to "Get an app" from the Store). Windows Terminal cannot always be recognized either (it sets no `WT_SESSION` when, as the default terminal, it takes over a window started from the Start menu). So on Windows every button — except in VS Code, which opens `file://` links as documents — is a `file:///` link to a small shortcut in `~/.config/clipcmd/links/` that runs the same script with the same `clipcmd://` link. Windows Terminal opens such links without asking, and other terminals open them like any link; the daemon deletes old shortcuts along with the commands it forgets.
- **Linux**: a hidden `.desktop` entry set as the default `x-scheme-handler/clipcmd` with `xdg-mime`.
- **macOS**: a tiny background app in `~/Applications` that declares the URL scheme.

Without a handler (or with `"links": "http"`), the buttons are `http://127.0.0.1` links that your browser opens; the tab says what was copied and closes itself.

### Output capture

A shell hook knows which command ran, but not what it printed. So in a regular terminal, interactive shells continue inside `clipcmd shell`, which records the session: it runs the shell in a pseudo-terminal ([`node-pty`](https://github.com/microsoft/node-pty)) and mirrors it into a headless terminal emulator (the one VS Code uses). The hook marks where each command's output starts and ends, so what gets copied is exactly what the command displayed: colors and cursor movement are resolved, progress bars keep their final state, and long lines that wrapped are joined back into one.

This is skipped:

- in **VS Code**, where the clipcmd VS Code extension reads each command's output from VS Code's shell integration instead;
- over **SSH**, in Emacs, in terminals node-pty cannot relay (Git Bash's own mintty window), and when the shell was started to run something (`powershell -Command ...`, "Developer PowerShell" shortcuts, scripts);
- when you turn it off with `"autoShell": false` in the config or `CLIPCMD_AUTOSHELL=0`.

If the wrapper cannot start (for example `node-pty` is missing), the session simply continues without output capture. Where no output is captured, only `[COPY CMD]` and `[+]` are shown, and the terminal says once how to enable the others.

Starting a terminal runs your shell's startup files twice (once before the hook moves into the wrapper), which adds a little start-up time.

---

## Commands

| Command                     | Description |
|-----------------------------|-------------|
| `clipcmd init [shell]`      | Installs the hook into your shell config, registers the `clipcmd://` link handler and adds clipcmd's MCP server to your AI agents and editors (`--no-agents` skips that). Re-running refreshes an existing hook (do this after upgrading clipcmd). |
| `clipcmd doctor`            | Checks the whole setup and says how to fix what is missing. |
| `clipcmd status`            | Shows whether the daemon is running, its port and process ID. |
| `clipcmd start`             | Starts the daemon now (shells also start it automatically). |
| `clipcmd stop`              | Stops the daemon. It stays off — new shells do not start it — until you run `clipcmd start`. |
| `clipcmd shell [shell]`     | Runs a shell with output capture (what the hooks do automatically). |
| `clipcmd uninstall [shell]` | Removes the hook from one shell's config (and the link handler, once no shell uses clipcmd). |
| `clipcmd uninstall --all`   | Removes clipcmd from every shell and from your AI agents' MCP settings, removes the link handler and stops the daemon. Run it before `npm uninstall -g clipcmd`. |
| `clipcmd mcp`               | The MCP server (over stdio) that lets AI agents read your recent commands and their output. Your agents start it; `clipcmd init` sets that up. |
| `clipcmd open <url>`        | Handles a `clipcmd://` link (what the Linux and macOS link handlers run). |
| `clipcmd --version`         | Prints the installed version. |

Commands exit with code 1 when they fail; `doctor` exits with 1 when it finds a problem; `shell` exits with 126 when it cannot start, otherwise with the shell's exit code.

---

## Terminal Compatibility

The buttons need a terminal that supports OSC 8 hyperlinks; elsewhere they appear as plain text.

| Terminal                   | Clickable buttons |
|----------------------------|-------------------|
| Windows Terminal           | ✅ (buttons are shortcut links, see [How It Works](#how-it-works)) |
| VS Code terminal           | ✅ (works alongside VS Code's shell integration) |
| Claude desktop app's terminal | ✅ (buttons are web links to the daemon: click one, then **OK** when it asks to open `127.0.0.1`). It gets `[COPY CMD]` and `[+]`; for the output buttons type `clipcmd shell`, which stops the app tracking that tab's commands |
| iTerm2, WezTerm, kitty     | ✅ |
| GNOME Terminal, other VTE-based terminals | ✅ |
| Konsole (KDE)              | ⚠️ needs two profile settings, see [Troubleshooting](#troubleshooting) |
| Alacritty (0.11+)          | ✅ |
| tmux                       | ⚠️ needs `set -ga terminal-features "*:hyperlinks"` |
| macOS Terminal.app         | ❌ no OSC 8 support |
| Windows console host (conhost) | ❌ no OSC 8 support — use Windows Terminal |

**PowerShell**: the hook works in any interactive console with PSReadLine (the default), including VS Code's terminal alongside VS Code's PowerShell integration. It keeps your prompt (oh-my-posh, starship, posh-git, ...), `$?` and `$LASTEXITCODE` intact. Exit codes are `0`/`1` for PowerShell commands and the real exit code for native programs. Windows PowerShell 5.1 and PowerShell 7 have separate profiles: run `clipcmd init` from each one you use.

`clipcmd init` refuses to edit your profile while PowerShell's execution policy is `Restricted` or `AllSigned`, because PowerShell would then refuse to run the profile and print an error in every new window. It tells you how to allow local scripts for your account (`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`); it never changes the policy itself.

**bash**: terminals that start *login* shells (macOS Terminal, Git Bash) read `~/.bash_profile` instead of `~/.bashrc`; `clipcmd init` warns when your `~/.bash_profile` does not load `~/.bashrc`. Works with [bash-preexec](https://github.com/rcaloras/bash-preexec) and VS Code's shell integration.

**cmd.exe** is not supported: it has no way to run code before and after each command.

---

## Troubleshooting

Start with `clipcmd doctor`: it checks Node.js, the config, the daemon, each hook (and whether it is from the installed version), PowerShell's execution policy, `node-pty`, the link handler, Windows Terminal's settings, the VS Code extension and the AI agents set up for `clipcmd mcp`.

**Clicking a button does nothing** — hold Ctrl (Cmd on macOS) while you click: terminals only open links on Ctrl+click.

**Konsole: the buttons are plain text** — Konsole ignores terminal links until its profile allows them. In *Settings → Edit Current Profile → Mouse → Miscellaneous*, tick *Allow escape sequences for links* and add `clipcmd://` to *Allowed link formats* (it then reads `http://;https://;file://;clipcmd://`), then run a new command. Konsole warns that this lets any program show a link whose text differs from its target, which is why it is off by default. Without it, Alt+Shift+C still copies the last output. `clipcmd doctor` checks these settings when you run it in Konsole.

**Windows Terminal says "Get an app to open this 'clipcmd' link"** — those buttons were printed before `clipcmd init`, or by an older clipcmd daemon (`clipcmd stop` then `clipcmd start` restarts it). Run a command for new buttons. If they do the same, run `clipcmd doctor`: it checks the shortcut template the buttons need (`clipcmd init` recreates it).

**Clicking a button opens a browser tab** — no `clipcmd://` handler is registered (run `clipcmd init`), or `"links": "http"` is set in the config. Existing buttons keep their old links; new commands get new ones.

**Windows Terminal asks "open this link?" on every click** — it got `clipcmd://` links because the shortcut template is missing: run `clipcmd init`. If `clipcmd init` could not edit Windows Terminal's settings (it says so), also add `"safeUriSchemes": ["clipcmd"]` to the top level of Windows Terminal's `settings.json`.

**VS Code asks whether to allow `clipcmd` links** — choose *Allow* once, or install the clipcmd VS Code extension, which allows them for you.

**In the Claude desktop app, only `[COPY CMD]` and `[+]` appear** — type `clipcmd shell` in that terminal to get `[COPY OUTPUT]`, `[COPY BOTH]` and `[→ AI]` too. clipcmd does not do this by itself there, because the app starts tracking commands only after your profile has run. While you are inside, the app does not follow that tab's commands (agents can still read them through clipcmd's MCP server); `exit` leaves.

**In the Claude desktop app, a button says "This file is outside this session's folders"** — those buttons were printed by an older clipcmd daemon. Restart it (`clipcmd stop`, then `clipcmd start`) and run a command: the new buttons are web links, the only kind that terminal opens.

**`[→ AI]` only copies, though an agent is running** — the agent's terminal must run inside `clipcmd shell` (automatic in regular terminal windows, not over SSH) or be a VS Code terminal with the clipcmd extension. After upgrading, restart the daemon and open a new terminal for the agent.

**An AI agent does not see the clipcmd tools** — restart the app after `clipcmd init`. `clipcmd doctor` lists the apps clipcmd set up; if Node.js or clipcmd moved, run `clipcmd init` again.

**Only `[COPY CMD]` and `[+]` are shown** — this terminal has no output capture; see [Output capture](#output-capture) for when it is skipped. In VS Code, install the clipcmd VS Code extension.

**No buttons at all** — open a new terminal after `clipcmd init`. If you ran `clipcmd stop`, run `clipcmd start`. `~/.config/clipcmd/daemon.log` says why a daemon failed to start.

**No buttons after a command in parentheses (bash)** — a command that is only a subshell, such as `(cd /tmp && make)`, does not trigger the hook (bash runs no `DEBUG` trap for it). `cd /tmp && make` works.

**Is the terminal slower when the daemon is not running?** — no: the hooks give up after 0.5–1 s, start the daemon in the background, and skip it for 30 seconds (10 commands in fish) if it still does not answer.

---

## Configuration

Settings live in `~/.config/clipcmd/config.json` (on Windows: `C:\Users\<you>\.config\clipcmd\config.json`). The file is optional: create it with only the keys you want to change, then restart the daemon with `clipcmd stop` and `clipcmd start`. All keys and their defaults:

```json
{
  "port": 9666,
  "ringBufferSize": 200,
  "maxOutputBytes": 1048576,
  "links": "auto",
  "autoShell": true,
  "copyFeedback": true,
  "exitMarker": true,
  "copyKey": true,
  "agentButton": true,
  "hideSecrets": true,
  "agents": []
}
```

| Key              | Default   | Description |
|------------------|-----------|-------------|
| `port`           | `9666`    | Preferred port for the daemon. Falls back to the next free port (up to +10). |
| `ringBufferSize` | `200`     | Number of commands kept in memory (1–10000). |
| `maxOutputBytes` | `1048576` | Output kept per command; longer output keeps its last bytes (0 disables capture). |
| `links`          | `"auto"`  | `"clipcmd"`: silent `clipcmd://` links; `"http"`: browser links; `"auto"`: `clipcmd://` when the handler is registered. |
| `autoShell`      | `true`    | Run interactive terminal sessions inside `clipcmd shell` for output capture. |
| `copyFeedback`   | `true`    | Confirm each click: a "✓ Copied" tag next to the mouse pointer on Windows, a notification on macOS and Linux. It also says when a copy failed. |
| `exitMarker`     | `true`    | Start the button line with ✓ (the command succeeded) or ✗ exit N (it failed). |
| `copyKey`        | `true`    | Bind Alt+Shift+C in the shell hooks to copy the last output. |
| `agentButton`    | `true`    | Show `[→ AI]` after commands with output. |
| `hideSecrets`    | `true`    | Replace secrets with `[REDACTED]` in what `[→ AI]` and `clipcmd mcp` hand to AI agents. |
| `agents`         | `[]`      | More command names that start an AI agent, besides the known ones (`claude`, `codex`, `gemini`, ...). |

Missing, corrupt or invalid values fall back to the defaults (with a warning in the log). `links` applies to each new command, `autoShell` and `copyKey` to each new terminal, the others when the daemon starts (`clipcmd stop` then `clipcmd start`).

The daemon writes its port to `~/.config/clipcmd/port` (as `port:pid`) and logs to `~/.config/clipcmd/daemon.log` (rotated at 1 MB).

Environment variables:

| Variable | Effect |
|----------|--------|
| `CLIPCMD_CONFIG_DIR` | Use another directory instead of `~/.config/clipcmd` (honored by the daemon, CLI, hooks and VS Code extension). |
| `CLIPCMD_AUTOSHELL` | `0` turns automatic `clipcmd shell` off; `1` forces it (outside VS Code). |
| `CLIPCMD_AUTOSTART` | `0` stops the hooks from starting the daemon. |
| `CLIPCMD_COPY_FEEDBACK` | `0` turns the "Copied" confirmation off (read when the daemon starts). |
| `CLIPCMD_COPY_KEY` | `0` stops the hooks from binding Alt+Shift+C. |
| `NO_COLOR` | Any value prints the ✓ / ✗ marker without colors (read when the daemon starts). |
| `CLIPCMD_POWERSHELL_PROFILE` | Makes `clipcmd init` / `uninstall` use this PowerShell profile file. |

`clipcmd init` edits shell config files in place and keeps their encoding (UTF-8, UTF-8 with BOM, UTF-16 as written by Windows PowerShell's `>`, or legacy code pages) byte-for-byte outside the clipcmd block.

---

## Updating

```bash
npm install -g clipcmd@latest
```

Then run `clipcmd init` again in each shell you set up (it refreshes the hook), restart the daemon with `clipcmd stop` and `clipcmd start`, and open a new terminal. `clipcmd doctor` warns when a hook is from another version.

---

## Uninstalling

```bash
clipcmd uninstall --all
```

This removes the hook from every shell, the link handler, the Windows Terminal setting and clipcmd's MCP server from your AI agents and editors, and stops the daemon. Then remove the package:

```bash
npm uninstall -g clipcmd
```

Your settings and logs stay in `~/.config/clipcmd/`; delete that folder to remove them too. In VS Code, uninstall the clipcmd extension from the Extensions view.

---

## Security

The daemon only listens on `127.0.0.1`, never on your network. Because any web page can make your browser send requests to `127.0.0.1`, the daemon rejects requests that carry browser cross-site markers (`Origin`, or `Sec-Fetch-Site` other than `none`) or an unexpected `Host` header (DNS rebinding). Clicking a copy button — a top-level navigation you started — is still allowed.

The `clipcmd://` handler only forwards the copy, `[+]` and `[→ AI]` actions, with a plain query string, to the daemon registered in `~/.config/clipcmd/port`. A copy only happens for a command id that exists in the daemon's history. Commands and their output are kept only in the daemon's memory (the last `ringBufferSize` commands) and sent nowhere. `[→ AI]` hands its text to the agent's terminal through a file in `~/.config/clipcmd/sessions/` that is deleted as soon as it is read (and ignored after 15 seconds). `/history`, which `clipcmd mcp` reads, answers only with the key in `~/.config/clipcmd/history-key` (new each time the daemon starts), so other accounts on the computer cannot read your terminal history.

See [SECURITY.md](https://github.com/Djain912/clipcmd/blob/main/SECURITY.md) to report a vulnerability.

---

## Development

See [CONTRIBUTING.md](https://github.com/Djain912/clipcmd/blob/main/CONTRIBUTING.md) to build clipcmd and run its tests.

---

## License

[MIT](https://github.com/Djain912/clipcmd/blob/main/LICENSE) © Djain912
