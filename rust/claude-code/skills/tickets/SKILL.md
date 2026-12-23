---
name: tickets
description: Mil-AI tickets for shared resources. Use when an action is refused because a resource is busy, when several actions in a row need the same program, file, port or device, when asked "Do you still need it?", or when a tool must be assessed as free or exclusive.
license: PolyForm-Noncommercial-1.0.0
---

# Tickets

Whoever needs a busy resource takes a number and waits for their turn, as at a post office counter. This concerns only things two agents cannot use at the same time: a program open once, a port, a device, one file being written. Everything else runs in parallel. Rank does not skip the queue.

`<me>` is your code. `mil-ai` stands for the full command you were given at the start; run it alone, never joined to other commands. Never edit the register by hand.

## Single actions

Do nothing special. If the resource is free, the action gets a ticket automatically and gives it back when it ends. If it is busy, the action is refused, you join the queue and are told your position. **Do other work** and try again when told it is your turn. With nothing else to do:

`mil-ai ticket wait --me <me> --resource "<name>"`

It lasts 90 seconds; run it in the background with `--max 1500` if your platform tells you when a background command ends.

## Several actions in a row

When nobody may step in between, such as start, use and stop a program, or read, change and check a file:

1. `mil-ai ticket take --me <me> --resource "<name>"`
2. Work. Prepare everything else beforehand: others are waiting.
3. `mil-ai ticket release --me <me> --resource "<name>"`, immediately, even if something failed. Leave the resource in a clean state.

Names: `file:<path>`, `port:<number>`, `device:<name>`, or a program's name as shown by `mil-ai decisions`. One ticket at a time: release one before taking another.

An action started in the background keeps its ticket after the launch. Release it when the work really ends.

## "Do you still need it?"

A ticket lasts 5 minutes unless configured otherwise. Then you are asked, and have 60 seconds:

- yes: `mil-ai ticket renew --me <me> --resource "<name>"`. You go to the back of the queue; if nobody waits, you continue at once.
- no: `mil-ai ticket release --me <me> --resource "<name>"`.
- no answer counts as no.

If you are told to check a resource's state first, the previous agent left without finishing: look before you act.

## Assessing a tool

The first time a project uses a tool that does not look read-only, you decide for everyone whether it is free or exclusive. Ask: if two agents did this at the same moment, would one disturb the other?

- It controls a program open only once, or changes something shared: **exclusive**. Name the thing, not the tool, and reuse the name of a resource already listed, so that every tool acting on it shares one queue. Add `--scope machine` if the whole computer has only one, whatever the project.
- It only reads, or each agent has its own copy: **free**.
- In doubt: exclusive.

A shell command that drives such a program is not recognized by itself: take a ticket explicitly before using it.

After an error such as "already in use" or "file locked", the resource becomes exclusive by itself. The General can correct a wrong decision with `mil-ai assess ... --change`, and the user with `rules.json`.

`mil-ai ticket status` shows every queue, `mil-ai log` what happened.
