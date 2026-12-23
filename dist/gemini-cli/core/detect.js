// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { clock, readJson, writeJson } = require("./store");

const READ_WORDS = new Set(["get", "list", "read", "find", "search", "query", "status", "describe", "show", "view", "fetch",
  "count", "check", "inspect", "info", "lookup", "help", "grep", "glob", "diff", "explain", "summary", "preview", "ping", "version", "wait"]);
const WRITE_WORDS = new Set(["set", "create", "add", "update", "delete", "remove", "write", "edit", "run", "execute", "exec",
  "start", "stop", "play", "pause", "open", "close", "apply", "install", "uninstall", "build", "deploy", "send", "click", "type",
  "press", "move", "rename", "import", "export", "save", "load", "reload", "refresh", "clear", "reset", "restart", "launch",
  "kill", "manage", "modify", "insert", "drop", "upload", "publish", "navigate", "record", "capture", "commit", "push", "merge"]);
const COLLISION = /address already in use|EADDRINUSE|port \d+ (is )?(already )?(in use|occupied|allocated)|port is already allocated|(is|are) already in use|being used by another process|file is locked|resource (is )?busy|resource temporarily unavailable|\bEBUSY\b|database is locked|(could not|cannot|unable to|failed to) (acquire|obtain|get|create) (the |a )?[\w .'"/\\-]*lock|another (instance|process)[\w ]* (is )?(already )?running|already (being )?(open|running)/i;
const ACTION_KEYS = ["action", "operation", "op", "method", "mode", "command"];

const words = (name) => String(name).replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z\d]+/).filter(Boolean);

/** Same folder for every worktree of a repository, so that they share queues and learned decisions. */
function projectRoot(start) {
  let folder = path.resolve(start || ".");
  try { folder = fs.realpathSync.native(folder); } catch { /* a deleted folder keeps its written path */ }
  for (let current = folder; ; current = path.dirname(current)) {
    const marker = path.join(current, ".git");
    const stat = fs.statSync(marker, { throwIfNoEntry: false });
    if (stat && stat.isDirectory()) return canonical(current);
    if (stat && stat.isFile()) {
      const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(marker, "utf8"));
      const worktree = match && /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(path.resolve(current, match[1].trim()));
      return canonical(worktree ? worktree[1] : current);
    }
    if (path.dirname(current) === current) return canonical(folder);
  }
}

/** One spelling per file, whatever the link, letter case or relative path used to reach it. */
function canonical(file) {
  let existing = path.resolve(file);
  const rest = [];
  for (;;) {
    try {
      existing = fs.realpathSync.native(existing);
      break;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const full = path.join(existing, ...rest).replace(/\\/g, "/");
  return process.platform === "win32" || process.platform === "darwin" ? full.toLowerCase() : full;
}

function shellPath(text) {
  const drive = process.platform === "win32" && /^\/([a-zA-Z])\/(.*)$/.exec(text);
  return drive ? `${drive[1]}:/${drive[2]}` : text;
}

/** Splits a command line into simple commands made of words, respecting quotes. */
function splitShell(command) {
  const commands = [[]];
  let word = null;
  let quote = null;
  const push = () => { if (word !== null) commands[commands.length - 1].push(word); word = null; };
  const text = String(command);
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === quote) quote = null; else word += char;
    } else if (char === "'" || char === '"') {
      quote = char; word = word ?? "";
    } else if (/[;\n|&]/.test(char)) {
      if (char === "&" && (text[i - 1] === ">" || text[i + 1] === ">")) { word = (word ?? "") + char; continue; }
      push(); commands.push([]);
    } else if (/\s/.test(char)) {
      push();
    } else if (char === ">") {
      const descriptor = word !== null && /^[\d&*]$/.test(word) ? word : null;
      if (descriptor === null) push(); else word = null;
      if (text[i + 1] === ">") i++;
      if (text[i + 1] === "&") { word = ">&"; i++; } else commands[commands.length - 1].push(">");
    } else word = (word ?? "") + char;
  }
  push();
  return commands.filter((item) => item.length);
}

const WRITERS = { tee: "all", touch: "all", rm: "all", truncate: "all", cp: "last", mv: "all", "out-file": "first", "set-content": "first",
  "add-content": "first", "clear-content": "first", "remove-item": "all", "move-item": "all", "copy-item": "last", "new-item": "first" };

/** What a shell command visibly occupies: files it writes, ports, devices, lock files. */
function shellResources(command, cwd) {
  const found = new Set();
  const file = (name) => {
    if (!name || /[$`*?{}()]|^(-|\/dev\/(null|stdout|stderr|tty)$|nul$|&)/i.test(name)) return;
    found.add(`file:${canonical(path.resolve(cwd, shellPath(name)))}`);
  };
  const programs = [];
  for (const parts of splitShell(command)) {
    while (parts.length && /^[A-Za-z_]\w*=/.test(parts[0])) {
      const port = /^PORT=(\d{2,5})$/.exec(parts.shift());
      if (port) found.add(`port:${port[1]}`);
    }
    if (!parts.length) continue;
    const program = path.basename(parts[0].replace(/\\/g, "/")).replace(/\.(exe|cmd|bat|ps1|sh)$/i, "").toLowerCase();
    const args = [];
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      if (part === ">") { file(parts[++i]); continue; }
      args.push(part);
      const port = /^--?port(?:[=:](\d{2,5}))?$/i.exec(part);
      if (port && (port[1] || /^\d{2,5}$/.test(parts[i + 1] || ""))) found.add(`port:${port[1] || parts[i + 1]}`);
      const device = /^(?:\\\\\.\\)?(COM\d+)$|^(\/dev\/(?!null|std|tty$|zero|u?random|fd)[\w./-]+)$/i.exec(part);
      if (device) found.add(`device:${(device[1] || device[2]).toLowerCase()}`);
      if (/\.(lock|pid)$/i.test(part) && !READ_WORDS.has(program) && !/^(cat|ls|head|tail|less|stat|test)$/.test(program)) file(part);
    }
    if (parts[0] === ">") file(parts[1]);
    const names = args.filter((arg) => !arg.startsWith("-"));
    if (WRITERS[program] === "all") names.forEach(file);
    if (WRITERS[program] === "last") file(names[names.length - 1]);
    if (WRITERS[program] === "first") file(names[0]);
    if (program === "sed" && args.some((arg) => /^(-[a-z]*i|--in-place)/.test(arg))) file(names[names.length - 1]);
    const sub = names[0] && /^[\w.@:/\\-]{1,80}$/.test(names[0]) ? ` ${names[0]}` : "";
    if (!["cd", "echo", "export", "set", "true", "false", "exit"].includes(program)) programs.push(`shell:${program}${sub}`);
  }
  return { resources: [...found], programs };
}

function actionOf(input) {
  if (!input || typeof input !== "object") return null;
  for (const [name, value] of Object.entries(input)) {
    if (ACTION_KEYS.includes(name.toLowerCase()) && typeof value === "string" && /^[\w. -]{1,40}$/.test(value)) return value;
  }
  return null;
}

const toolKey = (tool, action) => (action ? `${tool}#${action.toLowerCase()}` : tool);

function matchesRule(rule, event, facts) {
  const test = (pattern, value) => typeof pattern !== "string" || (value != null && new RegExp(pattern, "i").test(value));
  return test(rule.tool, event.tool) && test(rule.action, facts.action) && test(rule.command, event.command)
    && test(rule.project, facts.project) && (typeof rule.path !== "string" || (event.paths || []).some((item) => test(rule.path, item.replace(/\\/g, "/"))))
    && ["tool", "action", "command", "path"].some((name) => typeof rule[name] === "string");
}

function resourceId(name, project, scope) {
  if (/^(port|device|file):/.test(name)) return name.startsWith("file:") ? `file:${canonical(name.slice(5))}` : name.toLowerCase();
  const plain = name.replace(/^app:/, "").toLowerCase();
  return scope === "machine" || plain.includes("@") ? `app:${plain}` : `app:${plain}@${project}`;
}

/**
 * Decides whether an action is free or exclusive, without calling a model.
 * Order: user rules, learned decisions, general rules on the type of action.
 */
function classify(event) {
  const project = projectRoot(event.project || event.cwd);
  const action = event.type === "external" ? actionOf(event.input) : null;
  const facts = { project, action };
  const result = (access, resources, source, reason) => ({ access, resources, source, reason, project, action });

  const rules = readJson("rules.json", { rules: [] });
  for (const rule of rules.rules || []) {
    if (!matchesRule(rule, event, facts)) continue;
    if (rule.access === "free") return result("free", [], "user rule", rule.reason);
    if (rule.access === "exclusive" && rule.resource) return result("exclusive", [resourceId(rule.resource, project, rule.scope)], "user rule", rule.reason);
    throw new Error(`A rule in rules.json needs "access": "free", or "access": "exclusive" with a "resource": ${JSON.stringify(rule)}`);
  }
  if (event.type === "read" || event.type === "internal") return result("free", [], "general rule", "read-only or private to the agent");
  if (event.type === "write") {
    return result("exclusive", event.paths.filter(Boolean).map((item) => `file:${canonical(path.resolve(event.cwd || ".", item))}`), "general rule", "writes a file");
  }
  const learned = (readJson("decisions.json", {})[project]) || {};
  if (event.type === "shell") {
    const { resources, programs } = shellResources(event.command, event.cwd || ".");
    const known = programs.map((name) => learned[name]).filter((item) => item && item.access === "exclusive");
    const all = [...new Set([...resources, ...known.map((item) => item.resource)])];
    return { ...result(all.length ? "exclusive" : "free", all, known.length ? "learned" : "general rule", known.length ? known[0].reason : "visible effects of the command"), programs };
  }
  const decision = learned[toolKey(event.tool, action)] || learned[event.tool];
  if (decision) return result(decision.access, decision.access === "exclusive" ? [decision.resource] : [], "learned", decision.reason);
  const spoken = words(action || String(event.tool).split("__").pop());
  if (spoken.some((word) => READ_WORDS.has(word)) && !spoken.some((word) => WRITE_WORDS.has(word))) {
    return result("free", [], "general rule", "the name says it only reads");
  }
  return result("unknown", [], "none", "never seen before and it does not look read-only");
}

/** Decisions live in a readable file. The caller must hold the register's write lock. */
function decide(project, key, decision) {
  const all = readJson("decisions.json", {});
  all[project] = all[project] || {};
  all[project][key] = { ...decision, at: new Date(clock.now()).toISOString() };
  writeJson("decisions.json", all);
}

/** Turns a collision error into a proposal, applied until somebody corrects it. */
function learnCollision(event, facts, by) {
  const match = COLLISION.exec(event.error || "");
  if (!match) return [];
  const reason = `collision: ${match[0].trim().slice(0, 120)}`;
  const proposals = [];
  const known = readJson("decisions.json", {})[facts.project] || {};
  const keys = event.type === "shell" ? (facts.programs || []).slice(-1) : event.type === "external" ? [toolKey(event.tool, facts.action)] : [];
  for (const key of keys) {
    if (known[key] && known[key].access === "exclusive") continue;
    const port = /port (\d{2,5})|:(\d{2,5})\b/i.exec(event.error);
    const name = event.type === "shell" ? key.slice(6).split(" ")[0] : String(event.tool).split("__")[1] || event.tool;
    const resource = port ? `port:${port[1] || port[2]}` : resourceId(name, facts.project);
    decide(facts.project, key, { access: "exclusive", resource, reason, source: "proposed after a collision", by });
    proposals.push({ key, resource });
  }
  return proposals;
}

module.exports = { canonical, classify, decide, learnCollision, projectRoot, resourceId, shellResources, splitShell, toolKey };
