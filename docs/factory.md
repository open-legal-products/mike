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
