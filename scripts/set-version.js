// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// Writes the same version everywhere: npm run set-version 0.1.1
// Platforms update an installed plugin only when its version changes, so no two releases may share one.
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const version = process.argv[2];
if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version || "")) throw new Error("Use: npm run set-version <version>, for example 0.1.1");
const files = ["package.json", "Cargo.toml", "Cargo.lock"].map((name) => path.join(root, name)).filter((file) => fs.existsSync(file));
for (const platform of fs.readdirSync(path.join(root, "adapters"))) {
  for (const name of ["plugin.json", "gemini-extension.json"]) {
    const file = path.join(root, "adapters", platform, name);
    if (fs.existsSync(file)) files.push(file);
  }
}
for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  // In Cargo's files the first version belongs to Mil-AI only under its own name.
  const pattern = file.endsWith(".json") ? /("version":\s*")[^"]+(")/ : /(name = "mil-ai"\r?\nversion = ")[^"]+(")/;
  if (!pattern.test(text)) throw new Error(`No version found in ${file}.`);
  fs.writeFileSync(file, text.replace(pattern, (_, before, after) => before + version + after));
  console.log(path.relative(root, file).replace(/\\/g, "/"));
}
console.log(`Version ${version}. Do the same in the other version of Mil-AI, then compile, build and test.`);
