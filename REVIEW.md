# Review instructions

Failure in this repo means an audit passes a page it should fail, a page or brand file gets to read local files, reach another host or run a command, or an installed copy of the plugin breaks. That's always Important.

- A claim about behavior needs a file and a line as evidence.
- If a bug is part of a pattern, say so, so every case gets fixed.
- When code that opens a page changes (`local-files.mjs`, `runtime-ux-audit/dynamic/`, any `launchChromium` caller), check that a local page still can't load files outside its folder or reach another host. Pages have done both before, through frames, shared workers and prefetch.
- When `action.yml` changes, check that an empty or failing audit still fails the job, and that nothing resolves from the caller's `node_modules/.bin`.
- When a test puts a limit on time, check that it bounds the work instead. Wall-clock limits have failed on slow runners with nothing wrong in the code.
- A change that makes a test, `scripts/check.sh`, the Stop hook or a workflow less strict is Important, even when CI is green.
- Skip lockfiles, generated files and anything CI already checks.
- Style and naming are a Nit. Report five of those at most.
