# Changelog

All notable changes to this extension are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.3.0] - 2026-12-27

Resolves QA and gap-analysis issues (#19 to #28) and adds `@lory` Chat, SARIF v2.1.0 export, and offline static fallback checks.

### Added
- Interactive `@lory` VS Code Chat Participant (`/scan`, `/explain`, `/fix`) in `src/chat.ts` (#27).
- `Lory: Export SARIF Report` (`lory.exportSarif`) producing SARIF v2.1.0 output in `src/sarif.ts` (#27).
- Local zero-dependency `lory.offlineFallback` checks (`[offline]`) in `src/offline.ts` when unauthenticated or offline (#27).
- Default `Ctrl+Shift+L` / `Cmd+Shift+L` keybinding for `lory.scanFile` (#28).

### Fixed
- `Lory: Scan Selection` now merges findings within the selected line range instead of overwriting the entire file (#20).
- Enforced `https://` validation on `lory.baseUrl` (allowing `http://localhost`, `127.0.0.1`, `[::1]` for local dev) (#21).
- Workspace scans now allow `.loryignore` `!` negation for `vendor`/`dist`/`build`/`out`, warn when `MAX_FILES` is hit, and retry HTTP `429` bursts with `Retry-After` / exponential backoff (#22, #24).
- Account view displays server-reported `plan`/`tier` (falling back to `Active`), hides the Sign In icon when signed in, and catches `ExplainPanel` / `openExternal` failures (#23, #26, #28).
- Aligned branding to Lorikeet Security, removed PTaaS upsells, and wired `bump_version` in `publish.yml` (#19, #25).

## [1.2.0] - 2026-12-04

Fixes the issues from the 2026-12-03 QA review (GitHub issues #1 to #18) and adds
batch scanning of changed files and Explorer selections.

### Security
- Hardened the SSO sign-in callback page: every value is escaped, the page is served
  with a strict Content-Security-Policy, and a callback that does not carry the
  sign-in's own state is ignored.
- SSO sign-in no longer stores anything when the code exchange fails; it used to keep
  the one-time authorization code as if it were an access token (#1).
- Automatic reviews are paused in untrusted workspaces, and batch scans there ask first (#17).

### Added
- **Scan Uncommitted Changes** reviews the files Git reports as staged, modified, or
  untracked (#17).
- **Scan with Lory** in the Explorer context menu, for files and folders (#17).
- Explain Finding opens one panel with Apply Fix, Preview Diff, Ignore, and Mark as False
  Positive buttons. It replaces the untitled Markdown document and preview tab (#16).
- A finding-count badge on the Activity Bar, welcome content in empty views, a
  **Get started with Lory** walkthrough, and a monochrome Activity Bar icon (#14).
- `.loryignore` supports `!` negation, and bare names also match directories, as in
  `.gitignore` (#18).
- Regression tests for every issue above. The VS Code-dependent modules run against an
  in-process mock of the VS Code API (#13).

### Changed
- SSO sessions renew themselves: Lory keeps the refresh token and renews the one-hour
  access token before it expires, or after a 401, instead of failing an hour after
  sign-in (#2).
- Manually entered tokens are checked with the server before they are saved. The Account
  view shows the email, organization, and plan the server reports, and no longer fills
  in placeholder values (#15).
- **Report False Positive** is now **Mark as False Positive**. Lorikeet has no endpoint
  for these reports yet, so it no longer opens a page that ignored the report and then
  thanked you. It adds a `lory-ignore` comment recording your reason, and *Copy Details*
  copies a plain-text summary (no code) for anyone who wants to pass it on (#3).
- Settings, `.loryignore`, and `.lorikeet.json` changes apply immediately to every file
  with findings, without a reload. Each workspace folder uses only its own policy files.
  Quick fixes work for languages added after startup (#9).

### Fixed
- Closing a file, or VS Code closing one a workspace scan opened, no longer removes its
  findings or marks it Clean (#4).
- Workspace scans stop when the token is rejected and back off when rate limited.
  Binaries are skipped before they are opened. Counts reflect what is actually shown,
  and a scan with failures is never reported as clean. Failed files show as
  **Scan failed** (#5).
- Apply Fix finds the reviewed code where it is now, and refuses (asking for a rescan)
  if that code was edited, instead of overwriting whatever sits at the old line
  numbers. Diff previews are released however the prompt is dismissed (#6).
- A review that times out or drops mid-stream reports a proper error and puts back the
  findings shown before it, rather than leaving a partial list (#7).
- Files over the server's 64 KB limit are skipped locally with a clear message, and a
  selection inside a large file can be scanned (#8).
- The status bar follows the active file. It shows when consent or a token is missing,
  and never another file's count (#10).
- The Apply Fix quick fix no longer opens an empty Output panel. Findings follow edits,
  and an inserted `lory-ignore` takes effect immediately in every `lory.scanOn` mode (#11).
- README: removed the anonymous-scanning claims, documented `lory.timeoutMs`, and listed
  every test module (#12).
- Smaller fixes (#18):
  - The SSO loopback server closes keep-alive connections.
  - Abort listeners are released when a request settles.
  - The token-changed event fires once per change.
  - The last bytes of a stream are decoded.
  - `lory-ignore-file` past line 20 no longer silences the next line.
  - Code fences in tooltips survive backticks in a fix.
  - Findings sort by file, then line.
  - Tree views release their listeners.
  - Links follow `lory.baseUrl`.
  - Commands invoked without a target explain what they need.

## [1.1.0] - 2026-10-28

Major enterprise feature release closing benchmark capabilities against commercial AppSec extensions.

### Added
- **Workspace & Multi-File Scanning**: Added `lory.scanWorkspace` command to crawl and batch-review repository files with concurrency pooling (3–5 workers) and aggregate progress reporting.
- **Dedicated Activity Bar Container**: Registered the `Lory Security` view container in the VS Code Activity Bar with three comprehensive views:
  - **Open Findings**: Categorized by severity (Critical, High, Medium, Low, Info) with line anchoring, CWE badges, and click-to-navigate.
  - **Scanned Assets & Files**: Project asset inventory displaying review status (Clean ✓ or vulnerability count).
  - **Account & Subscription**: Live display of account status, active plan, user email, and quick-action authentication controls.
- **Seamless In-IDE SSO OAuth Authentication**: Added `lory.login` command executing an ephemeral loopback OAuth listener (`127.0.0.1:54321` with dynamic port fallback) with PKCE and CSRF defense matching `lory login`.
- **Side-by-Side Diff Preview**: Introduced `lory.previewFix` to preview AI suggested fixes in VS Code's native diff editor before applying changes.
- **Policy & Ignore File Support**: Automatic parsing of `.loryignore` and `.lorikeet.json` configuration files in workspace roots, mirroring `lory-cli` policy rules.
- **False Positive Reporting**: Added `lory.reportFalsePositive` quick fix and TreeView action routing feedback directly to the Lorikeet PTaaS triage queue.

## [1.0.0] - 2026-10-28

Production release. Deprecates the unauthenticated free tier and requires an active Lorikeet Security account with a valid access token or commercial subscription.

### Changed
- Enforced authentication: Lory code reviews now require an active Lorikeet Security access token (`lkmcp_...`). Anonymous unauthenticated scanning is no longer supported.
- Updated status bar to reflect `Activate` / `Sign In` status when no token is present.
- Updated `Lory: Scan Active File` and `Lory: Scan Selection` to prompt for token configuration or subscription when unauthenticated.
- Replaced token rate limiting model with subscription-backed identity verification.
- Added commands `Lory: Open Lorikeet Dashboard & API Keys` and `Lory: View Subscription Plans & Pricing`.
- Bumped version to `1.0.0` and graduated from alpha status to general production availability.

## [0.1.0] - 2026-08-02

First alpha. The review loop works end to end; the settings surface may still
change before 1.0.

### Added

- Security review of the active file by Lory, with findings shown as editor
  diagnostics and in the Problems panel.
- Three triggers, selected by `lory.scanOn`: debounced while typing (default),
  on save, or on the `Lory: Scan Active File` command only.
- Streaming results, so the first finding renders before the review completes.
- Quick fixes on every finding: apply Lory's suggested fix, open a full
  explanation, or insert an ignore comment.
- `lory-ignore` and `lory-ignore-next-line` comments to silence one finding, and
  `lory-ignore-file` to skip a file entirely.
- Severity and confidence floors (`lory.minimumSeverity`,
  `lory.minimumConfidence`) to control how much reaches the Problems panel.
- Path exclusion through `lory.exclude`, defaulting to dependency, build, and
  minified output directories.
- One-time consent prompt before any source leaves the machine, revocable with
  `Lory: Reset Code-Sharing Consent`.
- Status bar item showing review state and the finding count for the active file.
- CWE codes linked to their MITRE definition from the Problems panel.
- Optional `lkmcp_` access token, raising the rate limit from 30/min keyed to your
  IP to 120/min keyed to the token. Set with `Lory: Set Access Token`, held in
  `SecretStorage` rather than settings, and removable with `Lory: Clear Access
  Token`. It grants no data access — this endpoint reads nothing owned by your
  company.
- Rate-limit and rejected-token failures raise a notification at most once until
  the next successful review, so the on-type trigger cannot spam toasts.

[Unreleased]: https://github.com/Lorikeet-Security/vs-code/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/Lorikeet-Security/vs-code/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/Lorikeet-Security/vs-code/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/Lorikeet-Security/vs-code/compare/v0.1.0...v1.0.0
[0.1.0]: https://github.com/Lorikeet-Security/vs-code/releases/tag/v0.1.0
