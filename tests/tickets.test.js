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

test("agent closed while holding the ticket: the queue restarts", async (t) => {
  const box = sandbox(t);
  const [first, second] = await Promise.all(["s1", "s2"].map(async (session) => codeIn((await hook(box, "SessionStart", { session_id: session })).context)));
  await cli(box, "ticket", "take", "--me", first, "--resource", "printer");
  await cli(box, "ticket", "take", "--me", second, "--resource", "printer");
  const waiting = cli(box, "ticket", "wait", "--me", second, "--resource", "printer", "--max", "20");
  await hook(box, "SessionEnd", { reason: "other" });
  assert.match((await waiting).stdout, /It is your turn/);
});
