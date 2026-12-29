// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe, test } = require("node:test");
const { PACKAGE, cli, codeIn, hook, node, sandbox } = require("./helpers");

const TOOL = "mcp__studio__ControlPlayer";
const use = (box, tool, input, call, who = {}) => hook(box, "PreToolUse", { tool_name: tool, tool_input: input, tool_use_id: call, ...who });
const done = (box, tool, input, call, who = {}) => hook(box, "PostToolUse", { tool_name: tool, tool_input: input, tool_use_id: call, tool_response: {}, ...who });
const sessions = async (box) => {
  const codes = [];
  for (const session of ["s1", "s2"]) codes.push(codeIn((await hook(box, "SessionStart", { session_id: session })).context));
  return codes;
};

// Every test has its own register and project, so they can run side by side.
describe("resources", { concurrency: 4 }, () => {
test("a tool never seen is assessed once, then the decision is reused by all", async (t) => {
  const box = sandbox(t);
  const [me] = await sessions(box);
  const first = await use(box, TOOL, { action: "Play" }, "c1");
  assert.match(first.reason, /has never been used in this project/);
  await cli(box, "assess", "--me", me, "--tool", TOOL, "--action", "Play", "--access", "exclusive", "--resource", "studio", "--reason", "one open window");
  assert.equal((await use(box, TOOL, { action: "Play" }, "c2")).denied, false);
  const other = await use(box, TOOL, { action: "Play" }, "c3", { session_id: "s2" });
  assert.match(other.reason, /in use by General .*You are in the queue at position 1/s);
  await done(box, TOOL, { action: "Play" }, "c2");
  assert.equal((await use(box, TOOL, { action: "Play" }, "c4", { session_id: "s2" })).denied, false);
  const saved = JSON.parse(fs.readFileSync(path.join(box.home, "decisions.json"), "utf8"));
  assert.equal(Object.values(saved)[0][`${TOOL}#play`].reason, "one open window");
});

test("different tools on the same thing share a queue; two projects do not", async (t) => {
  const box = sandbox(t);
  const [me] = await sessions(box);
  for (const tool of ["mcp__a__Start", "mcp__b__Launch"]) await cli(box, "assess", "--me", me, "--tool", tool, "--access", "exclusive", "--resource", "studio", "--reason", "same window");
  assert.equal((await use(box, "mcp__a__Start", {}, "c1")).denied, false);
  assert.ok((await use(box, "mcp__b__Launch", {}, "c2", { session_id: "s2" })).denied);
  const second = path.join(box.folder, "second");
  fs.mkdirSync(path.join(second, ".git"), { recursive: true });
  const elsewhere = { ...box, project: second };
  await cli(elsewhere, "assess", "--me", me, "--tool", "mcp__a__Start", "--access", "exclusive", "--resource", "studio", "--reason", "same window");
  assert.equal((await use(elsewhere, "mcp__a__Start", {}, "c3", { session_id: "s3" })).denied, false);
});

test("free actions are never blocked, even while everything is busy", async (t) => {
  const box = sandbox(t);
  const [me] = await sessions(box);
  await cli(box, "ticket", "take", "--me", me, "--resource", "file:a.txt");
  const free = [["Read", { file_path: "a.txt" }], ["Grep", { pattern: "x" }], ["TodoWrite", {}], ["Skill", { skill: "x" }], ["mcp__studio__GetState", {}],
    ["mcp__studio__Control", { action: "GetState" }], ["Bash", { command: "ls -la && cat a.txt" }], ["Bash", { command: "echo \"a > b\" 2>&1" }], ["Write", { file_path: "b.txt", content: "" }]];
  const answers = await Promise.all(free.map(([tool, input], index) => use(box, tool, input, `f${index}`, { session_id: "s2" })));
  answers.forEach((item, index) => assert.equal(item.denied, false, `${free[index][0]}: ${item.reason}`));
});

test("file, port and device: writers of the same thing queue, whatever the tool", async (t) => {
  const box = sandbox(t);
  const [me] = await sessions(box);
  const cases = [["file:a.txt", "Edit", { file_path: path.join(box.project, "a.txt") }], ["file:a.txt", "Bash", { command: "echo hi >> ./a.txt" }],
    ["port:3000", "Bash", { command: "serve --port 3000" }], ["device:com3", "Bash", { command: "flash COM3" }]];
  for (const [index, [resource, tool, input]] of cases.entries()) {
    await cli(box, "ticket", "take", "--me", me, "--resource", resource);
    const answer = await use(box, tool, input, `b${index}`, { session_id: "s2" });
    assert.match(answer.reason, /is in use by/, resource);
    await cli(box, "ticket", "release", "--me", me, "--resource", resource);
    await use(box, tool, input, `d${index}`, { session_id: "s2" });
    await done(box, tool, input, `d${index}`, { session_id: "s2" });
  }
});

test("worktrees of one repository share queues", async (t) => {
  const { projectRoot } = require("../core/detect");
  const box = sandbox(t);
  const tree = path.join(box.folder, "tree");
  fs.mkdirSync(path.join(box.project, ".git", "worktrees", "tree"), { recursive: true });
  fs.mkdirSync(path.join(tree, "sub"), { recursive: true });
  fs.writeFileSync(path.join(tree, ".git"), `gitdir: ${path.join(box.project, ".git", "worktrees", "tree")}\n`);
  fs.writeFileSync(path.join(box.project, ".git", "worktrees", "tree", "gitdir"), `${path.join(tree, ".git")}\n`);
  assert.equal(projectRoot(path.join(tree, "sub")), projectRoot(box.project));
});

test("an unforeseen collision makes the resource exclusive", async (t) => {
  const box = sandbox(t);
  await sessions(box);
  const command = { command: "studio-cli build" };
  assert.equal((await use(box, "Bash", command, "c1")).denied, false);
  const failed = await hook(box, "PostToolUseFailure", { tool_name: "Bash", tool_input: command, tool_use_id: "c1", error: "Error: another instance is already running" });
  assert.match(failed.context, /looks like a collision/);
  assert.equal((await use(box, "Bash", command, "c2")).denied, false);
  assert.ok((await use(box, "Bash", command, "c3", { session_id: "s2" })).denied);
});

test("an action refused after our check frees its ticket when the group ends", async (t) => {
  const box = sandbox(t);
  await sessions(box);
  const command = { command: "serve --port 3000" };
  await use(box, "Bash", command, "c1");
  assert.ok((await use(box, "Bash", command, "c2", { session_id: "s2" })).denied);
  await hook(box, "PostToolBatch", { tool_calls: [{ tool_name: "Bash", tool_use_id: "c1" }] });
  assert.equal((await use(box, "Bash", command, "c3", { session_id: "s2" })).denied, false);
});

test("two agents assessing the same tool at once cannot split the queue", async (t) => {
  const box = sandbox(t);
  const [me, other] = await sessions(box);
  const assess = (who, name, ...rest) => cli(box, "assess", "--me", who, "--tool", TOOL, "--access", "exclusive", "--resource", name, "--reason", "x", ...rest);
  const answers = await Promise.all([assess(me, "studio"), assess(other, "the studio app")]);
  assert.deepEqual(answers.map((item) => item.code).sort(), [0, 1]);
  assert.match(answers.find((item) => item.code === 1).stderr, /Already decided/);
  assert.equal((await assess(other, "player", "--change")).code, 0);
});

test("user rules win over everything", async (t) => {
  const box = sandbox(t);
  const [me] = await sessions(box);
  await cli(box, "assess", "--me", me, "--tool", TOOL, "--access", "exclusive", "--resource", "studio", "--reason", "x");
  fs.writeFileSync(path.join(box.home, "rules.json"), JSON.stringify({ rules: [{ tool: "ControlPlayer$", access: "free" }, { command: "^make deploy", access: "exclusive", resource: "staging", scope: "machine" }] }));
  await use(box, TOOL, {}, "c1");
  assert.equal((await use(box, TOOL, {}, "c2", { session_id: "s2" })).denied, false);
  await use(box, "Bash", { command: "make deploy" }, "c3");
  assert.match((await use(box, "Bash", { command: "make deploy" }, "c4", { session_id: "s2" })).reason, /"app:staging"/);
});

test("nobody acts in another's name, and our command cannot hide other commands", async (t) => {
  const box = sandbox(t);
  const [, other] = await sessions(box);
  const command = `node "${path.join(PACKAGE, "core", "cli.js").replace(/\\/g, "/")}" ticket status`;
  assert.ok((await use(box, "Bash", { command }, "c1")).approved);
  assert.match((await use(box, "Bash", { command: `${command} --me ${other}` }, "c2")).reason, /Your code is/);
  for (const tail of ["; rm -rf x", " && ls", " $(ls)", " | cat", "\nls", " > x", " \"a\\\" \"; ls; \"b\"", " \"a\u201D; ls; \u201Cb\""]) {
    const answer = await use(box, "Bash", { command: command + tail }, "c3");
    assert.equal(answer.approved, false, tail);
    assert.ok(answer.denied, tail);
  }
});

test("a failing check stops exclusive actions with a clear message, and only those", async (t) => {
  const box = sandbox(t);
  box.home = path.join(box.folder, "not-a-folder");
  fs.writeFileSync(box.home, "");
  for (const [tool, input] of [["Bash", { command: "ls" }], ["Write", { file_path: "a" }], [TOOL, {}]]) {
    const answer = await use(box, tool, input, "c1");
    assert.ok(answer.denied, tool);
    assert.match(answer.reason, /The check failed: The data folder .*not-a-folder cannot be used/);
  }
  const read = await use(box, "Read", { file_path: "a" }, "c2");
  assert.equal(read.denied, false);
  assert.match(read.output.systemMessage, /The check failed/);
});

test("the license question: once, only to the General, only in interactive sessions", async (t) => {
  const box = sandbox(t);
  const question = /noncommercial or commercial use\?/;
  assert.doesNotMatch((await hook(box, "SessionStart", { session_id: "p" }, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" })).context, question);
  const all = await Promise.all(["a", "b", "c", "d"].map((session) => hook(box, "SessionStart", { session_id: session })));
  assert.equal(all.filter((item) => question.test(item.context)).length, 1);
  assert.doesNotMatch((await hook(box, "SubagentStart", { session_id: "a", agent_id: "x", agent_type: "Explore" })).context, question);
  const command = `node "${path.join(PACKAGE, "core", "cli.js").replace(/\\/g, "/")}" license --use commercial`;
  assert.ok((await use(box, "Bash", { command }, "c1", { session_id: "a", agent_id: "x" })).denied);
  const file = path.join(box.home, "user.json");
  const age = () => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), askedAt: 1 }));
  age();
  assert.match((await hook(box, "SessionStart", { session_id: "e" })).context, question, "unanswered: asked again later");
  assert.match((await cli(box, "license", "--use", "commercial")).stdout, /COMMERCIAL\.md/);
  age();
  assert.doesNotMatch((await hook(box, "SessionStart", { session_id: "f" })).context, question);
  await cli(box, "license", "--use", "noncommercial");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).use, "noncommercial");
});

test("the package makes no network calls and has no dependencies", async () => {
  const files = fs.readdirSync(PACKAGE, { recursive: true }).filter((name) => name.endsWith(".js"));
  for (const name of files) {
    const source = fs.readFileSync(path.join(PACKAGE, name), "utf8");
    assert.match(source, /^\/\/ Mil-AI\. Copyright Lorenzo Massaia\..*PolyForm Noncommercial/, name);
    assert.doesNotMatch(source, /\bfetch\(|node:(https?|net|tls|dgram|http2|dns)\b|WebSocket/, name);
    for (const [, target] of source.matchAll(/require\("([^"]+)"\)/g)) assert.match(target, /^(node:|\.)/, name);
  }
  assert.equal(require("../package.json").dependencies, undefined);
  assert.ok(node);
});
});
