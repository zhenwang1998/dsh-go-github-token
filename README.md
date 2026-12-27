# dsh-go GitHub Token

**English** · [简体中文](README.zh-CN.md)

[![npm](https://img.shields.io/npm/v/dsh-go-github-token.svg)](https://www.npmjs.com/package/dsh-go-github-token)

Store a GitHub personal access token once on your phone, then let **every model in every conversation** call the GitHub REST API through a single `github_api` tool.

This is a native plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and its phone app **dsh-go**. The token is entered inside a panel on the conversation details **Plugins** tab — nothing is added above the composer and the plugin never asks for clipboard or draft access — and the tool itself is registered at the host level, so it is available in any session, with any agent preset, on any model.

## Why it is built this way

- **One token, every conversation.** The value is stored as the `GITHUB_TOKEN` credential in the device credential store (`~/.dsh/.credentials.yaml`, mode `0600`). It never appears in configuration or in the session log, and a new session picks it up without any setup.
- **The model never sees the secret.** It only sees the tool. The plugin resolves the token per call, so rotating it takes effect immediately and no restart is needed.
- **Validate before saving.** The panel checks the token shape, then calls `GET /user`; only a token GitHub accepts is stored. Nothing is ever sent to GitHub as a "candidate credential" otherwise.
- **Fail closed with advice.** Without a token, `github_api` refuses to call GitHub and returns an instruction the model can relay to you, instead of an anonymous request that silently loses scopes.

## Requirements

- DeepSeek Harness `>=0.2.1-rc.2 <0.3.0` or `>=0.3.0-alpha.1 <0.4.0` (built and checked against `0.3.0-rc.1`).
- For the token panel with an editable field: the dsh-go app with the native plugin bridge (`/etc/dsh-app/runtime.json` present, bridge `0.4.0`) and view v2 support; checked against app `1.9.2`. Older apps keep a read-only panel.
- On a plain Harness profile (web or desktop) the `github_api` tool still works; only the native token UI is absent, so set `GITHUB_TOKEN` in the credential store or the environment yourself.

## Install

```sh
git clone https://github.com/zane-oc/dsh-go-github-token.git
dsh plugin --profile web add ./dsh-go-github-token
```

The install links the directory into the profile, so do not move or delete the clone afterwards. There is a published package too:

```sh
dsh plugin --profile web add dsh-go-github-token
```

It contains the same six files: `lib/index.js`, `cordis.patch.yml`, both READMEs, `LICENSE` and `package.json`. A new bundle takes effect when the profile recomposes; if the panel does not show up, restart the engine once (dsh-go: **Engine** page → restart). Python is not required.

## Save the token

1. Create a personal access token on GitHub: a classic token with `repo` and `read:org`, or a fine-grained token scoped to the repositories you want.
2. Open the conversation details, switch to the **Plugins** tab, and open **GitHub token** (also reachable from **All features**).
3. Paste the token into the field and tap **Save token**. The plugin validates it with `GET /user` and stores it only when GitHub accepts it; the field is cleared afterwards and the panel shows `Connected · <login>`.
4. Never paste the token into the chat itself — the conversation log is not the credential store.

The same panel shows one of four states — `Connected`, `Token rejected`, `Saved, GitHub unreachable`, `Not set` — plus the account, where the token is stored, and **how many REST calls are left in the current hour** (for example `4,321 / 5,000`, with the reset time). The quota comes from `GET /rate_limit`, which does not spend quota, and refreshes when you open the panel, save a token, or run **Test connection**. Above the field sit **Get token on GitHub** (opens the classic PAT creation page after confirmation) and **AI-guided setup** (fills the composer with a full walkthrough prompt, never sent automatically). Below the field sit **Test connection** and **Clear token**; clearing takes effect immediately, with a one-line impact warning above the buttons. Editable panel fields need dsh-go with view v2; on an older app the panel stays read-only and says so.

## Use it

Once a token is stored, just ask:

- “List the open pull requests in `deepseek-ai/deepseek-harness`.”
- “Open an issue titled ‘Docs: fix install path’ in my repo and assign it to me.”
- “Read `.github/workflows/ci.yml` from `owner/repo` and explain the matrix.”
- “Search GitHub for issues mentioning `dsh-go` and summarize the top five.”

The model calls `github_api` and reads the HTTP status, the parsed body and the rate-limit headers.

## Tool reference

### `github_api`

| Parameter | Required | Description |
| --- | --- | --- |
| `path` | yes | REST path starting with `/`, e.g. `/repos/owner/repo/issues`; a full `https://api.github.com/…` URL is also accepted |
| `method` | no | `GET` (default), `POST`, `PATCH`, `PUT`, `DELETE`, `HEAD` |
| `query` | no | Query parameters, e.g. `{ "state": "open", "per_page": 10 }` |
| `body` | no | JSON body for `POST` / `PATCH` / `PUT` |

Returns `status`, `ok`, the parsed `data` (or raw `text` for non-JSON responses), `rateLimit` (`limit`, `remaining`, `used`, `reset`, `resource`), and the `link` pagination header. Bodies above roughly 24 KB are truncated with a hint to narrow the request. `401`, `403`, `404`, `409`, `422`, `429` carry a short hint about the likely cause and the next step.

## Security notes

- The token is stored in the harness credential store, not in `cordis.patch.yml`, not in this repository, and not in the conversation log.
- The plugin declares no clipboard or draft access at all; the only token it ever sees is the one you type or paste into its panel field, and it is cleared from the field after saving.
- The app has no password-style input, so treat the token field like any other text field: paste, save, done.
- **Clear token** removes the credential; models in every conversation then fail closed until you save a new one.

## Limits

- One account at a time (`GITHUB_TOKEN`). Multiple named tokens are not implemented yet.
- REST only; GraphQL is not wired up (use the REST equivalent).
- `api.github.com` only; GitHub Enterprise Server is not supported.
- The quota shown is the token's core bucket (5000 requests/hour for a personal token). Search endpoints use a separate, much smaller bucket (30 requests/minute); a `403`/`429` from search is that bucket, not the displayed one.
- The environment fallback (`GITHUB_TOKEN` / `GH_TOKEN`) is used only when the host has no credential store.

## Layout

```
package.json        manifest: dsh.bundle patch + dshGo native surfaces
cordis.patch.yml    inserts the plugin row
lib/index.js        github_api registration, token handlers, panel
```

## Uninstall

```sh
dsh plugin --profile web remove dsh-go-github-token
```

Clear the token from the panel first if you want the credential gone as well, then delete the clone.

## License

MIT. See [LICENSE](LICENSE).

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
