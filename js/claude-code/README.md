# Mil-AI

Chain of command and tickets for coding agents: who commands whom, and who may use a shared resource now.

When a coding agent creates subagents, two things tend to go wrong: nobody checks their work, and they get in each other's way. Mil-AI is a plugin that addresses both:

- **Chain of command.** Every agent has a rank, one superior and a written order. Incomplete orders are rejected, and each superior must judge the reports it receives.
- **Tickets.** When two agents need something only one can use at a time, such as a file being written, a port or a program open once, the second one waits in a queue. Everything else runs in parallel.

It works through the platform's hooks, runs locally and has no npm dependencies.

## License

Mil-AI is **source available**. It is free for noncommercial use as defined in [LICENSE.md](LICENSE.md) (PolyForm Noncommercial 1.0.0). Businesses and professionals using it for work need a commercial license: see [COMMERCIAL.md](COMMERCIAL.md). The text of `LICENSE.md` prevails over this summary.

On first use, the General asks once whether your use is commercial. The answer stays on your computer and never limits anything.

## Requirements

- Node.js 22.13 or later, available as `node`, for the JavaScript version. The Rust version does not need it: see [Choose a version](#choose-a-version)
- One of the supported platforms

## Supported platforms

| Platform | Status | Ranks by default | Tickets | Reduced or missing |
|---|---|---|---|---|
| **Claude Code** 2.1.295+ | Tested on Windows | All four | Full | |
| **Codex** 0.180+ | Experimental | General and Soldier; more with `agents.max_depth` | Shell, file edits and MCP tools | You must trust the hooks. Hosted tools, such as web search, are not checked |
| **Antigravity** CLI 1.5.22+, App 2.38+ | Experimental | All four | Full | A hook that times out, or a missing Node.js, lets the action through |
| **Grok Build** | Experimental | General and Soldier; more with `GROK_SUBAGENTS_MAX_DEPTH` | Full | Versions that ignore `onFailure` let the action through if the hook times out |
| **Mistral Vibe** 3.2.9+ | Experimental | General and Soldier | Full | Vibe's own plugin support is experimental |
| **Gemini CLI** 0.74+ | Experimental | General and one Soldier at a time | Between sessions only | Hooks cannot tell subagents apart. A hook that times out lets the action through |

*Experimental* means built from the official documentation and source code and tested with messages in the platform's format, but **never yet run on the real program**. The automated tests of both versions pass on Windows, macOS and Linux. Intel Macs and Linux on ARM are not tested yet.

Mil-AI works in coding agents that run on your computer. It does **not** cover the ordinary web or mobile chats of ChatGPT, Gemini, Grok, Mistral or Claude, where local scripts cannot govern several agents.

## Installation

### Choose a version

Both versions have the same rules, messages and commands, and share the same data. **Install only one**: with both active, every check would run twice.

| Version | Plugin name | Needs |
|---|---|---|
| JavaScript | `mil-ai` | Node.js 22.13 or later |
| Rust | `mil-ai-rust` | Nothing else on 64-bit Windows, macOS and Linux. Node.js only for Gemini CLI, Git for Windows only for Mistral Vibe on Windows |

### Claude Code

```
/plugin marketplace add FrogMRZ/Mil-AI
```

Then install the version you chose, with one of these:

```
/plugin install mil-ai@mil-ai
/plugin install mil-ai-rust@mil-ai
```

Start a new session afterwards. To change version, uninstall one before installing the other. While this repository is private, your Git credentials need access to it.

### Other platforms

The `release` branch holds the ready-made packages, in `js/` and `rust/`. Download it:

```
git clone --depth 1 --branch release https://github.com/FrogMRZ/Mil-AI.git mil-ai
```

To check that no file was damaged or changed, run `sha256sum -c --quiet SHA256SUMS` in that folder: no output means that all is well. The programs are not signed.

Then follow your platform's row. The commands are for the JavaScript version: for Rust, write `rust` in place of `js`.

| Platform | Do this |
|---|---|
| Codex | `codex plugin marketplace add ./mil-ai`, then install `mil-ai` or `mil-ai-rust` from the plugin list. Open `/hooks`, review the hooks and trust them: until you do, they do not run. Codex asks again after every update |
| Antigravity | `agy plugin install ./mil-ai/js/antigravity` |
| Grok Build | Nothing, if Mil-AI is already installed in Claude Code: Grok reads the same plugin. Otherwise copy `mil-ai/js/claude-code` to `~/.grok/plugins/mil-ai` |
| Mistral Vibe | Copy `mil-ai/js/mistral-vibe` to `~/.vibe/plugins/mil-ai` |
| Gemini CLI | `gemini extensions install ./mil-ai/js/gemini-cli` |

Start a new session afterwards.

### Updating

In Claude Code, refresh the marketplace and update the version you installed, then start a new session:

```
/plugin marketplace update mil-ai
/plugin update mil-ai@mil-ai
```

On other platforms, download the packages and install them again.

### Going back to an earlier version

Every release has a tag, such as `v0.1.0`, on the [releases page](https://github.com/FrogMRZ/Mil-AI/releases). In Claude Code, replace the marketplace with the one of that release, then install as usual:

```
/plugin marketplace remove mil-ai
/plugin marketplace add FrogMRZ/Mil-AI@v0.1.0
/plugin install mil-ai@mil-ai
```

This also keeps you on that release. To follow new versions again, repeat the steps without `@v0.1.0`. On other platforms, download the packages with `--branch v0.1.0` instead of `--branch release` and install them again.

Your data in `~/.mil-ai` stays where it is. Earlier versions may lack security fixes.

### Removal

Uninstall the plugin as usual, or delete the folder you copied. Mil-AI never edits your configuration. Its own data is in `~/.mil-ai`: delete that folder too if you want nothing left.

## Example

> Add login to the site and fix the footer bug.

```
General
├── Captain: login
│   ├── Soldier: server side
│   └── Soldier: login page
└── Soldier: footer bug
```

The footer is a single task, so it goes straight to a Soldier. The Captain checks its two Soldiers and makes one report. Where only one level of subagents exists, the General creates the three Soldiers itself.

Meanwhile, if two agents need port 3000, the second one is told:

```
"port:3000" is in use by Soldier A-34024f (login-page), so this action was not run.
You are in the queue at position 1. Do other work that does not need it and try again
when told it is your turn.
```

## How it works

### Ranks

| Level | Rank | Does | Active direct subordinates |
|---|---|---|---|
| 0 | General | Talks to the user, divides the work, gives the final judgment | 5 |
| 1 | Colonel | Leads a broad area made of several parts | 4 |
| 2 | Captain | Leads one task made of a few pieces | 3 |
| 3 | Soldier | Carries out one well-defined task | 0 |

The main conversation is the General. Other agents are created only when a task needs them, with the lowest sufficient rank. With two levels of subagents there is no Colonel; with one there are only the General and Soldiers.

Hooks enforce that a new agent ranks lower than its creator, that limits are respected, that Soldiers create nobody, that orders and reports have every field, and that a report is accepted only with the evidence that was checked. Choosing the right rank, judging well and reporting honestly depend on the agent following its instructions.

Service agents of your platform or of other plugins, such as code explorers, are recorded as Soldiers but need no order and take no slot.

### Tickets

Single actions need no attention: a free resource is taken and given back automatically. If it is busy, the action is refused and the agent joins the queue. Rank does not skip the queue.

A turn lasts 5 minutes by default. After that the agent is asked whether it still needs the resource, and no answer within 60 seconds counts as no.

The first time a project uses an external tool that does not look read-only, an agent decides whether it is free or exclusive. The decision then applies to every agent in that project. Shell commands are checked for visible effects, such as files written and ports used; a command that drives a shared program in another way needs an explicit ticket.

If an operation is still running when the turn ends, the turn waits for it, up to 10 more minutes. All sessions on the computer share the queues, across folders, worktrees and platforms.

**Where this can go wrong:**

- A shell command that drives a program open only once is not recognized until it collides, or until an agent takes a ticket for it.
- A tool with a misleading name can be judged wrongly.
- Files written by a script are not visible in the command that starts it.
- A person working by hand, or another computer, is not seen.

**Tickets and ranks are not a security barrier.** They prevent accidents between agents that cooperate. An agent that wants to get around them can, for example by hiding a port inside a variable or a script. What an agent may do on your computer is decided by your platform's permissions.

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
  "waitSeconds": 90,
  "keepDays": 30
}
```

A mistake in this file stops nothing: the defaults apply and the agent tells you.

`rules.json` says what is free or exclusive, and always wins over what the agents decided. `tool`, `action`, `command`, `path` and `project` are regular expressions. For example:

```json
{
  "rules": [
    { "command": "^npm run deploy", "access": "exclusive", "resource": "deploy", "reason": "One deploy at a time" }
  ]
}
```

A mistake in `rules.json` or `decisions.json` stops commands and file changes until it is corrected, because it could let two agents use the same thing. The message names the file, and the agent can correct it if you agree.

`decisions.json` holds what the agents have learned, with the reasons. You can correct it by hand. To change the length of one resource's turn, add `"resources": { "port:3000": { "minutes": 15 } }` to `config.json`.

## Privacy

Mil-AI makes no network calls, collects nothing and has no usage counter. Everything stays in `~/.mil-ai`, including the text of orders and reports. On macOS and Linux, only your user can read that folder.

On Windows, Mil-AI never opens a path on another computer, such as `\\server\share`, that an agent or a project names: it only compares the text.

### How long data is kept

Orders, reports, messages and the log of finished sessions are deleted after 30 days. Sessions with unfinished work are kept for 90 days after their last trace, because they may have ended without telling Mil-AI. To change the 30 days, set `keepDays` in `config.json`: the 90 days change with it, and `0` keeps everything. Handovers stay in `~/.mil-ai/handovers` until you delete them.

If the register is ever damaged, Mil-AI puts it in `~/.mil-ai/damaged`, starts a new one and tells the agent. Orders and tickets given before are lost, but your work is not touched.

## Development

The sources are in `core/`, `skills/` and `adapters/`. The packages in `dist/` are generated: do not edit them by hand.

```
npm run build
npm test
```

`npm test` also rebuilds `dist/`. Before publishing, `npm run release-check` must pass.

The Rust version is developed in the `rust` branch. `node scripts/release.js <JavaScript folder> <Rust folder> <new folder>` joins the two builds into the content of the `release` branch.

Every release needs a new version, even for one correction: otherwise it never reaches those who have already installed Mil-AI. Run `npm run set-version 0.1.1` in both branches. `release.js` refuses a version that has already been released.

Bug reports and suggestions are welcome: see CONTRIBUTING.md in the repository. Report vulnerabilities privately, as explained in SECURITY.md.
