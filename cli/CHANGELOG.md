# Changelog

All notable changes to the `clipcmd` CLI. This project follows [Semantic Versioning](https://semver.org/).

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
