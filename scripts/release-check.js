// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// Refuses a release that is not ready. Run it after the build.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

// SHA-256, with every run of spaces and line breaks as one space, of
// https://polyformproject.org/licenses/noncommercial/1.0.0.txt
const OFFICIAL_LICENSE = "5a8c01b594ed382352228ff35852cfd03575600027949beceff63c6c10dd3677";
const SKIP = new Set([".git", "node_modules", "tests", "target", "bin"]);

/** Folders of whoever compiled the programs, which would reveal the name of a user. */
function personalFolders(file) {
  return [...new Set(fs.readFileSync(file, "latin1").match(/[A-Z]:[\\/]+Users[\\/]+\w[\w .-]*|\/Users\/\w[\w.-]*\/|\/home\/\w[\w.-]*\/\.?\w/gi) || [])];
}

function check(root) {
  const problems = [];
  const read = (name) => fs.readFileSync(path.join(root, name), "utf8").replace(/\r\n/g, "\n");
  const notice = /\n\nRequired Notice: Copyright \d{4} Lorenzo Massaia \(alias FrogMRZ\)\n$/;
  const license = read("LICENSE.md");
  if (!notice.test(license)) problems.push("LICENSE.md does not end with the required notice line.");
  const text = license.replace(notice, "").replace(/\s+/g, " ").trim();
  if (crypto.createHash("sha256").update(text).digest("hex") !== OFFICIAL_LICENSE) problems.push("LICENSE.md differs from the official text.");

  const visit = (folder) => {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, item.name);
      if (SKIP.has(item.name) || file === path.join(root, "scripts", "release-check.js")) continue;
      if (item.isDirectory()) { visit(file); continue; }
      const content = fs.readFileSync(file, "utf8");
      const name = path.relative(root, file).replace(/\\/g, "/");
      if (content.includes("COMMERCIAL_CONTACT_EMAIL")) problems.push(`${name} still contains COMMERCIAL_CONTACT_EMAIL.`);
      if (content.includes("OWNER/REPO")) problems.push(`${name} still contains the placeholder OWNER/REPO.`);
      if (/\.(js|rs)$/.test(file) && !/^\/\/ Mil-AI\. Copyright Lorenzo Massaia\. Licensed under PolyForm Noncommercial/.test(content)) problems.push(`${name} has no license notice.`);
    }
  };
  visit(root);

  const manifest = JSON.parse(read("package.json"));
  for (const platform of fs.readdirSync(path.join(root, "adapters"))) {
    for (const name of ["plugin.json", "gemini-extension.json"]) {
      const file = path.join("adapters", platform, name);
      if (fs.existsSync(path.join(root, file)) && JSON.parse(read(file)).version !== manifest.version) problems.push(`${file.replace(/\\/g, "/")} has another version: run npm run set-version ${manifest.version}.`);
    }
  }
  for (const kind of ["dependencies", "optionalDependencies", "peerDependencies", "bundledDependencies"]) {
    if (manifest[kind] && Object.keys(manifest[kind]).length) problems.push(`package.json lists ${kind}: check that each license allows selling commercial licenses.`);
  }
  // Each library in Cargo.lock was checked by scripts/third-party.js, unless it was added later.
  const listed = read("THIRD-PARTY.md");
  for (const [, name] of read("Cargo.toml").split("[dependencies]")[1].split("\n[")[0].matchAll(/^([\w-]+)\s*=/gm)) {
    const version = new RegExp(`name = "${name}"\\nversion = "([^"]+)"`).exec(read("Cargo.lock"));
    if (!version || !listed.includes(`| ${name} ${version[1]} |`)) problems.push(`THIRD-PARTY.md does not list ${name}: run npm run third-party.`);
  }
  for (const name of fs.readdirSync(path.join(root, "dist"))) {
    for (const program of ["mil-ai", "mil-ai.exe", "mil-ai-linux-x64", "mil-ai-linux-arm64", "mil-ai-macos-x64", "mil-ai-macos-arm64"]) {
      const file = path.join(root, "dist", name, "bin", program);
      if (!fs.existsSync(file)) problems.push(`dist/${name}/bin/${program} is missing: compile for every system.`);
      else if (personalFolders(file).length) problems.push(`dist/${name}/bin/${program} contains a personal folder (${personalFolders(file)[0]}): compile with npm run compile-all.`);
    }
    for (const file of ["LICENSE.md", "COMMERCIAL.md", "README.md", "THIRD-PARTY.md"]) {
      const copy = path.join(root, "dist", name, file);
      if (!fs.existsSync(copy) || !fs.readFileSync(copy).equals(fs.readFileSync(path.join(root, file)))) problems.push(`dist/${name}/${file} is missing or old: run the build.`);
    }
  }
  return problems;
}

if (require.main === module) {
  const problems = check(path.join(__dirname, ".."));
  for (const problem of problems) console.error(`- ${problem}`);
  console.log(problems.length ? `Not ready to publish: ${problems.length} problem(s).` : "Ready to publish.");
  process.exitCode = problems.length ? 1 : 0;
}

module.exports = { check };
