# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **`ima2 service` on Windows** — `ima2 service install` registers a per-user Task Scheduler logon task (`ima2-server`, no admin rights) that runs a hidden wscript launcher from `%LOCALAPPDATA%\ima2`. The launcher sets `IMA2_SERVICE`, `PATH` and `IMA2_CONFIG_DIR`, logs to `service.out.log` and `service.err.log` under the config dir's `logs`, and starts the server again 2 s after it exits. `status`, `status --runtime`, `stop --service`, `start`, `logs`, `repair`, `uninstall` and `ima2 update` treat the task as they treat launchd and systemd. Windows used to print manual Task Scheduler steps, so the server did not come back after a reboot or a crash.

## [3.26.2] - 2026-10-04

### Added

- **Video sound instructions** — composer presets add one prompt chip for music, ambience, effects or no dialogue. Selection can be replaced, toggled or cleared, persists across model changes/reload, and uses localized labels. The picker fits narrow screens and stays hidden in Node mode, whose prompts are independent. (#364, #371)

### Fixed

- **One OAuth time budget across retries** — readiness, planning, rendering and rate-limit waits share a job deadline, while prepared executions retain the remaining budget across caller retries and concurrent calls. Expiry is `504 OAUTH_IMAGE_TIMEOUT`; explicit cancellation remains `499`. Completed images and local persistence callbacks are preserved. (#351, #370)
- **Composer audio feedback** — unsupported audio drops now explain the limitation instead of suggesting an audio reference was attached. Image attachment and existing video CLI guidance remain available. (#364, #371)
- **Dry-run release safety** — `--dry-run` refuses when dev needs promotion, including when combined with `--promote --approve --yes`. Already-promoted main can still dispatch hosted validation without publishing branches, tags or packages.

### Changed

- Updated the reviewed runtime, lint, node-canvas and CodeQL dependency pins, including MCP SDK, Codex, OpenAI, sharp and XYFlow. (#369)

### Security

- Pinned the browser PPTX dependency tree to `image-size` 2.0.4 and removed its obsolete audit exceptions. The root braces advisory [GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm) retains one evidence-backed exception through 2026-10-17: the inspected application path disables glob parsing, with real-package and dependency-path regression guards. This is not a claim that the vulnerable dependency was removed.

## [3.26.1] - 2026-10-02

### Fixed

- **Desktop update checks find their manifests** — installed apps ask the release GitHub marks Latest, which is the npm release `vX.Y.Z`, for `latest-mac.yml`, but the manifests lived only in `desktop-vX.Y.Z`, so every check ended in a 404 ("Unable to check for updates"). The desktop workflow now copies `latest*.yml` into `vX.Y.Z` with file paths that point at the desktop release assets (`scripts/mirror-desktop-update-manifests.mjs`), which also lets apps from 3.23–3.26 update without a new build.
- **Start hidden applies only at login** — the desktop app used to hide its window on every launch when Start hidden was on. Now only a login launch stays in the menu bar or tray; opening ima2 yourself always shows the window, and a login relaunch of a running app no longer raises it. (#365)
- **Closing the window keeps the server and frees the renderer** — with Keep running on close, closing the window now destroys it instead of hiding it; the server keeps running in the tray and *Open ima2* recreates a window on the live server. *Open ima2* stays available when the server is stopped or failed, because the window offers Start, Restart and the server log. A crashed or killed window reloads itself up to three times a minute. (#365)
- **A failed update install no longer leaves ima2 without a server** — if the installer does not start (an error from the updater, a thrown install call, or, on Windows and Linux, no exit within 15 seconds), the app restarts the server it stopped and shows a retryable error. A quit that was cancelled during update preparation no longer disables the updater. (#365)
- **Stopping the server on Windows** — the desktop app ends the whole server process tree (`taskkill /T /F`) and a stop that cannot end the server reports an error after a bounded wait instead of hanging quit or an update. `ima2 stop` and the desktop app now run the server's own shutdown on Windows too (OAuth helper, MCP connections, database), which a self-sent SIGTERM skipped. (#365)

## [3.26.0] - 2026-09-30

### Added

- **Update notices and `ima2 update`** — an npm install checks the registry for a newer ima2 at most once every 20 hours while the server runs (preview installs follow the `preview` tag) and caches the answer in `~/.ima2/version.json`. Interactive commands such as `ima2 serve`, `ima2 start` and `ima2 status` print one line when an update is waiting, and the web UI shows an update button in the top strip (a floating pill on phones) with the command to run, release notes and Dismiss. `ima2 update` installs the new version globally, restarts the login service or background server it owns and waits until the new version answers; `--check`, `--tag latest|preview`, `--yes` and `--json` are supported. After an update the CLI or the web UI says "ima2 updated to vX" once. `IMA2_DISABLE_UPDATE_CHECK=1` turns the automatic check off.
- **Desktop update states in the menu bar** — the macOS menu bar icon gains a dot while an update is available, downloading or ready (Windows and Linux switch to the update tray icon). The tray menu, app menu, tray popup and the app window show the same state: *Download Update vX*, *Downloading Update vX… n%*, *Restart to Update (vX)*, *Up to date (vX)*. With Auto-update on, the app checks every six hours. After an update relaunch it shows "ima2 updated to vX" once, with a *What's New* link. Installs started from the app window still ask for confirmation.

## [3.25.0] - 2026-09-30

### Added

- **Masked edits keep everything outside the mask** — after a masked edit the server restores the source wherever the mask is opaque and blends soft mask edges, so the model can no longer redraw the area you kept. Transparent source pixels stay transparent, and a result that comes back at another size is fitted to the source first. On by default; turn it off with `IMA2_PRESERVE_OUTSIDE_MASK=0` or `ima2 config set features.preserveOutsideMask false`. Composites run one at a time and sources above 4096 × 4096 keep the provider result; the sidecar records `maskOutsidePreserved` when the lock ran. (#340, thanks @ree9622)
- **GPT OAuth waits out per-minute rate limits** — a transient 429 ("rate limit reached … try again in Ns") on the planner or a render now waits and retries the same request with jitter, while usage, quota and billing limits still fail at once. Each job has one budget shared by the plan and every render: `IMA2_OAUTH_RATE_RETRY_MAX` (5 retries), `IMA2_OAUTH_RATE_RETRY_BASE_MS` (8000), `IMA2_OAUTH_RATE_RETRY_MAX_MS` (45000 per wait), `IMA2_OAUTH_RATE_RETRY_TOTAL_MS` (120000 in total), and no wait runs past the job's generation timeout. A job canceled during a rate limit ends as `499 GENERATION_CANCELED`. (#339, thanks @ree9622)

### Changed

- Tests retry temp-directory cleanup on Windows file locks and give media events 30 seconds (#350).

## [3.24.1] - 2026-09-29

### Changed

- **Releases finish on their own** — a PR merged into dev during a release no longer fails it: the stable publish requires the tag to match and main, dev and preview to contain the release, and the tag job lands the release on dev by fast-forward or merge. `npm run release` pushes the admin-only `desktop-v` tag as soon as the release tag lands, which starts the desktop build.
- **`npm run release -- resume X.Y.Z`** finishes an already-tagged release (dev landing, desktop tag and build, stable publish, Pages) and skips what already landed. `--yes` now answers every prompt.
- Release waits only follow the publish run for their own ref and give a dispatch ten minutes to appear.
- The release dispatches publish.yml on the ref it publishes (`--ref vX.Y.Z`, `--ref preview`), so the package smoke compares the tarball with the release commit even when main has moved on; the smoke reads `PUBLISH_SHA`.
- **Resume finishes an untagged cut** — when a release stops after main and the npm preview proof but before the tag, `npm run release -- resume X.Y.Z` finds the version commit on main, re-checks the preview proof and mints the tag. The npm registry proof window grows from 15 to 35 minutes (publish verify steps 51, release waits 130), since a preview took longer than 15 minutes to appear.
- **Site: the desktop app comes right after the hero** — a new "Desktop app" section under the unchanged hero offers a one-click download for the visitor's OS (resolved from the latest desktop release, with a releases-page fallback), explains what the app adds (bundled server, tray, CLI attach/takeover, macOS updates) with a tray menu built from the real labels, and the header gains a Download link. The download blocks share one mounter.

## [3.24.0] - 2026-09-29

### Added

- **Background runtime from the CLI** — `ima2 start` runs the server in the background, pins its port (a busy port is an error, never a silent hop) and returns once it answers; `ima2 restart` and `ima2 logs [-n N] [-f]` round it out, and `ima2 serve --background` is an alias.
- **`ima2 status --runtime [--json]`** — who runs the server: pid, URL, launcher (`foreground`, `background`, `service`, `desktop`), boot id, service manager and ownership, as a stable `ima2-status/1` document. Exit codes: 0 running, 3 not running, 1 unknown.
- **`ima2 stop --json`** — an `ima2-stop/1` document; `--service` stops a login-service server through launchd/systemd; `--expect-pid` with `--expect-boot` or `--expect-started` refuses unless exactly the approved server runs. `ima2 stop` now works on Windows (graceful admin stop, then `taskkill` after an identity match).
- **Desktop takeover** — at launch the desktop asks its bundled CLI what already runs. A server from a terminal, `ima2 start` or the login service is kept, replaced with the bundled server, or offered for replacement (new setting *When another ima2 server is running*, default *Ask me*; login launches never prompt). The tray and settings page gain **Use Bundled Server**.

### Changed

- `/api/health` and `~/.ima2/server.json` carry `bootId`, `launcher` and `root`; the advertise file is written atomically.
- The desktop no longer restarts a server that `ima2 stop` stopped on purpose (the admin stop prints `IMA2_STOP_INTENT <bootId>`), and it blocks with a reason instead of starting a second server when it cannot tell what is running. Its server child pins the port.
- A stale `service-state.json` no longer makes `ima2 stop` refuse; service ownership comes from the live launchd/systemd pid, and an unanswerable manager is refused even with `--force`.

## [3.0.0] - 2026-07-16

### Breaking

- **Fail-closed CLI generation** — bare `ima2 gen` and generate-mode `ima2 video` now require a persisted target from `ima2 defaults set image|video <lane>/<model>`; without one they exit 2 with `NO_DEFAULT_MODEL`. A per-call `--model <lane>/<model>` or explicit `--provider <lane>` remains valid.
- **Lane-qualified model namespace** — provider routes are explicit lanes (`oauth`, `api`, `grok`, `grok-api`, `agy`, `gemini-api`, `runway`, and `higgsfield`). Bare model IDs resolve only when unique; image aliases such as `oauth/luna` are accepted in the model segment.
- **`--provider auto` removed from `gen` and generate-mode `video`** — it exits 2 with `PROVIDER_AUTO_REMOVED` instead of silently selecting a lane.
- **Stable CLI failure contract** — `--json` failures emit exactly one `{ "ok": false, "code": "...", "message": "..." }` document. User-fixable routing/flag errors exit 2, server/connectivity errors exit 3, and generation failures exit 1.
- **MCP generation lanes** — Runway, and Higgsfield once unlocked, use `POST /api/mcp/generate` plus SSE completion. MCP lanes accept one output per command, generated-gallery filenames for references, and reject unsupported core-only flags with `FLAG_NOT_SUPPORTED`.

### Added

- `ima2 models [--kind image|video] [--lane <lane>] [--json]` lists live lane status, models, and capabilities; the JSON shape is stable as `{ ok, kinds: { image: [], video: [] } }`.
- `ima2 defaults set image|video <lane>/<model>` and `ima2 defaults reset image|video` manage the fail-closed CLI targets, which are also exposed as `defaults.cli` in JSON output.

## [2.0.17] - 2026-07-13

### Fixed

- **Windows installer npm handling** — compose global npm lockfile path with nested `Join-Path` calls for PowerShell 5.1 compatibility; wrap npm invocations in `Invoke-Npm` with `Continue` error action preference so stderr warnings do not abort the installer (#110, #111).

## [3.16.1] - 2026-09-17

### Fixed

- **`ima2 grok` subcommands ignored `--help`** (#244) — `grok login`, `grok status`, and `grok logout` were dispatched before their arguments were parsed, so `ima2 grok login --help` started a real xAI device-code flow and sat polling instead of printing anything, and `ima2 grok logout --help` deleted `~/.progrok/auth.json` before any help text appeared. Each subcommand now answers `--help`/`-h` with its own usage before doing anything observable, and rejects options it does not accept.

### Changed

- **Dependencies** — `@openai/codex` 0.153.2 to 0.153.4; the UI development group moves `@playwright/test` 1.62.1 to 1.63.0 and `@types/react-dom` 19.2.5 to 19.2.7.

## [3.16.0] - 2026-09-09

### Removed

- **Bundled progrok proxy** — the `grok` lane no longer bundles or spawns the progrok child process, and there is no local Grok proxy or port 18645. `IMA2_GROK_PROXY_HOST`, `IMA2_GROK_PROXY_PORT`, `IMA2_NO_GROK_PROXY`, and `IMA2_GROK_RESTART_*` are no longer read; setting them is harmless.
- **`ima2 grok models` and `ima2 grok proxy`** — the subcommand surface is now `login`, `status [--json] [--probe]`, and `logout`.

### Changed

- **Native xAI OAuth on the `grok` lane** — image and video requests call `https://api.x.ai` directly with the OAuth session stored in `~/.progrok/auth.json`, obtained through `ima2 grok login` or the web UI and refreshed automatically two minutes before expiry. The credential file keeps its path and schema, so existing users are not asked to log in again, and it is still shared with the progrok CLI for anyone who has that installed. `grok-api` continues to use `XAI_API_KEY` directly. xAI documents only `/v1/me` as accepting OAuth tokens, so this path carries no compatibility promise; `grok-api` remains the documented one.
- **Grok readiness reporting** — `/api/grok/status` returns `ready`, `no_image_model`, `error`, or `offline` with `reason: "login_required"` when no session is stored, and `/api/health` plus `~/.ima2/server.json` publish `grok: { auth: "oauth" | "none" }`.

## [3.15.0] - 2026-09-08

### Added

- **NovelAI quota lane** (#193) — `GET /api/quota` now returns `nai` alongside `codex` and `grok`: the Opus V5 battery meter (`v5-battery` window with remaining charge and the next +1% ETA), the `isNegative` recharge flag and fixed/purchased Anlas, read from `image.novelai.net/user/subscription` without forwarding account identifiers. Settings shows a NovelAI card with the charge bar and Anlas line when a token is configured.
- **NAI 402 split** (#193) — a 402 on a V5 model probes the subscription once and reports `NAI_USAGE_EXHAUSTED` (battery drained, no Anlas) separately from `NAI_SUBSCRIPTION_REQUIRED`; V4.5 requests and failed probes keep the subscription code without a second request.

### Changed

- **Provider Adapter v1 execution hook** (#150) — `ProviderAdapterV1` gains an optional `prepareImageExecution` and the NovelAI, MiniMax, Atlas Cloud and ComfyUI adapters now own their classic/node/edit/multimode dispatch; `prepareImageExecution` routes to a registered adapter before the legacy lane switches, which are reduced to their unsupported-surface refusals. Descriptor adapters for `api`, `grok-api` and `gemini-api` (API key or Vertex service account) join the common contract suite; `oauth`, `grok` and `agy` stay unregistered because their readiness is asynchronous.

### Fixed

- Removed no-op `catch (error) { throw error; }` wrappers across provider execution, sprite, asset and LAN-session modules; behavior is unchanged and the coding convention now asks for try/catch only where an error is transformed, logged, or surfaced at a boundary.

## [3.14.0] - 2026-09-06

### Production readiness

- Correct NovelAI positive/negative prompt pane sizing, scrolling and toolbar spacing across sidebar, bottom, home and mobile composers; retain drafts when changing providers.
- Keep provider/model labels, capabilities and selection consistent across the UI, CLI and generation routes, including unavailable or malformed provider catalogs.
- Preserve accepted-job tracking through disconnects, cancellation, restart and LAN reauthentication without automatically submitting the job again.
- Bound image/video artifact reads and downloads, reject escaped artifact paths, and keep cancellation from persisting an incomplete result.
- Add LAN sign-in with origin-bound, HttpOnly session cookies; protect generated media, SSE, Range and HEAD requests. Default loopback use remains token-free, and explicit header/query API credentials remain supported.
- Share failed-token cooldown across API, media, status and browser bootstrap; retain existing cookie sessions during a bearer-token cooldown.
- Bind CLI LAN credentials only to an explicitly selected server, reject redirects and credential-bearing URLs, and preserve provider authentication errors separately from LAN access failures.
- Add offline `doctor --installation --json`, safe diagnostic reports and metadata-derived installation/runtime documentation; improve Windows lock handling without terminating unrelated processes.
- Use a patched, development-only Node SDK downloader for source builds; keep runtime dependencies and install-script approvals unchanged.

LAN HTTP is intended for trusted networks and does not encrypt tokens or cookies; use an operator-configured HTTPS proxy or VPN on untrusted networks. Verification uses isolated synthetic providers, not a claim that live provider credentials, billing or every remote deployment have been exercised.

### Added

- **Current model defaults** — Grok search, image/video planning, and frame analysis now default to `grok-4.5` while retaining `grok-4.3` as an explicit compatibility override. GPT image generation, stylesheet analysis, Card News planning, and Prompt Builder default to `gpt-5.6-luna`; Grok video model discovery projects `grok-imagine-video-1.5` from runtime config.
- **GPT-5.6 rollout** — `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` accepted as OAuth image models across server validators, prompt builder, CLI, and UI pickers; reasoning ladder gains `max` after `xhigh`.
- **Verified OIDC release contract** — a release commit must pass the `preview` channel before the same SHA can be tagged and published to `latest`; GitHub Release creation and branch synchronization happen only after npm dist-tag, `gitHead`, integrity, and provenance read-back succeeds.
- **Tested-artifact evidence** — `publish.yml` packs once, install-smokes that exact tarball, records SHA-512 in `release-manifest.json`, emits a CycloneDX SBOM, and gives OIDC permission only to the job that publishes the downloaded artifact.
- **Signed provenance recovery** — stable full reruns use a verify-only job, failed-job reruns guard against republishing an immutable version, and finalization recovers the original publish attempt from cryptographically verified npm Sigstore provenance instead of relying on recent successful-run listings.
- **SSE multiplexing** — shared `GET /api/events` endpoint with ring-buffer replay and `Last-Event-ID` reconnect support (`lib/eventBus.ts`, `routes/events.ts`).
- **Async POST generation mode** — multimode, node, and video routes accept async POST and dual-emit progress on both per-request SSE and the shared event bus.
- **Frontend event channel** — singleton `EventSource` client (`ui/src/lib/eventChannel.ts`) replaces per-request SSE streams for UI generation flows.
- **Subscribe-before-fetch contract** — `tests/async-stream-subscribe-order.test.js` locks the race where ultra-fast server publish could arrive before client handler registration.
- Store modularization — split monolithic `useAppStore` into focused impl modules (`storeGenImpl`, `storeNodeGenImpl`, `storeVideoImpl`, `storeInflightImpl`, etc.).
- Frontend/API barrel splits — `ui/src/lib/api.ts` and `ui/src/index.css` decomposed into ≤500-line modules.
- Storyboard workflow — 9-panel grid with black Panel 1 lead-in for image and video generation.
- Gallery hang fix — video decoder/connection exhaustion on focus change (RCA 01).

### Changed

- UI clients migrated from per-request SSE to `eventChannel` + async POST for multimode, node, and video generation.
- Multimode concurrency tracking uses `activeFlightIds` Set instead of `multimodeAbortControllers`.
- Release builds now pin Node `24.17.0`, npm `11.18.0`, and `@openai/codex` `0.144.1`; CI also performs clean npm 12 installs on Ubuntu and Windows.
- npm 12 install-script approvals are explicit for root/UI lockfiles and one-click installers verify the installed native runtime with `ima2 doctor`.
- GitHub Actions are pinned to full commit SHAs, Windows runs the installed-tarball smoke, and UI build dependencies are audited at high severity (`vite` 7.3.6, `esbuild` 0.28.1).
- Test suite grew to **1094** cases across **207** files (73 runtime-importing, 134 contract-only).

### Fixed

- SSE multiplexing hardening — inflight cancel/done race guards, replay-gap handling, subscribe/timeout/requestId races, and frontend reconnect/error parsing (`sseStreamError.ts`).
- Node route validation order — `startJob`/202 response moved after request validation.
- CI typecheck — unused imports in card-news tests and store split type mismatches.
- Thumbnail backfill failure reporting (#94).
- AGY provider detection now finds user-local `agy` installs such as `~/.local/bin/agy` and supports `IMA2_AGY_BIN` for explicit binary paths.
- AGY Windows pipe handling, Gemini API aspect ratio string values, multimode same-prompt batching.
- Moderation over-filtering — removed safety tags and added error enrichment.
- Packaged `openai-oauth` now has its required `zod` peer available in consumer installs; package smoke executes both bundled CLIs from the installed tarball.
- npm 12 keyed-object `npm pack --json` output is normalized alongside npm 11 array output, so package smoke and release packing share one cross-version artifact contract.
- Windows npm subprocesses execute `npm-cli.js` through Node with preserved arguments, and packaged CLI smoke executes declared JS bins instead of fragile `.cmd` shell shims.
- Windows OAuth discovery now executes the package-local `@openai/codex` and bundled `openai-oauth` JavaScript entrypoints through the current Node runtime instead of relying on global PATH, `npx`, or direct `.cmd` spawning. Codex login explicitly uses file-backed credential storage required by the proxy, while keyring-only sessions receive a precise re-login diagnosis. Release publishing is gated by npm 11/12 Windows global-update smokes of the exact tarball.

## [2.0.4] - 2026-06-27

### Added

- **Result metadata inspector** — inspect generation result metadata from the UI (#108).
- **OAuth size directive** — reinforce non-auto resolutions with explicit LANDSCAPE / PORTRAIT / SQUARE orientation in the text prompt.
- **Release notes script** — `scripts/generate-release-notes.mjs` auto-categorizes conventional commits for GitHub Releases.

### Changed

- **Preview publish** — merged preview npm publish into the registered `publish.yml` workflow (OIDC trusted publisher); preview dist-tag on `preview` branch push, `latest` on GitHub Release.

### Docs

- `docs/IMAGE_RESOLUTION.md` — OAuth image resolution temporary limitation (~1.57M cap) and future policy undecided.

### CI

- OIDC precondition checks and npm version logging in publish workflow.

## [2.0.1] - 2026-06-03

### Added

- **Gemini API provider** (`provider: "gemini-api"`) — direct Generative Language API and Vertex AI paths with `nano-banana-2` / `nano-banana-pro` model picker, aspect ratio, and resolution controls.
- **Grok billing quota bar** — `$used/$limit` on QuotaCard via `GET /api/quota`.
- **Switch Account** — device-code OAuth re-auth for Grok and Codex without leaving the app.
- **Grok video model picker** — V / V1.5 selection in video controls.
- Image/video thumbnails and history sidebar cards.
- Centralized recursive thumbnail backfill.
- Gemini/Vertex API key management routes and web UI.

### Changed

- Provider plumbing and CLI parity for gemini-api, grok-api, and vertex paths.
- Grok model/size pickers and adapter updates.
- Pages and developer docs reorganized to be feature-centric.

### Fixed

- Preserve video metadata in sequence history and thumbnail fallbacks in history UI.
- Vertex AI integration — auth mode persistence, skip unsupported `response_format`, prefer Vertex over API key when both configured.
- Gemini image cost corrected to official pricing; aspect ratio/resolution UI layout polish.
- Skip GPT pixel-limit size confirm for Grok/Gemini providers.
- Reap orphaned codex device-auth child on abandoned Switch Account flow.
- Document Gemini providers in CLI help; harden provider paths and CLI metadata.

### Security

- Atomic `config.json` writes in keys routes; atomic token write with codex env scrubbing.
- Cap sharp input pixels to prevent decompression bombs.
- Audit fixes — crypto session IDs, session cap, double-click guard, API key in header only.

## [2.0.0] - 2026-06-02

### Added

- Major version bump packaging the Gemini API, Grok API key, Vertex AI, and expanded provider surface shipped in the 1.1.x preview line.

## [1.1.23] - 2026-06-02

### Added

- Gallery skeleton shimmer and F5 refresh fix (#93).
- Hero one-click install scripts on the documentation site.

## [1.1.22] - 2026-06-02

### Fixed

- Graceful shutdown releases file handles on Windows (EBUSY fix).
- Ctrl+C clean shutdown — database close, child process stop, file lock release.

## [1.1.21] - 2026-05-31

### Changed

- Bump bundled progrok 0.1.1 → 0.2.0 (video edit + extend commands).

## [1.1.15] - 2026-05-31

### Added

- **Agent Mode** — conversational image workspace with sessions, turns, durable queue, slash commands (`/api/agent/*`).
- **Grok provider** — bundled progrok, Classic/Node/Agent through search + planner + xAI Images API.
- **Video generation** — text/image/reference-to-video via Grok, edit/extend/frame/analyze routes, branch-local last-frame continuation.
- `GET /api/capabilities` discovery endpoint (#62).
- `POST /api/prompt-builder/chat` assistant and `ima2 prompt build` CLI wrapper.
- Grok model/size pickers, billing API, and `ima2 grok` helpers.

### Fixed

- Prompt Studio regression (#75), long-prompt preview (#77), prompt autofill perf (#78).
- Per-image metadata persistence (#79), batch comparison matrix (#80).

## [1.1.10] - 2026-05-06

### Added

- API-key provider Responses parity for generate/edit/multimode/node (#49).
- Masked-edit feature flag groundwork (`IMA2_OAUTH_MASKED_EDIT_ENABLED`, #31).
- Gallery default-to-current-session with All Images toggle (#42).
- Centralized `persistenceRegistry` for `ima2.*` localStorage keys (#43).
- `typecheck:tests` and `test:inventory` quality gates.

### Changed

- Split `lib/oauthProxy.ts` into `lib/oauthProxy/*` subtree.
- Added `lib/runtimeContext.ts`, `lib/responsesImageAdapter.ts`, `lib/providerOptions.ts`, `lib/errInfo.ts`, `lib/promptSafetyPolicy.ts`.

## [1.1.0] - 2026-04-25

### Added

- TypeScript migration complete — route, lib, server, config, and bin sources are `*.ts` with committed build artifacts.
- CLI feature parity with server API (#45).
- Canvas Mode workspace split and dual-mask cleanup.
- OS-trash soft-delete for history.

## [1.0.3] - 2026-04-23

### Added

- Initial npm publish of `ima2-gen` — local OAuth image generation studio with Classic mode, Node mode, Canvas Mode, and CLI.

[Unreleased]: https://github.com/lidge-ai/ima2-gen/compare/v2.0.13...HEAD
[2.0.4]: https://github.com/lidge-ai/ima2-gen/compare/v2.0.1...v2.0.4
[2.0.1]: https://github.com/lidge-ai/ima2-gen/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/lidge-ai/ima2-gen/compare/v1.1.23...v2.0.0
[1.1.23]: https://github.com/lidge-ai/ima2-gen/compare/v1.1.22...v1.1.23
[1.1.22]: https://github.com/lidge-ai/ima2-gen/compare/v1.1.21...v1.1.22
[1.1.21]: https://github.com/lidge-ai/ima2-gen/compare/v1.1.20...v1.1.21
[1.1.15]: https://github.com/lidge-ai/ima2-gen/compare/v1.1.14...v1.1.15
[1.1.10]: https://github.com/lidge-ai/ima2-gen/compare/v1.1.9...v1.1.10
[1.1.0]: https://github.com/lidge-ai/ima2-gen/compare/v1.0.11...v1.1.0
[1.0.3]: https://github.com/lidge-ai/ima2-gen/releases/tag/v1.0.3
