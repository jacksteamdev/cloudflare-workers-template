# Architecture Decision Records

Each ADR captures one decision: its context, the choice made, the consequences, and what
would make us revisit it.

**Working model.** In day-to-day work, supersede rather than edit: if a decision changes, add a
new ADR and mark the old one superseded. Periodically, run the `purge-adr-history` skill to flatten
that accumulated history — each live ADR is rewritten to state only its current truth, as a clean
single decision, and fully-superseded ADRs collapse to a one-line redirect. An ADR reads as the
current decision; the evolution that produced it lives in git history.

**Writing one.** Copy the shape of [0001](0001-stack-and-layout.md): a `# NNNN — Title` heading, a
short status/date/source block, then `## Context`, `## Decision`, `## Consequences`, and
`## What would change our mind`. That last section is not decoration — a decision whose
falsifying evidence nobody can name is a preference, and the next agent to read it deserves to
know which one it is. Record the reasoning, including the evidence that pointed the other way.

| #                                | Title                       | Status   |
| -------------------------------- | --------------------------- | -------- |
| [0001](0001-stack-and-layout.md) | Stack and repository layout | Accepted |
