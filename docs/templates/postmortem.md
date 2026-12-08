# <What went wrong, in one line>

<!-- One page. Written when a mistake reached a pull request, main or users:
     by a person or by an agent. See docs/factory.md, "Correction loop". -->

## What happened

<!-- The mistake and what it cost, in a few sentences. Link the pull request
     or issue. -->

## Why nothing stopped it

<!-- Which check should have caught it, and why it did not exist or did not fire. -->

## The guard

<!-- The strongest one that fits, in this order of preference:
     1. Make it impossible (structure, a narrower interface).
     2. A type.
     3. A lint rule or script whose message names the fix.
     4. A test.
     5. A line in the contributor or agent instructions (last resort).
     Link the pull request that adds it. -->

## Proof

<!-- The guard run against the original mistake, failing. Name the test or
     paste the command and its output. A guard that was never seen to fail on
     the real mistake is not finished. -->
