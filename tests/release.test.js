// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { check } = require("../scripts/release-check");

const ROOT = path.join(__dirname, "..");

test("release check: placeholders, altered license and dependencies stop a release", (t) => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "mil-ai-release-"));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  for (const item of ["src", "Cargo.toml", "Cargo.lock", "THIRD-PARTY.md", "adapters", "skills", "scripts", "dist", "package.json", "LICENSE.md", "COMMERCIAL.md", "CONTRIBUTING.md", "README.md"]) fs.cpSync(path.join(ROOT, item), path.join(copy, item), { recursive: true });
  const edit = (file, change) => fs.writeFileSync(path.join(copy, file), change(fs.readFileSync(path.join(copy, file), "utf8")));
  const copies = fs.readdirSync(path.join(copy, "dist")).map((name) => `dist/${name}/COMMERCIAL.md`);
  for (const file of ["COMMERCIAL.md", ...copies]) edit(file, (text) => text.replace(/\S+(?= with your name or company)/, "COMMERCIAL_CONTACT_EMAIL"));
  assert.ok(check(copy).some((item) => item.startsWith("COMMERCIAL.md still contains COMMERCIAL_CONTACT_EMAIL")));

  const everywhere = (folder) => fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((item) => item.isFile() && item.name.endsWith(".md")).forEach((item) => {
    const file = path.join(item.parentPath, item.name);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("COMMERCIAL_CONTACT_EMAIL", "sales@example.com").replaceAll("OWNER/REPO", "someone/mil-ai"));
  });
  everywhere(copy);
  // Every system is compiled only for a release.
  assert.deepEqual(check(copy).filter((item) => !item.endsWith("compile for every system.")), []);
  edit("LICENSE.md", (text) => text.replace("noncommercial", "commercial"));
  edit("package.json", (text) => text.replace('"private"', '"dependencies": { "x": "1" }, "private"'));
  const problems = check(copy).join("\n");
  assert.match(problems, /LICENSE\.md differs/);
  assert.match(problems, /lists dependencies/);
});

test("documents never call the project open source", () => {
  for (const file of ["README.md", "COMMERCIAL.md", "CONTRIBUTING.md"]) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, file), "utf8"), /open[ -]source/i, file);
});
