// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { cli, codeIn, hook, sandbox } = require("./helpers");

/** The queue on its own, with a clock the test moves by hand. */
function queueFor(t) {
  const box = sandbox(t);
  process.env.MIL_AI_HOME = box.home;
  const storeModule = require("../core/store");
  const store = storeModule.open();
  let now = 1000000;
  storeModule.clock.now = () => now;
  box.close = () => { store.close(); storeModule.clock.now = Date.now; };
  const queue = require("../core/tickets").create(store, require("../core/config").load());
  return { queue, store, pass: (seconds) => { now += seconds * 1000; }, events: () => store.all("SELECT event FROM log").map((row) => row.event) };
}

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

test("the queue is first come, first served", (t) => {
  const { queue } = queueFor(t);
  assert.ok(queue.take("a", "r").granted);
  assert.equal(queue.take("b", "r").position, 1);
  assert.equal(queue.take("c", "r").position, 2);
  queue.release("a", "r");
  assert.equal(queue.take("c", "r").granted, false);
  assert.equal(queue.take("b", "r").granted, true);
});

test("expired ticket without an answer: passes to the next agent", (t) => {
  const { queue, store, pass, events } = queueFor(t);
  queue.take("a", "r");
  queue.take("b", "r");
  pass(301);
  assert.equal(queue.pending("a")[0].state, "asking");
  assert.equal(queue.look("b", "r").state, "waiting");
  pass(61);
  assert.equal(queue.look("b", "r").state, "offered");
  assert.equal(queue.look("a", "r"), null);
  assert.ok(events().includes("ticket-expired"));
  assert.match(store.get("SELECT body FROM messages WHERE recipient = 'a'").body, /You no longer have the ticket for "r"/);
});

test("still needed: back of the queue, or straight back when nobody waits", (t) => {
  const { queue, pass } = queueFor(t);
  queue.take("a", "r");
  pass(301);
  assert.equal(queue.renew("a", "r").state, "held");
  queue.take("b", "r");
  queue.take("c", "r");
  pass(301);
  assert.deepEqual(queue.renew("a", "r"), { found: true, state: "waiting", position: 2 });
  assert.equal(queue.take("b", "r").granted, true);
});

test("a turn nobody uses moves on again", (t) => {
  const { queue, pass, events } = queueFor(t);
  queue.take("a", "r");
  queue.take("b", "r");
  queue.take("c", "r");
  queue.release("a", "r");
  pass(61);
  assert.equal(queue.look("c", "r").state, "offered");
  assert.ok(events().includes("ticket-lapsed"));
});

test("an operation still running at expiry keeps the turn, up to the limit", (t) => {
  const { queue, pass } = queueFor(t);
  queue.request("a", ["r"], { callId: "call-1" });
  queue.request("b", ["r"], { callId: "call-2" });
  pass(400);
  assert.equal(queue.look("b", "r").state, "waiting");
  assert.equal(queue.request("a", ["r"], { callId: "call-3" }).why, "over");
  pass(600);
  assert.equal(queue.look("b", "r").state, "offered");
  const answer = queue.request("b", ["r"], { callId: "call-4" });
  assert.equal(answer.granted, true);
  assert.match(answer.notes[0], /Check the state/);
});

test("single actions release at once; background ones keep the ticket", (t) => {
  const { queue } = queueFor(t);
  queue.request("a", ["r"], { callId: "1" });
  queue.finish("a", "1", false);
  assert.equal(queue.look("a", "r"), null);
  queue.request("a", ["r"], { callId: "2" });
  assert.deepEqual(queue.finish("a", "2", true), ["r"]);
  assert.equal(queue.request("b", ["r"], { callId: "3" }).granted, false);
});

test("two different resources never wait for each other", (t) => {
  const { queue } = queueFor(t);
  assert.ok(queue.take("a", "r1").granted);
  assert.ok(queue.take("b", "r2").granted);
});

test("no deadlock: whoever holds a ticket does not queue for another", (t) => {
  const { queue } = queueFor(t);
  queue.take("a", "r1");
  queue.take("b", "r2");
  assert.equal(queue.take("a", "r2").why, "one-ticket");
  assert.equal(queue.request("b", ["r1"], { callId: "x" }).why, "not-queued");
  assert.equal(queue.look("b", "r1"), null);
});

test("several resources at once: all or none", (t) => {
  const { queue } = queueFor(t);
  queue.take("a", "r2");
  assert.equal(queue.request("b", ["r1", "r2"], { callId: "x" }).granted, false);
  assert.equal(queue.look("b", "r1"), null);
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
