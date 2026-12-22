#!/bin/bash
# Every check a change has to pass before it can merge. CI runs this on each PR,
# and .claude/hooks/on-stop.sh runs it whenever Claude finishes a turn in a cloud
# session, so keep it fast.
#
# Left to CI: Windows, macOS and Node 24, `claude plugin validate`, the
# installed-plugin smoke test (npm run smoke:plugin) and the Action self-test.
cd "$(dirname "$0")/.." || exit 1
export NO_COLOR=1
set -o pipefail

failed=()
check() {
  echo "== $1"
  "${@:2}" || failed+=("$1")
}

# The root install also installs plugins/atelier, which has its own lockfile.
dependencies() {
  [ node_modules/.package-lock.json -nt package-lock.json ] &&
    [ plugins/atelier/node_modules/.package-lock.json -nt plugins/atelier/package-lock.json ] &&
    return
  npm ci --no-audit --no-fund
}

# Without ffmpeg the video tests skip themselves and the suite still passes, and
# without Chromium about 200 tests skip. The next two get them or fail.
have() { command -v "$1" > /dev/null; }

# A cloud VM has no ffmpeg, but there we're root. Anywhere else it's yours to install.
# Only a cloud session unzips Chromium below, and CI's Windows has no unzip.
ffmpeg_tools() {
  have ffmpeg && have ffprobe && { have unzip || [ "$CLAUDE_CODE_REMOTE" != true ]; } && return
  if [ "$(id -u)" = 0 ] && have apt-get; then
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ffmpeg unzip > /dev/null
    return
  fi
  echo "ffmpeg or ffprobe is not on PATH. Install it, then run this again."
  return 1
}

# Playwright's download host is blocked in a cloud session by default. It only
# redirects to Google's Chrome for Testing bucket, which isn't blocked, so get
# the same two builds from there. awk fails if Playwright lists anything but two.
chromium() {
  [ "$CLAUDE_CODE_REMOTE" = true ] || { npm run --silent setup:browsers; return; }
  npm exec --prefix plugins/atelier -- playwright install --dry-run chromium |
    awk '/Install location:/ {dir = $3} /Download url:.*\/cft\// {print dir, $3; n++} END {exit n != 2}' |
    while read -r dir url; do
      [ -e "$dir/INSTALLATION_COMPLETE" ] && continue
      zip=$(mktemp) && mkdir -p "$dir" &&
        curl -fsSL -o "$zip" "https://storage.googleapis.com/chrome-for-testing-public/${url#*/cft/}" &&
        unzip -qo "$zip" -d "$dir" && touch "$dir/INSTALLATION_COMPLETE" && rm "$zip" || exit 1
    done
}

check "dependencies" dependencies
check "ffmpeg" ffmpeg_tools
check "chromium" chromium
check "schemas and manifests" npm run --silent lint:schemas
check "versions" npm run --silent check:versions
# With the 70% coverage gate, like CI. It costs no extra time.
check "tests" npm run --silent test:coverage

echo
if [ ${#failed[@]} -gt 0 ]; then
  echo "FAILED:"
  printf '  %s\n' "${failed[@]}"
  exit 1
fi
echo "All checks passed."
