# atelier

Public Claude Code plugin, MIT, version 1.1. Eight design-automation skills share one brand file, `.atelier/brand.json`. Users receive only `plugins/atelier/`, so nothing outside it exists at runtime. `docs/architecture.md` has the layout and `docs/contributing.md` the other commands.

Run `bash scripts/check.sh` before you call a change done. CI runs the same script on Ubuntu, macOS and Windows with Node 22 and 24. It needs ffmpeg on PATH, because the video tests skip themselves without it.

A merge to `main` ships: `/plugin install` reads the default branch. Pushing a `v*.*.*` tag publishes a release and moves the `v1` tag that other people's workflows use (`docs/releasing.md`).

## Conventions

- Exact dependency pins, no ranges. Upgrade by hand (`npm install --prefix plugins/atelier --save-exact pkg@x.y.z`) and commit the regenerated `plugins/atelier/package-lock.json`. No Dependabot, so that every commit has a human author; `audit.yml` reports weekly.
- Nothing may rely on install scripts, because Claude Code installs the plugin with `npm ci --ignore-scripts` (and a 60 second budget).
- Plugin dependencies never go in the root `package.json`. Tests import them through `tests/helpers/plugin-deps.mjs`, so a test and the skill under test share one copy.
- `plugins/atelier/.claude-plugin/plugin.json` holds the version, never `marketplace.json`: plugin.json wins silently, so a second copy only goes stale.
- brand.json is JSON, validated against `schemas/brand.schema.json` on every load and save. Only brand-memory writes it; other skills call its `loadBrand()`. In 1.x the schema only gains optional fields, so a file that is valid today stays valid.
- No telemetry and no network calls beyond the page being audited or recorded. The README and SECURITY.md promise it.
- Never spawn through a shell, so arguments reach the binary literally: resolve with `findOnPath` or `ensureFfmpeg`, spawn with `shell: false`. Launch Chromium with `launchChromium` from `lib/preflight.mjs`, which turns a missing browser into the command that installs it.
- Escape brand and page values for where they land, so they can't break out of it: HTML, CSS, JS string literals via `JSON.stringify`, Markdown.
- Exit codes: 0 ok; 1 audits found critical or serious (also `brand validate` errors, `doctor` failures); 2 usage error or could not run. `runCli` returns the code and never calls `process.exit`, and importing a skill (even under `node -e`) never starts its CLI: the tests run it in-process, and the SKILL.md examples import it.
- `SKILL.md` and command files use `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_SKILL_DIR}`. Claude Code substitutes them when loading the file; they are not env vars, so code never reads them. Never reference repo paths there: they don't exist after install.
- Exports, flags, outputs, exit codes and `ux-raw.json` are semver-covered: update `docs/api.md` with any change to them.
- Prose and tool output: ASCII, no em or en dashes, no emoji.

## Testing

- Every behavior change gets a test: API in `tests/<skill>.test.mjs`, CLI in `tests/<skill>-cli.test.mjs`. The 70% coverage gate never goes down; add tests instead.
- A runtime-ux rule needs a triggering case, a near miss, a fixture trigger and a regenerated golden (`UPDATE_GOLDEN=1 npx vitest run tests/runtime-ux-audit`, then review the diff). `registry.test.mjs` checks the SKILL.md rule tables, headline groups and rule counts.
- Run `npm run smoke:plugin` after touching dependencies, file layout or runtime path resolution. It installs a copy the way Claude Code does, which the test suite does not.

## Commits

Conventional Commits (`feat`, `fix`, `docs`, `test`, `chore`, `refactor`, `ci`, `build`), scope = skill name. No AI attribution, no `Co-Authored-By` or other co-author trailers, and no bot authors: every commit has a human author. User-facing changes get an entry under `## [Unreleased]` in `CHANGELOG.md`.
