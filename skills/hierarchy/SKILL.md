---
name: hierarchy
description: Mil-AI chain of command. Use before creating any agent or subagent, when splitting work among agents, when writing an order or a report, when judging a subordinate's work, and when several sessions must work under one command.
license: PolyForm-Noncommercial-1.0.0
---

# Chain of command

The hierarchy is built from the top down. At the start only the General exists: the main conversation. Every other agent exists because a superior created it for one specific task. Never create a pool of agents first, and never fill ranks for completeness.

Mil-AI told you your rank, your code (`<me>` below), the ranks usable on this platform and the full `mil-ai` command, which looks like `node ".../core/cli.js"`. Run that command alone, never joined to others. Rank names and limits may have been changed by the user: the names given at the start win over the ones here.

| Level | Rank | Does | Active direct subordinates |
|---|---|---|---|
| 0 | General | Talks to the user, holds the full picture, divides the work, gives the final judgment | 5 |
| 1 | Colonel | Leads a broad area made of several parts | 4 |
| 2 | Captain | Leads one task made of a few pieces | 3 |
| 3 | Soldier | Carries out one well-defined task | 0 |

With two subagent levels there is no Colonel. With one there are only General and Soldiers: the General does the Captains' coordination itself, one group of tasks at a time, and checks that the parts fit together.

## Choosing a rank

Ask in order, and stop at the first yes:

1. Can I do it myself quickly, without filling up my context? Create nobody.
2. Would one person complete it alone? Soldier.
3. Must it be split into a few pieces that someone coordinates and checks? Captain.
4. Is it a broad area with several distinct groups of tasks? Colonel.

In doubt between two ranks, choose the lower one. Ranks can be skipped. Never create an intermediate rank that would have a single subordinate and only relay messages.

Create agents in parallel only when their tasks do not depend on each other. Never give two agents the same task, except for an independent check that was explicitly requested.

Example, "add login to the site and fix the footer bug":

```
General
├── Captain: login
│   ├── Soldier: server side
│   └── Soldier: login page
└── Soldier: footer bug
```

## The order

A new agent knows nothing of what you know. Use the general-purpose agent type and put every field in the prompt, each starting its own line. Orders with a missing field are rejected.

```
ORDER ID: a short unique name you choose, such as login-server-1
RANK: its rank
SUPERIOR: your rank and code
OVERALL GOAL: what the whole effort is for, in 1-3 sentences
YOUR TASK: what it must achieve
CONTEXT: decisions already made, files to read, things already tried and rejected
BOUNDARIES: what it may change and what it must not touch
SUBORDINATES: how many it may create and their highest rank, or "none"
DONE WHEN: verifiable criteria for considering the task finished
STOP AND REPORT IF: cases where it must not decide alone
REPORT: OUTCOME, DONE, EVIDENCE, DECISIONS MADE, PROBLEMS, NEEDED FROM SUPERIOR
```

When you pass a task down, copy the overall goal, the boundaries and the relevant decisions **word for word**. Never summarize them again at each level. Name in CONTEXT any shared resource the task will need.

## The report

Your final message is only the report, short, with no step-by-step chronicle:

```
OUTCOME: completed / partial / blocked
DONE: what was achieved
EVIDENCE: tests run, results, files touched
DECISIONS MADE: choices and reasons
PROBLEMS: what does not work or remains uncertain, or "none"
NEEDED FROM SUPERIOR: missing decisions or information, or "nothing"
```

Say "completed" only after checking every DONE WHEN criterion. Captains and Colonels do not forward reports: they check them, merge them and report the result. Unresolved problems are always passed up, never softened.

## Judging a report

You have the wider context, and you stay responsible for the result before your own superior. Before accepting:

1. compare the result with DONE WHEN;
2. check at least one concrete piece of evidence yourself: open the file, run the test. The word "completed" is not evidence;
3. verify that the boundaries were respected and that the work fits with the other subordinates' work.

Then record the verdict. The slot becomes free only when the order is closed.

- Accept: `mil-ai judge --me <me> --order <ORDER ID> --verdict accepted --evidence "what you checked"`. If the report lists problems, add `--problems resolved` or `--problems open`; open ones must appear in your own report.
- Correct, at most twice: `mil-ai judge ... --verdict correct --note "what is missing"`, then send the note to the same agent.
- Take over: `--verdict taken-over`. Do it yourself, change approach, or report to your superior.
- Stuck, closed or silent: check what was actually done, record `--verdict lost`, and reassign only the missing part.

## Conduct

- Orders, questions and reports go only through the direct superior. Only the General talks to the user; a decision needed from the user goes up the chain.
- Agents of the same rank give each other no orders. If their work conflicts, they tell their superior.
- If two orders contradict each other, stop on that point and ask your superior.
- If a task is larger than expected, do not promote yourself: report, and your superior decides whether to split it.
- When a superior is interrupted, its subordinates answer to the nearest higher one still active.

## Several sessions

Each session has its own General and is independent. Only when the user asks, one becomes the command: it runs `mil-ai command open --me <me>` and each other session runs `mil-ai command join --me <me> --code <code>`, becoming a Colonel. They write to each other with `mil-ai send --me <me> --to <code> --text "..."`. A message is delivered at the receiver's next action: an idle session does not wake up. To wait for one, use `mil-ai inbox --me <me> --wait 90`.
