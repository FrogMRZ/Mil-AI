// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// Writes THIRD-PARTY.md: every library inside the programs, with its license text.
// Stops if a license is not on the list of those that allow selling commercial licenses of Mil-AI.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const ACCEPTED = new Set(["MIT", "Apache-2.0", "Unlicense", "BSD-2-Clause", "BSD-3-Clause", "Zlib", "Unicode-3.0", "0BSD"]);
const TARGETS = ["x86_64-pc-windows-gnu", "x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl", "x86_64-apple-darwin", "aarch64-apple-darwin"];
const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", ...TARGETS.flatMap((name) => ["--filter-platform", name])], { cwd: root, maxBuffer: 1 << 28 }));

// Only what ends up in the programs: no build tools, no test libraries.
const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
const used = new Set();
const visit = (id) => {
  if (used.has(id)) return;
  used.add(id);
  for (const dependency of nodes.get(id).deps) if (dependency.dep_kinds.some((kind) => kind.kind === null)) visit(dependency.pkg);
};
visit(metadata.resolve.root);

const packages = metadata.packages.filter((item) => used.has(item.id) && item.id !== metadata.resolve.root).sort((a, b) => a.name.localeCompare(b.name));
const texts = new Map();
const rows = [];
for (const item of packages) {
  const options = (item.license || "").split(/\s+OR\s+|\//).map((name) => name.replace(/[()]/g, "").trim());
  const chosen = ["MIT", ...options].find((name) => options.includes(name) && name.split(/\s+AND\s+/).every((part) => ACCEPTED.has(part)));
  if (!chosen) throw new Error(`${item.name} ${item.version} has the license "${item.license}": check it before distributing.`);
  const folder = path.dirname(item.manifest_path);
  const files = fs.readdirSync(folder).filter((name) => /^(licen[sc]e|copying|unlicense|copyright)/i.test(name) && fs.statSync(path.join(folder, name)).isFile());
  const best = files.find((name) => chosen === "MIT" && /mit/i.test(name)) || files.find((name) => !/apache|unlicense/i.test(name)) || files[0];
  const text = best ? fs.readFileSync(path.join(folder, best), "utf8").replace(/\r\n/g, "\n").trim() : `License: ${item.license}. Authors: ${item.authors.join(", ") || "see the repository"}.`;
  rows.push(`| ${item.name} ${item.version} | ${item.license} | ${item.repository || ""} |`);
  texts.set(text, [...(texts.get(text) || []), `${item.name} ${item.version}`]);
}
const document = `# Third-party software in Mil-AI

The Mil-AI programs contain the libraries below. Each keeps its own license, which applies to that library and not to Mil-AI.

They also contain [SQLite](https://sqlite.org/copyright.html), which is in the public domain, and parts of the [Rust standard library](https://github.com/rust-lang/rust) (MIT or Apache-2.0). The Linux programs contain [musl](https://musl.libc.org) (MIT).

| Library | License | Source |
|---|---|---|
${rows.join("\n")}

${[...texts].map(([text, names]) => `## ${names.join(", ")}\n\n\`\`\`\n${text}\n\`\`\``).join("\n\n")}
`;
fs.writeFileSync(path.join(root, "THIRD-PARTY.md"), document);
console.log(`THIRD-PARTY.md: ${packages.length} libraries.`);
