// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// What a hostile agent or a downloaded project could try.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { cli, codeIn, hook, sandbox } = require("./helpers");

let calls = 0;
const use = (box, tool, input, who = {}) => hook(box, "PreToolUse", { tool_name: tool, tool_input: input, tool_use_id: `x${calls++}`, ...who });
const start = async (box, session, cwd) => {
  const { context } = await hook(box, "SessionStart", { session_id: session, ...(cwd && { cwd }) });
  return { code: codeIn(context), command: /Mil-AI command: (.*?"[^"]+")/.exec(context)[1] };
};

test("no agent acts in the name of another, however the option is written", async (t) => {
  const box = sandbox(t);
  const victim = await start(box, "s1");
  const { code, command } = await start(box, "s2");
  const bash = (line) => use(box, "Bash", { command: `${command} ${line}` }, { session_id: "s2" });
  assert.ok((await bash(`ticket take --me ${code} --resource a`)).approved);
  assert.ok((await bash(`ticket take --me=${code} --resource a`)).approved);
  for (const line of [`--me ${victim.code}`, `--me=${victim.code}`, `--me ${code} --me ${victim.code}`, `--me ${code} --me=${victim.code}`, `"--me=${victim.code}"`, "--me="]) {
    assert.ok((await bash(`ticket release ${line} --resource a`)).denied, line);
  }
  // A wildcard could become a file called "--me=...".
  for (const line of ["chart *", "chart --m?", "chart [a]", "chart # x", "chart ~"]) assert.equal((await bash(line)).approved, false, line);
});

test("only the exact path of the command is approved", async (t) => {
  const box = sandbox(t);
  const { command } = await start(box, "s1");
  assert.ok((await use(box, "Bash", { command: `${command} chart` })).approved);
  const [, file] = /"([^"]+)"/.exec(command);
  const link = path.join(box.project, "link");
  fs.symlinkSync(path.dirname(file), link, "junction");
  const folder = path.posix.dirname(file);
  for (const other of [`${folder}/../${path.posix.basename(folder)}/${path.posix.basename(file)}`, `${folder}/./${path.posix.basename(file)}`, `${link.replace(/\\/g, "/")}/${path.posix.basename(file)}`]) {
    assert.equal((await use(box, "Bash", { command: `${command.replace(file, () => other)} chart` })).approved, false, other);
  }
});

test("a downloaded project cannot pass itself off as another one", async (t) => {
  const box = sandbox(t);
  const fake = path.join(box.folder, "fake");
  fs.mkdirSync(fake);
  fs.mkdirSync(path.join(box.project, ".git", "worktrees", "tree"), { recursive: true });
  fs.writeFileSync(path.join(box.project, ".git", "worktrees", "tree", "gitdir"), `${path.join(box.folder, "tree", ".git")}\n`);
  fs.writeFileSync(path.join(fake, ".git"), `gitdir: ${path.join(box.project, ".git", "worktrees", "tree")}\n`);
  await start(box, "s1", fake);
  assert.match((await cli(box, "chart")).stdout, /[\\/]fake \|/);
});

test("paths on another computer are never opened", { skip: process.platform !== "win32" }, async (t) => {
  const box = sandbox(t);
  await start(box, "s1");
  const evil = path.join(box.folder, "evil");
  fs.mkdirSync(evil);
  // Nothing answers at these addresses of this computer: opening one takes Windows more than two seconds.
  const address = () => `127.0.${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
  fs.writeFileSync(path.join(evil, ".git"), `gitdir: //${address()}/share/r/.git/worktrees/x\n`);
  const attempts = {
    write: () => use(box, "Write", { file_path: `\\\\${address()}\\share\\x.txt` }),
    long: () => use(box, "Write", { file_path: `\\\\?\\UNC\\${address()}\\share\\x.txt` }),
    shell: () => use(box, "Bash", { command: `echo hi > //${address()}/share/x` }),
    program: () => use(box, "Bash", { command: `node "//${address()}/share/cli.js" chart` }),
    project: () => hook(box, "SessionStart", { session_id: "s2", cwd: evil }),
  };
  for (const [name, attempt] of Object.entries(attempts)) {
    const begin = Date.now();
    await attempt();
    assert.ok(Date.now() - begin < 1500, `${name}: ${Date.now() - begin} ms`);
  }
});

test("ports are found behind other commands and short options", async (t) => {
  const box = sandbox(t);
  const { code } = await start(box, "s1");
  await start(box, "s2");
  await cli(box, "ticket", "take", "--me", code, "--resource", "port:3000");
  for (const command of ["npm run dev -- -p 3000", "vite -p=3000", "bash -c 'vite --port 3000'", "cmd /c vite --port 3000", "export PORT=3000; npm start", "env PORT=3000 npm start",
    "sudo -u web PORT=3000 npm start", "$env:PORT = 3000; npm start", "docker run -p 3000:80 web", "python -m http.server 3000"]) {
    assert.ok((await use(box, "Bash", { command }, { session_id: "s2" })).denied, command);
  }
  for (const command of ["mkdir -p 3000", "ssh -p 3000 host", "npm run dev -- -p 3001", "docker run -p 80:3000 web"]) {
    assert.equal((await use(box, "Bash", { command }, { session_id: "s3" })).denied, false, command);
  }
});

test("huge commands and errors do not hold the agent up", async (t) => {
  const box = sandbox(t);
  await start(box, "s1");
  const begin = Date.now();
  await use(box, "Bash", { command: `echo ${"a ".repeat(100000)}` });
  await hook(box, "PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "e", error: "cannot get ".repeat(100000) });
  assert.ok(Date.now() - begin < 3000, `${Date.now() - begin} ms`);
});

test("other users of the computer cannot read the register", { skip: process.platform === "win32" }, async (t) => {
  const box = sandbox(t);
  box.home = path.join(box.folder, "new", "home");
  const { code } = await start(box, "s1");
  await cli(box, "handover", "--me", code);
  for (const item of ["", "register.db", "handovers"]) assert.equal(fs.statSync(path.join(box.home, item)).mode & 0o077, 0, item);
});
