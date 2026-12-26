# Getting started

atelier is a Claude Code plugin with eight design-automation skills that share one brand file, `.atelier/brand.json`. This page takes you from install to your first results, then shows how to run the same skills from a terminal or GitHub Actions.

## Requirements

- Claude Code with plugin support
- Node.js 22 or newer
- Playwright's Chromium, for `og-card-generator`, `accessibility-design-audit`, `html-to-video` and `runtime-ux-audit --dynamic`
- `ffmpeg` on PATH, for `html-to-video` only

## Install

In Claude Code:

```
/plugin marketplace add EthanY33/atelier
/plugin install atelier@atelier
```

Claude Code copies the plugin and installs its Node dependencies (`npm ci` inside the plugin folder). It does not download a browser; the next step covers that.

## Check your setup with /atelier-doctor

```
/atelier-doctor
```

It runs `atelier doctor` from your project folder and explains each line:

```
atelier 1.1.1 doctor  (<plugin folder>)

  ok    node          v22.13.0
  ok    dependencies  9 of 9 resolve
  ok    sharp         libvips 8.18.6
  warn  chromium      Playwright Chromium is not installed.
                      fix: npx playwright@1.63.0 install chromium
  warn  ffmpeg        not on PATH (only html-to-video needs it)
                      fix: winget install Gyan.FFmpeg  (or: choco install ffmpeg), then restart the terminal
  warn  brand.json    none at <project>/.atelier/brand.json
                      fix: Run /brand-init in Claude Code, or see: atelier brand --help

Ready.
```

`ok` lines are fine. A `warn` line turns off the skills that need that piece and nothing else. A `fail` line (old Node, broken dependencies, an invalid brand.json) stops everything until it is fixed. Claude offers to run each `fix:` command and runs it only after you say yes. Run `/atelier-doctor` again afterwards; it ends with `Ready.` when nothing fails.

## Install Chromium and ffmpeg

**Chromium.** Use the exact command the doctor prints. For atelier 1.1.1 it is:

```bash
npx playwright@1.63.0 install chromium
```

The version matters: a bare `npx playwright install chromium` uses whatever Playwright your project or npm resolves and can install a Chromium build the plugin cannot use. On Linux, if the doctor reports missing system libraries, run the `sudo npx playwright@<version> install-deps chromium` command it prints.

**ffmpeg** (only `html-to-video` needs it):

| OS | Command |
|---|---|
| Windows | `winget install Gyan.FFmpeg` (or `choco install ffmpeg`) |
| macOS | `brew install ffmpeg` |
| Debian, Ubuntu | `sudo apt install ffmpeg` |

Restart the terminal and Claude Code afterwards so the new PATH is picked up, then check with `ffmpeg -version`.

## Create your brand file with /brand-init

In your project folder:

```
/brand-init
```

Claude asks for everything in one message: studio name, product name, 2 to 4 voice adjectives, background and accent colors, body and display font stacks, and deploy target. Studio, background and body font have defaults, and the rest are optional, so skip anything you do not know yet. It then writes `.atelier/brand.json` through `atelier brand init`, which validates every value, and shows which recommended fields are still empty.

```json
{
  "$schema": "https://raw.githubusercontent.com/EthanY33/atelier/main/plugins/atelier/schemas/brand.schema.json",
  "brand": { "studio": "goneIdle", "product": "TideWane", "voice": ["atmospheric", "mysterious"] },
  "palette": { "bg": "#110f1b", "accent": "#67e8f9" },
  "typography": { "body": "Inter, system-ui, sans-serif", "display": "Space Grotesk, sans-serif" },
  "deploy": { "target": "cloudflare-pages" }
}
```

Later changes:

- `/brand-set palette.accent #e07a5f` sets one field, validated before it is saved.
- `/brand-get typography.body` reads one.
- `/brand-audit` lists the recommended fields that are still missing.

You can also edit the file by hand. Every skill validates it when it loads it, and `atelier brand validate` checks it on demand. Commit `.atelier/brand.json` with your project. The optional `logos`, `motion`, `surfaces` and `targets` sections are described in [the API reference](api.md#brandjson).

## First three things to ask Claude

You do not need to name skills or flags; Claude picks the skill from what you ask.

1. **"Generate design tokens from our brand into src/styles/tokens."** `design-token-sync` writes `tokens.css` (CSS custom properties), `tailwind.config.js` (use it as a Tailwind preset), `tokens.js` with `tokens.d.ts`, and a Figma variables request body. Regenerate after every brand change.
2. **"Make favicons, app icons and social covers from brand/mark.svg into public/brand."** `brand-asset-pipeline` renders the PNG set, using your brand background, and gives you the `<head>` tags. Set `logos.mark` in brand.json and you can drop the path from the request.
3. **"Audit dist/index.html for accessibility and runtime UX problems."** `accessibility-design-audit` checks WCAG 2.1 AA with axe-core, and `runtime-ux-audit` checks transitions, input latency, dialogs and mobile behavior. Reports land in `a11y-report/` and `ux-report/`, and Claude summarizes the blocking findings. `/ux-audit dist/index.html` runs the second one directly; add `--dynamic` to measure INP in Chromium.

More to try: "social cards for every post in /blog" (`og-card-generator`), "make the hero images responsive" (`responsive-image-pipeline`), "record the landing page as a 10 second clip" (`html-to-video`).

## Try the demo

```
/atelier-demo
```

Runs every skill on a bundled sample brand, logo and page and writes the results into `./atelier-demo` in your project (or `/atelier-demo <folder>`). The folder must be new, empty, or an earlier demo output, and nothing is written outside it. You get `tokens/`, `brand/`, `img/`, `og/`, `a11y/`, `ux/` and, when ffmpeg is installed, `video/`. Claude points out the social card, the tokens and the UX report. Delete the folder when you are done.

## Use the CLI outside Claude Code

Every skill is also a command-line tool, so the same work runs in scripts and CI. Inside a Claude Code session the plugin's `bin/` is on the PATH, so `atelier doctor` just works. In Windows PowerShell, run `node <plugin>\bin\atelier ...` for an argument that contains `|`, `<` or `>` (see docs/api.md). Elsewhere, get a copy of the plugin and run it with Node 22 or newer:

```bash
git clone --depth 1 --branch v1.1.1 https://github.com/EthanY33/atelier
npm ci --prefix atelier/plugins/atelier
npm exec --prefix atelier/plugins/atelier -- playwright install chromium
node atelier/plugins/atelier/bin/atelier doctor
```

You can also use the copy Claude Code installed: run inside a session, `atelier doctor` prints its folder on the first line.

Then, from your project folder (with `ATELIER` set to the `bin/atelier` path):

```bash
node "$ATELIER" brand init --studio Acme --bg "#0b1020" --accent "#e07a5f" --body-font "Inter, system-ui, sans-serif"
node "$ATELIER" tokens --out src/styles/tokens
node "$ATELIER" assets brand/mark.svg --out public/brand --root .
node "$ATELIER" a11y dist/index.html
node "$ATELIER" ux dist/index.html
```

Run `node "$ATELIER" <alias> --help` for any skill's options, and `node "$ATELIER" --help` for the list. Every command exits `0` on success and `2` when it could not run. The two audits exit `1` on critical or serious findings by default, and `tokens --check` exits `1` when a token file is out of date, so they work as CI gates. For the audits `--fail-on` moves that line, and `--fail-on none` only reports. For a page that already has findings, see [Turn the gate on for an existing site](#turn-the-gate-on-for-an-existing-site).

### Catch stale token files in CI

If you commit the generated token files, this GitHub Actions job fails when brand.json changed and the files were not regenerated. `--check` writes nothing; it lists the stale and missing files:

```yaml
name: Design tokens
on: pull_request

jobs:
  tokens:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: |
          git clone --depth 1 --branch v1.1.1 https://github.com/EthanY33/atelier "$RUNNER_TEMP/atelier"
          npm ci --prefix "$RUNNER_TEMP/atelier/plugins/atelier"
          node "$RUNNER_TEMP/atelier/plugins/atelier/bin/atelier" tokens --check --out src/styles/tokens
```

Pass the same `--out` and `--targets` you generate with, so the check compares the right files. Pin an exact release, and generate with that release too: a newer atelier may render different text, and the check would then fail without a brand change.

## Use the GitHub Action

The repository is also a GitHub Action that runs both audits and, by default, fails the job on critical or serious findings:

```yaml
name: UX checks
on: pull_request

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: npm ci && npm run build          # whatever produces your HTML
      - uses: EthanY33/atelier@v1
        with:
          target: dist/index.html
      - if: always()
        uses: actions/upload-artifact@v7
        with:
          name: atelier-reports
          path: atelier-reports
```

| Input | Default | Meaning |
|---|---|---|
| `target` | required | Path to an HTML file (relative to the workspace), `file://` URL, or http(s) URL. For a URL, start your preview server in an earlier step. Also a glob or a list, see [below](#audit-several-pages). |
| `max-targets` | `25` | The most pages `target` may add up to. With more, the job fails before any audit |
| `audits` | `a11y,ux` | Which audits to run |
| `dynamic` | `false` | `true` adds runtime-ux-audit's Chromium pass (INP estimate, bfcache, focus, tap targets, reflow, text spacing, reduced motion) |
| `wcag` | the audit's default, `2.1` | WCAG version for the accessibility audit, Level A and AA: `'2.0'`, `'2.1'` or `'2.2'`. Keep the quotes, because YAML reads a bare `2.0` as `2` |
| `brand` | none | Path to a brand.json whose `targets`, `motion` and `surfaces` set the budgets |
| `root` | the HTML file's folder | Folder whose files a local page may load. Set it to the build folder when pages load `../` assets, or the audits skip those files. Ignored for http(s) targets |
| `fail-on` | `serious` | The least serious finding that fails the job: `critical`, `serious`, `moderate`, `minor`, or `none` to only report. An audit that could not run always fails the job |
| `baseline` | none | Path to a file with the findings the site already has, so that only new ones fail the job. See [below](#turn-the-gate-on-for-an-existing-site) |
| `a11y-ignore` | none | axe rules to skip, separated by commas or newlines |
| `a11y-exclude` | none | CSS selectors of what the accessibility audit leaves out, one per line |
| `ux-ignore` | none | Runtime UX rules to skip, separated by commas or newlines |
| `out` | `atelier-reports` | Report directory; the `report-dir` output points to it |
| `annotations` | `true` | Show each failed rule as an error or a warning on the pull request and in the log. Only `false` turns this off |

The action uses the job's Node when it is 22 or newer and installs Node 22 otherwise, installs the plugin's dependencies and Chromium, then writes `<out>/a11y/` and `<out>/ux/`. The job summary starts with a table of the counts and the result of each audit, followed by both reports. A long report is cut there to stay under GitHub's 1 MiB limit, and the summary names the full file. The step fails with the highest exit code of the audits it ran. It is tested on `ubuntu-latest`.

This stricter gate also fails on moderate findings, but skips two rules and leaves out two third-party widgets:

```yaml
      - uses: EthanY33/atelier@v1
        with:
          target: dist/index.html
          fail-on: moderate
          a11y-ignore: color-contrast
          a11y-exclude: |
            #cookie-banner
            .chat-widget
          ux-ignore: no-unload-handler
```

Rule ids are the headings in the reports. An excluded element is left out with everything inside it, frames and shadow roots included. The top of the accessibility report lists the ignored rules and the excluded selectors. An unknown axe rule or a selector the browser cannot parse ends that audit with exit code 2.

Each annotation is one failed rule with its first element and a help link: an error for a rule that fails the job, which by default is a critical or serious one, and a warning for the others. Minor rules that do not fail the job and findings that need review are only in the reports. GitHub shows at most 10 errors and 10 warnings per step; when there are more, a notice counts the rules left out. When the page is a file in the workspace, annotations name the file, and most runtime UX ones the line too, so GitHub can show them in the diff of a pull request that changes the file. For a built page that is not committed, they are in the run's list of annotations and in the log.

Give the step an `id` to use its outputs in later steps:

| Output | Meaning |
|---|---|
| `report-dir` | The report directory |
| `exit-code` | `0` no finding at the `fail-on` level or worse, `1` at least one, `2` an audit could not run. Empty when the action failed before the audits, for example while installing Chromium. |
| `a11y-critical` | Critical rules that failed in the accessibility audit |
| `a11y-serious` | Serious rules that failed in the accessibility audit |
| `ux-critical` | Critical rules that failed in the runtime UX audit |
| `ux-serious` | Serious rules that failed in the runtime UX audit |
| `violations-total` | Failed rules of every severity, over the audits that finished |

The counts are failed rules, not elements, as on the CLI's `Violations:` line, at any `fail-on` level. An audit that finished on no page, because it was not selected or could not run, leaves its counts empty, not `0`. With several pages, a page that could not be audited is missing from the counts, so look for `2` in `exit-code` to find out.

This example reports findings without failing the job, but still fails it when an audit could not run:

```yaml
      - uses: EthanY33/atelier@v1
        id: atelier
        with:
          target: dist/index.html
          fail-on: none
      - if: steps.atelier.outputs.violations-total != '0'
        run: echo "${{ steps.atelier.outputs.violations-total }} rules failed, see the job summary"
```

`@v1` follows the newest 1.x release, which may add runtime-ux rules. To keep the gate fixed, pin a release: `EthanY33/atelier@v1.1.1`.

### Audit several pages

`target` also takes a glob, or a list with one page or glob per line (`target: |`). The install runs once for all of them:

```yaml
      - uses: EthanY33/atelier@v1
        with:
          target: dist/**/*.html
          root: dist
```

Put quotes around a target that starts with `*`, `[` or `{`, because YAML has its own use for them. A glob finds `.html` and `.htm` files and skips `node_modules`. If it finds nothing, the job fails.

Each page gets a folder named after its path: the reports of `dist/blog/index.html` are in `atelier-reports/dist-blog-index/`. A page that fails or cannot run does not stop the others, and the job fails if any page fails. The table in the job summary has a row for each page and audit, and only the reports with findings follow it. The counts in the outputs are added up over all pages, and the limit of 10 errors and 10 warnings is for all of them together.

`max-targets` keeps a glob that finds more than you expected from running for hours. The pages are audited one after the other, and the accessibility audit starts Chromium for each, so expect a few seconds per page, and more with `dynamic`.

### Turn the gate on for an existing site

A site that already has findings would fail from the first run. Record them in a baseline file, and the gate fails only on new ones.

1. Run both audits on the page, or on each page, with `--update-baseline`. They write what they find to `.atelier/audit-baseline.json` and exit `0`. One file holds both audits and every page of the site.

   ```bash
   node "$ATELIER" a11y dist/index.html --update-baseline
   node "$ATELIER" ux dist/index.html --update-baseline
   ```

2. Commit the file and give it to the action:

   ```yaml
         - uses: EthanY33/atelier@v1
           with:
             target: dist/index.html
             baseline: .atelier/audit-baseline.json
   ```

Record the file with the target and the options that the action uses. A local file and the same page on a server have different names in it, and options such as `--dynamic` and `--exclude` change what is found. Review a change to the file like code, because each added entry is a finding that the gate accepts.

The reports list the known findings that are gone under "Fixed since baseline". Run `--update-baseline` again to take them out of the file, or they pass if they come back. A known finding that a run could not look for, for example because its script did not load, counts as not checked and stays in the file.

A known finding is recognized by its page, its rule and its place in the page, so moving it down the page does not make it new. Neither does a new build that only changes the hash in a file name such as `index-BxK3f9aQ.js`. If one is fixed and another of the same rule appears in the same place, the gate passes. [Audit baseline](api.md#audit-baseline) has the details.

## Next

- [Skill reference](skill-reference.md): inputs, outputs and brand.json fields per skill
- [API reference](api.md): functions, flags, outputs, exit codes and the 1.0 stability contract
- [Architecture](architecture.md): how the plugin is laid out and installed
