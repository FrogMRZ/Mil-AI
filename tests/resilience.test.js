// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// What happens to an ordinary user when something goes wrong, or after months of use.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { describe, test } = require("node:test");
const { cli, codeIn, hook, order, report, sandbox } = require("./helpers");

const DAY = 86400000;
let calls = 0;
const use = (box, tool, input, who = {}) => hook(box, "PreToolUse", { tool_name: tool, tool_input: input, tool_use_id: `r${calls++}`, ...who });
const register = (box, work) => {
  const db = new DatabaseSync(path.join(box.home, "register.db"));
  try { return work(db); } finally { db.close(); }
};
const kept = (box) => (fs.existsSync(path.join(box.home, "damaged")) ? fs.readdirSync(path.join(box.home, "damaged")) : []);

describe("resilience", { concurrency: 4 }, () => {
test("a damaged register is put aside and the work goes on", async (t) => {
  const box = sandbox(t);
  const old = codeIn((await hook(box, "SessionStart")).context);
  fs.rmSync(path.join(box.home, "register.db-wal"), { force: true });
  fs.writeFileSync(path.join(box.home, "register.db"), "not a register ".repeat(1000));
  const answers = await Promise.all(Array.from({ length: 6 }, (_, index) => use(box, "Write", { file_path: `f${index}.txt` })));
  answers.forEach((answer) => assert.equal(answer.denied, false, answer.reason));
  assert.equal(kept(box).length, 1, "only one process repairs");
  assert.match(fs.readFileSync(path.join(box.home, "damaged", kept(box)[0], "register.db"), "utf8"), /^not a register/);
  assert.ok(!fs.existsSync(path.join(box.home, "repair.lock")));
  const told = answers.map((answer) => answer.context).filter((text) => /register was damaged/.test(text));
  assert.equal(told.length, 1);
  assert.notEqual(/Your code is now (G-\w+)/.exec(told[0])[1], old);
  assert.doesNotMatch((await hook(box, "SessionStart", { session_id: "s2" })).context, /register was damaged/);
});

test("damage inside the register is found when it is met", async (t) => {
  const box = sandbox(t);
  await hook(box, "SessionStart");
  register(box, (db) => {
    const add = db.prepare("INSERT INTO log (at, event, detail) VALUES (1, 'x', ?)");
    for (let i = 0; i < 300; i++) add.run("y".repeat(200));
    db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  });
  const file = path.join(box.home, "register.db");
  const bytes = fs.readFileSync(file);
  bytes.fill(0xff, 4096);
  fs.writeFileSync(file, bytes);
  assert.equal((await use(box, "Bash", { command: "ls" })).denied, false);
  assert.equal(kept(box).length, 1);
});

test("a mistake in config.json stops nothing and is told to the user", async (t) => {
  for (const text of ["{ \"ticketMinutes\": 3,", "[]", "null"]) {
    const box = sandbox(t);
    fs.writeFileSync(path.join(box.home, "config.json"), text);
    assert.match((await hook(box, "SessionStart")).context, /Tell the user: .*config\.json .*the default settings apply[\s\S]*You are the General/, text);
    assert.equal((await use(box, "Write", { file_path: "a.txt" })).denied, false, text);
  }
});

test("a mistake in rules.json is named, and the agent may correct only that file", async (t) => {
  for (const text of ["{ broken", '{ "rules": 5 }', '{ "rules": [null] }', '{ "rules": [{ "tool": "(", "access": "free" }] }', '{ "rules": [{ "tool": ".", "access": "maybe" }] }']) {
    const box = sandbox(t);
    await hook(box, "SessionStart");
    const file = path.join(box.home, "rules.json");
    fs.writeFileSync(file, text);
    const answer = await use(box, "Write", { file_path: "a.txt" });
    assert.ok(answer.denied, text);
    assert.match(answer.reason, /rules\.json[\s\S]*lets you edit/, text);
    assert.equal((await use(box, "Write", { file_path: file })).denied, false, text);
    assert.ok((await use(box, "Write", { file_path: path.join(box.home, "config.json") })).denied, text);
    fs.writeFileSync(file, "{}");
    assert.equal((await use(box, "Write", { file_path: "a.txt" })).denied, false, text);
  }
});

test("a data folder that cannot be used is named", async (t) => {
  const box = sandbox(t);
  box.home = path.join(box.folder, "file");
  fs.writeFileSync(box.home, "");
  const answer = await use(box, "Write", { file_path: "a.txt" });
  assert.ok(answer.denied);
  assert.ok(answer.reason.includes(box.home), answer.reason);
});

test("old finished sessions are deleted whole; unfinished ones are not", async (t) => {
  const box = sandbox(t);
  const agent = { agent_id: "a", agent_type: "general-purpose" };
  const work = async (session, finish) => {
    const code = codeIn((await hook(box, "SessionStart", { session_id: session })).context);
    await use(box, "Agent", { prompt: order({ "ORDER ID": session, "YOUR TASK": `secret of ${session}` }) }, { session_id: session });
    const soldier = codeIn((await hook(box, "SubagentStart", { ...agent, session_id: session })).context);
    await cli(box, "send", "--me", soldier, "--to", code, "--text", `note of ${session}`);
    if (!finish) return;
    await hook(box, "SubagentStop", { ...agent, session_id: session, last_assistant_message: report() });
    await cli(box, "judge", "--me", code, "--order", session, "--verdict", "accepted", "--evidence", "x");
    await hook(box, "SessionEnd", { session_id: session });
  };
  await work("done-old", true);
  await work("done-new", true);
  await work("open-old", false);
  await work("open-ancient", false);
  await work("open-ancient-alive", false);
  const age = (session, days) => register(box, (db) => {
    for (const name of ["created", "started", "ended"]) db.prepare(`UPDATE agents SET ${name} = ${name} - ? WHERE session = ?`).run(days * DAY, session);
    db.prepare("UPDATE log SET at = at - ? WHERE agent IN (SELECT code FROM agents WHERE session = ?)").run(days * DAY, session);
  });
  age("done-old", 31);
  age("done-new", 29);
  age("open-old", 80);
  age("open-ancient", 91);
  age("open-ancient-alive", 200);
  register(box, (db) => db.prepare("INSERT INTO log (at, event, agent) SELECT ?, 'ticket-taken', code FROM agents WHERE session = 'open-ancient-alive' LIMIT 1").run(Date.now() - 80 * DAY));
  const sessions = () => register(box, (db) => db.prepare("SELECT DISTINCT session FROM agents ORDER BY session").all().map((row) => row.session));
  const forget = () => register(box, (db) => db.exec("DELETE FROM log WHERE event = 'cleanup'"));

  forget();
  fs.writeFileSync(path.join(box.home, "config.json"), '{ "keepDays": 0 }');
  await hook(box, "SessionStart", { session_id: "today" });
  assert.equal(sessions().length, 6, "0 keeps everything");
  fs.rmSync(path.join(box.home, "config.json"));
  await hook(box, "SessionStart", { session_id: "today" });
  assert.deepEqual(sessions(), ["done-new", "open-ancient-alive", "open-old", "today"]);
  const left = register(box, (db) => JSON.stringify([db.prepare("SELECT * FROM messages").all(), db.prepare("SELECT * FROM log").all(), db.prepare("SELECT * FROM tickets").all()]));
  assert.doesNotMatch(left, /(secret|note) of (done-old|open-ancient)"/);
  assert.match(left, /note of open-old/);
  // The soldier of an old open session still has its order.
  const soldier = register(box, (db) => db.prepare("SELECT code FROM agents WHERE session = 'open-old' AND kind = 'work'").get().code);
  assert.match((await cli(box, "order", "--me", soldier)).stdout, /secret of open-old/);

  age("done-new", 5);
  await hook(box, "SessionStart", { session_id: "today" });
  assert.ok(sessions().includes("done-new"), "once a day is enough");
});

test("with both versions installed the work goes on, and the user is told", async (t) => {
  const box = sandbox(t);
  await hook(box, "SessionStart");
  const call = { tool_name: "Agent", tool_input: { prompt: order() }, tool_use_id: "same" };
  const both = await Promise.all([hook(box, "PreToolUse", call), hook(box, "PreToolUse", call)]);
  both.forEach((answer) => assert.equal(answer.denied, false, answer.reason));
  assert.equal(both.filter((answer) => /both installed/.test(answer.context)).length, 1);
  assert.equal(register(box, (db) => db.prepare("SELECT COUNT(*) AS n FROM agents WHERE order_id IS NOT NULL").get().n), 1);
  assert.match((await hook(box, "PreToolUse", { ...call, tool_use_id: "other" })).reason, /already used/);
});
});
