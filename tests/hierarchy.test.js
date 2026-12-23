// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const { cli, codeIn, hook, order, report, sandbox } = require("./helpers");

const spawnAgent = (box, prompt, call, who = {}, env) => hook(box, "PreToolUse",
  { tool_name: "Agent", tool_use_id: call, tool_input: { prompt, subagent_type: "general-purpose" }, ...who }, env);
const start = (box, id) => hook(box, "SubagentStart", { agent_id: id, agent_type: "general-purpose" });
const stop = (box, id, message) => hook(box, "SubagentStop", { agent_id: id, agent_type: "general-purpose", last_assistant_message: message });
const general = async (box) => codeIn((await hook(box, "SessionStart")).context);
const captain = { "ORDER ID": "login", RANK: "Captain", SUBORDINATES: "2, Soldier", "YOUR TASK": "Lead the login." };

// Every test has its own register and project, so they can run side by side.
describe("hierarchy", { concurrency: 4 }, () => {
test("equal or higher rank: rejected; ranks can be skipped", async (t) => {
  const box = sandbox(t);
  await general(box);
  const same = await spawnAgent(box, order({ RANK: "General" }), "c1");
  assert.ok(same.denied);
  assert.match(same.reason, /must be lower/);
  assert.equal((await spawnAgent(box, order(captain), "c2")).denied, false);
  await start(box, "cap");
  for (const rank of ["Captain", "Colonel"]) assert.ok((await spawnAgent(box, order({ RANK: rank, SUBORDINATES: "1, Soldier" }), "c3", { agent_id: "cap" })).denied);
  assert.equal((await spawnAgent(box, order(), "c4", { agent_id: "cap" })).denied, false);
});

test("a Soldier creates no agents, not even service ones", async (t) => {
  const box = sandbox(t);
  await general(box);
  await spawnAgent(box, order(), "c1");
  await start(box, "sol");
  const answer = await spawnAgent(box, order({ "ORDER ID": "x" }), "c2", { agent_id: "sol" });
  assert.match(answer.reason, /A Soldier creates no agents/);
  const service = await hook(box, "PreToolUse", { agent_id: "sol", tool_name: "Agent", tool_use_id: "c3", tool_input: { prompt: "look", subagent_type: "Explore" } });
  assert.ok(service.denied);
});

test("an order with a missing field is rejected and the field is named", async (t) => {
  const box = sandbox(t);
  await general(box);
  const answer = await spawnAgent(box, order({ BOUNDARIES: null, "DONE WHEN": "" }), "c1");
  assert.match(answer.reason, /Missing: BOUNDARIES, DONE WHEN\./);
  assert.ok((await spawnAgent(box, "Please fix the footer.", "c2")).denied);
});

test("maximum subordinates: rejected, also in parallel; the slot is free after judgment", async (t) => {
  const box = sandbox(t);
  const me = await general(box);
  const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => spawnAgent(box, order({ "ORDER ID": `t${i}` }), `c${i}`)));
  assert.equal(answers.filter((item) => !item.denied).length, 5);
  const given = answers.findIndex((item) => !item.denied);
  await hook(box, "PreToolUse", { agent_id: "a1", agent_type: "general-purpose", tool_name: "Bash", tool_use_id: "e1",
    tool_input: { command: `node "${require("node:path").join(require("./helpers").PACKAGE, "core", "cli.js").replace(/\\/g, "/")}" enlist --order t${given}` } });
  assert.equal((await stop(box, "a1", report())).denied, false);
  assert.ok((await spawnAgent(box, order({ "ORDER ID": "late" }), "l1")).denied, "a report alone does not free the slot");
  const judged = await cli(box, "judge", "--me", me, "--order", `t${given}`, "--verdict", "accepted", "--evidence", "ran footer.test");
  assert.equal(judged.code, 0, judged.stderr);
  assert.equal((await spawnAgent(box, order({ "ORDER ID": "late" }), "l2")).denied, false);
});

test("an agent the user did not approve frees its slot at once", async (t) => {
  const box = sandbox(t);
  await general(box);
  await Promise.all(Array.from({ length: 5 }, (_, i) => spawnAgent(box, order({ "ORDER ID": `t${i}` }), `c${i}`)));
  assert.ok((await spawnAgent(box, order({ "ORDER ID": "more" }), "m1")).denied);
  await hook(box, "PostToolBatch", { tool_calls: [{ tool_name: "Agent", tool_use_id: "c0" }] });
  assert.equal((await spawnAgent(box, order({ "ORDER ID": "more" }), "m2")).denied, false);
});

test("parallel agents must identify themselves; nobody takes another's order", async (t) => {
  const box = sandbox(t);
  await general(box);
  await spawnAgent(box, order({ "ORDER ID": "one" }), "c1");
  await spawnAgent(box, order({ "ORDER ID": "two" }), "c2");
  assert.match((await start(box, "a1")).context, /Identify yourself first/);
  const command = `node "${require("node:path").join(require("./helpers").PACKAGE, "core", "cli.js").replace(/\\/g, "/")}" enlist --order `;
  const act = (id, text) => hook(box, "PreToolUse", { agent_id: id, agent_type: "general-purpose", tool_name: "Bash", tool_use_id: id + text, tool_input: { command: text } });
  assert.ok((await act("a1", "ls")).denied);
  const enlisted = await act("a1", command + "two");
  assert.ok(enlisted.approved);
  assert.match(enlisted.context, /order "two"/);
  assert.equal((await act("a1", "ls")).denied, false);
  assert.ok((await act("a2", command + "two")).denied);
});

test("ranks adapt to the levels available", async (t) => {
  const depth = (value) => ({ CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: value });
  for (const [levels, usable, refused] of [["1", "General, Soldier", ["Captain", "Colonel"]], ["2", "General, Captain, Soldier", ["Colonel"]], ["3", "General, Colonel, Captain, Soldier", []], ["0", "General", ["Soldier"]]]) {
    const box = sandbox(t);
    const begin = await hook(box, "SessionStart", {}, depth(levels));
    assert.ok(begin.context.includes(`Ranks usable here: ${usable} (`), begin.context);
    for (const rank of refused) {
      const answer = await spawnAgent(box, order({ RANK: rank, SUBORDINATES: rank === "Soldier" ? "none" : "2, Soldier" }), rank, {}, depth(levels));
      assert.ok(answer.denied, `${rank} at ${levels}`);
    }
    if (levels !== "0") assert.equal((await spawnAgent(box, order(), "ok", {}, depth(levels))).denied, false);
  }
});

test("a problem found by a Soldier reaches the General", async (t) => {
  const box = sandbox(t);
  const me = await general(box);
  await spawnAgent(box, order(captain), "c1");
  const cap = codeIn((await start(box, "cap")).context);
  await spawnAgent(box, order({ "ORDER ID": "server" }), "c2", { agent_id: "cap" });
  await start(box, "sol");
  await stop(box, "sol", report({ PROBLEMS: "Tokens never expire." }));
  assert.match((await stop(box, "cap", report())).reason, /Judge your subordinates before reporting: server/);
  const silent = await cli(box, "judge", "--me", cap, "--order", "server", "--verdict", "accepted", "--evidence", "read server.js");
  assert.match(silent.stderr, /Tokens never expire/);
  await cli(box, "judge", "--me", cap, "--order", "server", "--verdict", "accepted", "--evidence", "read server.js", "--problems", "open");
  assert.match((await stop(box, "cap", report())).reason, /must be passed up: server: Tokens never expire/);
  assert.equal((await stop(box, "cap", report({ PROBLEMS: "Tokens never expire." }))).denied, false);
  const news = await hook(box, "UserPromptSubmit", { prompt: "?" });
  assert.match(news.context, /Captain .* reported on "login"/);
  assert.match((await cli(box, "order", "--me", me, "--order", "login")).stdout, /Tokens never expire/);
});

test("judgment: evidence is required, two corrections at most, then taken over", async (t) => {
  const box = sandbox(t);
  const me = await general(box);
  await spawnAgent(box, order(), "c1");
  await start(box, "a1");
  assert.match((await stop(box, "a1", "All done!")).reason, /Missing: OUTCOME/);
  await stop(box, "a1", report());
  const judge = (...rest) => cli(box, "judge", "--me", me, "--order", "task-1", "--verdict", ...rest);
  assert.match((await judge("accepted")).stderr, /which concrete evidence/);
  for (let round = 1; round <= 2; round++) {
    assert.match((await judge("correct", "--note", "test missing")).stdout, new RegExp(`Correction ${round} of 2`));
    await start(box, "a1");
    await stop(box, "a1", report());
  }
  assert.match((await judge("correct", "--note", "again")).stderr, /already corrected 2 times/);
  assert.equal((await judge("taken-over")).code, 0);
});

test("a superior interrupted: its subordinates pass to the next one up", async (t) => {
  const box = sandbox(t);
  const me = await general(box);
  await spawnAgent(box, order(captain), "c1");
  await start(box, "cap");
  await spawnAgent(box, order({ "ORDER ID": "server" }), "c2", { agent_id: "cap" });
  await start(box, "sol");
  await cli(box, "judge", "--me", me, "--order", "login", "--verdict", "lost");
  await stop(box, "sol", report());
  assert.equal((await cli(box, "judge", "--me", me, "--order", "server", "--verdict", "accepted", "--evidence", "read it")).code, 0);
});

test("service agents need no order and take no slot; chart and handover", async (t) => {
  const box = sandbox(t);
  const me = await general(box);
  const explore = await hook(box, "PreToolUse", { tool_name: "Agent", tool_use_id: "c0", tool_input: { prompt: "find x", subagent_type: "Explore" } });
  assert.equal(explore.denied, false);
  await hook(box, "SubagentStart", { agent_id: "e", agent_type: "Explore" });
  await spawnAgent(box, order(), "c1");
  await start(box, "a1");
  const chart = (await cli(box, "chart")).stdout;
  assert.match(chart, /General G-.*\n├── Soldier .*service agent Explore.*\n└── Soldier .*task-1: Fix the footer\./);
  assert.match(chart.trimEnd(), /Free for noncommercial use\. Commercial use requires a license: see COMMERCIAL\.md$/);
  const handover = (await cli(box, "handover", "--me", me, "--next", "test it")).stdout;
  for (const heading of ["Goal", "Decisions made", "Work finished", "Work open", "Problems", "Next step"]) assert.ok(handover.includes(`## ${heading}`));
  assert.match(handover, /task-1 \(Soldier, active\)/);
  assert.match((await cli(box, "handover", "--latest")).stdout, /test it/);
});

test("sessions join a command as Colonels and exchange messages", async (t) => {
  const box = sandbox(t);
  const me = await general(box);
  const other = codeIn((await hook(box, "SessionStart", { session_id: "s2" })).context);
  const code = /(C-[0-9a-f]+)/.exec((await cli(box, "command", "open", "--me", me)).stdout)[1];
  assert.match((await cli(box, "command", "join", "--me", other, "--code", code)).stdout, /now Colonel/);
  await cli(box, "send", "--me", other, "--to", me, "--text", "Area ready.");
  assert.match((await hook(box, "UserPromptSubmit", { prompt: "?" })).context, /Area ready\./);
  const colonel = await spawnAgent(box, order({ RANK: "Colonel", SUBORDINATES: "1, Soldier" }), "z", { session_id: "s2" });
  assert.ok(colonel.denied);
});
});
