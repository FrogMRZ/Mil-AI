// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use super::{is_one_of, Adapter};
use crate::engine::single;
use crate::event::{Decision, Event, Kind, Moment};
use crate::hierarchy::Who;
use crate::util::{clip, re, text, truthy, Res};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const WRITERS: &[&str] = &["write_file", "replace"];
const READERS: &[&str] = &["read_file", "read_many_files", "grep_search", "glob", "list_directory", "google_web_search", "web_fetch", "read_mcp_resource", "list_mcp_resources"];
const SPAWN: &str = "invoke_agent";

pub const ADAPTER: Adapter = Adapter {
    platform: "gemini-cli",
    // Fixed by the platform: a subagent cannot call another one.
    levels: || 1,
    translate,
    answer,
    warning: Some("systemMessage"),
    gate: |input| {
        let tool = text(input, "tool_name");
        text(input, "hook_event_name") == "BeforeTool" && (is_one_of(&["run_shell_command", SPAWN], tool) || is_one_of(WRITERS, tool) || tool.starts_with("mcp_"))
    },
};

fn text_of(content: &Value) -> String {
    match content {
        Value::String(line) => line.clone(),
        Value::Array(items) => items.iter().map(text_of).collect::<Vec<_>>().join("\n"),
        other => text(other, "text").to_string(),
    }
}

fn translate(input: &Value) -> Res<Option<Event>> {
    let name = text(input, "hook_event_name");
    let moment = match name {
        "BeforeTool" => Moment::Before,
        "AfterTool" => Moment::After,
        "BeforeAgent" => Moment::Prompt,
        "AfterAgent" => Moment::Stop,
        "SessionStart" => Moment::SessionStart,
        "SessionEnd" => Moment::SessionEnd,
        _ => return Ok(None),
    };
    let tool = text(input, "tool_name");
    let args = &input["tool_input"];
    let mut event = Event {
        moment,
        who: Who { platform: "gemini-cli".into(), session: text(input, "session_id").into(), ..Who::default() },
        cwd: text(input, "cwd").into(),
        interactive: true,
        hook_runs: true,
        // Before a tool runs, a hook can refuse or rewrite it, but not add a message for the model.
        silent: name == "BeforeTool",
        ..Event::default()
    };
    if tool.is_empty() {
        return Ok(Some(event));
    }
    let output = text_of(&input["tool_response"]["llmContent"]);
    let error = &input["tool_response"]["error"];
    // Hooks receive no call id. The same call carries the same arguments before and after it runs.
    event.call = Sha256::digest(format!("{tool}\n{args}")).iter().take(12).map(|byte| format!("{byte:02x}")).collect();
    event.tool = tool.into();
    event.input = args.clone();
    event.failed = truthy(Some(error));
    event.error = if event.failed { clip(&format!("{error}\n{output}"), 20000) } else { String::new() };
    if tool == "run_shell_command" {
        event.kind = Kind::Shell;
        event.command = text(args, "command").into();
        event.background = truthy(args.get("is_background"));
        if !event.failed && re("(?m)^Exit Code: [1-9]").is_match(&output) {
            event.failed = true;
            event.error = clip(&output, 20000);
        }
    } else if is_one_of(WRITERS, tool) {
        event.kind = Kind::Write;
        event.paths = vec![text(args, "file_path").into()];
    } else if tool == SPAWN {
        // Subagents act under the main session's identity, so their tickets cannot be told apart: one at a time.
        let kind = text(args, "agent_name");
        event.kind = Kind::Spawn;
        event.orders = single(text(args, "prompt"), kind, kind != "generalist");
        event.anonymous = true;
        event.report = output;
    } else {
        event.kind = if is_one_of(READERS, tool) { Kind::Read } else if tool.starts_with("mcp_") { Kind::External } else { Kind::Internal };
    }
    Ok(Some(event))
}

fn answer(decision: &Decision, event: &Event, input: &Value) -> Option<Value> {
    if decision.block {
        return Some(json!({ "decision": "deny", "reason": decision.reason }));
    }
    match event.moment {
        Moment::Before => decision.command.as_ref().map(|command| json!({ "hookSpecificOutput": { "tool_input": { "command": command } } })),
        Moment::Stop | Moment::SessionEnd => None,
        _ => (!decision.context.is_empty()).then(|| json!({ "hookSpecificOutput": { "hookEventName": input["hook_event_name"], "additionalContext": decision.context } })),
    }
}
