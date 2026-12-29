// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe, test } = require("node:test");
const { cli, codeIn, hook, order, programOf, report, run, sandbox } = require("./helpers");
const { platforms, root } = require("./platforms");

const packageOf = (platform) => (platform.name === "grok-build" ? "claude-code" : platform.name);

/** Runs a Mil-AI command the way an agent would: through the hook, then in a shell. */
async function command(box, platform, who, text) {
  // Codex and Gemini CLI open PowerShell on Windows.
  const ampersand = process.platform === "win32" && ["codex", "gemini-cli"].includes(platform.name) ? "& " : "";
  const line = `${ampersand}"${programOf(packageOf(platform))}" ${text}`;
  const answer = await platform.event(box, "before", who, { tool: platform.tools.shell(line), call: `cmd-${Math.random()}` });
  if (answer.denied) return { ...answer, stdout: "" };
  if (answer.command) assert.ok(answer.command.startsWith(`${ampersand}"`), answer.command);
  const words = [...(answer.command || line).slice(ampersand.length).matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
  return { ...answer, ...(await run(words[0], words.slice(1), box)) };
}

describe("every platform", { concurrency: 4 }, () => {
  for (const platform of platforms) {
    const { tools } = platform;
    const before = (box, who, tool, call) => platform.event(box, "before", who, { tool, call });
    const after = (box, who, tool, call, response) => platform.event(box, "after", who, { tool, call, response });
    const begin = async (box, session = "s1") => codeIn((await platform.event(box, "session", { session }, {})).context);

    test(`${platform.name}: ranks adapt to its levels`, async (t) => {
      const box = sandbox(t);
      const { context } = await platform.event(box, "session", {}, {});
      const expected = { 1: "General, Soldier", 2: "General, Captain, Soldier" }[platform.levels] || "General, Colonel, Captain, Soldier";
      assert.ok(context.includes(`Ranks usable here: ${expected} (`), context);
      const captain = await before(box, {}, tools.spawn(order({ RANK: "Captain", SUBORDINATES: "2, Soldier" })), "c1");
      assert.equal(captain.denied, platform.levels < 2, captain.reason);
      fs.writeFileSync(path.join(box.home, "config.json"), JSON.stringify({ platforms: { [platform.name]: { levels: 2 } } }));
      assert.match((await platform.event(box, "session", { session: "s9" }, {})).context, /General, Captain, Soldier \(/);
    });

    test(`${platform.name}: orders are checked and the reason reaches the agent`, async (t) => {
      const box = sandbox(t);
      await begin(box);
      const answer = await before(box, {}, tools.spawn(order({ BOUNDARIES: null })), "c1");
      assert.ok(answer.denied);
      assert.match(answer.reason, /Missing: BOUNDARIES\./);
      assert.equal((await before(box, {}, tools.spawn(order()), "c2")).denied, false);
    });

    test(`${platform.name}: busy resource blocked with the reason, then free again; free actions untouched`, async (t) => {
      const box = sandbox(t);
      await begin(box);
      await begin(box, "s2");
      const mine = { session: "s1" };
      const other = { session: "s2" };
      const file = path.join(box.project, "a.txt");
      for (const [index, tool] of [tools.shell("serve --port 3000"), tools.write(file)].entries()) {
        assert.equal((await before(box, mine, tool, `a${index}`)).denied, false);
        const blocked = await before(box, other, tool, `b${index}`);
        assert.ok(blocked.denied);
        assert.match(blocked.reason, /is in use by General .*You are in the queue at position 1/s);
        assert.equal((await before(box, other, tools.free, `f${index}`)).denied, false);
        assert.equal((await before(box, other, tools.shell("ls"), `l${index}`)).denied, false);
        await after(box, mine, tool, `a${index}`);
        assert.equal((await before(box, other, tool, `c${index}`)).denied, false);
        await after(box, other, tool, `c${index}`);
      }
    });

    test(`${platform.name}: an unseen tool is assessed by command, then shared`, async (t) => {
      const box = sandbox(t);
      const me = await begin(box);
      const tool = tools.external("studio", "Launch", {});
      const first = await before(box, {}, tool, "c1");
      assert.match(first.reason, /has never been used in this project/);
      const name = /--tool "([^"]+)"/.exec(first.reason)[1];
      const done = await command(box, platform, {}, `assess --me ${me} --tool "${name}" --access exclusive --resource "studio" --reason "one window"`);
      assert.match(done.stdout, /Recorded for every agent/, done.reason || done.stderr);
      assert.equal((await before(box, {}, tool, "c2")).denied, false);
      assert.ok((await before(box, { session: "s2" }, tool, "c3")).denied);
    });

    test(`${platform.name}: a failing check blocks exclusive actions only`, async (t) => {
      const box = sandbox(t);
      box.home = path.join(box.folder, "not-a-folder");
      fs.writeFileSync(box.home, "");
      for (const tool of [tools.shell("ls"), tools.write("a"), tools.external("studio", "Launch", {}), tools.spawn(order())]) {
        const answer = await before(box, {}, tool, "c1");
        assert.ok(answer.denied, tool[0]);
        assert.match(answer.reason, /The check failed/);
      }
      assert.equal((await before(box, {}, tools.free, "c2")).denied, false);
    });

    test(`${platform.name}: shares one queue with Claude Code`, async (t) => {
      const box = sandbox(t);
      await begin(box);
      await hook(box, "SessionStart", { session_id: "claude" });
      const input = { tool_name: "Bash", tool_input: { command: "serve --port 3000" } };
      const [here, there] = await Promise.all([before(box, {}, tools.shell("serve --port 3000"), "c1"), hook(box, "PreToolUse", { ...input, session_id: "claude", tool_use_id: "c2" })]);
      assert.equal([here, there].filter((item) => item.denied).length, 1);
      const rows = (await cli(box, "chart")).stdout;
      assert.match(rows, new RegExp(`session on ${platform.name}`));
      assert.match(rows, /session on claude-code/);
    });

    if (platform.identifiesAgents !== false) {
      test(`${platform.name}: a Soldier works, creates nobody and must report in full`, async (t) => {
        const box = sandbox(t);
        const me = await begin(box);
        const soldier = { agent: "sol" };
        await before(box, {}, tools.spawn(order()), "c1");
        if (platform.start !== false) assert.match((await platform.event(box, "start", soldier, {})).context, /You are a Soldier/);
        assert.equal((await before(box, soldier, tools.shell("ls"), "s1")).denied, false);
        assert.match((await before(box, soldier, tools.spawn(order({ "ORDER ID": "x" })), "s2")).reason, /creates no agents|cannot create/);
        const finish = (message) => (platform.finish ? platform.finish(box, soldier, message) : platform.event(box, "stop", soldier, { message }));
        assert.match((await finish("Done!")).reason, /Missing: OUTCOME/);
        assert.equal((await finish(report())).denied, false);
        const judged = await command(box, platform, {}, `judge --me ${me} --order task-1 --verdict accepted --evidence "ran the test"`);
        assert.match(judged.stdout, /is accepted/, judged.reason || judged.stderr);
      });
    }
  }
});

describe("codex specifics", () => {
  const codex = platforms.find((item) => item.name === "codex");
  test("encrypted orders are filed first and matched by task name", async (t) => {
    const box = sandbox(t);
    const me = codeIn((await codex.event(box, "session", {}, {})).context);
    const spawn = ["collaborationspawn_agent", { message: "gAAAAencrypted", task_name: "task_1" }];
    assert.match((await codex.event(box, "before", {}, { tool: spawn, call: "c1" })).reason, /order give --me/);
    const incomplete = await command(box, codex, {}, `order give --me ${me} --text "RANK: Soldier"`);
    assert.match(incomplete.stderr, /Missing: ORDER ID/);
    const filed = await command(box, codex, {}, `order give --me ${me} --text "${order({ SUBORDINATES: "none" })}"`);
    assert.match(filed.stdout, /task name "task_1"/, filed.reason || filed.stderr);
    assert.equal((await codex.event(box, "before", {}, { tool: spawn, call: "c2" })).denied, false);
    assert.match((await codex.event(box, "start", { agent: "a" }, {})).context, /order "task-1"/);
  });
  test("max_depth is read from config.toml", async (t) => {
    const box = sandbox(t);
    fs.writeFileSync(path.join(box.folder, "config.toml"), 'model = "x"\n[agents]\nmax_threads = 4\nmax_depth = 3\n[other]\n');
    const result = await run(programOf("codex"), ["hook", "codex"], { ...box, env: { CODEX_HOME: box.folder }, input: JSON.stringify({ ...codex.base(box, {}), hook_event_name: "SessionStart", source: "startup" }) });
    assert.match(result.stdout, /Colonel, Captain, Soldier \(this platform allows 3/);
  });
});

describe("antigravity specifics", () => {
  const agy = platforms.find((item) => item.name === "antigravity");
  test("several agents in one call: all orders accepted, or none", async (t) => {
    const box = sandbox(t);
    await agy.event(box, "session", {}, {});
    const [good, bad] = [order({ "ORDER ID": "a" }), order({ "ORDER ID": "b", CONTEXT: null })];
    assert.match((await agy.event(box, "before", {}, { tool: agy.tools.spawn(good, bad), call: "c1" })).reason, /Agent 2: .*Missing: CONTEXT/);
    assert.equal((await agy.event(box, "before", {}, { tool: agy.tools.spawn(good, order({ "ORDER ID": "b" })), call: "c2" })).denied, false);
    assert.match((await agy.event(box, "start", { agent: "x" }, {})).context, /Identify yourself first.*Orders waiting: a, b/s);
  });
  test("introduced once; warnings wait for the next model call; reports are found in the transcript", async (t) => {
    const box = sandbox(t);
    assert.match((await agy.event(box, "session", {}, {})).context, /You are the General/);
    assert.equal((await agy.event(box, "session", {}, {})).context, "");
    const tool = agy.tools.shell("studio-cli build");
    await agy.event(box, "before", {}, { tool, call: "c1" });
    const input = { hookEventName: "PostToolUse", cwd: box.project, conversationId: "s1", rootConversationId: "s1", toolCall: { id: "c1", name: tool[0], args: tool[1] }, result: "Command exited with code 1.\nanother instance is already running", error: "" };
    await run(programOf("antigravity"), ["hook", "antigravity"], { ...box, input: JSON.stringify(input) });
    assert.match((await agy.event(box, "session", {}, {})).context, /looks like a collision/);
    await agy.event(box, "before", {}, { tool: agy.tools.spawn(order()), call: "c2" });
    await agy.event(box, "start", { agent: "x" }, {});
    const transcript = path.join(box.folder, "transcript.jsonl");
    fs.writeFileSync(transcript, JSON.stringify({ content: "hi" }) + "\n" + JSON.stringify({ step: { text: report() } }) + "\n");
    assert.equal((await agy.event(box, "stop", { agent: "x" }, { transcript })).denied, false);
    assert.match((await agy.event(box, "session", {}, {})).context, /reported on "task-1": completed/);
  });
  test("a version that does not identify agents is refused clearly", async (t) => {
    const box = sandbox(t);
    const result = await run(programOf("antigravity"), ["hook", "antigravity"], { ...box, input: JSON.stringify({ hookEventName: "PreToolUse", conversationId: "a", toolCall: { id: "1", name: "run_command", args: { CommandLine: "ls" } } }) });
    assert.match(result.stdout, /"decision":"deny".*needs Antigravity CLI 1\.5\.22/);
  });
});

describe("grok-build specifics", () => {
  const grok = platforms.find((item) => item.name === "grok-build");
  test("cut arguments: the file is still found, a cut order is refused", async (t) => {
    const box = sandbox(t);
    await grok.event(box, "session", {}, {});
    const cut = (tool, value) => grok.event(box, "before", {}, { tool: [tool, value], call: tool });
    assert.equal((await cut("write", '{"file_path":"a.txt","content":"xxx [truncated]')).denied, false);
    assert.ok((await grok.event(box, "before", { session: "s2" }, { tool: grok.tools.write("a.txt"), call: "z" })).denied);
    assert.match((await cut("spawn_subagent", '{"prompt":"xx [truncated]')).reason, /order is too long/);
  });
});

test("hook filters use only what every platform's expressions support", () => {
  // Codex and Grok Build use Rust expressions, which reject look-around and would silently drop the hook.
  for (const name of ["claude-code", "codex", "antigravity"]) {
    const folder = root(name);
    const file = [path.join(folder, "hooks", "hooks.json"), path.join(folder, "hooks.json")].find((item) => fs.existsSync(item));
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /\(\?/, name);
  }
});

describe("mistral-vibe specifics", () => {
  const vibe = platforms.find((item) => item.name === "mistral-vibe");
  test("a copied session is a General of its own, not a subagent", async (t) => {
    const box = sandbox(t);
    await vibe.event(box, "session", {}, {});
    assert.match((await vibe.event(box, "session", { session: "copy" }, { parent: "s1" })).context, /You are the General/);
    assert.equal((await vibe.event(box, "before", { session: "copy" }, { parent: "s1", tool: vibe.tools.spawn(order()), call: "c1" })).denied, false);
  });
});

describe("gemini-cli specifics", () => {
  const gemini = platforms.find((item) => item.name === "gemini-cli");
  test("one Soldier at a time; its report is the result of the call", async (t) => {
    const box = sandbox(t);
    const me = codeIn((await gemini.event(box, "session", {}, {})).context);
    const [first, second] = [gemini.tools.spawn(order()), gemini.tools.spawn(order({ "ORDER ID": "task-2" }))];
    assert.equal((await gemini.event(box, "before", {}, { tool: first })).denied, false);
    assert.match((await gemini.event(box, "before", {}, { tool: second })).reason, /only one works at a time. Wait for "task-1"/);
    assert.match((await gemini.event(box, "after", {}, { tool: first, response: report() })).context, /reported on "task-1": completed/);
    assert.equal((await gemini.event(box, "before", {}, { tool: second })).denied, false);
    assert.match((await command(box, gemini, {}, `judge --me ${me} --order task-1 --verdict accepted --evidence "ran it"`)).stdout, /is accepted/);
  });
});
