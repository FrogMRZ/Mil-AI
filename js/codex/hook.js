// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { serve } = require("./core/host");

const EVENTS = { PreToolUse: "before", PostToolUse: "after", SubagentStart: "agent-start", SubagentStop: "agent-stop",
  SessionStart: "session-start", SessionEnd: "session-end", UserPromptSubmit: "prompt", Stop: "stop", Interrupt: "stop" };
const WORK_TYPES = new Set(["default", "worker"]);
const SPAWN = /spawn_agent$/;

/** One layer unless config.toml says otherwise. The newer multi-agent system has no fixed limit, but does not report it. */
function levels() {
  let text = "";
  try {
    text = fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml"), "utf8");
  } catch { /* no configuration: defaults apply */ }
  const section = /^\[agents\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(text);
  const depth = /^\s*max_depth\s*=\s*(\d+)/m.exec(section ? section[1] : "") || /^agents\.max_depth\s*=\s*(\d+)/m.exec(text);
  return depth ? Number(depth[1]) : 1;
}

function patchedFiles(patch) {
  return [...String(patch).matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm)].map((match) => match[1]);
}

function translate(input) {
  const tool = input.tool_name;
  const args = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  const event = {
    event: EVENTS[input.hook_event_name], session: input.session_id, agent: input.agent_id || null, agentType: input.agent_type || null,
    cwd: input.cwd, interactive: true, hookRuns: true, callId: input.tool_use_id, tool, input: args, message: input.last_assistant_message || "",
  };
  if (!tool) return event;
  if (tool === "Bash") {
    // Codex reports no separate failure event: the output itself is searched for signs of a collision.
    const output = typeof input.tool_response === "string" ? input.tool_response : JSON.stringify(input.tool_response || "");
    const failed = /exit(?:ed with)? code:? [1-9]|"exit_code":\s*[1-9]/i.test(output);
    return { ...event, type: "shell", command: String(args.command || ""), failed, error: failed ? output.slice(0, 20000) : "" };
  }
  if (tool === "apply_patch") return { ...event, type: "write", paths: patchedFiles(args.command) };
  if (SPAWN.test(tool)) {
    const type = args.agent_type || "default";
    const text = args.message || (args.items || []).map((item) => item.text || "").join("\n");
    const response = input.tool_response && typeof input.tool_response === "object" ? input.tool_response : {};
    // With a task name, the message reaches hooks encrypted.
    return { ...event, type: "spawn", prompt: text, agentKind: type, service: !WORK_TYPES.has(type), spawned: response.agent_id,
      opaque: Boolean(args.task_name) && !/^\W*RANK\W*:/m.test(text), orderName: args.task_name };
  }
  return { ...event, type: tool.startsWith("mcp__") ? "external" : "internal" };
}

function answer(decision, event, input) {
  const name = input.hook_event_name || "PreToolUse";
  if (name === "SubagentStop") return decision.block ? { decision: "block", reason: decision.reason } : null;
  if (["SessionEnd", "Stop", "Interrupt"].includes(name)) return null;
  const output = { hookEventName: name };
  if (decision.block) Object.assign(output, { permissionDecision: "deny", permissionDecisionReason: decision.reason });
  else {
    // Codex accepts "allow" only together with a rewritten command.
    if (decision.command) Object.assign(output, { permissionDecision: "allow", updatedInput: { ...input.tool_input, command: decision.command } });
    if (decision.context) output.additionalContext = decision.context;
  }
  return Object.keys(output).length > 1 ? { hookSpecificOutput: output } : null;
}

serve({
  platform: "codex",
  levels,
  translate,
  answer,
  warn: (message) => ({ systemMessage: message }),
  gate: (input) => input.hook_event_name === "PreToolUse" && (/^(Bash|apply_patch|mcp__.*)$/.test(input.tool_name) || SPAWN.test(input.tool_name)),
});
