<!--
  Every image below MUST use an absolute https URL. VS Code's extension details
  view and the Marketplace both render this file detached from the repository,
  so a relative path like images/icon.png resolves against nothing and shows as
  a broken-image placeholder.
-->
<p align="center">
  <img src="https://lorikeetsecurity.com/talon/assets/images/lory/lory-avatar.png?v=4" width="120" alt="Lory">
</p>

<h1 align="center">Lory</h1>

<p align="center"><strong>Security review while you write, not three weeks after you ship.</strong></p>

<p align="center">
  <img src="https://img.shields.io/badge/status-production-20c997" alt="production">
  <img src="https://img.shields.io/badge/release-v1.3.0-ba5663" alt="v1.3.0">
  <img src="https://img.shields.io/badge/vscode-%5E1.85-007acc" alt="vscode ^1.85">
  <img src="https://img.shields.io/badge/license-MIT-20c997" alt="MIT">
</p>

---

Lory is [Lorikeet Security](https://lorikeetsecurity.com)'s AI security analyst. This
extension puts it in your editor: it reads the file you are working on and marks the
lines that carry a vulnerability, as you write them.

Findings land as ordinary editor diagnostics. They squiggle in the gutter, count in the
Problems panel, and carry a quick fix. There is no separate panel to check and no scan to
remember to run.

## What it catches

Injection reachable from user input (SQL, OS command, template, deserialization, path
traversal, XXE), hardcoded secrets and private keys, missing authorisation on sensitive
handlers, broken crypto and predictable randomness, unsafe DOM sinks, SSRF, insecure
direct object references, and unsafe framework, container, and cloud configuration.

It deliberately does **not** report style, formatting, naming, or performance. A security
marker on a style nit teaches you to ignore security markers.

## Install & Activation

Search **Lory** in the Extensions view, or:

```
ext install LorikeetSecurity.lory
```

### Activation & Authentication

Every review is authenticated with your Lorikeet Security account; there is no anonymous mode.

1. Open the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`).
2. Run **`Lory: Sign In via Lorikeet SSO`**, or **`Lory: Set Access Token`** and paste an
   `lkmcp_...` token from your [Lorikeet Security MCP Settings](https://lorikeetsecurity.com/talon/dashboard/mcp).

The **Get started with Lory** walkthrough (Help > Get Started) covers the same steps.

## How it works

```
        you type
            │
            ▼
  debounce (1.5s, configurable)
            │
            ▼
  the active file  ──HTTPS──▶  lorikeetsecurity.com (Lory review API)
                                            │
                                            ▼
                                   Lory, running the code-review
                                   and findings-format skills
                                            │
            ┌───────────────────────────────┘
            ▼
  findings stream back, one at a time
            │
            ▼
  anchored to lines · filtered · rendered as diagnostics
```

Every line sent is numbered before it reaches the model, so a finding points at the
statement that causes it rather than a line the model counted to. Findings whose line
number falls outside the reviewed range are discarded rather than moved to the nearest
line: a marker on innocent code is worse than a marker you never saw.

Reviews are cached by content hash. Editing a comment and pressing save does not spend a
request, and neither does switching tabs and back.

## Using it

| | |
|---|---|
| **Activity Bar** | Click the **Lory Security** icon in the Activity Bar to browse open findings, scanned assets, and account status. |
| **Workspace Scan** | Run `Lory: Scan Workspace for Security Vulnerabilities` from the Command Palette or the Activity Bar toolbar. |
| **Changed files** | `Lory: Scan Uncommitted Changes` reviews the files Git reports as staged, modified, or untracked. |
| **Files and folders** | Right-click in the Explorer, then *Scan with Lory*. Folders are scanned recursively. |
| **See a finding** | Hover the squiggle, check the Problems panel, or navigate via the Lory Security TreeView. |
| **Preview a fix** | `Ctrl/Cmd + .` on the line, then *Lory: preview fix diff*. Opens side-by-side comparison before applying. |
| **Apply a fix** | `Ctrl/Cmd + .`, then *Lory: apply fix*. Lory first checks the code still matches what it reviewed; if you have edited it since, it asks you to scan again instead of overwriting the wrong lines. |
| **Understand it** | `Ctrl/Cmd + .`, then *Lory: explain*. Opens the full write-up with the CWE reference and buttons to apply, preview, or ignore. |
| **Mark as false positive** | `Ctrl/Cmd + .`, then *Lory: mark as false positive*. Adds a `lory-ignore` comment recording your reason. Nothing is sent to Lorikeet; *Copy Details* puts a plain-text summary (no code) on your clipboard if you want to pass it on. |
| **Silence it** | `Ctrl/Cmd + .`, then *Lory: ignore this finding*. Inserts a `lory-ignore` comment. |
| **Review a fragment** | Select the lines, right click, *Lory: Scan Selection*. Preserves findings outside the selection. |
| **Chat with `@lory`** | Open VS Code Chat and type `@lory /scan`, `@lory /explain`, or `@lory /fix` to ask about findings or CWEs in the active file. |
| **Export SARIF** | Run `Lory: Export SARIF Report` (`lory.exportSarif`) to save findings as SARIF v2.1.0 for GitHub Code Scanning or CI/CD. |
| **Offline fallback** | When unauthenticated or offline, `lory.offlineFallback` runs local zero-dependency checks (secrets, injection, XSS, TLS, HTTP URLs) tagged `[offline]`. |
| **Keyboard shortcut** | Press `Ctrl+Shift+L` (`Cmd+Shift+L` on macOS) to scan the active file. |

### Dedicated Activity Bar (Lory Security)

Lory features a dedicated Activity Bar view container with three specialized trees:
- **Open Findings**: Categorized by severity (**Critical**, **High**, **Medium**, **Low**, **Info**), with the total on the Activity Bar badge. Click any finding to jump to it. Findings stay listed when you close the file.
- **Scanned Assets & Files**: Each reviewed file and its state: **Clean**, a finding count, or **Scan failed**. A file is only shown as Clean when its review actually completed.
- **Account & Subscription**: Sign-in status and the email, organization, and plan the server reports for your token.

### Repository Policies (`.loryignore` and `.lorikeet.json`)

Lory honors policy files committed at the root of each workspace folder. In a multi-root
workspace each folder's files apply only to that folder. Edits take effect immediately.
- **`.loryignore`**: Patterns to exclude from reviews, in `.gitignore` syntax: `#` comments,
  globs, `dir/` for directories, `/path` anchored to the folder root, bare names matching at
  any depth, and `!pattern` to re-include something an earlier line excluded.
- **`.lorikeet.json`**: Mirror team CLI configurations across developers:
  ```json
  {
    "exclude": ["dist/**", "fixtures/**"],
    "languages": ["typescript", "python", "go"],
    "minimumSeverity": "medium",
    "minimumConfidence": "low"
  }
  ```

### Authentication & Single Sign-On (SSO)

Lory connects to your active Lorikeet Security subscription using secure loopback OAuth 2.1 or access tokens:
- **One-Click In-IDE Sign In**: Run **`Lory: Sign In via Lorikeet SSO`**. Spawns a local loopback server (`127.0.0.1:54321`), opens your browser to authorize Lorikeet SSO, and saves the session. SSO access tokens last an hour; Lory renews them in the background with the refresh token, so you stay signed in.
- **Manual Token Entry**: Run **`Lory: Set Access Token`** and paste an `lkmcp_...` token issued from your [MCP Server Settings](https://lorikeetsecurity.com/talon/dashboard/mcp). Lory checks the token with the server before saving it.
- **Secure SecretStorage**: Tokens and credentials are stored in VS Code's encrypted OS keychain, never written in plaintext `settings.json`.

### Ignore comments

```js
// lory-ignore  the id is an internal enum, not user input
db.query(`SELECT * FROM t WHERE kind='${KIND}'`);
```

`lory-ignore` and `lory-ignore-next-line` both silence the following line, and either
also works at the end of the offending line. `lory-ignore-file` anywhere in the first 20
lines skips the whole file. Adding or removing a comment updates the squiggles straight
away, whatever `lory.scanOn` is set to.

## Settings

| Setting | Default | |
|---|---|---|
| `lory.enable` | `true` | Turn the extension off for a folder or workspace. |
| `lory.scanOn` | `type` | `type` reviews after you pause and on save, `save` only on save, `manual` only on command. |
| `lory.debounceMs` | `1500` | How long to wait after the last keystroke. |
| `lory.minimumSeverity` | `low` | Hide findings below this severity. |
| `lory.minimumConfidence` | `low` | Set to `high` to see only defects visible in the reviewed lines. |
| `lory.languages` | 25 languages | Which language ids get reviewed. |
| `lory.exclude` | deps, builds, minified | Globs that are never sent. |
| `lory.maxFileLines` | `1500` | Files longer than this are skipped; scan a selection instead. Files over 64 KB are skipped too (the server's limit). |
| `lory.stream` | `true` | Render findings as they arrive. |
| `lory.timeoutMs` | `60000` | Give up on a review after this long, in milliseconds (5,000 to 180,000). |
| `lory.baseUrl` | lorikeetsecurity.com | Point at a self-hosted instance (`https://` required; `http://localhost` allowed for local dev). |
| `lory.offlineFallback` | `true` | Run local static checks (`[offline]`) when unauthenticated or the server is unreachable. |

`lory.scanOn`, the filters, `lory.languages`, and `lory.exclude` are all resource-scoped,
so a monorepo can review its services and ignore its generated clients.

## What leaves your machine

**Reviewing code means uploading it.** The extension asks before the first review and
does nothing until you agree. `Lory: Reset Code-Sharing Consent` revokes it. In a
workspace you have not trusted, Lory does not review automatically, and batch scans ask
for confirmation first.

Sent, per review:

- the text of the file or selection being reviewed
- its **base** filename, never its path
- its language id
- your access token, which identifies your account and subscription

Not sent, ever: any other file, your repository, its git history, its remotes, other
credentials, or your workspace layout. Automatic reviews read only files you have open;
batch scans read the files you asked them to scan.

Nothing is retained after the review returns. If a path must never be uploaded, put it in
`lory.exclude` and it is skipped before any request is built.

## Limits

**It reviews a fragment, not a system.** It usually cannot see the caller, your
middleware, or your ORM's escaping, so it states the precondition and marks its
confidence rather than guessing. Filter on `lory.minimumConfidence` if you want only what
is provable from the lines on screen.

**It is an assistant, not an audit.** It finds defects that are visible in source. It does
not prove exploitability, and a clean file is not a certified one. For an actual
assessment, Lorikeet runs [penetration tests](https://lorikeetsecurity.com) that a human
reviews and signs.

**Requests are rate limited per access token**, according to your plan. If you hit the
limit, raise `lory.debounceMs` or switch `lory.scanOn` to `save`. Batch scans pause and
resume when the server asks them to wait.

## Managing Your Credentials
- Run **Lory: Sign In via Lorikeet SSO** to authenticate via your browser.
- Run **Lory: Set Access Token** to save or rotate your token.
- Tokens are stored securely in VS Code's encrypted `SecretStorage`, never in plaintext `settings.json`.
- Run **Lory: Open Lorikeet Dashboard & API Keys** to jump directly to your account.

## Development

```bash
npm install
npm run watch      # esbuild, rebuilds on change
# then press F5 in VS Code to launch the Extension Development Host

npm run check      # tsc --noEmit && eslint
npm test           # node --test, no editor required
npm run package    # produces lory-<version>.vsix
```

`npm test` runs every `src/*.test.ts` on plain Node; no editor is needed and no request
leaves the machine:

| | |
|---|---|
| [src/client.test.ts](src/client.test.ts) | Review client against a local HTTP server |
| [src/glob.test.ts](src/glob.test.ts) | Exclusion matching |
| [src/pkce.test.ts](src/pkce.test.ts) | PKCE and the SSO callback page |
| [src/policy.test.ts](src/policy.test.ts) | `.loryignore` and `.lorikeet.json` parsing |
| [src/sse.test.ts](src/sse.test.ts) | Server-sent event parsing |
| [src/types.test.ts](src/types.test.ts) | Finding validation |
| [src/qa-regression.test.ts](src/qa-regression.test.ts) | Protocol and parser edge cases |
| [src/qa-fixes.test.ts](src/qa-fixes.test.ts) | Regression tests for the pure-module fixes in 1.2.0 |
| [src/qa-modules.test.ts](src/qa-modules.test.ts) | Every `vscode`-dependent module, against an in-process mock of the VS Code API |
| [src/sarif.test.ts](src/sarif.test.ts) | SARIF v2.1.0 export serialization |
| [src/offline.test.ts](src/offline.test.ts) | Zero-dependency offline fallback static rules |

| | |
|---|---|
| [src/extension.ts](src/extension.ts) | Activation, commands, TreeView, Chat & provider wiring |
| [src/chat.ts](src/chat.ts) | `@lory` interactive Chat Participant (`/scan`, `/explain`, `/fix`) |
| [src/sarif.ts](src/sarif.ts) | SARIF v2.1.0 report builder (`lory.exportSarif`) |
| [src/offline.ts](src/offline.ts) | Local static fallback rules (`lory.offlineFallback`) |
| [src/analyzer.ts](src/analyzer.ts) | Debounce, cache, cancellation, rendering, aggregate metrics |
| [src/workspace.ts](src/workspace.ts) | Workspace crawler, concurrency pool, multi-file batch reviewer |
| [src/treeview.ts](src/treeview.ts) | Dedicated Activity Bar TreeViews: Findings, Assets, Account |
| [src/auth.ts](src/auth.ts) | In-IDE loopback SSO authentication server and token storage |
| [src/pkce.ts](src/pkce.ts) | RFC 7636 PKCE generator, CSRF state, and token exchange |
| [src/policy.ts](src/policy.ts) | .loryignore and .lorikeet.json policy parsers |
| [src/policyStore.ts](src/policyStore.ts) | Workspace policy file watcher and cache |
| [src/diff.ts](src/diff.ts) | Fix diff preview, verified fix application, local false-positive suppression |
| [src/explain.ts](src/explain.ts) | Explain Finding webview panel ([src/explainHtml.ts](src/explainHtml.ts) renders it) |
| [src/lines.ts](src/lines.ts) | Moving findings with edits and verifying reviewed code before a fix |
| [src/client.ts](src/client.ts) | HTTP and streaming against the review endpoint |
| [src/sse.ts](src/sse.ts) | Server-sent event parsing |
| [src/diagnostics.ts](src/diagnostics.ts) | Findings to diagnostics, anchoring, suppression |
| [src/actions.ts](src/actions.ts) | Code actions: quick fixes, diff preview, ignore, false positive |
| [src/config.ts](src/config.ts) | Settings, filters, scan eligibility, policy integration |
| [src/glob.ts](src/glob.ts) | Exclusion matching |

## Legal

Use this on code you are authorised to review. Findings are advisory and reviewing code
with it does not constitute a penetration test, a security audit, or a compliance
attestation.

## License

MIT. See [LICENSE](LICENSE).
