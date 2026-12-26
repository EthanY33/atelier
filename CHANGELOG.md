# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- **Behaviour change.** All eight skills refuse broken output links and links that lead out of the project. The command exits 2 and names the path. Pass the real destination directly to write elsewhere. The GitHub Action also checks the reports before adding them to the job summary.
- Repository tooling only, nothing ships: the workflows pin every third-party GitHub Action to a commit and `npm run check:versions` fails on one that is not. The weekly audit now also covers the root dev dependencies, and its outdated report no longer lists every plugin pin as MISSING.

### Added

- accessibility-design-audit and runtime-ux-audit: a baseline, so that a site with known findings can turn on the gate and fail only on new ones. `--update-baseline` writes the findings of a page to `.atelier/audit-baseline.json` and exits 0, and `--baseline <file>` leaves them out of the counts, the report and the exit code (API: `baseline`, `updateBaseline`). One file holds both audits and every page of a site. A finding stays known when its line or position moves, and when a build changes the hash in the name of its script. The reports say how many findings were left out and list the known ones that are gone. A known finding that the run could not look for, for example in a script that did not load, counts as not checked and stays in the file. A new finding in the place of a fixed one of the same rule still passes. A baseline file that is missing or invalid exits 2 (`BASELINE_INVALID`).
- GitHub Action: a new optional input `baseline`, forwarded to both audits. The count outputs and the annotations leave out the known findings too.
- accessibility-design-audit and runtime-ux-audit: `--fail-on <critical|serious|moderate|minor|none>` (API: `failOn`) sets the least serious finding that fails the audit. The default, `serious`, is what both did before: exit 1 on a critical or serious finding. With `none`, findings never fail the audit, but one that could not run still exits 2. The reports name a level that is not the default. `auditPage` now also returns `pass`.
- accessibility-design-audit: `--ignore <rule-id>` skips an axe rule, and `--exclude <selector>` leaves out a part of the page, such as a third-party cookie banner (API: `ignore`, `exclude`). Both can be repeated, and the report lists what was left out. An unknown rule id (`UNKNOWN_RULE`) or a selector the browser cannot parse (`INVALID_SELECTOR`) exits 2.
- GitHub Action: new inputs `fail-on` for both audits, `a11y-ignore`, `a11y-exclude` and `ux-ignore`. The annotations follow `fail-on`: a rule that fails the job is an error, and any other but a minor one is a warning.
- GitHub Action: `target` can name several pages, so that one step gates a whole site. It takes a glob, such as `dist/**/*.html`, or a list with one page or glob per line. Each page has its reports in a folder named after its path, and one that fails or cannot run does not stop the others. The job summary has a table row per page and audit, the counts in the outputs are added up over the pages, and the step ends with the highest exit code. The new input `max-targets` (default 25) limits the number of pages. A glob that finds nothing exits 2. Nothing changes for a single page.
- GitHub Action: new outputs `exit-code`, `a11y-critical`, `a11y-serious`, `ux-critical`, `ux-serious` and `violations-total`, so a later step can tell findings (1) from an audit that could not run (2) and use the counts without parsing the reports. The counts are failed rules, as on the CLI's `Violations:` line, and empty for an audit that finished on no page. `docs/api.md` now covers the Action's inputs and outputs.
- GitHub Action: each failed rule now shows as an annotation on the pull request and in the log, with its first element, a help link and, for a page in the workspace, the file and often the line. By default, critical and serious rules are errors, moderate ones are warnings, and minor ones stay in the report. GitHub shows at most 10 errors and 10 warnings per step, so a notice counts the rest. This is on by default; the new input `annotations: false` turns it off. Exit codes do not change.
- design-token-sync emits the corner radii, durations and easings in brand.json (`surfaces.radius`, `motion.duration`, `motion.easing`) next to colors and fonts: `--radius-*`, `--duration-*` and `--easing-*` in `tokens.css`; `borderRadius`, `transitionDuration` and `transitionTimingFunction` in `tailwind.config.js`; frozen `radii`, `durations` and `easings` objects with their types in `tokens.js` and `tokens.d.ts`; and a `radius` collection in `figma-variables.json`. A brand.json that already holds these fields gets the new output on its next run, and a key that Tailwind has too, such as `sm` or `out`, then replaces its own `rounded-sm` or `ease-out`. Without them the files do not change. brand.json accepts any text as an easing, so only a CSS easing keyword, or `cubic-bezier()`, `steps()` or `linear()` with plain arguments, is written, and anything else is left out with a warning on stderr (API: `onWarning`). Wrong arguments, such as three numbers for `cubic-bezier()`, are written without a warning.
- design-token-sync: `atelier tokens --check` compares the token files on disk with brand.json, writes nothing, lists the stale and missing ones and exits 1 when there are any, so CI can catch a brand change without a regenerate. CRLF line endings do not count as a difference. API: `checkTokens()`, which resolves to `{ stale, missing }`. `docs/getting-started.md` has a GitHub Actions job for it.
- design-token-sync: `atelier tokens --targets tailwind4` writes `tailwind-theme.css`, an `@theme` block for Tailwind 4 with the brand's colors, fonts, corner radii, easings and durations. Import it after `tailwindcss`: utilities such as `bg-<key>` then read `var(--color-<key>)`, so a token can change at runtime. Loading `tailwind.config.js` through `@config` still works, but writes the fixed values into the utilities. The target is opt-in, and a run without `--targets` writes the same five files as before. API: `emitTailwindTheme()`, and `TARGETS` now ends in `tailwind4`.
- brand-asset-pipeline makes art for three more stores. The new targets are `itch` (`itch-cover.png`, 630x500), `apple` (`app-store-icon.png`, 1024x1024 with no alpha channel) and `google` (`google-play-icon.png`, 512x512, and `google-play-feature-graphic.png`, 1024x500 with no alpha channel). Name them in `--targets`, or list the stores in `deploy.stores` in brand.json and pass `--root`. A brand.json that already lists `itch`, `apple` or `google` gets the new files on its next run; before, those stores were ignored without a message. A brand that lists only `steam`, or no store, gets the same files as before. The cover and the feature graphic are the plain mark on the brand color, so treat them as files to start from. API: `PRESETS` has the same three new keys.
- html-to-video writes animated GIF and WebP files: `atelier video page.html out.gif` or `out.webp`. Both loop forever. A GIF gets 15 fps unless `--fps` says otherwise. More than 50 fps for a GIF, or 90 for a WebP, exits 2, because browsers would play the file in slow motion. `--out-width <px>` (API: `outWidth`) makes the file smaller without changing the page layout; for a GIF, 640 is a good start. They have no sound, so `--audio` with them exits 2. WebP needs an ffmpeg with the `libwebp_anim` encoder. That is checked before Chromium starts, and an ffmpeg without it stops with `WEBP_ENCODER_MISSING`.
- html-to-video has four new capture options. `--scale <n>` (1 to 4) records more pixels without changing the page layout, so a 1280x720 page at 1.5 gives a sharp 1920x1080. `--color-scheme dark` records a page in dark mode. `--crf <n>` sets the quality of an MP4 or WebM. `--wait-for <selector>` starts the recording once the selector is in the DOM, for an app that shows its content after the load event; one that does not appear within `--timeout` exits 2. API: `scale`, `colorScheme`, `crf` and `waitFor`. Without them a page is recorded as before.
- accessibility-design-audit: `--wcag <2.0|2.1|2.2>` (API: `wcagVersion`) picks the WCAG version to check, Level A and AA. The default stays 2.1; 2.2 adds axe's target size rule. It cannot be combined with `--tags`.
- accessibility-design-audit: the report lists the rules axe could not decide under "Needs manual review", with their elements, instead of only counting them (API: `buildMarkdownReport` takes axe's `incomplete` array). When the tags include `wcag22aa` it also lists the five WCAG 2.2 criteria axe has no rule for, each with a check to make by hand.
- GitHub Action: a new optional `wcag` input, forwarded as `--wcag` to the accessibility audit.
- runtime-ux-audit: two rules under `--dynamic`. `reflow-horizontal-scroll-at-320` (serious) names what makes a page scroll sideways when it is laid out 320 CSS px wide (WCAG 1.4.10), and `text-spacing-clips-content` (moderate) names the boxes that cut text off once a reader raises the text spacing to the WCAG 1.4.12 values. The first one is serious, so a `--dynamic` run that passed before can now exit 1. Without `--dynamic` both are only listed as skipped.
- runtime-ux-audit: two rules for keyboard focus under `--dynamic`, which now also presses Tab through the page and back; on a page with many controls that takes a few seconds. `focus-obscured-by-fixed-element` (serious) names the controls that a fixed or sticky header, banner or bar hides while they have focus (WCAG 2.4.11), and `no-visible-focus-indicator` (moderate) names the controls that do not show that they have it (WCAG 2.4.7). The page is loaded as on a first visit, without cookies or storage, so a cookie bar counts. The first one is serious, so a `--dynamic` run that passed before can now exit 1. Without `--dynamic` both are only listed as skipped. The accessibility report points to this for WCAG 2.4.11, which axe has no rule for.
- Under `--dynamic`, the runtime UX audit loads the page with `prefers-reduced-motion: reduce` and scrolls through it. The new `motion-persists-under-reduced-motion` rule reports elements that CSS animations, transitions or `element.animate()` still move. This moderate finding can fail a run with `--fail-on moderate` or `--fail-on minor`. The default threshold is serious. Without `--dynamic` the rule is listed as skipped.

### Changed

- GitHub Action: the job summary starts with a table of the counts and the result of each audit, including one that could not run. It only holds the reports of the current run; before, a second run into the same `out` folder repeated the first run's report. It also stays under GitHub's 1 MiB limit: a report that does not fit is cut, and the summary names the full file.
- `ux-raw.json` now has `schemaVersion` `"1.1"` and a new field, `summary.failOn`. `ux-audit.schema.json` accepts files of both versions. A script that expects exactly `"1.0"` needs a change: check only the major part, as `docs/api.md` says. With `--baseline` it also has `summary.baselined` and `rules[].baselined`, the findings left out.
- responsive-image-pipeline: the `<img>` in the `<picture>` snippet now has the `width` and `height` of its file, so the page holds the space and does not jump while the picture loads. **The page needs `img { max-width: 100%; height: auto; }`**, because the attributes also set the size the picture is shown at. With that rule it is as wide as its file, or as its container when that is narrower; without it, it takes its full pixel width, and CSS that sets only `max-width` stretches it. Before, the width followed `sizes`. `--no-dimensions` (API: `noDimensions: true`) prints the markup without them. A script that passes the `processImage` result to `buildPictureSnippet` gets the attributes too; a call without `images` prints what it did before.
- accessibility-design-audit: each element in the report now shows why axe listed it and its HTML, both cut short. The header names the WCAG version when the tags match one, and every report says that axe checks only part of WCAG, so a clean result is not a conformance claim. Reports get longer; `a11y-raw.json`, the default rules and the exit codes are unchanged.

### Fixed

- og-card-generator and html-to-video now pause briefly between failed screenshot attempts so a busy Chromium has time to draw the frame. The wait does not advance the recording.
- Ordinary files are replaced only after the new content is complete. A locked file can now cause a write error. Other hard links to the old file keep their contents. Image exports check for links to the source and preserve existing files during cleanup.
- MP4 recordings with audio keep all frames up to the end of the shorter stream. Previously the last few frames could disappear.
- Updating a baseline after a partial motion, interaction or dialog check keeps findings the browser could not verify.
- runtime-ux-audit: `--timeout` now also raises the time all requests share, which was fixed at 30 seconds. `--timeout 60000` on a page that answers after 35 seconds used to stop at 30 and ask you to raise `--timeout`. All requests together now get 30 seconds, or three times `--timeout` if that is longer, so the default does not change.
- runtime-ux-audit now says when it could not read one of the page's own stylesheets or scripts, for example because of a 404, a timeout, the 64 file cap, a file outside `--root` or a syntax error. It prints one warning with the counts on stderr and adds a `Not read:` line under `Pass:` in `ux-report.md`. Before, only the Coverage section at the end listed such a file, and the audit could pass without a warning. Exit codes, stdout and `ux-raw.json` do not change.
- GitHub Action: a message in the log that quotes a file, for example an invalid brand.json, can no longer act as a workflow command such as `::error::`.
- html-to-video: `atelier video page.html out.gif` and `out.webp` reported success but wrote MP4 data into the file. They now write a real GIF or WebP, so `--audio` with either one, and more than 50 fps for a GIF or 90 for a WebP, now exit 2. A script that wants an MP4 under such a name can pass `--format mp4`.
- runtime-ux-audit: `data-atelier-ignore` now also suppresses what `--dynamic` measures in the browser, such as tap targets and focus after a dialog closes, as the docs say. The marker is read in the browser when the element is found, so a script can add it, and may change the classes and the structure around it.
- runtime-ux-audit: under `--dynamic`, a page load that fails in one probe, or that the page breaks off because it loads itself again, no longer makes the probes after it fail too.
- runtime-ux-audit: the "Needs review" section of the report says that inputs were missing only when some were.
- runtime-ux-audit: two bugs with CSS escapes in selectors. The space that ends a hex escape no longer splits the selector (`#\31 23` is the id `123`), and a hex escape above U+10FFFF no longer makes a rule fail.

## [1.1.1] - 2026-12-22

A security and bug-fix release. Four behavior changes are marked under Security. The one most likely to need something from you: a local page that loads files from outside its own folder now has them blocked. Pass `--root` (in the GitHub Action, `root`) to widen the folder.

### Added

- GitHub Action: a new optional `root` input, forwarded as `--root` to the accessibility and runtime-UX audits, so a page that loads stylesheets from outside its own folder can be audited.

### Changed

- The release workflow now requires the tag to be on `origin/main` with passing check runs, marks release candidates and backports as prereleases instead of Latest, and CI pins `@anthropic-ai/claude-code` to 2.1.331. `docs/releasing.md` describes the new steps.
- `npm run check:versions` now also fails on a stale version pin in `getting-started.md` or `CLAUDE.md`, and the release checklist lists both files. The 1.0.0 pins in `getting-started.md` now point at the current release.
- `contributing.md` and `CLAUDE.md` now say that `npm run setup:browsers` must run before `npm test`; the Chromium suites fail with a `PreflightError` when the browser is missing instead of skipping.

### Security

- **Behaviour change:** accessibility-design-audit and html-to-video now open a local HTML file with access limited to its own folder. The page can load only regular files under that folder whose names do not start with a dot, checked by real path. A page that pulled in files from outside its folder (stylesheets, images, frames) now has them blocked: pass `--root` (API: `root`) to widen the folder. Each blocked file is a warning on stderr (API: `onWarning`); the first five are listed, then one more message says others were blocked.
- **Behaviour change:** runtime-ux-audit `--dynamic` on a local page now launches Chromium behind a deny-by-default proxy that forwards only to the local server and to `--allow-origin` origins. A local page can no longer send files from `--root` to other hosts through shared workers, speculation-rules prefetch or WebRTC. Requests from an unload-time handler and from a dedicated worker's WebSocket are refused without being listed.
- **Behaviour change:** runtime-ux-audit `--dynamic` on an http(s) URL now stays on the audited origin. A redirect or script navigation to another origin is refused and reported as a navigate probe error with the page probes skipped, and so is an HTTP status of 400 or more.
- **Behaviour change:** the GitHub Action now exits 2 when its `audits` input selects no audit, instead of passing, and it splits `audits` on newlines, so a multi-line value runs every audit instead of only the first.
- GitHub Action: Chromium installs from the action's own directory instead of the caller's workspace, so a `node_modules/.bin` in the workspace can no longer shadow `node`, `sh` or `sudo`; `npm ci` runs with `--ignore-scripts`, and `setup-node` is pinned by commit SHA.
- Update fast-uri from 3.1.8 to 3.1.9 in the plugin lockfile to clear four moderate advisories reported by `npm audit`.
- Update vitest and `@vitest/coverage-v8` from 5.0.1 to 5.1.1 (development only, nothing ships), which resolves a patched vite and `@vitest/mocker`.
- Upgrade sharp from 0.35.4 to 0.35.5 to include the patched librsvg dependency (GHSA-wq5f-xc86-pv6w).
- Update source-map-js from 1.2.1 to 1.2.2 in the runtime and development lockfiles to fix indexed source-map denial of service (GHSA-68fv-2mgg-jv7q).
- Upgrade parse5 from 8.0.1 to 8.1.1 (GHSA-wp8c-jm64-5g84, denial of service through incorrect low-surrogate pairing) and update semver from 7.8.5 to 7.8.6 in the plugin lockfile (GHSA-rfgr-cjwv-66j6, ReDoS in range parsing, reached through sharp). `npm audit --omit=dev` in `plugins/atelier` reports no vulnerabilities again. parse5 also moves its own `entities` dependency to 9.0.0.

### Fixed

- **Exit codes on signals.** The `atelier` wrapper now exits 2 and names the signal on stderr when the skill it runs is killed by a signal; before, that exited 1, the findings code, silently. It relays SIGTERM and SIGHUP to the skill (SIGTERM sent to the wrapper alone used to orphan the skill on POSIX), and relays SIGINT only when stdin, stdout and stderr are all redirected. On a terminal, Ctrl+C reaches the skill through the process group and the wrapper stays alive until the skill finishes cleaning up, so html-to-video's graceful cleanup is no longer cut short.
- **PowerShell.** `atelier.cmd` now passes arguments from PowerShell through unparsed: an `&`, a `%VAR%` or a `^` no longer cuts the command line or runs the rest as a command, and `!` is kept. A `|`, `<` or `>` in an argument is still acted on by `cmd.exe` before the shim starts; the README, getting-started and `docs/api.md` now say so and give `node <plugin>\bin\atelier` as the workaround. The shim also works from a checkout path that contains a space.
- Relative `PATH` entries are resolved before the lookup, so html-to-video no longer fails to spawn ffmpeg from its frame directory after capturing every frame.
- og-card-generator and html-to-video take a screenshot again when Chromium answers "Unable to capture screenshot", which it sometimes does on a busy machine. Before, one such answer ended the run with exit 2.
- `atelier doctor` and the preflight checks report a binary that is found but does not run with its path and the error, instead of calling it missing, and failed module checks include the resolve error.
- brand-asset-pipeline scans SVG text in linear time. An unterminated `<image`, `<!--` or `<![CDATA[`, or a long run of whitespace after `<?xml`, used to hang `atelier assets` on a few hundred KB of input. A mark over the 16 MB linked-file cap is now refused.
- accessibility-design-audit treats an argument with a scheme of two or more characters as a URL and never looks it up on disk; before, a file or folder at `<cwd>/https:/host` was audited in place of `https://host`. An unsupported scheme that names an existing file hints at `./name`.
- runtime-ux-audit static pass:
  - `window.onunload = window.onbeforeunload = null` and `window.onunload = void 0` are read as clearing the handler, not as adding a listener, so they are no longer reported as a critical finding.
  - Code inside an `on*` attribute is read as the body of its handler, so a beforeunload guard armed from `oninput` or `onclick` is no longer reported as always attached.
  - A handler name is resolved in the scope that sees it, so two modules that both declare `init` or `update` no longer have their listeners bound to the wrong body, and functions declared in sibling blocks resolve to their own block.
  - Viewport meta values separated by spaces are read as browsers read them, which removes a false `viewport-meta-missing` and no longer hides `user-scalable=no`.
- runtime-ux-audit no longer fails on hostile or very large pages. A script with one very long property chain no longer overflows the stack and ends the audit with exit 2, and script syntax nested deeper than 2000 levels is not analyzed, so findings that rest on something being absent move to Needs review. The immediate-speculation-rules check now draws on one budget of 20 million steps for URL resolution, links, `href_matches` patterns and `selector_matches` selectors across all its rules. When a pattern or selector is over 1024 characters, a link tested against an `href_matches` pattern is over 8192 characters without its query and hash, the base URL (the `<base href>`, or the page URL when there is none) is over 8192 characters, or the budget runs out, the rule is not counted: its `<script>` is listed under Needs review, once per action. Speculation rules that are not immediate are skipped without being matched, so they use none of the budget. The duplicate view-transition-name check has its own bound and is listed under Needs review when it is exceeded. Report selectors spell out at most 4096 characters of tag, class and id names and write an element whose names do not fit as `*:nth-child(n)`, so very long class names no longer make the audit run for minutes or out of memory. A long `atelier-ignore` comment or `data-atelier-ignore` list is parsed once instead of once per finding under it, and the speculation-rules CSP check reads each policy once and checks repeated copies of a script once, so neither a long marker, a policy with many sources nor many policies times many scripts slows the audit.
- runtime-ux-audit `--dynamic`: the dialog probe waits up to 700 ms more for a slow exit animation before clicking close, which removes a false focus-lost finding. It also drops results read after the page left, and the probes no longer run on Chromium's error page after a refused navigation. A rendered DOM nested deeper than 512 elements skips the rendered re-check with a dynamic-phase error entry instead of ending the audit with `COLLECT_FAILED`.

## [1.1.0] - 2026-09-23

atelier 1.1 redesigns the social cards: they now carry your logo and your accent color, and read well on light and dark brands alike. Nothing breaks; regenerate your cards to pick up the new design.

### Added

- og-card-generator: cards show the brand logo. The CLI uses `logos.mark` from brand.json (refused if it points outside the project root), `--mark <file>` picks another file and `--no-mark` leaves it off; the API takes a `mark` file path. SVG, PNG, JPEG and WebP up to 2 MB, inlined as a data: image.
- Shared library: `isNetworkPath` and `resolveBrandPath` in `lib/io.mjs`, now used by both og-card-generator and brand-asset-pipeline.

### Changed

- og-card-generator: a new card design. The brand row (logo, studio, page path) sits at the top, the title and subtitle are anchored to the bottom margin, and a disc of light in `palette.accent` rises from the top-right corner. The display font renders at weight 400 instead of a synthesized bold, and text is antialiased in grayscale so no color fringes land in the PNG. The footer no longer appends " /" to the studio name.
- README: a new demo, recorded frame by frame in a Claude Code session, with the new cards.

## [1.0.0] - 2026-09-23

atelier 1.0 is the first release you can install straight from the marketplace and use anywhere. It adds an eighth skill, `runtime-ux-audit`, a single `atelier` CLI, a GitHub Action, and fixes to every existing skill. Upgrading from 0.x: reinstall the plugin, use Node 22 or newer, and see **Changed** for the few breaking changes.

### Added

- **runtime-ux-audit**, the eighth skill. It audits a URL or local HTML file for runtime UX problems with 65 rules in four areas: page transitions (bfcache, view transitions, speculation rules), INP and main-thread work, panels (dialogs, popovers, layering, motion, `backdrop-filter` cost) and mobile (`100vh`, safe areas, viewport meta, tap targets, scroll hijacking). The static pass parses HTML, CSS and JS without running page code and is fast enough for every pull request. `--dynamic` adds a Chromium pass on a Pixel 7 profile with 4x CPU: an INP estimate from the Event Timing API, long animation frames, a bfcache restore probe, dialog focus return and tap-target sizes. Writes `ux-report.md` and `ux-raw.json` (validated by `schemas/ux-audit.schema.json`, `schemaVersion` 1.0). Severities were calibrated against 25 public sites; unconfirmed findings go to a "Needs review" section instead of failing CI.
- **`atelier` CLI** (`plugins/atelier/bin/atelier`, on the Bash PATH inside Claude Code): `atelier doctor` checks Node, dependencies, sharp, Chromium, ffmpeg and your brand file and prints the fix for anything missing; `atelier demo --out <dir>` runs every skill on bundled fixtures; `atelier <skill>` runs any skill's CLI through short aliases (`brand`, `tokens`, `og`, `images`, `assets`, `a11y`, `video`, `ux`).
- **A CLI for every skill**, with `--help`, shared exit codes, and local file paths accepted wherever a URL is.
- **`atelier brand`** with `init`, `get`, `set`, `audit`, `validate` and `path`. `init` takes all eight `/brand-init` answers, writes a `$schema` key for editor autocomplete, and refuses to overwrite without `--force`.
- **Slash commands** `/atelier-doctor` and `/ux-audit <url-or-file>`.
- **GitHub Action** (`uses: EthanY33/atelier@v1`) that runs the accessibility and runtime-UX audits, writes both reports and appends them to the job summary.
- **brand.json** gains optional `motion`, `surfaces` and `targets` sections (budgets for `runtime-ux-audit`) and an optional `$schema` key.
- **design-token-sync** emits `tokens.js` next to `tokens.d.ts`, and takes `--root`, `--out` and `--targets`.
- **og-card-generator** renders a single card from flags (`atelier og --title ... --slug ...`), can inline brand font files (`--font-display`, `--font-body`), and accepts `description` as an alias for `subtitle`.
- **responsive-image-pipeline** CLI with `--widths`, `--formats`, `--fallback`, `--lqip-width`, `--sizes`, `--base-url`, `--loading` and `--json`; it accepts files, folders and file URLs.
- **brand-asset-pipeline** reads `.atelier/brand.json` with `--root`: `palette.bg` as the background, `logos.mark` as the default mark, and Steam capsules when `deploy.stores` lists steam.
- **accessibility-design-audit** options `--tags`, `--wait-for`, `--timeout`, `--settle-timeout`, `--analyze-timeout` and `--allow-http-error`.
- **html-to-video** CLI options for duration, fps, size, format, poster and audio, plus `browser` and `signal` API options.
- Shared helpers in `plugins/atelier/lib/`: shell-free binary lookup, Chromium launch with an actionable install hint, a symlink-safe `isMain`, and BOM and UTF-16 tolerant file reading.
- CI on Ubuntu, macOS and Windows with Node 22 and 24, `claude plugin validate`, an installed-plugin smoke test that repeats a marketplace install on every OS, a GitHub Action self-test, a release workflow, and a weekly dependency audit.
- `SECURITY.md`, a code of conduct, issue and pull request templates, `docs/architecture.md`, `docs/api.md`, and a redesigned README with light and dark artwork.

### Changed

- **Breaking:** Node 22 or newer is required (Node 20 reached end of life in April 2026).
- **Breaking:** the plugin is self-contained. `schemas/`, the demo runner and the fixtures moved into `plugins/atelier/`, and the plugin ships its own `package.json` and lockfile so Claude Code installs its dependencies. Code that imported `schemas/brand.schema.json` or `scripts/preflight.mjs` from the repo root must use the new paths.
- **Breaking:** CLIs exit `2` for usage errors and failures. Audits exit `1` only for critical or serious findings, so CI can tell "the page has problems" from "the tool could not run".
- **Breaking:** design-token-sync's `figma-variables.json` is now a real request body for Figma's `POST /v1/files/:file_key/variables`, and `tokens.d.ts` uses `export declare const`.
- **Breaking:** `buildPictureSnippet` defaults its fallback `<img>` to the last `<source>` format (WebP by default) instead of a PNG that was never written.
- `/brand-init`, `/brand-get`, `/brand-set` and `/brand-audit` call the brand CLI, and `/atelier-demo` writes into `./atelier-demo` in your project instead of running a repo-only script.
- Validation errors for brand.json name the property, the unknown key and the allowed values.
- og-card-generator renders a batch with one browser, and html-to-video encodes its poster from the first captured frame.
- Dependencies upgraded to current releases (sharp 0.35.4, Playwright 1.63.0, axe-core 4.13.0, Ajv 8.20.0, Vitest 5.0.1), clearing every `npm audit` finding.
- The README's overview clip is recorded by atelier's own `html-to-video` and covers all eight skills.

### Fixed

- **Installation.** 0.2.1 could not be installed from the marketplace: the marketplace `owner` and plugin `author` were strings (both rejected), the manifest sat outside `.claude-plugin/`, and the installed copy had no dependencies and no schema, so every skill failed at import. All of this is fixed and tested on every OS in CI.
- **html-to-video** recorded on the wall clock, so page animations played two to four times too fast and clips ended on blank frames. It now drives a virtual clock (Playwright clock plus stepped CSS, Web Animations and SMIL), so frame N shows the page at N/fps seconds. It also waits for fonts before the first frame, checks for ffmpeg before launching Chromium, rounds odd sizes up to even for H.264, and cleans up temporary frames on every failure.
- **html-to-video** recorded HTTP 4xx and 5xx error pages as if they were the page; they now fail with exit 2 unless `--allow-http-error` is given. A new `--timeout` bounds navigation.
- **responsive-image-pipeline** ignored EXIF orientation (sideways phone photos), upscaled small sources while labeling them with larger widths, pointed its `<img>` fallback at a file it never wrote, reused stale cache entries after option changes, let same-named sources overwrite each other, and turned transparent LQIP placeholders black.
- **design-token-sync** produced an invalid `tailwind.config.js` and `tokens.d.ts` for hyphenated or reserved-word palette keys, wrapped whole font stacks in one quoted string so none of the fonts applied, and nested absolute `outDir` paths under the project.
- **og-card-generator** corrupted titles containing `$` patterns, broke multi-word font names such as `Press Start 2P`, rendered white text on light backgrounds when `palette.fg` was missing, and let long titles push the footer off the canvas.
- **accessibility-design-audit** ran axe before late stylesheets and fonts loaded (missing contrast issues), audited 404 and 500 error pages as if they were the real page, could hang forever on a busy page, and exited 0 without auditing when run through a symlink.
- **brand-asset-pipeline** crashed on 3-digit hex backgrounds, failed on large SVG canvases, produced blank icons for SVGs with linked images, rejected UTF-16 SVGs, and wrote a transparent `apple-touch-icon.png` that iOS fills with black.
- **brand-memory** failed on brand.json files saved with a byte order mark, dropped five of the eight `/brand-init` answers, and returned inherited members such as `constructor` from `getPath`.
- Every CLI now runs when reached through a symlink or Windows junction, and importing a skill from `node -e` no longer throws.

### Security

- Removed `shell: true` from the preflight binary check, which let shell metacharacters in arguments run commands on Windows. Binaries are resolved on PATH and spawned directly everywhere, with regression tests.
- og-card-generator no longer builds an inline script from page text, so a `</script>` in a title cannot run script or make requests from the rendering browser. Cards render with JavaScript disabled and a restrictive Content Security Policy, palette colors are validated, font names are escaped, and page slugs that could write outside the output directory are rejected.
- design-token-sync escapes every brand value for its output format, so a typography value cannot inject CSS or break out of a generated file.
- brand.json typography values are capped at 300 characters and reject `< > { } ;`, backslashes and control characters, so a hand-edited brand file cannot inject HTML or CSS.
- brand-memory's `setPath` could pollute `Object.prototype` through a `__proto__` path segment; `__proto__`, `constructor` and `prototype` segments are now rejected.
- brand-asset-pipeline refuses network and device paths for linked images (`//host/share`, `\\host\share`, `\\?\`), which on Windows would connect over SMB and send the user's credentials. `logos.mark` in brand.json must be a relative path inside the project, and linked images are capped in size and count.
- accessibility-design-audit escapes page-controlled text in its Markdown report.
- responsive-image-pipeline validates widths and formats and URL-encodes file names in the `<picture>` snippet.
- runtime-ux-audit never executes page JavaScript in its static pass, fetches only same-origin subresources by default, and caps every response by size and time.
- `atelier demo` refuses to write into the current directory, its parents, the home directory, a filesystem root or the plugin itself, and only ever deletes its own previous output.

### Removed

- Node 20 support.
- The GIF version of the overview clip; the README uses the animated WebP.
- Dependabot version-update pull requests; dependencies are upgraded by hand and audited weekly.

## [0.2.1] - 2026-05-08

### Security

- `html-to-video`: dropped `shell: true` from `spawn('ffmpeg', …)` and replaced it with an explicit PATH-resolved binary lookup. Closes a Windows command-injection path where shell metacharacters in the `outPath` argument (e.g. `out.mp4 & calc.exe`) would execute attached commands. ([#11](https://github.com/EthanY33/atelier/pull/11))
- `brand-memory`: `loadBrand()` now validates the parsed `.atelier/brand.json` against the schema; previously only `saveBrand()` validated, so a hand-edited or attacker-modified file slipped through unchecked. ([#12](https://github.com/EthanY33/atelier/pull/12))
- `design-token-sync` (Tailwind emitter): switched single-quoted interpolation of palette/typography values to `JSON.stringify`, so a free-form typography value cannot escape its string literal and execute as JS during the consumer's `npm run build`. ([#12](https://github.com/EthanY33/atelier/pull/12))

### Changed

- Emitted Tailwind config now uses double-quoted strings (side-effect of the `JSON.stringify` switch). Generated config remains valid JS and Tailwind consumes it identically.

## [0.2.0] - 2026-04-19

### Added
- `html-to-video`: optional `audioSource` option on `recordHtml()`. Caller-supplied synthesizer writes a WAV; the skill stream-copies the silent video and muxes the audio in via ffmpeg. Supports MP4 (AAC 192k) and WebM (Opus 160k). Backward-compatible — omitting `audioSource` keeps v0.1 silent-video behavior. New vitest coverage: round-trip probe asserts the output has exactly one video + one audio stream; failure case asserts a clear throw when the synth writes nothing. Closes #5.
- `runtime-ux-audit` spec: four new `panels` category rules codifying backdrop-filter compositor cost, filed from the 2026-04-19 goneidle.com modal-stutter fix — `backdrop-filter-on-opaque-fill`, `backdrop-filter-on-video-modal`, `fixed-nav-backdrop-filter-under-modal`, `video-missing-gpu-hint-in-modal`. Panels section grew 22 → 26 rules (total 68 → 72).
- `brand-asset-pipeline` SKILL.md: "Why no `.ico`" section documenting the `to-ico` 24-bit-BMP rendering pitfall observed in 2026 goneidle builds, and the safe PNG-only default this skill emits.
- `html-to-video` SKILL.md: "Production directives for marketing trailers" — virtual-clock 60fps capture, offline audio synthesis, ffprobe validation gate, and content-level rules (mockups over bullets, concrete numbers, no ambient pads, short outros). Codified from the goneIdle / TideWane trailer pipeline.

### Changed
- `html-to-video` v0.2 spec rewritten from browser `MediaRecorder` capture to caller-provided offline-synth + ffmpeg mux. The original architecture was abandoned by the TideWane pipeline before implementation — headless Chromium Web Audio drifts 10–50 ms/minute and `MediaRecorder` silently emits zeros on some Chromium versions. Rationale documented in the spec file.
- CI workflow: `actions/setup-node` 4 → 6, `actions/checkout` 4 → 6, `actions/upload-artifact` 4 → 7. Clears Node.js 20 deprecation annotations (GitHub Actions Node 20 runtime is being removed on 2026-09-16).
- Dependencies: grouped minor/patch rollup across `ajv`, `ajv-formats`, `sharp`, `playwright`, `@axe-core/playwright`, and vitest/coverage-v8 (PR #4). All passing on Ubuntu + Windows CI.

## [0.1.0] - 2026-04-14

### Added
- Initial public release of atelier — Claude Code plugin with 7 design-automation skills: `brand-memory`, `design-token-sync`, `og-card-generator`, `responsive-image-pipeline`, `brand-asset-pipeline`, `accessibility-design-audit`, `html-to-video`.
- JSON-Schema-validated `.atelier/brand.json` (Ajv 8).
- `/atelier-demo` end-to-end pipeline slash command.
- `/brand-init`, `/brand-get`, `/brand-set`, `/brand-audit` slash commands.
- Vitest unit tests (52 passing, 86% coverage) + integration chain test.
- GitHub Actions CI matrix (ubuntu-latest + windows-latest, Node 20).
- Dependabot config (weekly security, monthly minor/patch, grouped PRs).
- Launch-grade README with embedded demo GIF.
- `scripts/build-demo-gif.mjs` — automated storyboard → GIF pipeline using `html-to-video` + ffmpeg palettegen/paletteuse.
- MIT license.

### Notes
- Dependency pins deviate from the original spec: `vitest` `2.2.0` → `3.1.2` (major), `sharp` `0.34.1` → `0.34.5`, `playwright` `1.52.0` → `1.51.1`, `@axe-core/playwright` `4.10.2` → `4.10.1`. All substitutions are exact pins. Vitest 3 is API-compatible with the plan's usage (`defineConfig`, `test.include`, `coverage.provider: 'v8'`, `coverage.thresholds`).
- `svgo` dependency from the original spec was dropped — sharp's SVG rasterization is sufficient for Phase 1.

[Unreleased]: https://github.com/EthanY33/atelier/compare/v1.1.1...HEAD
[1.1.1]: https://github.com/EthanY33/atelier/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/EthanY33/atelier/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/EthanY33/atelier/compare/v0.2.1...v1.0.0
[0.2.1]: https://github.com/EthanY33/atelier/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/EthanY33/atelier/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/EthanY33/atelier/releases/tag/v0.1.0
