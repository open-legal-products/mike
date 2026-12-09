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
| Passes | At least one changed test fails on the base, and all pass with the change. |
| Fails: every changed test passes without the change | The tests do not catch the bug. Write one that asserts what users saw. |
| Fails: a test fails with the change | The fix does not work, or the test is wrong. |
| Fails: source changed but no unit test (`--require` only) | Add a test, or label the pull request `no-regression-test` and say why. |

`.github/workflows/fix-checks.yml` runs it, with `--require`, on pull
requests whose title starts with `fix`. Backend and frontend Vitest files,
the `packages/ui` and `packages/client` tests the frontend's Vitest runs, and
the `node --test` files under `scripts/` are checked; Playwright specs are
listed as not checked. Deleting a source file counts as changing source.

A test that fails on the base only because it imports a file the change adds
counts as failing. The run prints the end of each failure so a reviewer can
see which kind it was.
