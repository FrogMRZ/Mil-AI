// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// Generates one installable package per platform in dist/, from the single source in core/ and skills/.
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const PACKAGES = {
  antigravity: { "plugin.json": "plugin.json", "hooks.json": "hooks.json", "hook.js": "hook.js" },
  codex: { "plugin.json": "plugin.json", "hooks.json": "hooks/hooks.json", "hook.js": "hook.js" },
  "claude-code": { "plugin.json": ".claude-plugin/plugin.json", "hooks.json": "hooks/hooks.json", "hook.js": "hook.js",
    "../grok-build/hook.js": "grok.js" },
};
const DOCUMENTS = ["LICENSE.md", "COMMERCIAL.md", "README.md"];

for (const [name, files] of Object.entries(PACKAGES)) {
  const target = path.join(root, "dist", name);
  fs.rmSync(target, { recursive: true, force: true });
  for (const folder of ["core", "skills"]) fs.cpSync(path.join(root, folder), path.join(target, folder), { recursive: true });
  for (const [from, to] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(target, to)), { recursive: true });
    fs.copyFileSync(path.join(root, "adapters", name, from), path.join(target, to));
  }
  for (const file of DOCUMENTS) if (fs.existsSync(path.join(root, file))) fs.copyFileSync(path.join(root, file), path.join(target, file));
  console.log(`dist/${name}`);
}
