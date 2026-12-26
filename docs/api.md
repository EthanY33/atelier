# API and CLI reference

This page is the atelier 1.0 stability contract: for each skill, the functions it exports, the options they take and their defaults, what they return and throw, the CLI flags, the files written and the exit codes. Everything listed here follows semver from 1.0.0. Each skill's `SKILL.md` is the version Claude reads; this page is for people and scripts.

[Semver policy](#semver-policy) / [Conventions](#conventions) / [atelier CLI](#the-atelier-cli) / [brand-memory](#brand-memory) / [design-token-sync](#design-token-sync) / [og-card-generator](#og-card-generator) / [responsive-image-pipeline](#responsive-image-pipeline) / [brand-asset-pipeline](#brand-asset-pipeline) / [accessibility-design-audit](#accessibility-design-audit) / [html-to-video](#html-to-video) / [runtime-ux-audit](#runtime-ux-audit) / [GitHub Action](#github-action) / [Shared library](#shared-library) / [brand.json](#brandjson) / [ux-raw.json](#ux-rawjson) / [Audit baseline](#audit-baseline) / [Error codes](#error-codes)

## Semver policy

A breaking change to anything covered below ships only in a major release. Minor releases add features; patch releases fix bugs.

Covered:

- Every export listed on this page: its name, parameters, option names and defaults, return shape, and the `code` of each error it throws.
- Every CLI command, argument and flag listed here, its default, the files it writes and their names, the `--json` output shapes, and the exit codes.
- The `atelier` subcommands and skill aliases, and the slash command names.
- The inputs, defaults, outputs, report paths and exit codes of the [GitHub Action](#github-action).
- `brand.schema.json`. In 1.x it only gains optional fields: no new required field, no removed field, no narrower type, pattern or enum. A brand.json that is valid under 1.0 stays valid in every 1.x release. A brand.json that uses a field added in 1.y needs atelier 1.y or newer, because unknown keys are rejected.
- `ux-raw.json` with `schemaVersion` `"1.0"` or `"1.1"` ([below](#ux-rawjson)).
- The [audit baseline](#audit-baseline) file with `schemaVersion` `"1"`.
- runtime-ux-audit rule ids and suppression markers. A rule id is never reused for a different check.
- The minimum Node version, 22. Raising it is a breaking change.

Not covered (may change in any release; the CHANGELOG lists each change):

- Human-readable text: `--help` output, progress lines, warning and error message wording, the layout of `a11y-report.md` and `ux-report.md`, and the GitHub Action's job summary and annotations. Match errors on `err.code`, not on the message.
- Which pages pass an audit. Minor releases may add runtime-ux rules, any release may tune a rule's detection or severity to cut false positives, and a dependency upgrade may add axe-core rules. A page that passes on 1.0 can fail on a later 1.x. To keep a CI gate fixed, pin an exact release (`EthanY33/atelier@v1.0.0`) instead of `@v1`. The same goes for how a [baseline](#audit-baseline) recognizes a finding: after a change, a known one can count as new until you record it again.
- Byte-exact output. Images, cards and videos can differ across releases as sharp, libvips, Chromium and ffmpeg change.
- Exports and files not on this page: modules under a skill's `lib/`, `rules/`, `dynamic/` or `emitters/` folders, `USAGE` strings, test hooks, `scripts/action-report.mjs`, `scripts/run-demo.mjs` and the layout of `atelier demo` output.
- Dependency versions. Pins can move in any release.

Deprecation: a covered API that is going away is marked deprecated on this page and in the CHANGELOG first, keeps working for the rest of that major version, and is removed in the next one.

## Conventions

**Importing.** atelier is not published to npm. Import a skill by path from an installed plugin or a clone of the repo; every module is ESM. Pass absolute paths through `pathToFileURL`, which also makes Windows paths work:

```js
import { pathToFileURL } from 'node:url';
const root = '/path/to/atelier/plugins/atelier';
const { syncTokens } = await import(pathToFileURL(`${root}/skills/design-token-sync/index.mjs`).href);
```

Importing a skill never starts its CLI, including under `node -e`.

**Paths.** Relative paths resolve against `process.cwd()` unless an option says otherwise.

**Output files.** A path inside the project must still be inside it after symbolic links and Windows junctions are followed. A broken link or one leading outside stops the command with exit 2. To write elsewhere, pass the destination directly. The project is the working directory for most skills, the project root for brand and tokens, and `cwd` for the runtime UX audit. This check also applies to baseline updates and video posters.

Each ordinary file is replaced by a rename after the new content is complete. A failed replacement leaves the previous file intact. If the destination is locked, close the program holding it and retry. Other hard links keep their original content. A run that writes several files can finish some before another fails.

**Errors.** Errors a caller may want to handle carry a string `code` ([index](#error-codes)). A missing prerequisite is a `PreflightError` whose `fix` is the command that repairs it. An option of the wrong type is a `TypeError`, usually without a code.

**CLIs.** Every skill runs as `atelier <alias> ...` or `node <plugin>/skills/<name>/index.mjs ...`. `-h` or `--help` prints usage to stdout and exits 0. A usage error prints the message and the usage to stderr. A runtime failure prints `atelier: <message>` to stderr, plus `  Fix: <command>` when there is a known fix. Each skill also exports its CLI as a function that returns the exit code and never calls `process.exit`.

| Exit code | Meaning |
|---|---|
| `0` | Success. For audits: no critical or serious findings, by default. |
| `1` | Audits: critical or serious findings, by default; `--fail-on` changes which ones count, and `--baseline` leaves out the known ones. `atelier brand validate`: schema errors. `atelier tokens --check`: a stale or missing token file. `atelier doctor`: a check failed. |
| `2` | Usage error, or the command could not run: missing input, missing prerequisite, invalid brand.json, runtime failure. |

## The atelier CLI

`plugins/atelier/bin/atelier`. Claude Code puts the plugin's `bin/` on the Bash tool's PATH, so inside a session it runs as `atelier`. Anywhere else, run `node <plugin>/bin/atelier`.

On Windows, cmd.exe and PowerShell start it through `bin/atelier.cmd`. From PowerShell an argument that contains `|`, `<` or `>` is still read by cmd.exe before atelier starts: the text after a `|` runs as a command and `>` writes a file. Pass such an argument, and any argument taken from a file or a web page, with `node <plugin>\bin\atelier ...` instead. A line written as `cmd /c ""<path>\atelier.cmd" ..."` hands everything after the file name to atelier unparsed; write `cmd /d /c` to keep cmd syntax.

| Command | What it does | Exit codes |
|---|---|---|
| `atelier`, `atelier --help` | Print usage | 0 |
| `atelier --version` | Print the plugin version | 0 |
| `atelier doctor [--no-browser] [--json]` | Check Node, dependencies, sharp, Chromium, ffmpeg and `./.atelier/brand.json`, with a fix for each problem | 0 ready (warnings allowed), 1 a check failed, 2 usage error |
| `atelier demo [-o, --out <dir>]` | Run every skill on the bundled fixtures into `<dir>` (default `./atelier-demo`) | 0, or 2 on a usage error or failure |
| `atelier <alias> [args...]` | Run a skill's CLI | the skill's code; 2 for an unknown command or when the skill process is ended by a signal (stderr names it). SIGTERM and SIGHUP sent to the wrapper are relayed to the skill process, and so is SIGINT when the wrapper has no terminal on stdin, stdout or stderr (with a terminal, Ctrl+C already reaches the skill and the wrapper waits for it to exit) |

Aliases: `brand` (brand-memory), `tokens` (design-token-sync), `og` (og-card-generator), `images` (responsive-image-pipeline), `assets` (brand-asset-pipeline), `a11y` (accessibility-design-audit), `video` (html-to-video), `ux` (runtime-ux-audit). The full skill name works too: `atelier runtime-ux-audit ...`.

`doctor --json` prints `{ ok, version, pluginRoot, checks }`. Each check is `{ name, status, detail, fix? }`, with `name` one of `node`, `dependencies`, `sharp`, `chromium`, `ffmpeg`, `brand.json` and `status` one of `ok`, `warn`, `fail`. `ok` is false when any check has status `fail`. Chromium, ffmpeg and a missing brand.json only warn. `--no-browser` skips the `chromium` check.

`demo` writes only inside `<dir>`, which must be new, empty, or an earlier demo output. It refuses the working directory, its parents, the home directory, a filesystem root and the plugin itself. The video step is skipped when ffmpeg is not on PATH.

## brand-memory

`skills/brand-memory/index.mjs`, CLI `atelier brand`. Owns `<root>/.atelier/brand.json`; no other skill writes it. Every function is synchronous.

### Exports

- `loadBrand(projectRoot: string): object`. Reads `<projectRoot>/.atelier/brand.json` and validates it against the schema. A UTF-8 or UTF-16 byte order mark is accepted. Throws `BRAND_NOT_FOUND`, `BRAND_INVALID` (malformed JSON or a schema failure; `err.errors` is a `string[]` of messages that name the dotted property) or `BRAND_UNREADABLE`.
- `saveBrand(projectRoot: string, cfg: object): void`. Validates, then writes 2-space JSON with a trailing newline, creating `.atelier/` if needed. Throws `BRAND_INVALID` before writing anything, or `BRAND_UNWRITABLE`.
- `initBrand(projectRoot: string, opts): object`. Builds a config from `opts`, validates it and writes it in one step, then returns it. Blank optional values are left out of the file.

  | Option | Default | Written to |
  |---|---|---|
  | `studio` | required | `brand.studio` |
  | `primaryColor` | required | `palette.bg` |
  | `bodyFont` | required | `typography.body` |
  | `product` | none | `brand.product` |
  | `voice` | none | `brand.voice`; a comma-separated string or an array |
  | `accent` | none | `palette.accent` |
  | `displayFont`, `monoFont` | none | `typography.display`, `typography.mono` |
  | `deployTarget` | none | `deploy.target` |
  | `withSchema` | `false` | adds `"$schema": BRAND_SCHEMA_URL` |
  | `overwrite` | `true` | `false` throws `BRAND_EXISTS` when the file exists |

  A missing required value fails validation (`BRAND_INVALID`).
- `validateBrand(cfg: unknown): { valid: boolean, errors: string[] }`. Validates without touching disk.
- `auditBrand(cfg: object): { missing: string[] }`. Recommended fields that are absent or empty, in this order: `brand.product`, `brand.voice`, `typography.display`, `logos.mark`, `logos.wordmark`, `social`, `deploy.target`.
- `getPath(obj: object, path: string): unknown`. Value at a dotted path such as `palette.bg`, or `undefined`. Follows own properties only.
- `setPath(obj: object, path: string, value: unknown): object`. Deep clone of `obj` with the value set; missing objects are created and `obj` is not changed. Throws `TypeError` for an empty or non-string path, and `Error` for an empty segment, a `__proto__`, `constructor` or `prototype` segment, a non-numeric key inside an array, or an index that leaves a gap.
- `brandFilePath(projectRoot: string): string`. `<projectRoot>/.atelier/brand.json`.
- `BRAND_SCHEMA_URL: string`. Public URL of `brand.schema.json`.
- `runCli(argv?: string[], { cwd?, stdout?, stderr? }?): number`. The CLI, synchronous. `stdout` and `stderr` are objects with `write(s)`.

### CLI

```
atelier brand <init|get|set|audit|validate|path> [options]
```

| Command | Flags | Does |
|---|---|---|
| `init` | `--studio`, `--product`, `--voice <a,b,c>`, `--bg <hex>`, `--accent <hex>`, `--body-font`, `--display-font`, `--mono-font`, `--deploy <target>`, `--force` | Creates brand.json with a `$schema` key, then prints the audit. Defaults: studio = the root folder name, `--bg #111111`, `--body-font "system-ui, sans-serif"`. Refuses to overwrite without `--force`. |
| `get <path>` | `--raw` | Prints the JSON value at a dotted path; `--raw` prints a string without quotes. |
| `set <path> <value>` | | Sets one value, validates the whole file, saves it, prints `<path> = <json>`. The value is parsed as JSON when it is valid JSON, otherwise kept as a string. String fields keep numbers as text, `brand.voice` and `deploy.stores` split a comma list, palette values may omit the `#`, and extra words are joined with spaces. |
| `audit` | `--json` | Lists missing recommended fields with a `set` command for each. Always exits 0. |
| `validate` | `--json` | Checks the file against the schema. |
| `path` | | Prints the absolute path of brand.json. |

Every command takes `--root <dir>` (default: the current directory). A value that starts with `-` goes after `--` (`set -- typography.body "-apple-system, sans-serif"`) or uses `=` (`--body-font=-apple-system`). `get`, `set` and `audit` read the file without validating it, so `set` can repair an invalid field.

`audit --json` prints `{ path, complete, missing, valid, errors }`. `validate --json` prints `{ path, valid, errors }`.

Exit codes: 0 success; 1 `validate` found errors (including malformed JSON); 2 usage error, missing or unreadable brand.json, `get` on an unset path, or a rejected `init` or `set`.

## design-token-sync

`skills/design-token-sync/index.mjs`, CLI `atelier tokens`. Reads `palette`, `typography`, `motion.duration`, `motion.easing` and `surfaces.radius` from brand.json and writes token files. It reads its outputs back only to compare them (`checkTokens`, `--check`) and never calls Figma.

### Exports

- `syncTokens(opts?): Promise<string[]>`. Loads `<projectRoot>/.atelier/brand.json`, renders the requested files, then writes them. All files are rendered before any is written, so a bad value leaves earlier output untouched. Resolves to absolute paths in the order `tokens.css`, `tailwind.config.js`, `tokens.d.ts`, `figma-variables.json`, `tokens.js`, `tailwind-theme.css`, limited to the requested targets.

  | Option | Default | Meaning |
  |---|---|---|
  | `projectRoot` | `process.cwd()` | Directory holding `.atelier/brand.json` |
  | `outDir` | `'dist/tokens'` | Output directory; absolute, or relative to `projectRoot` |
  | `targets` | the first four | Array or comma-separated string of `css`, `tailwind`, `dts`, `figma`, `tailwind4` |
  | `onWarning` | print to stderr | `(message: string) => void`; called once per `motion.easing` value that is left out of the files |

  Throws the brand-memory codes, a `TypeError` for an empty or unknown target or an `onWarning` that is not a function, or `DEPS_MISSING`.
- `checkTokens(opts?): Promise<{ stale: string[], missing: string[] }>`. Compares the files on disk with the ones `syncTokens` would write now. Takes `projectRoot`, `outDir` and `targets` with the same defaults; pass the values the files were generated with. Writes nothing and does not create `outDir`. `stale` holds the files whose text differs and `missing` the files that do not exist, as absolute paths in the order above. CRLF line endings and a byte order mark do not count as a difference. A skipped easing is not reported. Throws what `syncTokens` throws, and an `Error` for a path that exists but cannot be read, such as a directory.
- `emitCss(cfg)`, `emitTailwind(cfg)`, `emitDts(cfg)`, `emitJs(cfg)`, `emitFigmaVariables(cfg)`, `emitTailwindTheme(cfg)`: each takes a brand config object and returns the file content as a string, with no I/O. They throw a `TypeError` for a palette value that is not a CSS color, or a duration or radius that is not a number with a unit (brand.json only allows hex colors and such numbers, so this only happens with a hand-built config). An easing that is not a CSS easing keyword, or `cubic-bezier()`, `steps()` or `linear()` with plain arguments, is left out, never thrown, because brand.json accepts any string there.
- `TARGETS: readonly string[]`. `['css', 'tailwind', 'dts', 'figma', 'tailwind4']`. Every accepted target. A run without targets writes the first four; `tailwind4` is opt-in.
- `parseTargets(targets?: string | string[]): Set<string>`. Normalizes a target list; `undefined` means the first four. Throws a `TypeError` for an empty or unknown target.
- `runCli(argv?: string[], { stdout?, stderr? }?): Promise<number>`. `stdout` and `stderr` are objects with `write(s)`.

### CLI

```
atelier tokens [projectRoot] [--root <dir>] [--out <dir>] [--targets css,tailwind,dts,figma,tailwind4] [--check]
```

Give the project root as the argument or with `--root`, not both. Prints each written file's absolute path on its own line. Warnings go to stderr as `atelier: warning: ...`; the files are still written.

`--check` (default off) runs `checkTokens` instead of writing. It prints one `stale: <path>` or `missing: <path>` line per file on stdout and a hint on stderr, or a single line on stdout when every file is up to date.

| Target | File | Contents |
|---|---|---|
| `css` | `tokens.css` | `:root` with `--color-<key>` per palette entry, `--font-<slot>` per font, then `--duration-<key>`, `--easing-<key>` and `--radius-<key>` |
| `tailwind` | `tailwind.config.js` | ESM `export default { theme: { extend: { colors, fontFamily, transitionDuration, transitionTimingFunction, borderRadius } } }` |
| `dts` | `tokens.js`, `tokens.d.ts` | Frozen `colors`, `fonts`, `durations`, `easings` and `radii` objects, one `export const` per color, and their types |
| `figma` | `figma-variables.json` | Request body for Figma `POST /v1/files/:file_key/variables`: `palette`, `typography` and `radius` collections, radii in px (`rem` times 16; `em` and `%` left out) |
| `tailwind4` | `tailwind-theme.css` | Opt-in. One `@theme` block for Tailwind 4 with `--color-<key>`, `--font-<slot>`, `--radius-<key>`, `--ease-<key>` and `--transition-duration-<key>`; import it after `tailwindcss` |

Durations, easings and radii come from `motion.duration`, `motion.easing` and `surfaces.radius`. Each of these groups is written only when it has entries.

Exit codes: 0 written, or up to date with `--check`; 1 `--check` found a stale or missing file; 2 usage error or failure.

## og-card-generator

`skills/og-card-generator/index.mjs`, CLI `atelier og`. Renders 1200x630 PNG cards in headless Chromium. Reads `palette.bg` (default `#111111`), `palette.fg` (default black or white, whichever contrasts more with `bg`), `palette.accent` (shapes and glow only; default `palette.fg`), `typography.display` (falls back to `body`), `typography.body`, `brand.studio` (falls back to `brand.product`), `brand.product` (title fallback) and, in the CLI, `logos.mark`.

### Exports

- `generateCards(opts): Promise<string[]>`. One `<outDir>/<slug>.png` per page with one browser for the whole batch. Every page and slug is checked before anything is written. Resolves to the paths in page order; an empty `pages` array resolves to `[]` without starting a browser.
- `generateCard(opts): Promise<string>`. One card at `outPath`; resolves to `outPath`.
- `buildCardHtml(brand, page, { fonts?, mark? }?): string`. The card HTML without rendering it.

| Option | Default | Meaning |
|---|---|---|
| `brand` | required | Brand object, as returned by brand-memory `loadBrand` |
| `pages` (`generateCards`) | required | Array of pages |
| `outDir` (`generateCards`) | required | Output directory |
| `page` (`generateCard`) | required | One page |
| `outPath` (`generateCard`) | required | PNG path to write |
| `fonts` | none | `{ display?, body? }`: font files (`.woff2`, `.woff`, `.ttf`, `.otf`) inlined for the brand fonts |
| `mark` | none | Logo file (`.svg`, `.png`, `.jpg`, `.webp`, at most 2 MB) inlined on the card. The API does not read `logos.mark`; pass it |
| `browser` | launch one | A Playwright `Browser` to reuse; it is left open |
| `onWarning` | print to stderr | `(message: string) => void` for low contrast, missing fonts and shortened text |

A page is `{ slug?, title?, subtitle?, description? }`. `slug` is the file name and footer path: lowercase letters, digits, `-` and `_`, with `/` between segments for nested folders; default `index`. `title` falls back to `brand.product`; `description` is an alias for `subtitle`.

Throws an `Error` for an invalid brand value, page, slug, duplicate output path, unreadable font file or unusable mark (missing, too large, unsupported type, network path), and `CHROMIUM_MISSING`, `CHROMIUM_DEPS_MISSING` or `PLAYWRIGHT_MISSING` when the browser cannot start.

- `runCli(argv: string[], { cwd?, stdout?, stderr? }?): Promise<number>`. Here `stdout` and `stderr` are functions `(s: string) => void`.

### CLI

```
atelier og <pages.json> [outDir] [options]
atelier og --title <text> [--subtitle <text>] [--slug <slug>] [--out <dir>] [options]
```

| Flag | Default | Meaning |
|---|---|---|
| `<pages.json>` | | `{ "pages": [ ... ] }` or a bare array of pages |
| `[outDir]`, `--out <dir>` | `og-cards` | Output directory (give it once) |
| `--title`, `--subtitle`, `--slug` | | One card without a manifest; `--subtitle` and `--slug` need `--title` |
| `--project <dir>` | current directory | Project root holding `.atelier/brand.json` |
| `--font-display <file>`, `--font-body <file>` | | Font files for the brand fonts |
| `--mark <file>` | `logos.mark` when set | Logo on the card. A `logos.mark` outside the project root is refused |
| `--no-mark` | | Leave the logo off (not with `--mark`) |

Prints the written paths. Warnings go to stderr as `atelier: warning: ...`; cards are still written.

Exit codes: 0 cards written; 2 usage or runtime error.

## responsive-image-pipeline

`skills/responsive-image-pipeline/index.mjs`, CLI `atelier images`. Resizes images with sharp. Does not read brand.json.

### Exports

- `processImage(opts): Promise<Result>`. Applies EXIF orientation, then writes AVIF and WebP variants (never upscaled), a fallback file for `<img src>` and an LQIP placeholder. Widths above the source are skipped and the source width becomes the top size. A rerun with the same input bytes, options, pipeline version and sharp version, whose files all exist, is a cache hit and writes nothing.

  | Option | Default | Meaning |
  |---|---|---|
  | `input` | required | File path or `file://` URL (string or `URL`) |
  | `outDir` | required | Output folder |
  | `widths` | `[480, 768, 1280, 1920]` | Target widths in px |
  | `formats` | `['avif', 'webp']` | `<source>` formats, best first; also `jpg`, `png` |
  | `fallback` | `'auto'` | `<img src>` format: `auto` (png for transparent, PNG or GIF sources, jpg otherwise), `jpg`, `png`, `webp`, `avif`, or `false` for none |
  | `lqipWidth` | `24` | Placeholder width in px |
  | `quality` | `{ avif: 60, webp: 78, jpg: 80 }` | Encoder quality per format |
  | `background` | `'#ffffff'` | Color transparent pixels are flattened onto for JPEG output |
  | `name` | input file name without extension | Output file stem |

  `Result` is `{ cached, variants, lqip, basename, widths, skippedWidths, formats, fallback, fallbackFormat, lqipPath, source: { path, format, width, height, transparent }, images: [{ path, format, width, height }] }`. `variants` lists the `<source>` files only; `lqip` is a data URL; `fallback` and `fallbackFormat` are `null` when there is no fallback file.

  Throws a `TypeError` for an invalid option, an `Error` for an unreadable input, an oversized variant or a name that would overwrite the source or another image's files, and `SHARP_MISSING` when sharp cannot load. The size limit is 16384 px for AVIF and 16383 px for WebP. The error names the largest width that fits. A failed regeneration removes newly created files and invalidates the cache. Earlier exports and completed replacements stay on disk.
- `buildPictureSnippet(opts): string`. A `<picture>` element. Pass the `processImage` result straight in (`{ ...result, alt }`) so the srcset and the size of the `<img>` match the files on disk.

  | Option | Default | Meaning |
  |---|---|---|
  | `basename` | required | File stem on disk; URL-encoded in full |
  | `widths` | required | Widths to list |
  | `formats` | `['avif', 'webp']` | One `<source>` per format |
  | `fallbackFormat` | last of `formats` | Extension of the `<img src>` file |
  | `alt` | `''` | Alt text (empty means decorative) |
  | `sizes` | `'100vw'` | `sizes` attribute |
  | `baseUrl` | `''` | Prefix for every URL, such as `/img/`; existing `%XX` escapes are kept |
  | `loading` | `'lazy'` | `lazy` or `eager` |
  | `images` | none | The `images` of a `processImage` result. The entry for the largest width gives the `<img>` its `width` and `height`; when there is none, or its height is not a positive whole number, both are left out |
  | `noDimensions` | `false` | Leave `width` and `height` off the `<img>` |

  `width` and `height` hold the space while the picture loads, and also set the size it is shown at, so the page needs `img { max-width: 100%; height: auto; }`. The picture is then as wide as its file, or as its container when that is narrower. Without the rule it takes its full pixel width instead of following `sizes`, and CSS that sets only `max-width` stretches it. With `noDimensions` the width follows `sizes`.

  Every attribute is HTML-escaped. Throws a `TypeError` for a missing `basename`, an unsupported `fallbackFormat` or an invalid `loading`.
- `runCli(argv?: string[], { stdout?, stderr? }?): Promise<number>`. `stdout` and `stderr` are objects with `write(s)`.

### CLI

```
atelier images <input...> --out <dir> [options]
```

An input is an image file, a `file://` URL or a folder (its images, not recursive). Flags: `-o, --out <dir>` (required), `-w, --widths <list>`, `-f, --formats <list>`, `--fallback <fmt>` (`none` for no fallback), `--lqip-width <px>`, `--name <stem>` (one input only), `--alt <text>`, `--sizes <value>`, `--base-url <url>`, `--loading <lazy|eager>`, `--no-dimensions` (no `width` and `height` on the `<img>`, for a page without the CSS above), `--json`. Defaults match the API. In one run, inputs that share a stem get distinct names. Remote URLs are not fetched.

Output per source `<name>`: `<name>-<w>.avif` and `<name>-<w>.webp` per width, `<name>-<top>.jpg` or `.png` (the fallback, unless it is already a variant), `<name>-lqip.txt` (the placeholder data URL) and `<name>.cache` (the cache manifest; delete it to force regeneration). Text mode prints a summary and the snippet per input. `--json` prints one JSON array with an entry per input: `{ input, ok: true, ...Result, snippet }` or `{ input, ok: false, error }`.

Exit codes: 0 every input processed or cached; 2 usage error, or at least one input failed (the others still run).

## brand-asset-pipeline

`skills/brand-asset-pipeline/index.mjs`, CLI `atelier assets`. Renders one mark into PNG icons and banners with sharp. With a brand, reads `palette.bg` (background), `logos.mark` (default mark) and `deploy.stores` (adds the target of each store it lists).

### Exports

- `generateAssets(opts): Promise<{ files: string[], targets: string[], backgroundColor: string }>`. Nothing is written until every input is valid and every image has rendered. Existing files with the same names are overwritten.

  | Option | Default | Meaning |
  |---|---|---|
  | `outDir` | required | Output directory, created if missing |
  | `markSvg` | brand `logos.mark` | The mark: SVG (UTF-8 or UTF-16) or PNG, JPEG, WebP. A `logos.mark` default must be a relative path inside the project root. |
  | `targets` | `favicons`, `app-icons`, `social`, plus each store that brand `deploy.stores` lists, in the order `steam`, `itch`, `apple`, `google` | Array of preset names |
  | `backgroundColor` | brand `palette.bg`, else `#110f1b` | `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`; the `#` is optional |
  | `brand` | none | Brand object from `loadBrand` |
  | `projectRoot` | none | Reads `<projectRoot>/.atelier/brand.json` when `brand` is not given; also the base for `logos.mark` (default `process.cwd()`) |

  Explicit options win over the brand. Throws a `TypeError` for a missing `outDir` or mark or a wrongly typed option; an `Error` for an unknown target, a bad hex color, an unreadable mark, a `logos.mark` outside the root, a remote, network or device `<image>` link, a link over the size or count limits, or a mark that renders fully transparent; the brand-memory codes when loading brand.json; and `SHARP_MISSING`.
- `PRESETS`. Frozen table of targets: `{ favicons, 'app-icons', social, steam, itch, apple, google }`, each an array of `{ name, size }` (square icons) or `{ name, w, h }` (banners). `opaque: true` marks the files that are flattened onto the background color: `apple-touch-icon.png`, `app-store-icon.png`, `google-play-icon.png` and `google-play-feature-graphic.png`. They have no alpha channel, except `google-play-icon.png`, where `alphaChannel: true` adds a fully opaque one.
- `runCli(argv?: string[], { stdout?, stderr? }?): Promise<number>`. `stdout` and `stderr` are objects with `write(s)`.

### CLI

```
atelier assets [<mark.svg>] --out <dir> [-t, --targets <list>] [--bg <hex>] [--root <dir>] [--json]
```

`-o, --out` is required. Pass the mark, or `--root <dir>` with `logos.mark` set. `--root` reads `<dir>/.atelier/brand.json` for all three defaults. `--json` prints the result object.

| Target | Files |
|---|---|
| `favicons` | `favicon-16.png`, `favicon-32.png`, `favicon-48.png`, `favicon-64.png`, `favicon-180.png` (transparent) |
| `app-icons` | `apple-touch-icon.png` 180 (opaque), `android-chrome-192.png`, `android-chrome-512.png` |
| `social` | `og-cover.png` 1200x630, `twitter-cover.png` 1500x500, `linkedin-cover.png` 1584x396 |
| `steam` | `steam-header.png` 460x215, `steam-capsule-main.png` 616x353, `steam-capsule-small.png` 231x87 |
| `itch` | `itch-cover.png` 630x500 |
| `apple` | `app-store-icon.png` 1024 (opaque, no alpha channel) |
| `google` | `google-play-icon.png` 512 (opaque, with an alpha channel), `google-play-feature-graphic.png` 1024x500 (opaque, no alpha channel) |

No `favicon.ico` is written.

Exit codes: 0 assets written; 2 usage error or failure.

## accessibility-design-audit

`skills/accessibility-design-audit/index.mjs`, CLI `atelier a11y`. WCAG A and AA audit (2.1 by default) with axe-core in headless Chromium. Does not read brand.json.

### Exports

- `auditPage(opts): Promise<{ violations, pass, reportPath, rawPath, url, tags }>`. Opens the page, waits for the load event, then up to `settleTimeoutMs` for network idle and web fonts, then `waitFor`; runs axe; writes the report and the raw JSON. Nothing is written when the audit cannot run. `violations` is `{ critical, serious, moderate, minor, all }`, each an array of axe violation objects. `pass` is false when a violation has the `failOn` impact or a worse one. `url` is the audited URL (a file path becomes a `file://` URL). With `baseline`, `violations` holds only new ones, and the result also has `baselined`, the number of elements left out, and `fixed`, the known findings that are gone, as `{ rule, selector, count }`. With `baseline` or `updateBaseline` it has `notChecked`, the number of known findings that the run [could not look for](#audit-baseline). A page opened from disk only loads files under `root`; see [Local pages](#local-pages).

  | Option | Default | Meaning |
  |---|---|---|
  | `url` | required | http(s), `file:` or `data:` URL, or a path to an HTML file |
  | `outDir` | required | Directory for `a11y-report.md` and `a11y-raw.json` |
  | `tags` | `DEFAULT_TAGS` | axe tags, array or comma-separated string; unknown tags throw |
  | `wcagVersion` | none | `'2.0'`, `'2.1'` or `'2.2'`: run the Level A and AA tags of that WCAG version instead of `tags`. Each version includes the ones before it; `'2.1'` equals `DEFAULT_TAGS` and `'2.2'` adds `wcag22aa` |
  | `waitFor` | none | CSS selector that must be in the DOM before the audit |
  | `failOn` | `'serious'` | The least serious impact that makes `pass` false: `'critical'`, `'serious'`, `'moderate'`, `'minor'`, or `'none'` for always true. A violation without an impact never counts. |
  | `ignore` | none | axe rule ids to skip, an array or one string; an unknown id throws |
  | `exclude` | none | CSS selectors of elements to leave out with everything inside them, frames and shadow roots included; an array or one string. A selector matches in the page itself, not inside its frames or shadow roots. One that matches nothing is allowed; one the browser cannot parse throws. |
  | `baseline` | none | Path to a [baseline](#audit-baseline) file. The known findings in it do not count. |
  | `updateBaseline` | `false` | Write the findings of this run to `baseline`, by default `.atelier/audit-baseline.json`, and leave nothing out |
  | `timeoutMs` | `30000` | Navigation, load event and `waitFor` timeout |
  | `settleTimeoutMs` | `10000` | Maximum wait for network idle and fonts (best effort) |
  | `analyzeTimeoutMs` | `60000` | Maximum time for the axe run |
  | `allowHttpError` | `false` | Audit a page that answers HTTP 4xx or 5xx instead of throwing |
  | `root` | the HTML file's folder | Local pages only: the folder whose files the page may load |
  | `onWarning` | print to stderr | `(message: string) => void`; called once per blocked local file for the first five, then once more to say that others were blocked and are not listed |
  | `browser` | launch one | A Playwright `Browser` to reuse; it is left open |

  Throws an `AuditError` with one of these codes: `INPUT_NOT_FOUND`, `INPUT_IS_DIRECTORY`, `OUTSIDE_ROOT`, `INVALID_URL`, `UNSUPPORTED_SCHEME`, `INVALID_TAGS`, `UNKNOWN_TAG`, `UNKNOWN_RULE`, `NAVIGATION_FAILED`, `HTTP_ERROR`, `LOAD_TIMEOUT`, `WAIT_FOR_FAILED`, `INVALID_SELECTOR`, `ANALYZE_TIMEOUT`, `NO_RULES`. Throws `AXE_MISSING`, `PLAYWRIGHT_MISSING`, `CHROMIUM_MISSING` or `CHROMIUM_DEPS_MISSING` when a prerequisite is missing, `BASELINE_INVALID` for a baseline file it cannot use, and a `TypeError` for an invalid option, including any other `wcagVersion` or `wcagVersion` together with `tags`.
- `AuditError`. `Error` subclass with `name: 'AuditError'` and `code`.
- `DEFAULT_TAGS: readonly string[]`. `['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']`.
- `groupByImpact(violations: object[]): { critical, serious, moderate, minor, all }`. Violations without a known impact appear only in `all`.
- `buildMarkdownReport({ url, finalUrl?, timestamp, violations, tags?, axeVersion?, incomplete?, incompleteCount?, failOn?, ignore?, exclude?, baseline? }): string`. The report text; `violations` is the grouped object, and `baseline` is `{ page, leftOut, notChecked?, update? }` for the `Baselined` line. `incomplete` is axe's array of rules it could not decide, which the report lists; `incompleteCount` (default: its length) is the number in the header.
- `runCli(argv?: string[], { stdout?, stderr? }?): Promise<number>`. `stdout` and `stderr` are objects with `write(s)`.

`mdCodeSpan`, `formatTarget`, `newViolations` and `USAGE` are also exported, for the tests and the GitHub Action; they are not covered.

### CLI

```
atelier a11y <url|file> [outDir] [options]
```

`[outDir]` or `-o, --out <dir>` (default `a11y-report`), `--wcag <2.0|2.1|2.2>` (default 2.1) or `--tags <list>`, `--wait-for <selector>`, `--timeout <ms>`, `--settle-timeout <ms>`, `--analyze-timeout <ms>`, `--allow-http-error`, `--root <dir>`. A bare host such as `example.com` is not guessed; pass `https://example.com`.

`--fail-on <critical|serious|moderate|minor|none>` (default `serious`), `--ignore <rule-id>` and `--exclude <selector>` set the options `failOn`, `ignore` and `exclude`. Repeat the last two to give more than one. The report names each of the three that is not the default.

`--baseline <file>` and `--update-baseline` set `baseline` and `updateBaseline`. See [Audit baseline](#audit-baseline).

Writes `<outDir>/a11y-report.md` (WCAG version and counts, one section per impact with up to 5 elements per rule, the rules that need manual review and, when the tags include `wcag22aa`, the WCAG 2.2 criteria axe has no rule for) and `<outDir>/a11y-raw.json` (the full axe result, which keeps the violations that a baseline leaves out; with either baseline flag, each element also has axe's `ancestry`). stdout: `Report written to: <path>`, then `Violations: critical N, serious N, moderate N, minor N`, then the `Baseline` lines when a baseline flag is given.

Exit codes: 0 no critical or serious violations, by default, or none at the `--fail-on` level or worse, and with `--update-baseline` whatever was found; 1 at least one; 2 usage error or the audit could not run, whatever the other flags say.

### Local pages

This section applies to `accessibility-design-audit` and `html-to-video` alike. Chromium lets a page opened from disk frame, embed or link any file the user can read, and both skills copy what the page renders into their output. So a local page only loads regular files under one folder: the HTML file's own, or `root` (`--root <dir>`, relative to the working directory) when given, which must contain the page. Paths are compared after following links, the page's own included. Dot-named files and folders (`.env`, `.git/`) never load, except `.well-known/`, and neither does a `file:` URL on another host. The first five blocked files are each reported once as `atelier: warning: blocked local file <url>: ...` on stderr, or through `onWarning`, followed by one `more local files were blocked; they are not listed` message when there were more; a file that does not exist is not reported. `root` is ignored for http(s) and `data:` pages, which Chromium itself keeps away from `file:` URLs.

## html-to-video

`skills/html-to-video/index.mjs`, CLI `atelier video`. Records a page to MP4 (H.264), WebM (VP9), an animated GIF or an animated WebP on a virtual clock, so frame N shows the page N/fps seconds after the first frame. Needs ffmpeg on PATH and Playwright Chromium. Does not read brand.json.

### Exports

- `recordHtml(opts): Promise<string>`. Resolves to `outPath` as given. Frames, the intermediate video and the WAV live in a temp directory that is removed on success and on every failure; finished files are moved into place last, so a failed run never leaves a truncated file at `outPath`.

  | Option | Default | Meaning |
  |---|---|---|
  | `url` | required | http(s), `file:` or `data:` URL, or a path to an HTML file |
  | `outPath` | required | `.mp4`, `.webm`, `.gif` or `.webp` file; parent directories are created. GIF and WebP loop forever. |
  | `duration` | `5` | Seconds of page time; frames = round(duration x fps), at least 1 |
  | `fps` | `30`; GIF `15` | Frames per second, at most 240; GIF at most 50, WebP at most 90 |
  | `width`, `height` | `1280`, `720` | Viewport size, integers 1 to 8192. MP4 rounds an odd value up by 1 px. |
  | `scale` | `1` | Pixels per CSS px, a number from 1 to 4. The page keeps its layout and a frame is `width` x `scale` by `height` x `scale` px. Both must be whole numbers of at most 8192, and even for MP4. |
  | `outWidth` | the captured width | GIF and WebP only: width of the file in px, an integer from 1 to the captured width (`width` x `scale`). The height follows. The page layout and the poster do not change. |
  | `format` | from the extension, else `'mp4'` | `'mp4'`, `'webm'`, `'gif'` or `'webp'`; must agree with a `.mp4`, `.webm`, `.gif` or `.webp` extension, except that `'mp4'` and `'webm'` win over `.gif` and `.webp` |
  | `crf` | `20` for MP4; none for WebM, which aims for 2 Mbit/s | Quality, a whole number where lower is better and larger: 0 to 51 for MP4, 0 to 63 for WebM. A `TypeError` with GIF and WebP. |
  | `colorScheme` | `'light'` | `'light'` or `'dark'`, what `prefers-color-scheme` matches |
  | `poster` | `false` | Also write `<name>-poster.jpg` (the first frame) next to the video |
  | `audioSource` | none | `(wavPath: string) => void or Promise<void>`; must write a WAV at `wavPath` (48 kHz 16-bit PCM recommended). Audio is encoded to AAC (MP4) or Opus (WebM) and the output ends with the shorter stream. GIF and WebP have no sound, so it is a `TypeError` with them. |
  | `waitFor` | none | CSS selector that must be in the DOM before the first frame. After the load event, page time runs, never faster than real time, until it is; frame N is still N/fps seconds after the first frame. |
  | `timeoutMs` | `30000` | Navigation and load event timeout, and then the `waitFor` timeout |
  | `allowHttpError` | `false` | Record a page that answers HTTP 4xx or 5xx |
  | `root` | the HTML file's folder | Local pages only: the folder whose files the page may load; see [Local pages](#local-pages) |
  | `onWarning` | print to stderr | `(message: string) => void`; called once per blocked local file for the first five, then once more to say that others were blocked and are not listed |
  | `browser` | launch one | A Playwright Chromium `Browser` to reuse; it is left open |
  | `signal` | none | `AbortSignal`; aborting stops the capture or encode, removes the temp files and rejects with the abort reason |

  Throws a `TypeError` for an invalid option before any work starts. Throws `FFMPEG_MISSING` or, for WebP, `WEBP_ENCODER_MISSING` (both checked before Chromium launches), `PLAYWRIGHT_MISSING`, `CHROMIUM_MISSING` or `CHROMIUM_DEPS_MISSING` for a missing prerequisite, and an `Error` for a page that answers HTTP 4xx or 5xx, cannot be opened, misses its load event or never shows the `waitFor` selector, a `waitFor` that is not a valid selector, a `root` that does not exist or does not contain the page, or an `audioSource` that writes an empty file.
- `findOnPath`. Re-export of the shared [`findOnPath`](#preflightmjs), kept for 0.2 callers.
- `runCli(argv?: string[], { stdout?, stderr? }?): Promise<number>`. `stdout` and `stderr` are objects with `write(s)`. The first Ctrl+C aborts the recording and cleans up.

`checkWebpEncoder` and `videoCodecArgs` are also exported, for the tests; they are not covered.

### CLI

```
atelier video <url|file.html> <out.mp4|.webm|.gif|.webp> [seconds] [options]
```

`-d, --duration <s>` (same as `[seconds]`; give one), `--fps <n>`, `--width <px>`, `--height <px>`, `--scale <n>`, `--out-width <px>` (GIF and WebP only), `--color-scheme <light|dark>`, `-f, --format <mp4|webm|gif|webp>`, `--crf <n>` (MP4 and WebM only), `--poster`, `--audio <file>` (MP4 and WebM only; copied in as the audio track; any format ffmpeg reads), `--wait-for <selector>`, `--timeout <ms>`, `--allow-http-error`, `--root <dir>`. stdout: `Video written to: <path>`, and `Poster written to: <path>` with `--poster`.

Exit codes: 0 video written; 2 usage or runtime error.

## runtime-ux-audit

`skills/runtime-ux-audit/index.mjs`, CLI `atelier ux`. Audits a page for runtime UX problems with 70 rules in four areas: `transitions`, `inp`, `panels`, `mobile`. The static pass parses HTML, CSS and JS and never runs page code; `dynamic` adds a Chromium pass. Budgets come from brand.json `targets.minTapPx` (default 24), `targets.inpBudgetMs` (200), `surfaces.zIndexMax` (100) and `motion.duration` tokens; `targets.lcpBudgetMs` and `targets.clsBudget` are validated and echoed but no rule reads them. The skill validates only these fields, with the schema's ranges.

### Exports

- `auditRuntimeUx(opts): Promise<Result>`.

  | Option | Default | Meaning |
  |---|---|---|
  | `url` | required | Path to an HTML file, `file://` URL or http(s) URL (string or `URL`) |
  | `outDir` | `'ux-report'` | Output directory, relative to `cwd` |
  | `dynamic` | `false` | Also run the Chromium pass (Pixel 7, 4x CPU throttle) |
  | `brand` | `null` | Path to a brand.json or a brand object. The API never loads `./.atelier/brand.json` on its own. |
  | `root` | the HTML file's folder | Local site root; `/x` hrefs map to `<root>/x`, and `dynamic` serves it from a loopback server |
  | `areas` | all four | Array of area names |
  | `ignore` | `[]` | Rule ids to skip, short (`no-unload-handler`) or full |
  | `failOn` | `'serious'` | The least serious severity that makes `pass` false: `'critical'`, `'serious'`, `'moderate'`, `'minor'`, or `'none'` for always true |
  | `baseline` | none | Path to a [baseline](#audit-baseline) file. The known findings in it do not count. |
  | `updateBaseline` | `false` | Write the findings of this run to `baseline`, by default `.atelier/audit-baseline.json`, and leave nothing out. Not with `write: false`. |
  | `allowOrigins` | `[]` | Extra http(s) origins to fetch subresources from (and, under `dynamic`, that a local page may reach) |
  | `limits` | `{ timeoutMs: 10000, maxBytes: 2097152 }` | Per-request network timeout and size cap. All requests together get 30 seconds, or three times `timeoutMs` if that is longer. |
  | `timestamp` | now | ISO 8601 report time; fix it for byte-identical output |
  | `write` | `true` | `false` returns the reports without writing files |
  | `cwd` | `process.cwd()` | Base for relative `url`, `brand`, `baseline` and `outDir` |

  `Result` is `{ violations: { critical, serious, moderate, minor, all }, incomplete, metrics, summary, pass, raw, markdown, reportPath, rawPath }`. `raw` is the `ux-raw.json` object; `violations`, `incomplete`, `metrics` and `summary` are taken from it; `pass` is true when no violation is at the `failOn` level or worse, so by default when none is critical or serious; `markdown` is the `ux-report.md` text; the paths are `null` when `write` is `false`. With `baseline`, `violations` holds only new ones, `summary.baselined` is the number of findings left out, and the result also has `fixed`, the known findings that are gone, as `{ rule, selector, count }`. With `baseline` or `updateBaseline` it has `notChecked`, the number of known findings that the run [could not look for](#audit-baseline).

  The possible `UxAuditError` codes are `USAGE` (invalid option, bad URL or origin, document outside `root`), `INPUT_NOT_FOUND`, `SCHEME_NOT_ALLOWED`, `COLLECT_FAILED` (document fetch failed, refused redirect, document over the size cap, HTML nested more than 512 elements deep), `BRAND_INVALID` (`err.path` names the field), `BASELINE_INVALID`, `OUTPUT_OUTSIDE_ROOT`, `PLAYWRIGHT_MISSING`, `CHROMIUM_MISSING` and `DYNAMIC_FAILED`.
- `UxAuditError`. Subclass of the shared `PreflightError` with `code`, `hint` (the same string as `fix`) and, for `BRAND_INVALID`, `path`.
- `RULES`. Frozen array of the rule objects. Covered fields: `id` (`atelier/runtime-ux/<name>`), `area`, `severity` (`critical`, `serious`, `moderate`, `minor`), `confidence` (`high`, `medium`, `low`), `methods`, `phase` (`static` or `dynamic`), `requires` (`['http']` when the rule needs an http(s) input), `description`, `helpUrl`. Rule `check` functions are internal. Minor releases may add rules.
- `main(argv?: string[]): Promise<number>`. The CLI; it writes to `process.stdout` and `process.stderr`.

Other `auditRuntimeUx` options (`rules`, `fetchImpl`, `dynamicImpl`, `dynamicLimits`, and `limits` keys other than the two above) are test hooks and tuning knobs, not covered.

### CLI

```
atelier ux <url|file> [outDir] [options]
```

| Flag | Default | Meaning |
|---|---|---|
| `[outDir]`, `--out <dir>` | `ux-report` | Output directory (give it once) |
| `--dynamic` | off | Chromium pass |
| `--brand <path>` | `./.atelier/brand.json` when it exists | Budgets |
| `--no-brand` | | Do not load `./.atelier/brand.json` |
| `--root <dir>` | the HTML file's folder | Local site root |
| `--area <name>` | all four | Repeatable or comma separated |
| `--ignore <rule-id>` | | Repeatable |
| `--fail-on <level>` | `serious` | The least serious finding that gives exit code 1: `critical`, `serious`, `moderate`, `minor`, or `none` |
| `--baseline <file>` | none | Leave out the known findings in this [baseline](#audit-baseline) file |
| `--update-baseline` | off | Write the findings of this run to the `--baseline` file, by default `.atelier/audit-baseline.json`, and exit 0 |
| `--allow-origin <origin>` | | Repeatable |
| `--timeout <ms>` | `10000` | Per-request network timeout. All requests together get 30 seconds, or three times this value if that is longer. |
| `--max-bytes <n>` | `2097152` | Per-resource size cap |
| `--timestamp <iso>` | now | Fixed report time |

Writes `<outDir>/ux-report.md` and `<outDir>/ux-raw.json`. stdout: `Report written to: <path>`, `Violations: critical N, serious N, moderate N, minor N`, under `--dynamic` `INP est.: N ms (budget M ms)`, and the `Baseline` lines when a baseline flag is given. When a same-origin stylesheet or script could not be loaded or parsed, stderr gets one `atelier: warning: ...` line with the counts and the report a `Not read:` line under `Pass:`; stdout, `ux-raw.json` and the exit code stay the same. The same inputs and timestamp give byte-identical files.

Suppression: `data-atelier-ignore="<rule-id>"` on an element or an ancestor, `/* atelier-ignore <rule-id> */` before a CSS rule or declaration, or `// atelier-ignore <rule-id>` on or above a JS line. Without an id the marker suppresses every rule at that spot. For a finding measured under `--dynamic`, the marker is read in the browser when the element is found.

Exit codes: 0 no critical or serious findings, by default, or none at the `--fail-on` level or worse, and with `--update-baseline` whatever was found; 1 at least one; 2 usage error or the audit could not run, whatever the other flags say. "Needs review" findings (`incomplete`) never fail the audit.

## GitHub Action

`action.yml` in the root of the repository, used as `EthanY33/atelier@v1`. It installs the plugin and Chromium, runs `atelier a11y` and `atelier ux` on one page or on several, and fails the step when any of these audits fails. [Getting started](getting-started.md#use-the-github-action) has a workflow to copy.

| Input | Default | Meaning |
|---|---|---|
| `target` | required | http(s) URL, `file://` URL or path to an HTML file, relative to the workspace. Or [several pages](#several-pages): a list with one per line, or a glob. |
| `max-targets` | `25` | The most pages `target` may add up to |
| `audits` | `a11y,ux` | Audits to run, separated by commas or newlines |
| `dynamic` | `false` | `true` runs `atelier ux` with `--dynamic` |
| `wcag` | the audit's default, `2.1` | `--wcag` of `atelier a11y`: `'2.0'`, `'2.1'` or `'2.2'`. Quote it, because YAML reads a bare `2.0` as `2`. |
| `brand` | none | `--brand` of `atelier ux`, which reads `./.atelier/brand.json` without it |
| `root` | the HTML file's folder | `--root` of both audits |
| `fail-on` | `serious` | `--fail-on` of both audits |
| `baseline` | none | `--baseline` of both audits. There is no input for `--update-baseline`: record the file with the CLI. |
| `a11y-ignore` | none | Rule ids for `--ignore` of `atelier a11y`, separated by commas or newlines |
| `a11y-exclude` | none | Selectors for `--exclude` of `atelier a11y`, one per line, because a selector can contain commas |
| `ux-ignore` | none | Rule ids for `--ignore` of `atelier ux`, separated by commas or newlines |
| `out` | `atelier-reports` | Report folder. The audits write into `<out>/a11y/` and `<out>/ux/`, or for a list or a glob into `<out>/<page>/a11y/` and `<out>/<page>/ux/`. |
| `annotations` | `true` | Print an annotation for each failed rule. Only `false` turns this off. |

| Output | Meaning |
|---|---|
| `report-dir` | The `out` input |
| `exit-code` | The highest exit code of the audits that ran, which is also the step's. 2 when `audits` names an unknown audit or none at all, or when `target` or `max-targets` cannot be used. Empty when the action failed before the audits. |
| `a11y-critical` | Critical rules that failed in the accessibility audit |
| `a11y-serious` | Serious rules that failed in the accessibility audit |
| `ux-critical` | Critical rules that failed in the runtime UX audit |
| `ux-serious` | Serious rules that failed in the runtime UX audit |
| `violations-total` | Failed rules of every severity, over the audits that finished, axe rules without an impact included |

Outputs are strings. The counts are those on each CLI's `Violations:` line, at any `fail-on` level, so they leave out what the `baseline` accepts, and so do the annotations. An audit that was not selected or exited 2 leaves its counts empty, not `0`, and `violations-total` is empty when no audit finished. Over several pages the counts are added up, without the pages where the audit could not run. A rule that fails on three pages counts three times.

The job summary holds a table of the counts and results, then the reports of this run, at most 900,000 bytes in all. A report that does not fit is cut, and the summary names the full file. For a list or a glob the table has a row per page and audit, with the folder of the page, and only the reports with findings follow.

An annotation is an `::error` for a rule at the `fail-on` level or worse, so by default for a critical or serious one, and a `::warning` for any other rule but a minor one. "Needs review" entries get none. At most 10 errors and 10 warnings are printed, critical rules first, because GitHub shows no more per step, and one `::notice` counts the rules left out. That limit is for all pages together, and with several pages an annotation says which one it is about. When the page is a file in the workspace, an annotation names the file its first element is in, relative to the workspace, and the line when runtime-ux-audit knows it. Annotations do not change the exit code.

While the audits run, the step turns workflow commands off, which is the `::stop-commands::` line in the log. So a message that quotes a page, `brand.json` or the baseline cannot print an annotation of its own.

### Several pages

`target` holds one entry per line. A comma does not separate, because a URL or a file name can contain one.

- An entry that starts with a scheme, such as `https:`, is a URL and never a glob.
- An entry that is the name of an existing file is that file, so `pages/[slug].html` works.
- Any other entry with `*`, `?`, `[` or `{` is a glob, relative to the workspace. It finds `.html` and `.htm` files, sorted by path. It skips `node_modules`, and `*` and `**` do not match a name that starts with a dot. Neither of them goes into a linked folder, and nothing says that its pages were left out. Name the folder in the pattern to audit them, as in `dist/linked/*.html`.
- A page that comes up again is audited once.

The step exits 2 before any audit when `target` is empty, when a glob finds nothing, when there are more pages than `max-targets`, when `max-targets` is not a whole number from 1 up, or when the name of a page has a tab or a line break.

Each page of a list or a glob has a folder of its own in `out`, also when it is the only one, so the paths stay when a page is added. It is named after the path of the page without `.html`, with a hyphen for each run of characters other than `A-Z`, `a-z`, `0-9`, dot, underscore and hyphen: `dist/blog/index.html` and `https://example.com/dist/blog/index.html` both give `dist-blog-index`. Dots and hyphens at the ends go, the last 80 characters stay, and an empty name becomes `index`. When a name is taken, without regard to case, `-2`, `-3` and so on is added.

The pages are audited one after the other with the same inputs. One that fails or cannot run does not stop the others, and the step ends with the highest exit code.

## Shared library

`plugins/atelier/lib/` holds the helpers every skill uses. These exports are covered.

### preflight.mjs

- `PreflightError(message, { code?, fix?, cause? })`. `Error` subclass with `name: 'PreflightError'`, `code` and `fix` (the command that repairs the problem).
- `findOnPath(name: string, { env?, platform? }?): string | null`. Resolves an executable on PATH the way a shell would, without a shell. On Windows only `.exe` and `.com` match; elsewhere the file must be executable. A name with a path separator is checked directly, and the current directory is never searched implicitly.
- `checkBinary(cmd: string, args = ['--version'], { env?, timeoutMs = 15000 }?): Promise<{ ok, path?, version?, error? }>`. Runs the binary without a shell and reports the first line of its output.
- `checkNodeModule(name: string): Promise<{ ok, error? }>`. Whether a module resolves from the plugin's `node_modules`.
- `runPreflight(checks): Promise<object[]>`. Runs `{ kind: 'bin', cmd, args?, install? }` and `{ kind: 'module', name, install? }` checks and throws one `PreflightError` with code `PREFLIGHT_FAILED` listing every failure. An absent binary reads `Missing binary: <cmd>` with its install hint; a binary that is found but fails reads `<cmd> (<path>) does not run: <error>`.
- `playwrightVersion(): string | null`. The installed Playwright version.
- `launchChromium(launchOptions?): Promise<Browser>`. Launches Playwright's Chromium. Throws `PLAYWRIGHT_MISSING`, `CHROMIUM_MISSING` (with `fix` = `npx playwright@<version> install chromium`) or `CHROMIUM_DEPS_MISSING` (with the matching `install-deps` command).
- `ensureFfmpeg({ env?, platform? }?): string`. Absolute path to ffmpeg, or throws `FFMPEG_MISSING` with a per-OS install hint.
- `formatError(err: unknown): string`. `atelier: <message>`, plus `\n  Fix: <fix>` when the error has a string `fix`.

### io.mjs

- `decodeText(buf: Buffer | Uint8Array | ArrayBuffer | string): string`. Decodes UTF-8, UTF-16LE or UTF-16BE by byte order mark (UTF-8 without one) and drops the mark.
- `readTextFile(path: string): string`. Reads a file with `decodeText`; errors name the file.
- `readJsonFile(path: string): any`. Reads and parses JSON; errors name the file.
- `isNetworkPath(p: string): boolean`. True for `\\host\share`, `//host/share` and the `\\?\` and `\\.\` device namespaces, which Windows opens over SMB.
- `resolveBrandPath(value: string, root: string, field: string): string`. Resolves a path written in brand.json inside `root`; throws for an absolute, drive, network or `../` path.
- `resolveOutPath(path: string, base?: string): string`. Resolves links in a project output path and throws `OUTPUT_OUTSIDE_ROOT` for a broken link or one that leaves the project. Paths explicitly outside `base` pass through unchanged. The default base for all three output helpers is the working directory.
- `writeFileAtomic(path: string, data: string | Buffer, base?: string): void`. Checks the destination, creates missing parent directories and replaces an ordinary file in one rename.
- `copyFileAtomic(from: string, path: string, base?: string): void`. Does the same for a copy of an existing file, leaving the source in place.

### cli.mjs

- `isMain(metaUrl: string, argv1 = process.argv[1]): boolean`. True when the module is the script Node started, compared by real path, so it holds through symlinks, Windows junctions, drive-letter case and 8.3 names. False under `node -e`, the REPL and stdin.

### doctor.mjs

- `runDoctor({ cwd = process.cwd(), launchBrowser = true }?): Promise<{ ok, version, pluginRoot, checks }>`. The checks behind `atelier doctor` (shape [above](#the-atelier-cli)).
- `formatDoctor(result): string`. The text `atelier doctor` prints.

## brand.json

`.atelier/brand.json`, validated against [`plugins/atelier/schemas/brand.schema.json`](../plugins/atelier/schemas/brand.schema.json) (JSON Schema 2020-12) on every load and save. Unknown keys are rejected everywhere except the platform names under `social`. Add `"$schema": "https://raw.githubusercontent.com/EthanY33/atelier/main/plugins/atelier/schemas/brand.schema.json"` for editor autocomplete; `atelier brand init` writes it.

| Section | Required | Fields |
|---|---|---|
| `$schema` | no | Schema URL; ignored by atelier |
| `brand` | yes | `studio` (required, non-empty), `product`, `voice` (string array) |
| `palette` | yes, at least one entry | Named colors: keys start with a letter (letters, digits, `_`, `-`), values `#rgb`, `#rrggbb` or `#rrggbbaa` |
| `typography` | yes | `body` (required), `display`, `mono`: CSS font stacks, at most 300 characters, no `< > { } ;`, backslash or control characters |
| `logos` | no | `mark`, `wordmark`: paths |
| `social` | no | Handle per platform, strings |
| `deploy` | no | `target` (`cloudflare-pages`, `netlify`, `github-pages`, `vercel`, `custom`), `project`, `stores` (array of `steam`, `itch`, `apple`, `google`) |
| `motion` | no | `duration` (named durations such as `180ms` or `0.2s`), `easing` (named strings, at most 120 characters) |
| `surfaces` | no | `radius` (named lengths in `px`, `rem`, `em` or `%`), `elevation` (named integers 0 to 24), `zIndexMax` (integer, 0 or more) |
| `targets` | no | `minTapPx` (integer 1 to 200), `inpBudgetMs` (above 0, at most 10000), `lcpBudgetMs` (above 0, at most 60000), `clsBudget` (0 to 10) |

Named-token maps (`motion.duration`, `motion.easing`, `surfaces.radius`, `surfaces.elevation`) use the same key rule as `palette`. In 1.x the schema only gains optional fields ([policy](#semver-policy)). See the [skill reference](skill-reference.md#what-reads-brandjson) for which skill reads which field.

## ux-raw.json

Written by runtime-ux-audit next to `ux-report.md`. It validates against [`plugins/atelier/schemas/ux-audit.schema.json`](../plugins/atelier/schemas/ux-audit.schema.json), which rejects unknown keys. It holds no durations, host names, absolute local paths or tool versions, so the same inputs and timestamp give the same bytes.

| Field | Contents |
|---|---|
| `schemaVersion` | `"1.1"` |
| `tool` | `"atelier/runtime-ux-audit"` |
| `url` | The audited page as displayed in the report (a local file relative to its root) |
| `timestamp` | ISO 8601 date-time |
| `mode` | `{ dynamic, areas, engine }`; `engine` is `{ name, version, device, cpuThrottle }` under `--dynamic`, else `null` |
| `budgets` | `{ minTapPx, minTapPxSource, inpBudgetMs, lcpBudgetMs, clsBudget, zIndexMax, longScriptMs, motionDurationsMs }`; `minTapPxSource` is `default` or `brand`, `motionDurationsMs` maps token names to ms or is `null` |
| `summary` | `{ pass, failOn, baselined?, rules, instances, byArea }`: `failOn` is the least serious severity that makes `pass` false; `baselined`, only with `--baseline`, counts the findings it left out, which no other count includes; `rules` and `instances` count failed rules and their instances per severity; `byArea` has the same counts plus `instances` for each audited area |
| `metrics` | `{ inpP75Ms, inp, bfcache, highlights }`. `inpP75Ms` is the lab INP estimate under `--dynamic`, else `null`. `inp` is `{ estimateMs, p75InteractionMs, maxMs, count, belowThreshold, worst }` or `null`. `bfcache` is `{ restored, reasons }` or `null`. `highlights` maps area to headline label to count. |
| `violations` | Failed rules: `{ ruleId, severity, area, confidence, methods, description, helpUrl, nodes, nodesTruncated? }` |
| `incomplete` | "Needs review" entries, same shape; they never fail the audit |
| `rules` | Every rule in the audited areas: `{ id, area, severity, status, reason?, suppressed?, baselined? }`, `status` one of `failed`, `passed`, `notApplicable`, `skipped`, `incomplete`, `error` |
| `resources` | What was read: `{ kind, url, status, reason? }`; `kind` is `document`, `stylesheet`, `script`, `module`, `manifest`, `image` or `speculation-rules`; `status` is `parsed`, `skipped`, `failed`, `parse-error` or `too-large` |
| `errors` | `{ phase, ruleId?, message }` with `phase` `collect`, `rule` or `dynamic` |

A node is `{ selector, snippet, location, message?, confidence?, data? }`: `snippet` is at most 200 characters, `location` is `file:line:col` where known, and `data` holds rule-specific scalars. Each rule keeps at most 50 nodes; `nodesTruncated` counts the rest.

Versioning: because the schema rejects unknown keys, any change to the format, including a new field, changes `schemaVersion`. An additive change raises the minor part; a removal or type change waits for atelier 2.0 and `"2.0"`. Check the major part before reading a file, not the whole string.

The atelier releases before `summary.failOn` wrote `"1.0"`, and the schema still accepts those files. `"1.1"` adds that field and, for a run with `--baseline`, `summary.baselined` and `rules[].baselined`.

## Audit baseline

A baseline lists the findings a site already has, so that both audits fail only on new ones. [Getting started](getting-started.md#turn-the-gate-on-for-an-existing-site) shows how to set one up in CI.

`--update-baseline` writes what the run finds on its page to the file and exits 0 whatever that is. It writes to the `--baseline` path or, without one, to `.atelier/audit-baseline.json`. The report of that run leaves nothing out, and stdout has `Baseline written to: <path>` after the counts. When the audit cannot run, it exits 2 and the file stays as it was.

`--baseline <file>` leaves the known findings out of the counts, the report sections and the exit code. The report says how many it left out, for which page, and lists the known ones that are gone under "Fixed since baseline" (at most 20, then a count). stdout ends with `Baseline: N known findings left out, N fixed`. A file that is missing, malformed or written by a newer atelier ends the audit with exit code 2 before the page is opened (`BASELINE_INVALID`).

A run cannot always tell whether a known finding is still there. Its rule did not run, for example because of `--area`, `--ignore` or `--tags`, or had nothing to measure. Only `--dynamic` finds it, and the run was without. Or it is in a script or a stylesheet that could not be read. Such a finding counts as not checked, not as fixed. The report and stdout give the number, as in `Baseline: 2 known findings left out, 1 fixed, 1 not checked`. An update keeps it in the file and adds a line such as `Baseline: 1 known finding kept, not checked`.

One file serves both audits and every page of a site. It is JSON with `schemaVersion` `"1"` and two lists, `a11y` and `ux`. An update replaces only the entries of its own audit and page, and it keeps what it could not check. An entry is `{ page, rule, selector, count, dynamic? }`:

- `page`: for a local file, its path from the folder of the baseline file, such as `../dist/index.html`. For an http(s) page, its path without the host, so a file recorded on localhost also fits a preview address. Because of that, keep one file per site. The query and the fragment of a URL are part of the name: `/pricing#faq` is another page than `/pricing`, and a secret in the query would end up in the file.
- `selector`: where the finding is, without what changes from one build to the next: positions such as `:nth-of-type(2)`, and the query and the hash of a script or stylesheet name, so `index-BxK3f9aQ.js` is `index-*.js`. The end of a name counts as a hash when it comes after a hyphen, dot or underscore, is 8 characters long, or longer when all of them are hex digits, and has a number or an inner capital in it. `.chunk`, `.min` or `.bundle` can follow it. For the accessibility audit, `selector` is the path of the element and its id, or else its first two classes.
- `count`: how many findings share that page, rule and selector. In the order of the report, that many are known and the rest are new.
- `dynamic`, only when it is not 0: how many of these findings a run without `--dynamic` does not find.

Things to know:

- Record the file with the same target and options as the run that checks it. A local file and the same page on a server have different names, and `--dynamic`, `--exclude`, `--tags`, `--brand` and others change what is found. Known findings in a part that a new `--exclude` leaves out are listed as fixed.
- Commit the file, and review a change to it like code: each added entry is a finding that the gate accepts. Findings of every severity go in. "Needs review" findings do not, and they never fail an audit.
- When a known finding is fixed and a new one of the same rule appears in the same place, the count stays equal and the audit passes. When a place has known and new findings, the report can name a known one in place of the new one. Scripts whose names differ only in what looks like a hash, such as `widget-mainMenu.js` and `widget-section2.js`, are the same place.
- A fixed finding that comes back is still known until `--update-baseline` has taken it out of the file.
- A partial motion, interaction or dialog check can still report new findings. Its unseen findings count as unchecked and stay in the baseline until a complete check can verify them.
- A finding in a stylesheet does not say which one. So while a same-origin stylesheet cannot be read, no known finding of a rule that reads CSS counts as fixed. A script that cannot be read only holds back the findings in it and in the modules it may import, and those of a few rules that look at several scripts together. What only `--dynamic` shows is judged by the page as Chromium loaded it, also when a script did not load. When you know that a finding which is not checked is gone, delete its entry from the file.
- A known INP estimate or long script stays known when it gets slower.
- An id or class that differs from build to build makes a known finding look new, and so does a script whose name is only a hash, as in Nuxt's `_nuxt/` and SvelteKit's `chunks/` folders. The audit then fails; it does not pass by mistake.

## Error codes

| Code | Thrown by | Meaning |
|---|---|---|
| `BRAND_NOT_FOUND` | brand-memory, and skills that load brand.json | No `.atelier/brand.json` in the project root |
| `BRAND_INVALID` | brand-memory; runtime-ux-audit (`UxAuditError`) | Malformed JSON or a schema failure; brand-memory sets `err.errors`, runtime-ux-audit sets `err.path` |
| `BASELINE_INVALID` | accessibility-design-audit; runtime-ux-audit (`UxAuditError`) | The [baseline](#audit-baseline) file is missing, malformed, or written by a newer version |
| `BRAND_UNREADABLE` | brand-memory | The path cannot be read (a directory, no permission) |
| `BRAND_UNWRITABLE` | brand-memory | brand.json cannot be written |
| `OUTPUT_OUTSIDE_ROOT` | Output helpers and skills | A link in a project output path is broken or leads outside the project. The CLI exits 2. Brand wraps this error in `BRAND_UNWRITABLE`. |
| `BRAND_EXISTS` | brand-memory `initBrand` | The file exists and `overwrite` is `false` |
| `DEPS_MISSING` | design-token-sync | A plugin module is missing; reinstall the plugin |
| `SHARP_MISSING` | responsive-image-pipeline, brand-asset-pipeline | sharp cannot load |
| `AXE_MISSING` | accessibility-design-audit | `@axe-core/playwright` is missing |
| `PLAYWRIGHT_MISSING` | lib, og-card-generator, accessibility-design-audit, html-to-video, runtime-ux-audit | Playwright is not installed next to the plugin |
| `CHROMIUM_MISSING` | same | Playwright's Chromium is not installed; `fix` is the install command |
| `CHROMIUM_DEPS_MISSING` | same (not runtime-ux-audit) | Linux system libraries for Chromium are missing |
| `FFMPEG_MISSING` | lib, html-to-video | ffmpeg is not on PATH |
| `WEBP_ENCODER_MISSING` | html-to-video | The ffmpeg on PATH has no `libwebp_anim` encoder, which WebP output needs |
| `PREFLIGHT_FAILED` | lib `runPreflight` | One or more checks failed |
| `INPUT_NOT_FOUND` | accessibility-design-audit, runtime-ux-audit | The file, or the `root` directory, does not exist |
| `INPUT_IS_DIRECTORY` | accessibility-design-audit | A directory was given instead of an HTML file |
| `OUTSIDE_ROOT` | accessibility-design-audit | The local page is not inside `root`, or is a link that leads out of it or to a dot-named file |
| `INVALID_URL`, `UNSUPPORTED_SCHEME` | accessibility-design-audit | Not a URL, or not http, https, file or data |
| `INVALID_TAGS`, `UNKNOWN_TAG`, `NO_RULES` | accessibility-design-audit | The tag list is empty, names an unknown tag, or runs no rule |
| `UNKNOWN_RULE`, `INVALID_SELECTOR` | accessibility-design-audit | `ignore` names a rule axe does not have, or `exclude` holds a selector the browser cannot parse |
| `NAVIGATION_FAILED`, `HTTP_ERROR`, `LOAD_TIMEOUT`, `WAIT_FOR_FAILED`, `ANALYZE_TIMEOUT` | accessibility-design-audit | The page could not be opened, answered 4xx or 5xx, missed its load event, never showed the `waitFor` selector, or axe timed out |
| `USAGE`, `SCHEME_NOT_ALLOWED`, `COLLECT_FAILED`, `DYNAMIC_FAILED` | runtime-ux-audit | Invalid option or input, unsupported scheme, document could not be collected, the dynamic pass failed |
