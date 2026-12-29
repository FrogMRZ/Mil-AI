// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { cli, codeIn, hook, sandbox } = require("./helpers");

// The rules that depend on time are tested in src/tickets.rs, with a clock moved by hand.

test("40 simultaneous requests from separate processes: exactly one gets the turn", async (t) => {
  const box = sandbox(t);
  const agents = Array.from({ length: 40 }, (_, index) => `s${index}`);
  const codes = await Promise.all(agents.map(async (session) => codeIn((await hook(box, "SessionStart", { session_id: session })).context)));
  assert.equal(new Set(codes).size, 40);
  const answers = await Promise.all(codes.map((code) => cli(box, "ticket", "take", "--me", code, "--resource", "printer")));
  assert.deepEqual(answers.filter((item) => item.code !== 0), []);
  assert.equal(answers.filter((item) => /is yours/.test(item.stdout)).length, 1);
  const positions = answers.map((item) => /position (\d+)/.exec(item.stdout)).filter(Boolean).map((match) => Number(match[1])).sort((a, b) => a - b);
  assert.deepEqual(positions, Array.from({ length: 39 }, (_, index) => index + 1));
});

test("an agent is told that the ticket of a single action ends by itself, and it does", async (t) => {
  const box = sandbox(t);
  const [, b, c] = await Promise.all(["s1", "s2", "s3"].map(async (session) => codeIn((await hook(box, "SessionStart", { session_id: session })).context)));
  const automatic = /for one action only and is released automatically when that action ends/;
  const write = { tool_name: "Write", tool_input: { file_path: "x.txt" } };
  await hook(box, "PreToolUse", { ...write, session_id: "s1", tool_use_id: "a1" });
  const refused = await hook(box, "PreToolUse", { ...write, session_id: "s2", tool_use_id: "b1" });
  const [, resource] = /"(file:[^"]+)" is in use/.exec(refused.reason);
  assert.match(refused.reason, automatic);
  assert.doesNotMatch((await cli(box, "ticket", "take", "--me", c, "--resource", resource)).stdout, automatic);
  await hook(box, "PostToolUse", { ...write, session_id: "s1", tool_use_id: "a1" });
  assert.match((await cli(box, "ticket", "wait", "--me", b, "--resource", resource)).stdout, automatic);
  assert.match((await hook(box, "UserPromptSubmit", { session_id: "s2", prompt: "x" })).context, automatic);
  assert.equal((await hook(box, "PreToolUse", { ...write, session_id: "s2", tool_use_id: "b3" })).denied, false);
  await hook(box, "PostToolUse", { ...write, session_id: "s2", tool_use_id: "b3" });
  // The third agent asked for several actions, so it must release the ticket itself.
  const turn = (await cli(box, "ticket", "wait", "--me", c, "--resource", resource)).stdout;
  assert.match(turn, /It is your turn/);
  assert.doesNotMatch(turn, automatic);
});

test("no option written twice is lost without a word", async (t) => {
  const box = sandbox(t);
  const code = codeIn((await hook(box, "SessionStart", { session_id: "s1" })).context);
  for (const again of [["--goal", "two"], ["--goal=two"]]) {
    const refused = await cli(box, "handover", "--me", code, "--goal", "one", ...again);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /Write --goal only once/);
  }
  assert.match((await cli(box, "handover", "--latest")).stdout, /No handover/);
  const { stdout } = await cli(box, "handover", "--me", code, "--goal", "one", "--decision", "d1", "--decision=d2", "--problem", "p1", "--problem", "p2", "--next", "n1", "--next", "n2");
  for (const item of ["one", "- d1", "- d2", "- p1", "- p2", "- n1", "- n2"]) assert.ok(stdout.includes(item), item);
});

test("agent closed while holding the ticket: the queue restarts", async (t) => {
  const box = sandbox(t);
  const [first, second] = await Promise.all(["s1", "s2"].map(async (session) => codeIn((await hook(box, "SessionStart", { session_id: session })).context)));
  await cli(box, "ticket", "take", "--me", first, "--resource", "printer");
  await cli(box, "ticket", "take", "--me", second, "--resource", "printer");
  const waiting = cli(box, "ticket", "wait", "--me", second, "--resource", "printer", "--max", "20");
  await hook(box, "SessionEnd", { reason: "other" });
  assert.match((await waiting).stdout, /It is your turn/);
});
