# Roadmap

[PR #68](https://github.com/EthanY33/atelier/pull/68) covers 19 of the 32 proposals for atelier after 1.1. The remaining 13 are deferred. Each page below records what the code does and keeps the original design and test plan for reference. The old estimates and milestones no longer set a release schedule.

See the [changelog](CHANGELOG.md) for release status and the [API reference](docs/api.md) for the supported options.

## Changes by area

| Area | In PR #68 | Deferred |
|---|---|---|
| [Audit settings](docs/roadmap/01-ci-gating.md) | Shared baseline [#21](https://github.com/EthanY33/atelier/issues/21), failure thresholds and exclusions [#22](https://github.com/EthanY33/atelier/issues/22) | Configuration file and per-rule severity overrides |
| [CI reports](docs/roadmap/02-ci-reporting.md) | Counts and job summary [#23](https://github.com/EthanY33/atelier/issues/23), pull request annotations [#24](https://github.com/EthanY33/atelier/issues/24) | SARIF [#25](https://github.com/EthanY33/atelier/issues/25) and JUnit XML [#26](https://github.com/EthanY33/atelier/issues/26) |
| [Multiple pages and timeouts](docs/roadmap/03-site-scale.md) | Page lists and globs in the Action [#27](https://github.com/EthanY33/atelier/issues/27), timeout and incomplete coverage warnings [#29](https://github.com/EthanY33/atelier/issues/29) | Multi-page CLI, sitemap discovery [#28](https://github.com/EthanY33/atelier/issues/28) and concurrent downloads |
| [Accessibility](docs/roadmap/04-wcag-coverage.md) | WCAG presets and manual checks [#30](https://github.com/EthanY33/atelier/issues/30), keyboard focus [#32](https://github.com/EthanY33/atelier/issues/32), reflow and text spacing [#33](https://github.com/EthanY33/atelier/issues/33), reduced motion [#34](https://github.com/EthanY33/atelier/issues/34) | Keyboard traps, combobox focus [#35](https://github.com/EthanY33/atelier/issues/35) and WCAG 2.2 by default [#31](https://github.com/EthanY33/atelier/issues/31) |
| [Brand tokens](docs/roadmap/05-brand-tokens.md) | Radii, durations and easings [#36](https://github.com/EthanY33/atelier/issues/36), stale file checks [#37](https://github.com/EthanY33/atelier/issues/37), Tailwind 4 [#40](https://github.com/EthanY33/atelier/issues/40) | Dark themes [#38](https://github.com/EthanY33/atelier/issues/38), DTCG [#39](https://github.com/EthanY33/atelier/issues/39) and SCSS |
| [Assets and video](docs/roadmap/06-assets-media.md) | Picture dimensions [#41](https://github.com/EthanY33/atelier/issues/41), store art [#42](https://github.com/EthanY33/atelier/issues/42), GIF and WebP [#45](https://github.com/EthanY33/atelier/issues/45), recording controls [#46](https://github.com/EthanY33/atelier/issues/46) | Card caching [#43](https://github.com/EthanY33/atelier/issues/43) and custom layouts [#44](https://github.com/EthanY33/atelier/issues/44) |
| [Distribution and testing](docs/roadmap/07-release-hardening.md) | Action pins and dependency audits [#47](https://github.com/EthanY33/atelier/issues/47), safer file writes [#48](https://github.com/EthanY33/atelier/issues/48) | Per-file coverage limits [#49](https://github.com/EthanY33/atelier/issues/49), card reference images [#50](https://github.com/EthanY33/atelier/issues/50), monthly upgrade reports [#51](https://github.com/EthanY33/atelier/issues/51) and npm distribution [#52](https://github.com/EthanY33/atelier/issues/52) |

## v2.0

| Deferred change | Why it needs a major release |
|---|---|
| Make WCAG 2.2 AA the default [#31](https://github.com/EthanY33/atelier/issues/31) | The [1.x contract](docs/api.md#semver-policy) covers the default tags. Use `--wcag 2.2` to opt in. |

## Compatibility

- In 1.x, `brand.json` can gain optional fields. New fields in `ux-raw.json` require a minor schema version bump. The [current schema](docs/api.md#ux-rawjson) accepts both 1.0 and 1.1.
- Runtime UX rules use the existing areas `transitions`, `inp`, `panels` and `mobile`. See the [contributing guide](CLAUDE.md#testing) for required fixtures and checks.
- Dependencies use exact pins. The plugin starts processes without a shell and makes no requests beyond the pages being audited or recorded.

## Outside this list

Listing the GitHub Action on GitHub Marketplace is a separate owner action in the GitHub release UI.

## Not planned

These are deliberate exclusions, drawn from CLAUDE.md, docs/architecture.md and docs/specs/runtime-ux-audit.md. A proposal that reverses one needs a new decision from the maintainer, not just a pull request.

| Not planned | Reason |
|---|---|
| Telemetry, usage analytics or crash reporting | CLAUDE.md and docs/architecture.md: no telemetry and no network calls beyond the page being audited or recorded. |
| Network calls beyond the audited or recorded page (remote rule packs, update checks, hosted reports) | Same rule. The static pass fetches only same-origin subresources with size and time caps. |
| Calling a model API from any skill | atelier is deterministic tooling; Claude Code drives it. Outputs must be byte-identical for the same inputs. |
| Dependabot or bot-authored upgrade pull requests | CLAUDE.md: exact pins upgraded by hand, every commit has a human author. |
| Install scripts or postinstall steps in the plugin | docs/architecture.md rule 2: marketplace installs run `npm ci --ignore-scripts`; Chromium is installed on demand. |
| Spawning processes through a shell | CLAUDE.md: binaries are resolved on PATH and spawned with `shell: false`. |
| Lab LCP and CLS rules reading `targets.lcpBudgetMs` and `targets.clsBudget` | docs/specs/runtime-ux-audit.md, Out of scope: Lighthouse covers LCP and CLS; throttled lab numbers on fixtures are too noisy for a CI gate. The fields stay validated and echoed. |
| Production field data (RUM) collection | docs/specs/runtime-ux-audit.md, Out of scope: the skill audits one page at a point in time and deploys nothing. |
| React-specific or framework-specific rules | docs/specs/runtime-ux-audit.md, Out of scope: the audit is framework-agnostic. |
| Automatic fixing of audit findings | docs/specs/runtime-ux-audit.md, Out of scope: the audits report; a codemod would be a separate tool. |
| Screenshot or frame-by-frame visual regression inside the audit | docs/specs/runtime-ux-audit.md, Out of scope. |
| Re-adding deferred runtime UX rules, including `combobox-focus-in-listbox` | docs/specs/runtime-ux-audit.md lists the reasons for each deferral, several contradicted by measurement. |
| A watch mode, shell completions, or a bespoke golden-file review tool | Reviewed and dropped as low value: regeneration takes seconds, most runs happen in Claude Code or CI, and `git diff` after `UPDATE_GOLDEN=1` already reviews goldens. |
