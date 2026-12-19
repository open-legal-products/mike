# The factory: checks on a fix before review

Small, re-runnable checks that run on a pull request before a person reviews
it. Each one is a script with tests, so the same rule is applied every time.

## Test validity

A test added with a fix proves the fix only if it fails without it.
`scripts/factory/test-validity.mjs` copies the unit tests a change adds or
edits, and nothing else, onto a checkout of the base commit and runs each one
there and on the change:

```sh
node scripts/factory/test-validity.mjs --base origin/main
```

| Result | Meaning |
| -- | -- |
| Passes | At least one changed test runs on the base and fails there, and all pass with the change. |
| Fails: inconclusive | No test proves the fix, and one could not load on the base, usually because it imports a file the change adds. It fails there whether or not the bug exists. Assert the bug through code the base has. |
| Fails: every changed test passes without the change | The tests do not catch the bug. Write one that asserts what users saw. |
| Fails: a test fails with the change | The fix does not work, or the test is wrong. |
| Skipped: none of the changed tests can run | Every changed test skips itself here because it needs a service this check does not start. Nothing is proved either way. |
| Skipped: the only changed tests have no runner here | A shell suite or a Playwright spec covers the change; its own CI job runs it. |
| Fails: source changed but no unit test (`--require` only) | Add a test, or label the pull request `no-regression-test` and say why. |

`.github/workflows/fix-checks.yml` runs it, with `--require`, on pull
requests whose title starts with `fix`. Backend and frontend Vitest files,
the `packages/ui` and `packages/client` tests the frontend's Vitest runs, and
the `node --test` files under `scripts/`, `desktop/src/` and the Word
add-in server are checked; Playwright specs and shell suites (`*.test.sh`)
are listed as not checked. Deleting a source file counts as changing source.

A test that cannot load on the base is reported as `cannot load` and never
counts as proof, though another changed test that runs and fails there still
does. The run prints the end of each failure, including the load error.
