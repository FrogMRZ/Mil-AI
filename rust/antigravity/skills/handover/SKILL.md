---
name: handover
description: Prepare or read a Mil-AI handover, to resume work in another session or on another day. Use when the user closes the day, changes session, or asks to resume where the work stopped.
license: PolyForm-Noncommercial-1.0.0
---

Use the Mil-AI command you were given at the start of the session; `<me>` is your code.

**To close:** judge the reports still open, then run it once with everything the register cannot know, repeating `--decision`, `--problem` or `--next` for several items. The other options go only once:

`handover --me <me> --goal "..." --decision "..." --problem "..." --next "..."`

Finished and open work, decisions and problems from the reports are added automatically. Tell the user where the file is and what the next step will be.

**To resume:** run `handover --latest`, check that the open work is really still open, and tell the user the goal, the open problems and the next step before starting.
