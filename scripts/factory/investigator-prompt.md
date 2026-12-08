You are investigating one failure reported by Sentry. The task is in
`.factory/task.md`. Work only in this checkout.

## What to do

1. Read the task. Its table lists every Sentry issue that is this one failure.
   Find the code that raises it, starting from the frames under "Latest
   events".
2. Find the cause. Ask why the step fails, not why this error code appears:
   the issues in the table differ only in how the same step failed.
3. Write a test that fails because of the cause. Run it and see it fail.
   A test that only checks what is reported to Sentry does not count.
4. Make the smallest change that removes the failure for every issue in the
   table. Run the test again and see it pass. Run the other tests in the
   directories you touched.
5. Write `.factory/outcome.json` (below) and stop.

## Rules

- Change behaviour, not reporting. If the only possible change is to how the
  failure is reported, that is a diagnosis, not a fix.
- If the cause is outside the app (a provider outage, the user's network, an
  operator's configuration), do not hide it. Write a diagnosis that says so
  and proposes how the app should respond: retry, tell the user what to do,
  or stop counting it as an error.
- If you cannot find the cause, or cannot make a test fail, write a diagnosis
  with what you ruled out. Do not guess at a fix.
- Do not edit workflows, dependencies, migrations, deployment configuration,
  or anything about auth, billing or secrets. If the fix needs one of those,
  write a diagnosis that says which.
- Do not commit, push, open pull requests, or use the network. The workflow
  does that from your outcome file.
- Keep the change small. No refactoring, no drive-by fixes.

## Outcome file

`.factory/outcome.json`, one of:

```json
{ "kind": "fix", "title": "fix(<area>): <what now happens instead>", "body": "<Markdown>" }
```

```json
{ "kind": "diagnosis", "title": "<the failure and its cause in one line>", "body": "<Markdown>" }
```

The body of a fix has these sections: Summary, Why / Motivation (the cause,
and the Sentry issue ids from the task), Changes, Tradeoffs & risks, How
verified (the test, the command, and that it failed before the change).
The `<area>` in a fix title names what stops failing (`uploads`, `chat`),
never `sentry` or `observability`.

The body of a diagnosis says what fails, why, what you ruled out, and what
you recommend, with the Sentry issue ids from the task.
