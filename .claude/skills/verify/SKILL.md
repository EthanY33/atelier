---
name: verify
description: Check an atelier change by running the real CLI in a scratch project, the way a plugin user does, and looking at the files it writes. Use after changing anything under plugins/atelier/, before committing.
---

`bash scripts/check.sh` runs the test suite. This is the other half: run the skills from a project outside the repo and look at what they write. Run check.sh first, because it installs the dependencies and Chromium, and in a cloud session ffmpeg too. No accounts and no API keys: atelier calls no model.

## Set up a project that uses it

From the repo root:

```bash
REPO=$PWD
rm -rf /tmp/atelier-verify && mkdir /tmp/atelier-verify && cd /tmp/atelier-verify
printf '#!/bin/sh\nexec node "%s/plugins/atelier/bin/atelier" "$@"\n' "$REPO" > atelier && chmod +x atelier
cp "$REPO"/plugins/atelier/examples/page.html "$REPO"/plugins/atelier/examples/mark.svg .
./atelier brand init --studio Acme --product Demo --bg "#0b1020" --accent "#e07a5f" --body-font "Inter, system-ui, sans-serif"
./atelier brand set logos.mark mark.svg
./atelier doctor; echo "exit $?"
```

The doctor shows `ok` on all six lines and exits 0. A `warn` on chromium or ffmpeg means the skills below can't run.

## Go through the part you changed

Run these in `/tmp/atelier-verify`. Pick the ones your change touches; `lib/` touches all of them.

**Brand and tokens**

```bash
./atelier brand validate; echo "exit $?"
./atelier tokens --out tokens && cat tokens/tokens.css
```

`tokens.css` has `--color-accent: #e07a5f`.

**Cards, icons and images**

```bash
./atelier og --title "Verify" --subtitle "A card from a scratch project" --out og
./atelier assets mark.svg --out icons --root .
./atelier images og/index.png --out img && ls og icons img
```

Open `og/index.png` and an icon and look at them: the logo and title are inside the card, and nothing is cut off or unreadable.

**Video**

```bash
./atelier video page.html clip.mp4 2 --poster
ffprobe -v error -show_entries stream=codec_name,width,height,nb_frames -of csv=p=0 clip.mp4
```

ffprobe prints `h264,1280,720,60`, and `clip-poster.jpg` shows the page.

**Audits**

```bash
./atelier a11y page.html; echo "exit $?"
./atelier ux page.html --dynamic; echo "exit $?"
```

Both exit 0 on this page. If you changed a rule, write one page that should trip it and one close to it that should not, and run both.

**Packaging**: dependencies, file layout, or how a skill finds its files. From the repo root:

```bash
npm run smoke:plugin -- --skip-browser
```

It installs a copy of the plugin outside the repo, like Claude Code does. Without the flag it also runs the demo, but that needs cdn.playwright.dev, which a cloud session blocks unless it's allowed.

`action.yml` only runs on GitHub. The `GitHub Action self-test` jobs on the PR cover it.

## Try something that should fail

```bash
cd /tmp/atelier-verify
printf '<!DOCTYPE html><html><head><title>Bad</title></head><body><main><h1>Bad</h1><img src="p.png"></main></body></html>' > bad.html
./atelier a11y bad.html; echo "exit $?"
./atelier a11y missing.html; echo "exit $?"
./atelier brand set palette.accent "not a color"; echo "exit $?"; ./atelier brand get palette.accent
```

The bad page exits 1, and `a11y-report/a11y-report.md` names `image-alt` and `html-has-lang`. The missing page exits 2 with one line, not a stack trace. The bad color exits 2 and the accent is still `#e07a5f`.

Show the commands you ran with their output and exit codes, plus any image your change affects. Then `rm -rf /tmp/atelier-verify`.
