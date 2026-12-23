// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// Generates one installable package per platform in dist/, from the single source in core/ and skills/.
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const PACKAGES = {
  antigravity: { "plugin.json": "plugin.json", "hooks.json": "hooks.json", "hook.js": "hook.js" },
  "mistral-vibe": { "plugin.json": "plugin.json", "hooks.toml": "ai.mistral.vibe/hooks.toml", "hook.js": "hook.js" },
  "gemini-cli": { "gemini-extension.json": "gemini-extension.json", "hooks.json": "hooks/hooks.json", "hook.js": "hook.js" },
  codex: { "plugin.json": "plugin.json", "hooks.json": "hooks/hooks.json", "hook.js": "hook.js", "hook.cmd": "hook.cmd" },
  "claude-code": { "plugin.json": ".claude-plugin/plugin.json", "hooks.json": "hooks/hooks.json", "hook.js": "hook.js",
    "../grok-build/hook.js": "grok.js" },
};
const DOCUMENTS = ["LICENSE.md", "COMMERCIAL.md", "README.md"];

/** Updates files in place: a session may be running the plugin from this very folder. */
function copy(from, to, written) {
  if (fs.statSync(from).isDirectory()) {
    for (const item of fs.readdirSync(from)) copy(path.join(from, item), path.join(to, item), written);
    return;
  }
  const content = fs.readFileSync(from);
  written.add(to);
  if (fs.existsSync(to) && fs.readFileSync(to).equals(content)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, content);
}

for (const [name, files] of Object.entries(PACKAGES)) {
  const target = path.join(root, "dist", name);
  const written = new Set();
  for (const folder of ["core", "skills"]) copy(path.join(root, folder), path.join(target, folder), written);
  for (const [from, to] of Object.entries(files)) copy(path.join(root, "adapters", name, from), path.join(target, to), written);
  for (const file of DOCUMENTS) if (fs.existsSync(path.join(root, file))) copy(path.join(root, file), path.join(target, file), written);
  for (const item of fs.readdirSync(target, { recursive: true, withFileTypes: true })) {
    const file = path.join(item.parentPath, item.name);
    if (item.isFile() && !written.has(file)) fs.rmSync(file);
  }
  console.log(`dist/${name}`);
}
