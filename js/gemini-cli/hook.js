// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const crypto = require("node:crypto");
const { serve } = require("./core/host");

const EVENTS = { BeforeTool: "before", AfterTool: "after", BeforeAgent: "prompt", AfterAgent: "stop", SessionStart: "session-start", SessionEnd: "session-end" };
const READERS = new Set(["read_file", "read_many_files", "grep_search", "glob", "list_directory", "google_web_search", "web_fetch", "read_mcp_resource", "list_mcp_resources"]);
const WRITERS = new Set(["write_file", "replace"]);
const SPAWN = "invoke_agent";

/** Hooks receive no call id. The same call carries the same arguments before and after it runs. */
function callId(input) {
  return crypto.createHash("sha256").update(`${input.tool_name}\n${JSON.stringify(input.tool_input)}`).digest("hex").slice(0, 24);
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOf).join("\n");
  return content && typeof content === "object" ? String(content.text || "") : "";
}

function translate(input) {
  const name = input.hook_event_name;
  const event = { event: EVENTS[name], session: input.session_id, agent: null, cwd: input.cwd, interactive: true, hookRuns: true,
    // Before a tool runs, a hook can refuse or rewrite it, but not add a message for the model.
    silent: name === "BeforeTool" };
  const tool = input.tool_name;
  if (!tool) return event;
  const args = input.tool_input || {};
  const response = input.tool_response || {};
  const output = textOf(response.llmContent);
  Object.assign(event, { callId: callId(input), tool, input: args, failed: Boolean(response.error), error: response.error ? `${JSON.stringify(response.error)}\n${output}`.slice(0, 20000) : "" });
  if (tool === "run_shell_command") {
    const failed = event.failed || /^Exit Code: [1-9]/m.test(output);
    return { ...event, type: "shell", command: String(args.command || ""), background: Boolean(args.is_background), failed, error: event.error || (failed ? output.slice(0, 20000) : "") };
  }
  if (WRITERS.has(tool)) return { ...event, type: "write", paths: [args.file_path] };
  if (READERS.has(tool)) return { ...event, type: "read" };
  if (tool === SPAWN) {
    // Subagents act under the main session's identity, so their tickets cannot be told apart: one at a time.
    return { ...event, type: "spawn", prompt: args.prompt, agentKind: args.agent_name, service: args.agent_name !== "generalist", anonymous: true, report: output };
  }
  return { ...event, type: tool.startsWith("mcp_") ? "external" : "internal" };
}

function answer(decision, event, input) {
  if (decision.block) return { decision: "deny", reason: decision.reason };
  if (event.event === "before") return decision.command ? { hookSpecificOutput: { tool_input: { command: decision.command } } } : null;
  if (!decision.context || event.event === "stop" || event.event === "session-end") return null;
  return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: decision.context } };
}

serve({
  platform: "gemini-cli",
  // Fixed by the platform: a subagent cannot call another one.
  levels: () => 1,
  translate,
  answer,
  warn: (message) => ({ systemMessage: message }),
  gate: (input) => input.hook_event_name === "BeforeTool" && (/^(run_shell_command|mcp_.*)$/.test(input.tool_name) || WRITERS.has(input.tool_name) || input.tool_name === SPAWN),
});
