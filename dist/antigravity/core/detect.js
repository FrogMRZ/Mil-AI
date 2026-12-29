// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { FileError, clock, home, readJson, writeJson } = require("./store");
const { clean } = require("./text");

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
    if (fs.lstatSync(marker, { throwIfNoEntry: false })?.isSymbolicLink() && followLinks(marker).remote) continue;
    const stat = fs.statSync(marker, { throwIfNoEntry: false });
    if (stat && stat.isDirectory()) return canonical(current);
    if (stat && stat.isFile()) {
      return canonical(mainFolder(marker) || current);
    }
    if (path.dirname(current) === current) return canonical(folder);
  }
}

/**
 * The main folder of the worktree this .git file belongs to, or null. A downloaded project could name any other
 * project here, so the main folder must name this worktree too, as Git itself records.
 */
function mainFolder(marker) {
  try {
    const link = /^gitdir:\s*(.+)$/m.exec(onePath(marker));
    const target = link && path.resolve(path.dirname(marker), link[1].trim());
    const main = target && /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(target);
    if (!main || followLinks(path.join(target, "gitdir")).remote) return null;
    const back = onePath(path.join(target, "gitdir")).trim();
    return canonical(path.resolve(target, back)) === canonical(marker) ? main[1] : null;
  } catch {
    return null;
  }
}

/**
 * On Windows, only opening a path on another computer (\\server\share) sends it the user's credentials. This follows
 * the links of a path one by one and stops as soon as one leads there, without opening it. Windows has many spellings
 * for such a path, so only a drive letter counts as this computer. A path too long to be real is not opened either.
 */
const LONGEST_PATH = 4096;

/** The text of a file in which Git keeps one path. A huge one, or one that is not a real file, would hold the agent up. */
function onePath(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > LONGEST_PATH) throw new Error(`${file} does not hold a path.`);
  return fs.readFileSync(file, "utf8");
}

function followLinks(file) {
  let current = path.resolve(file);
  if (current.length > LONGEST_PATH) return { file: current, remote: true };
  if (process.platform !== "win32") return { file: current, remote: false };
  for (let links = 0; links < 40; links++) {
    current = current.replace(/^\\\\\?\\(?:UNC\\)?/i, (prefix) => (prefix.length > 4 ? "\\\\" : ""));
    if (!/^[a-z]:\\/i.test(current) || current.length > LONGEST_PATH) return { file: current, remote: true };
    const { root } = path.parse(current);
    const parts = current.slice(root.length).split("\\").filter(Boolean);
    let folder = root;
    let next = null;
    for (let i = 0; i < parts.length && !next; i++) {
      const item = path.join(folder, parts[i]);
      try {
        next = path.resolve(folder, fs.readlinkSync(item), ...parts.slice(i + 1));
      } catch (error) {
        if (error.code === "ENOENT") break;
        folder = item;
      }
    }
    if (!next) return { file: current, remote: false };
    current = next;
  }
  return { file: current, remote: true };
}

/** One spelling per file, whatever the link, letter case or relative path used to reach it. */
function canonical(file) {
  const { file: followed, remote } = followLinks(file);
  let existing = followed;
  const rest = [];
  while (!remote) {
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
  // On macOS and Linux a file's name may contain line breaks, and other agents will read it.
  const full = clean(path.join(existing, ...rest).replace(/\\/g, "/")).replace(/\n/g, "?");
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

/** Commands that only start the one written after them, with their options that take a value. */
const WRAPPERS = { env: ["-u", "-C"], sudo: ["-u", "-g"], nohup: [], exec: [], command: [], time: [], "cross-env": [] };
const SHELLS = /^(bash|sh|zsh|dash|cmd|powershell|pwsh)$/;
/** Programs for which "-p" means a port. For others it may be a folder, a process or anything else. */
const SERVERS = /^(npm|npx|pnpm|yarn|bun|bunx|node|deno|python\d*|py|vite|next|nuxt|astro|serve|http-server|live-server|webpack|flask|uvicorn|gunicorn|php|rails|ng)$/;

/** What a shell command visibly occupies: files it writes, ports, devices, lock files. */
function shellResources(command, cwd, depth = 0) {
  const found = new Set();
  const file = (name) => {
    if (!name || /[$`*?{}()]|^(-|\/dev\/(null|stdout|stderr|tty)$|nul$|&)/i.test(name)) return;
    found.add(`file:${canonical(path.resolve(cwd, shellPath(name)))}`);
  };
  const programs = [];
  for (const [, port] of String(command).matchAll(/\$env:PORT\s*=\s*["']?(\d{2,5})\b/gi)) found.add(`port:${port}`);
  for (const parts of splitShell(command)) {
    let program = "";
    for (;;) {
      while (parts.length && /^[A-Za-z_]\w*=/.test(parts[0])) {
        const port = /^PORT=(\d{2,5})$/.exec(parts.shift());
        if (port) found.add(`port:${port[1]}`);
      }
      if (!parts.length) break;
      program = path.basename(parts[0].replace(/\\/g, "/")).replace(/\.(exe|cmd|bat|ps1|sh)$/i, "").toLowerCase();
      if (!Object.hasOwn(WRAPPERS, program) || parts.length < 2 || parts[1] === ">") break;
      parts.shift();
      while (parts.length && parts[0].startsWith("-")) if (WRAPPERS[program].includes(parts.shift())) parts.shift();
    }
    if (!parts.length) continue;
    if (SHELLS.test(program) && depth < 5) {
      const at = parts.findIndex((part, index) => index && /^(-[a-z]*c|-command|\/[ck])$/i.test(part));
      if (at > 0 && parts[at + 1]) {
        const inner = shellResources(/^(cmd|powershell|pwsh)$/.test(program) ? parts.slice(at + 1).join(" ") : parts[at + 1], cwd, depth + 1);
        inner.resources.forEach((item) => found.add(item));
        programs.push(...inner.programs);
      }
    }
    const args = [];
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      if (part === ">") { file(parts[++i]); continue; }
      args.push(part);
      const port = /^--?port(?:[=:](\d{2,5}))?$/i.exec(part);
      if (port && (port[1] || /^\d{2,5}$/.test(parts[i + 1] || ""))) found.add(`port:${port[1] || parts[i + 1]}`);
      const short = SERVERS.test(program) && /^-p=?(\d{4,5})?$/.exec(part);
      if (short && (short[1] || /^\d{4,5}$/.test(parts[i + 1] || ""))) found.add(`port:${short[1] || parts[i + 1]}`);
      const published = /^(docker|podman)$/.test(program) && /^(-p|--publish)$/.test(parts[i - 1]) && /^(?:[\d.]+:)?(\d{2,5}):\d+/.exec(part);
      if (published) found.add(`port:${published[1]}`);
      const variable = /^(export|set)$/.test(program) && /^PORT=(\d{2,5})$/.exec(part);
      if (variable) found.add(`port:${variable[1]}`);
      if (parts[i - 1] === "http.server") found.add(`port:${/^\d{2,5}$/.test(part) ? part : 8000}`);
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

/** Not what every object inherits, such as "constructor". */
const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);

const toolKey = (tool, action) => (action ? `${tool}#${action.toLowerCase()}` : tool);

const rulesFile = () => path.join(home(), "rules.json");

function matchesRule(rule, event, facts) {
  const test = (pattern, value) => {
    if (typeof pattern !== "string") return true;
    try {
      return new RegExp(pattern, "i").test(value ?? "") && value != null;
    } catch {
      throw new FileError(rulesFile(), `A rule in ${rulesFile()} has an expression that is not valid: ${pattern}`);
    }
  };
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
  if (rules.rules !== undefined && !Array.isArray(rules.rules)) throw new FileError(rulesFile(), `"rules" in ${rulesFile()} must be a list: [ ... ].`);
  for (const rule of rules.rules || []) {
    if (!rule || typeof rule !== "object") throw new FileError(rulesFile(), `Every rule in ${rulesFile()} must be an object: { ... }.`);
    if (!matchesRule(rule, event, facts)) continue;
    if (rule.access === "free") return result("free", [], "user rule", rule.reason);
    if (rule.access === "exclusive" && rule.resource) return result("exclusive", [resourceId(rule.resource, project, rule.scope)], "user rule", rule.reason);
    throw new FileError(rulesFile(), `A rule in ${rulesFile()} needs "access": "free", or "access": "exclusive" with a "resource": ${JSON.stringify(rule)}`);
  }
  if (event.type === "read" || event.type === "internal") return result("free", [], "general rule", "read-only or private to the agent");
  if (event.type === "write") {
    return result("exclusive", event.paths.filter(Boolean).map((item) => `file:${canonical(path.resolve(event.cwd || ".", item))}`), "general rule", "writes a file");
  }
  const learned = (readJson("decisions.json", {})[project]) || {};
  if (event.type === "shell") {
    const { resources, programs } = shellResources(event.command, event.cwd || ".");
    const known = programs.map((name) => own(learned, name)).filter((item) => item && item.access === "exclusive");
    const all = [...new Set([...resources, ...known.map((item) => item.resource)])];
    return { ...result(all.length ? "exclusive" : "free", all, known.length ? "learned" : "general rule", known.length ? known[0].reason : "visible effects of the command"), programs };
  }
  const decision = own(learned, toolKey(event.tool, action)) || own(learned, event.tool);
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
    if (own(known, key)?.access === "exclusive") continue;
    const port = /port (\d{2,5})|:(\d{2,5})\b/i.exec(event.error);
    const name = event.type === "shell" ? key.slice(6).split(" ")[0] : String(event.tool).split("__")[1] || event.tool;
    const resource = port ? `port:${port[1] || port[2]}` : resourceId(name, facts.project);
    decide(facts.project, key, { access: "exclusive", resource, reason, source: "proposed after a collision", by });
    proposals.push({ key, resource });
  }
  return proposals;
}

module.exports = { canonical, followLinks, classify, decide, learnCollision, own, projectRoot, resourceId, shellResources, splitShell, toolKey };
