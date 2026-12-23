// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// Grok Build reads Claude Code plugins, so it uses the same package: hook.js hands over to this file.
const { serve } = require("./core/host");

const EVENTS = { pretooluse: "before", posttooluse: "after", posttoolusefailure: "after", permissiondenied: "batch", subagentstart: "agent-start",
  subagentstop: "agent-stop", sessionstart: "session-start", sessionend: "session-end", userpromptsubmit: "prompt", stop: "stop" };
const WRITERS = new Set(["write", "search_replace", "hashline_edit"]);
const READERS = new Set(["read_file", "hashline_read", "grep", "hashline_grep", "list_dir", "lsp", "web_search", "web_fetch"]);
const WORK_TYPES = new Set(["general-purpose"]);
const SPAWNERS = new Set(["spawn_subagent", "task"]);

const eventName = (input) => String(input.hookEventName || input.hook_event_name || "").replace(/_/g, "").toLowerCase();
const toolOf = (input) => input.toolName || input.tool_name;

/** One layer unless the user changed it. */
function levels() {
  const value = process.env.GROK_SUBAGENTS_MAX_DEPTH;
  return /^\d+$/.test(value || "") ? Number(value) : 1;
}

/** Very long arguments arrive cut, as plain text. */
function field(args, ...names) {
  if (typeof args === "string") {
    const match = new RegExp(`"(?:${names.join("|")})"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(args);
    return match ? JSON.parse(match[1]) : undefined;
  }
  return names.map((name) => args[name]).find((value) => value !== undefined);
}

function translate(input) {
  const name = eventName(input);
  const session = input.sessionId || input.session_id;
  const tool = toolOf(input);
  const args = input.toolInput || input.tool_input || {};
  const inside = !input.subagentId && Boolean(input.subagentType);
  const event = {
    event: EVENTS[name], session, agent: input.subagentId || null, agentType: input.subagentType || null, cwd: input.cwd, project: input.workspaceRoot || input.cwd,
    // A subagent is a session of its own, whose id is the subagent's id: the core knows which session started it.
    child: inside || name === "subagentstop" ? input.subagentId || session : null,
    interactive: true, hookRuns: true, introduce: true, silent: name !== "pretooluse", callId: input.toolUseId || input.tool_use_id, tool, input: args,
    failed: name === "posttoolusefailure", error: input.error || "", message: input.lastAssistantMessage || "", callIds: [input.toolUseId || input.tool_use_id],
  };
  if (!tool || event.event === "batch") return event;
  if (tool === "run_terminal_command" || tool === "Bash") {
    const command = field(args, "command");
    if (command === undefined) throw new Error("The command is too long to be checked. Put it in a script file and run that.");
    return { ...event, type: "shell", command, background: Boolean(input.isBackgrounded) };
  }
  if (WRITERS.has(tool)) {
    const file = field(args, "file_path", "path", "target_file");
    if (!file) throw new Error(`Grok Build did not say which file ${tool} changes.`);
    return { ...event, type: "write", paths: [file] };
  }
  if (READERS.has(tool)) return { ...event, type: "read" };
  if (SPAWNERS.has(tool)) {
    if (typeof args === "string") throw new Error("The order is too long to be checked. Put the details in a file and name it in CONTEXT.");
    const type = args.subagent_type || "general-purpose";
    return { ...event, type: "spawn", prompt: args.prompt, agentKind: type, service: !WORK_TYPES.has(type) };
  }
  return { ...event, type: tool.includes("__") ? "external" : "internal" };
}

function answer(decision, event, input) {
  if (event.event === "agent-stop") return decision.block ? { decision: "block", reason: decision.reason } : null;
  if (event.event !== "before") return null;
  if (decision.block) return { decision: "deny", reason: decision.reason };
  const output = { hookEventName: "PreToolUse" };
  if (decision.command) Object.assign(output, { permissionDecision: "allow", updatedInput: { ...(input.toolInput || input.tool_input), command: decision.command } });
  if (decision.context) output.additionalContext = decision.context;
  return Object.keys(output).length > 1 ? { hookSpecificOutput: output } : null;
}

serve({
  platform: "grok-build",
  levels,
  translate,
  answer,
  warn: (message) => ({ systemMessage: message }),
  gate: (input) => {
    const tool = String(toolOf(input));
    return eventName(input) === "pretooluse" && (/^(run_terminal_command|Bash)$|__/.test(tool) || WRITERS.has(tool) || SPAWNERS.has(tool));
  },
});
