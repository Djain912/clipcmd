# Releasing

Releases are published by the [Release workflow](.github/workflows/release.yml) when a version tag is pushed. It runs the full test suite first, then publishes.

## One-time setup

Add these repository secrets (**Settings → Secrets and variables → Actions**):

| Secret | What | Where to get it |
|---|---|---|
| `NPM_TOKEN` | npm access token that can publish `clipcmd` | npmjs.com → your avatar → **Access Tokens** → **Generate New Token** (granular): **Read and write** for `clipcmd`, with publishing allowed without 2FA. Write tokens expire: note the date |
| `VSCE_PAT` | Azure DevOps personal access token for the `djain912` publisher | [Create the publisher](https://marketplace.visualstudio.com/manage/createpublisher) `djain912`, then a PAT in Azure DevOps with scope **Marketplace → Manage** and organization **All accessible organizations** |

Without a secret, the matching publish step is skipped. `VSCE_PAT` is not set today, so the extension is uploaded by hand (see [Manual publishing](#manual-publishing)).

## Cutting a release

The CLI and the extension are versioned separately. Tags pick what gets released:

| Tag | Publishes |
|---|---|
| `v1.2.3` | both: the CLI to npm and the extension to the Marketplace (both `package.json` versions must be `1.2.3`) |
| `cli-v1.2.3` | only the CLI |
| `vscode-v1.2.3` | only the extension |

1. Update `version` in `cli/package.json` and/or `vscode-extension/package.json` (`npm version 1.2.3 --no-git-tag-version` also updates `package-lock.json`).
2. Move the `Unreleased` entries in each `CHANGELOG.md` under the new version.
3. Commit and push `main`, and wait for CI to pass. The zsh and fish hook tests only run in CI (Linux and macOS), so a change can pass on Windows and fail there.
4. Tag and push the tag:

   ```bash
   git tag cli-v1.2.3
   git push origin cli-v1.2.3
   ```

5. Watch the Release workflow: tests on Linux, macOS and Windows, then npm (with [provenance](https://docs.npmjs.com/generating-provenance-statements)), a GitHub Release, and the CLI's [MCP Registry](https://registry.modelcontextprotocol.io) listing from `server.json` (its versions are set from the tag; GitHub sign-in, no secret). It publishes nothing if a tag does not match its `package.json` version or a test fails. If GitHub found no runner for a test job, use **Re-run failed jobs**: the re-run publishes and updates the GitHub Release.
6. Check: `npm view clipcmd version` (the registry can take a few minutes to show it).

If nothing reached npm, a failed release can be retried with the same version: delete the tag (`git push origin :cli-v1.2.3`, `git tag -d cli-v1.2.3`), fix, tag again.

## Manual publishing

The extension, while `VSCE_PAT` is not set:

```bash
cd vscode-extension && npm test && npm run package
```

Then upload the `.vsix` on the [publisher page](https://marketplace.visualstudio.com/manage/publishers/djain912) (**...** next to clipcmd → **Update**). Do not push a `vscode-v*` tag for a version you uploaded by hand: the workflow would try to publish it again.

The CLI, if the workflow cannot run:

```bash
cd cli && npm test && npm publish --provenance
```
