# Mil-AI

Chain of command and tickets for coding agents: who commands whom, and who may use a shared resource now.

When a coding agent creates subagents, two things tend to go wrong: nobody checks their work, and they get in each other's way. Mil-AI is a plugin that addresses both:

- **Chain of command.** Every agent has a rank, one superior and a written order. Incomplete orders are rejected, and each superior must judge the reports it receives.
- **Tickets.** When two agents need something only one can use at a time, such as a file being written, a port or a program open once, the second one waits in a queue. Everything else runs in parallel.

It works through the platform's hooks, runs locally and has no npm dependencies.

## Requirements

- Node.js 22.13 or later, available as `node`
- One of the supported platforms

## Supported platforms

| Platform | Package | Ranks available by default |
|---|---|---|
| Claude Code | `dist/claude-code` | All four |
| Grok Build | `dist/claude-code` (it reads Claude Code plugins) | General and Soldier |
| Codex | `dist/codex` | General and Soldier |
| Antigravity | `dist/antigravity` | All four |

## Installation

### Claude Code

```
/plugin marketplace add FrogMRZ/Mil-Claude
/plugin install mil-ai@mil-ai
```

Then start a new session. While this repository is private, your Git credentials need access to it.

### Other platforms

Clone the repository and install the package listed above with your platform's own plugin mechanism. For Codex, the repository also contains a marketplace file, `.agents/plugins/marketplace.json`.

## How it works

### Ranks

| Level | Rank | Does | Active direct subordinates |
|---|---|---|---|
| 0 | General | Talks to the user, divides the work, gives the final judgment | 5 |
| 1 | Colonel | Leads a broad area made of several parts | 4 |
| 2 | Captain | Leads one task made of a few pieces | 3 |
| 3 | Soldier | Carries out one well-defined task | 0 |

The main conversation is the General. Other agents are created only when a task needs them, with the lowest sufficient rank. With two levels of subagents there is no Colonel; with one there are only the General and Soldiers.

### Tickets

Single actions need no attention: a free resource is taken and given back automatically. If it is busy, the action is refused and the agent joins the queue. Rank does not skip the queue.

A turn lasts 5 minutes by default. After that the agent is asked whether it still needs the resource, and no answer within 60 seconds counts as no.

The first time a project uses an external tool that does not look read-only, an agent decides whether it is free or exclusive. The decision then applies to every agent in that project. Shell commands are checked for visible effects, such as files written and ports used; a command that drives a shared program in another way needs an explicit ticket.

## Use

Ask your agent in plain language, for example "show me the chart" or "prepare a handover". The plugin includes four skills:

| Skill | Purpose |
|---|---|
| `hierarchy` | Choose ranks, write orders, judge reports |
| `tickets` | Use shared resources in turn |
| `chart` | Show who is working and every queue |
| `handover` | Close the work and resume it in another session |

Agents receive the full command line when a session starts. From a clone, you can list every command with:

```
node dist/claude-code/core/cli.js help
```

## Configuration

Mil-AI keeps its data in `.mil-ai` in your home folder, or in the folder named by the `MIL_AI_HOME` environment variable. Two optional files there are yours to write.

`config.json` changes names, limits and times. These are the defaults:

```json
{
  "ranks": [
    { "name": "General", "max": 5 },
    { "name": "Colonel", "max": 4 },
    { "name": "Captain", "max": 3 },
    { "name": "Soldier" }
  ],
  "linkedSessions": 5,
  "ticketMinutes": 5,
  "graceSeconds": 60,
  "overrunMinutes": 10,
  "waitSeconds": 90
}
```

`rules.json` says what is free or exclusive, and always wins over what the agents decided. `tool`, `action`, `command`, `path` and `project` are regular expressions. For example:

```json
{
  "rules": [
    { "command": "^npm run deploy", "access": "exclusive", "resource": "deploy", "reason": "One deploy at a time" }
  ]
}
```

## Development

The sources are in `core/`, `skills/` and `adapters/`. The packages in `dist/` are generated: do not edit them by hand.

```
npm run build
npm test
```

`npm test` also rebuilds `dist/`.

## License

Copyright Lorenzo Massaia. Mil-AI is free for noncommercial use under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). Commercial use requires a separate license: see [COMMERCIAL.md](COMMERCIAL.md).
