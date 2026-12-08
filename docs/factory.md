# The factory: from an error report to a reviewed pull request

A set of small, re-runnable checks that let an agent (or a contributor) take a
bug from a report to a pull request without a person steering each step. Each
piece is a script with tests, so the same rule is applied every time.

## Sentry triage

`scripts/factory/sentry-triage.mjs` reads the error events of the last
fortnight and writes a ranked list of tasks, plus a table of what it left out
and why.

```sh
# From a saved query result
node scripts/factory/sentry-triage.mjs --input scripts/factory/fixtures/sentry-2026-12-08.json

# Live. The token only needs the org:read scope.
SENTRY_AUTH_TOKEN=... SENTRY_ORG=your-org node scripts/factory/sentry-triage.mjs --out triage

# Leave out failures whose fix is already waiting in a pull request
gh pr list --state open --limit 200 --json number,title,headRefName,body,url > open-prs.json
node scripts/factory/sentry-triage.mjs --open-prs open-prs.json
```

Options: `--period 14d`, `--now <ISO time>`, `--hosted-release <release>`,
`--out <directory>` (writes `triage.md` and `triage.json`). Set `SENTRY_URL`
for a region or a self-hosted Sentry (default `https://sentry.io`).

### The rules

| Rule | Why |
| -- | -- |
| Issues that are the same step failing with a different code are one task. | Fixing one error code leaves the failure in place under the others. |
| Events from a build whose release is not `mike@…` are a fork's. A group with only those is left out. | No change here reaches a fork's build. |
| An issue quiet for 72 hours has stopped. One whose every event fell within 24 hours has ended after 48. | Counts over a week rank last week's burst above today's failure. |
| A group is left out when every issue still arriving is named in an open pull request (branch, title or body). | The work is done and waiting for review. |
| Tasks seen on the current hosted release come first, then by events from issues still arriving. | |
| The fix goes to this repository whenever self-hosted installs report the failure. | They only get what merges here. |

The groups come from the event title: the operation and component, up to the
error kind, without status codes, error codes, methods or paths. Where that is
not enough, add a pattern to `scripts/factory/sentry-families.json` with the
reason.

### Daily report

`.github/workflows/factory-triage.yml` runs the triage every day and attaches
the report to the run. It is off until the repository opts in, because the
report names Sentry issues:

1. Create a Sentry auth token with the `org:read` scope only.
2. Add it as the repository secret `SENTRY_AUTH_TOKEN`.
3. Set the repository variables `SENTRY_ORG` and `FACTORY_SENTRY_TRIAGE=true`.

Turn it on only where the Actions run logs are private.

## Task template

`.github/ISSUE_TEMPLATE/agent-task.md` is the shape of a task, whether a
person files it or the triage writes it: source, failure, evidence, where the
fix goes, how to reproduce, when it is done, and what must not be touched.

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
requests whose title starts with `fix`. Backend and frontend Vitest files and
the `node --test` files under `scripts/` are checked; Playwright specs are
listed as not checked.

A test that fails on the base only because it imports a file the change adds
counts as failing. The run prints the end of each failure so a reviewer can
see which kind it was.

## Fix scope

Giving an error a steadier fingerprint or more context is useful, but the
failure still happens as often as before. Titled `fix`, such a change gets
counted as the failure being dealt with. `scripts/factory/fix-scope.mjs`
refuses a pull request titled `fix…` when:

- its scope names reporting: `fix(sentry)`, `fix(observability)`,
  `fix(logging)` and the like; or
- it names no scope and every source file it changes is reporting code
  (`observability/`, `sentry*`, `errorReporting`, frame attribution,
  instrumentation).

Title a reporting change `chore(observability): …`. A bug that lives in
reporting code is a fix: name what it stops, for example `fix(chat): …`.

## Local stacks keep their Sentry events

`scripts/e2e-local-stack.sh` points the Sentry DSNs in `backend/.env` and
`frontend/.env.local` at the local sink (`node scripts/sentry-sink.mjs`,
port 9999) unless the file already names a destination. A failure provoked on
purpose while reproducing a bug then never lands in a real project, and the
sink shows the event to compare with the one being reproduced.

## Sentry investigator

`.github/workflows/factory-investigator.yml` takes the first task of the day's
triage and has an agent investigate it: find the cause, write a test that
fails because of it, make the smallest change that removes the failure. The
result is a pull request, or an issue labelled `factory-diagnosis` when there
is no fix to make (the cause is outside the app, or the change is one a person
must make). Either way the next triage leaves that failure out, because an
open pull request or diagnosis names its issues.

What holds the agent to the task is the workflow, not its instructions
(`scripts/factory/investigator-prompt.md`):

| Limit | How it is held |
| -- | -- |
| Read-only on Sentry | The token is used by `sentry-triage.mjs` and `sentry-issue.mjs` in earlier steps. The agent's step does not receive it. |
| No production access | The agent's step receives the model key and nothing else. No database, storage, deployment or billing credential exists in the workflow. |
| Never pushes to main | The agent's job has a read-only token and no credential in the checkout. A separate job applies the patch and pushes only a `factory/sentry-…` branch. |
| No changes to workflows, dependencies, the schema, deployment configuration, auth or billing | `investigator-outcome.mjs` checks the files changed. A fix that touches them is published as a diagnosis, with the patch attached to the run. |
| A fix has a test and changes behaviour | The same script requires a test file and applies the fix-scope rule. The Fix checks workflow then runs on the pull request. |
| Bounded cost | One task per run, a spending cap per run (`FACTORY_INVESTIGATOR_BUDGET_USD`, default 15) and a 60 minute limit. |

The agent can run the test suites, so code it writes runs on the runner with
the model key in its environment. Give that key a spending limit of its own.

### Turning it on

1. Turn on the daily triage (above).
2. Add the `event:read` scope to the Sentry token, so the latest event of
   each issue can be read.
3. Add the repository secret `ANTHROPIC_API_KEY`.
4. Add the repository secret `FACTORY_GH_TOKEN`: a fine-grained token for
   this repository only, with read and write on contents, pull requests and
   issues. Without it the pull request is still opened, but GitHub starts no
   checks on a pull request opened with the default token.
5. Set the repository variable `FACTORY_INVESTIGATOR=true`.

Optional variables: `FACTORY_INVESTIGATOR_MODEL`,
`FACTORY_INVESTIGATOR_BUDGET_USD`, and `FACTORY_FIX_REPOSITORIES` (other
repositories whose open pull requests count as fixes awaiting merge).

Run it by hand from the Actions tab to take a task other than the first.
Nothing it opens merges without a person.
