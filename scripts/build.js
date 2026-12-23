// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// Generates one installable package per platform in dist/, from the compiled programs and skills/.
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const PACKAGES = {
  antigravity: { "plugin.json": "plugin.json", "hooks.json": "hooks.json" },
  "mistral-vibe": { "plugin.json": "plugin.json", "hooks.toml": "ai.mistral.vibe/hooks.toml" },
  "gemini-cli": { "gemini-extension.json": "gemini-extension.json", "hooks.json": "hooks/hooks.json", "launch.js": "launch.js" },
  codex: { "plugin.json": "plugin.json", "hooks.json": "hooks/hooks.json" },
  "claude-code": { "plugin.json": ".claude-plugin/plugin.json", "hooks.json": "hooks/hooks.json" },
};
/** Where Cargo leaves each program, and its name in the packages. scripts/launcher.sh knows the same names. */
const PROGRAMS = {
  "x86_64-pc-windows-gnu/release/mil-ai.exe": "mil-ai.exe",
  "x86_64-unknown-linux-musl/release/mil-ai": "mil-ai-linux-x64",
  "aarch64-unknown-linux-musl/release/mil-ai": "mil-ai-linux-arm64",
  "x86_64-apple-darwin/release/mil-ai": "mil-ai-macos-x64",
  "aarch64-apple-darwin/release/mil-ai": "mil-ai-macos-arm64",
};
// A plain "cargo build --release" leaves only the program for this computer.
const here = { "win32-x64": "mil-ai.exe", "linux-x64": "mil-ai-linux-x64", "linux-arm64": "mil-ai-linux-arm64", "darwin-x64": "mil-ai-macos-x64", "darwin-arm64": "mil-ai-macos-arm64" }[`${process.platform}-${process.arch}`];
const native = `release/mil-ai${process.platform === "win32" ? ".exe" : ""}`;
if (here && !Object.keys(PROGRAMS).some((file) => PROGRAMS[file] === here && fs.existsSync(path.join(process.env.CARGO_TARGET_DIR || path.join(root, "target"), file)))) PROGRAMS[native] = here;
const compiled = process.env.CARGO_TARGET_DIR || path.join(root, "target");
const programs = Object.entries(PROGRAMS).filter(([file]) => fs.existsSync(path.join(compiled, file)));
if (!programs.length) throw new Error("No compiled program found. Run: npm run compile");
const DOCUMENTS = ["LICENSE.md", "COMMERCIAL.md", "README.md", "THIRD-PARTY.md"];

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
  copy(path.join(root, "skills"), path.join(target, "skills"), written);
  copy(path.join(root, "scripts", "launcher.sh"), path.join(target, "bin", "mil-ai"), written);
  for (const [from, to] of programs) copy(path.join(compiled, from), path.join(target, "bin", to), written);
  for (const [from, to] of Object.entries(files)) copy(path.join(root, "adapters", name, from), path.join(target, to), written);
  for (const file of DOCUMENTS) if (fs.existsSync(path.join(root, file))) copy(path.join(root, file), path.join(target, file), written);
  for (const item of fs.readdirSync(target, { recursive: true, withFileTypes: true })) {
    const file = path.join(item.parentPath, item.name);
    if (item.isFile() && !written.has(file)) fs.rmSync(file);
  }
  console.log(`dist/${name}`);
}
console.log(`Programs included: ${programs.map(([, name]) => name).join(", ")}`);
