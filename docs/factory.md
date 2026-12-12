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

## Fix scope

Giving an error a steadier fingerprint or more context is useful, but the
failure still happens as often as before. Titled `fix`, such a change gets
counted as the failure being dealt with. `scripts/factory/fix-scope.mjs`
refuses a pull request titled `fix…`, in any case and with or without a
conventional-commit colon, when:

- its scope names reporting: `fix(sentry)`, `fix(observability)`,
  `fix(logging)` and the like; or
- it names no scope and every source file it changes is reporting code
  (`observability/`, `sentry*`, `errorReporting`, `*FailureReport`, `instrument`, the backend `lib/log`,
  the `app/monitoring` tunnel, frame attribution, instrumentation).
  `package.json` and lockfiles are not counted as source.

Title a reporting change `chore(observability): …`. A bug that lives in
reporting code is a fix: name what it stops, for example `fix(chat): …`.

## Local stacks keep their Sentry events

`scripts/e2e-local-stack.sh` points the Sentry DSNs in `backend/.env` and
`frontend/.env.local` at the local sink (`node scripts/sentry-sink.mjs`,
port 9999) unless the file already names a destination. The web app reads
`SENTRY_DSN` before `NEXT_PUBLIC_SENTRY_DSN`, so its two keys are filled only
when both are empty. A failure provoked on
purpose while reproducing a bug then never lands in a real project, and the
sink shows the event to compare with the one being reproduced.

## Review gate

`.github/workflows/factory-risk.yml` labels every pull request from the paths
it changes (`scripts/factory/risk.mjs`):

| Label | Meaning |
| -- | -- |
| `risk: needs-human` | Touches workflows, dependencies, the database schema, deployment configuration, auth, billing, stored credentials or the factory's own scripts. A person reviews it. |
| `risk: low` | Touches none of those. |

The label is set again on every push and when the pull request's base branch
changes. A renamed file is judged by its old path as well as its new one. When the
list of changed files cannot be fetched the labels are left as they are, and
a list shorter than the pull request (GitHub lists at most 3,000 files) is
labelled `risk: needs-human`.

A repository with paths of its own to protect lists them in
`scripts/factory/risk-extra.json`, as `[{ "pattern": "^admin/", "why": "the
admin app" }]`.

The label informs review; it merges nothing. Automatic
merging of `risk: low` pull requests is not turned on, and should not be until
the checks above have a record of catching what they are meant to catch.

## Correction loop

When a mistake reaches a pull request, main or users, write a one-page
postmortem from `docs/templates/postmortem.md` into `docs/incidents/`. It is
finished when it names a guard and shows the guard failing on the original
mistake. Prefer, in order: making the mistake impossible, a type, a lint rule
or script whose message names the fix, a test. A line in the contributor or
agent instructions is the last resort.
