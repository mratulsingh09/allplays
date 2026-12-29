---
name: allplays-plan-and-prove
description: Use before building a feature or non-trivial fix, when writing acceptance tests for an issue, and when checking a PR or a live release against its issue.
---

# ALL PLAYS Plan and Prove

One way of working from issue to live site, for every coding session. The automated agents use the same plan format and the same checks, so a plan or a test case written by one can be picked up by another.

## When to Use

- Before the first edit for a feature, or for a fix that touches more than one file.
- When an issue needs requirements or test cases.
- When trying a PR in a browser, or checking a release on the live site.

Not for typos, wording or a change you can prove with one unit test.

## Hard Invariants

1. **Evidence before a plan.** Reproduce the bug, or run the functions the plan leans on. Write down what went in and what came out. "Reading the code suggests" is not evidence.
2. **Numbered requirements.** Each one can be checked by looking: "Parent sees the new time within 5 seconds", not "works well". Every requirement ends up with a proof in the PR.
3. **Every reader and writer.** Shared data has at least two clients: the legacy pages in `js/` and the React app in `apps/app/`. Name everything that reads or writes it, also exports, messages, Functions and rules.
4. **Nothing stays open.** No "or", "maybe" or "to be decided". Something broken that you leave out gets an issue number.
5. **Production is for looking.** Never change real teams, people or payments to test something. Use emulators and invented names.
6. **Security findings stay private.** Never describe an open hole in an issue, PR, branch name or commit message.

## Step-by-Step Workflow

### 1. Plan

Small fix:

```text
**Plan** (small)

R1 <who> can <do what>, <when>.
Where: <file and function>
Same cause: <what else has it and is fixed too, or its issue number, or none found>
Ran: <function: what went in, what came out>
Test: T1 Given <state>, when <action>, then <what is seen>.
Undo: revert.
First: <nothing or #issue>
Files: <every file that changes, with commas between>
```

Anything larger adds: the goal in one sentence, what must be refused and what people then see, the screens with their exact words (phone first, with empty, loading and error), readers and writers, old data and old app versions, who sees what, the help page, choices with reasons, what is not in it, and how to undo it. Aim for three to eight requirements. More calls for a split.

### 2. Try to break the plan

Read the draft as someone who wants to refuse it:

- **Through time:** a late answer, a double tap, half-saved work, another person or game in between, coming back after a day.
- **Incomplete:** empty, only the first page loaded, an old record without the usual field, offline.
- **Someone else:** a parent of another child, a coach of another team, a person whose role was just taken away, someone signed out.
- **Same kind elsewhere:** the neighbouring button, the other tracker, the other client.

### 3. Write the cases, then build

Five to twelve cases for a full plan: given, when, then, and how it is tested. At least one for a wrong person, one for a failure and one for old data. Start with a test that fails without the change.

### 4. Prove the PR

Go through the requirements in a browser at phone and desktop width, as each role that matters. Pass or fail for each, with what you saw. Look at the saved data too: a success message proves nothing.

A finding is a real problem only if you can name the steps. When you fix one, fix every place of the same kind in the same push.

### 5. Prove the release

After deployment, check that the live site runs the merged commit, that the changed screen works for the person in the issue, and that its neighbours still do. Say plainly what you could not check live.

## Required Validation

Select the commands with `allplays-verify-change`. The PR body has one line for each requirement: what changed and the test or screen that proves it.

## References

- [Testing Patterns & CI Flow](../../../docs/codebase/TESTING.md)
- [Known Concerns](../../../docs/codebase/CONCERNS.md)
- [Landing Process](../../../docs/landing-process.md)
