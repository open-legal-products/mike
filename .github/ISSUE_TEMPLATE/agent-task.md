---
name: Agent task
about: A bug or maintenance task written so an agent, or a person, can pick it up without asking questions
title: ''
labels: ''
assignees: ''
---

<!-- Tasks from Sentry are written in this shape by
     scripts/factory/sentry-triage.mjs. Keep the headings: a test compares
     them. See docs/factory.md. -->

## Source

<!-- Where this came from: a Sentry issue, a bug report, a chat thread. Link it. -->

## Failure

<!-- What goes wrong, for whom, in one or two sentences. One failure per task:
     if several error codes come from the same step, they are one task. -->

## Evidence

<!-- Counts, first and last seen, which builds. Say whether it is still happening. -->

## Where the fix goes

<!-- This repository when self-hosted installs are affected. -->

## Reproduce

<!-- The real trigger in a local stack, not a test that throws the same error. -->

## Done when

- A test fails without the change and passes with it.
- The reproduction no longer produces the failure.
- The change removes the failure. A change to reporting only is not called a fix.

## Limits

<!-- What must not be touched: production data, secrets, unrelated code. -->
