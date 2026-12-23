---
name: spec-review
description: Independently review a specification against its discussion, clarify decisions, and repair the spec and tickets.
disable-model-invocation: true
---

# Spec review

One invocation performs one independent review followed by clarification and repair. A further review requires the user to invoke the skill again.

1. Launch a fresh, isolated subagent with references/reviewer.md as its instructions. Pass the specification and tickets to review (their exact paths or links), plus the current session ID so it can independently retrieve the discussion log. Do not summarize the discussion or select excerpts.
2. Read the report at the path returned by the reviewer. Use its full list of defects to formulate and ask the user a new grilling round of clarifying questions. The main session decides which questions are needed, without discarding reviewer findings; keep unresolved items open.
3. Resolve every finding: repair the specification and related tickets within the authorized editing scope, or explicitly dismiss the finding with supporting evidence or the user's decision. Track each finding by ID and record its disposition. Continue clarification rounds as needed until the entire report is addressed; answering only the first batch of questions does not complete this step. If a finding cannot be resolved, report the blocker and pause rather than use another review to carry it forward.
