<p align="center">
  <img src="vscode-extension/images/icon.png" width="96" alt="clipcmd">
</p>

<h1 align="center">clipcmd</h1>

<p align="center">
  <a href="https://peerlist.io/devtheos/project/clipcmd" target="_blank" rel="noreferrer">
    <img src="https://peerlist.io/api/v1/projects/embed/PRJHGNQ97P6JDR77E28E79OO6JPRGE?showUpvote=false&theme=light" alt="Clipcmd" style="height: 72px;" />
  </a>
  <a href="https://www.producthunt.com/products/clipcmd?embed=true&utm_source=badge-featured&utm_medium=badge&utm_campaign=badge-clipcmd" target="_blank" rel="noopener noreferrer">
    <img src="https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1307478&theme=light&t=1794669194641" alt="clipcmd - Copy past made easier from terminals | Product Hunt" width="250" height="54" />
  </a>
</p>

<p align="center">
  Copy buttons after every terminal command: the command, its output, or both — in one click.
</p>

<p align="center">
  <a href="https://github.com/Djain912/clipcmd/actions/workflows/ci.yml"><img src="https://github.com/Djain912/clipcmd/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/clipcmd"><img src="https://img.shields.io/npm/v/clipcmd" alt="npm"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=djain912.clipcmd"><img src="https://img.shields.io/badge/VS%20Code-extension-007ACC" alt="VS Code Marketplace"></a>
  <a href="https://djain912.github.io/clipcmd/"><img src="https://img.shields.io/badge/website-djain912.github.io%2Fclipcmd-38BDF8" alt="Website"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-yellow.svg" alt="MIT"></a>
</p>

<p align="center">
  <a href="https://hol.org/guard/extensions/mcp.clipcmd"><img src="https://img.shields.io/badge/HOL_Guard%20|%20clipcmd-2E5AAC?style=for-the-badge&logo=shield&logoColor=white" width="300" alt="Reviewed by HOL Guard"></a>
</p>

<p align="center">
  <a href="https://glama.ai/mcp/servers/Djain912/clipcmd"><img src="https://glama.ai/mcp/servers/Djain912/clipcmd/badges/card.svg" width="480" alt="clipcmd MCP server on Glama"></a>
  &nbsp;
  <a href="https://mcprush.com/to/clipcmd-mcp?ref=badge"><img src="https://mcprush.com/badge/clipcmd-mcp/card.svg" alt="clipcmd MCP server"></a>
</p>

<p align="center">
  The MCP server is listed on <a href="https://glama.ai/mcp/servers/Djain912/clipcmd">Glama</a> and <a href="https://mcprush.com/to/clipcmd-mcp?ref=badge">MCP Rush</a>, and its <a href="https://hol.org/guard/extensions/mcp.clipcmd">HOL Guard extension</a> is reviewed and merged.
</p>

<p align="center">
  <img src="docs/demo.gif" width="960" alt="clipcmd in 29 seconds: an AI agent reads 7,138 tokens of test log to find one failing line; then the copy buttons, Alt+Shift+C, [→ AI] sending the failure to Claude Code, the MCP server cutting it to 338 tokens with search_output, and clipcmd init for every agent and shell">
  <br>
  <a href="https://github.com/Djain912/clipcmd/raw/main/docs/clipcmd-launch.mp4"><b>▶ Download the 29-second video with sound (MP4, 3.3 MB)</b></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/clipcmd"><img src="https://img.shields.io/badge/Step%201-Install%20the%20npm%20package-CB3837?style=for-the-badge&logo=npm&logoColor=white" alt="Step 1: install the clipcmd npm package"></a>
  &nbsp;
  <a href="https://marketplace.visualstudio.com/items?itemName=djain912.clipcmd"><img src="https://img.shields.io/badge/Step%202-Install%20the%20VS%20Code%20extension-007ACC?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0id2hpdGUiIGQ9Ik0yMC41IDExSDE5VjdjMC0xLjEtLjktMi0yLTJoLTRWMy41QzEzIDIuMTIgMTEuODggMSAxMC41IDFTOCAyLjEyIDggMy41VjVINGMtMS4xIDAtMS45OS45LTEuOTkgMnYzLjhIMy41YzEuNDkgMCAyLjcgMS4yMSAyLjcgMi43cy0xLjIxIDIuNy0yLjcgMi43SDJWMjBjMCAxLjEuOSAyIDIgMmgzLjh2LTEuNWMwLTEuNDkgMS4yMS0yLjcgMi43LTIuNyAxLjQ5IDAgMi43IDEuMjEgMi43IDIuN1YyMkgxN2MxLjEgMCAyLS45IDItMnYtNGgxLjVjMS4zOCAwIDIuNS0xLjEyIDIuNS0yLjVTMjEuODggMTEgMjAuNSAxMXoiLz48L3N2Zz4%3D" alt="Step 2: install the clipcmd VS Code extension"></a>
</p>

> [!IMPORTANT]
> **clipcmd comes in two parts — install both:**
>
> 1. **The `clipcmd` package from npm** — the command, the background daemon and the shell hooks. It puts the buttons under every command, in every terminal: `npm install -g clipcmd`, then `clipcmd init`.
> 2. **The clipcmd extension for VS Code** — makes `[COPY OUTPUT]` and `[COPY BOTH]` work in VS Code's terminal (without it, VS Code only shows `[COPY CMD]` and `[+]`): [install from the Marketplace](https://marketplace.visualstudio.com/items?itemName=djain912.clipcmd), or search **clipcmd** in the Extensions view.

Every developer has copied a command and its output into an issue, a chat or a doc by dragging the mouse over the terminal. clipcmd puts clickable buttons under every command instead:

- **`[COPY CMD]`** — the command line
- **`[COPY OUTPUT]`** — what it printed, as clean plain text (no colors, progress bars at their final state, wrapped lines joined)
- **`[COPY BOTH]`** — `$ command` and its output, ready to paste
- **`[+]`** — collect several commands and their output into one clipboard entry
- **`[→ AI]`** — send the command and its output to your AI agent: typed into Claude Code, Codex, Gemini CLI, ... running in another tab, or into VS Code's chat, ready to send (secrets hidden)

And your AI agents can read your terminal themselves: `clipcmd init` adds clipcmd's MCP server to Claude Code, Claude Desktop, VS Code, Cursor, Windsurf, JetBrains IDEs, Codex and Gemini CLI, so you can just ask *"why did my build fail?"*.

The line starts with a green **✓** or a red **✗ exit 1**, so you can see at a glance which command failed, and **Alt+Shift+C** copies the last output without touching the mouse.

Works in **PowerShell** (5.1 and 7), **bash** (including Git Bash), **zsh** and **fish** on **Windows, macOS and Linux** — in Windows Terminal, VS Code, iTerm2, GNOME Terminal, WezTerm, kitty and any other terminal with [clickable links](cli/README.md#terminal-compatibility).

> **Claude desktop app:** its terminal shows only `[COPY CMD]` and `[+]`. Type `clipcmd shell` there to get all the buttons ([why](cli/README.md#troubleshooting)).

## Quick start

You need [Node.js](https://nodejs.org) 20 or newer (`node -v` tells you which one you have).

| Part | What it does | Install |
|---|---|---|
| **npm package** `clipcmd` | The buttons, in every terminal | `npm install -g clipcmd`, then `clipcmd init` |
| **VS Code extension** `djain912.clipcmd` | `[COPY OUTPUT]` and `[COPY BOTH]` in VS Code's terminal | [Marketplace](https://marketplace.visualstudio.com/items?itemName=djain912.clipcmd), or `code --install-extension djain912.clipcmd` |

1. **Install the npm package:**

   ```bash
   npm install -g clipcmd
