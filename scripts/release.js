// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// Puts the JavaScript and the Rust packages side by side, so that whoever installs Mil-AI can choose.
// Use: node scripts/release.js <JavaScript folder> <Rust folder> <new output folder>. Build both dist/ first.
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [js, rust, out] = process.argv.slice(2).map((folder) => path.resolve(folder));
if (!out) throw new Error("Use: node scripts/release.js <JavaScript folder> <Rust folder> <new output folder>");
if (fs.existsSync(out)) throw new Error(`${out} already exists.`);

const PLATFORMS = ["antigravity", "claude-code", "codex", "gemini-cli", "mistral-vibe"];
const EDITIONS = [
  { folder: "js", from: js, name: "mil-ai", title: "Mil-AI" },
  { folder: "rust", from: rust, name: "mil-ai-rust", title: "Mil-AI (Rust)" },
];
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};
const MANIFESTS = { "claude-code": ".claude-plugin/plugin.json", "gemini-cli": "gemini-extension.json" };

const versions = EDITIONS.map((edition) => json(path.join(edition.from, "package.json")).version);
if (versions[0] !== versions[1]) throw new Error(`The versions differ: JavaScript ${versions[0]}, Rust ${versions[1]}.`);

// Platforms update an installed plugin only when its version changes.
const tag = `refs/tags/v${versions[0]}`;
if (execFileSync("git", ["ls-remote", "origin", tag], { cwd: js, encoding: "utf8" }).trim()) throw new Error(`Version ${versions[0]} has already been released. Run "npm run set-version <new version>" in both folders, then compile and build again.`);

for (const edition of EDITIONS) {
  for (const platform of PLATFORMS) {
    const target = path.join(out, edition.folder, platform);
    fs.cpSync(path.join(edition.from, "dist", platform), target, { recursive: true });
    // Two plugins with the same name could not be told apart.
    const file = path.join(target, MANIFESTS[platform] || "plugin.json");
    const manifest = json(file);
    manifest.name = edition.name;
    if (manifest.displayName) manifest.displayName = edition.title;
    for (const extension of Object.values(manifest.extensions || {})) {
      if (extension.displayName) extension.displayName = edition.title;
      if (extension.interface) extension.interface.displayName = edition.title;
    }
    write(file, manifest);
    // One README explains both versions and how to install each.
    fs.copyFileSync(path.join(js, "README.md"), path.join(target, "README.md"));
  }
}

const claude = json(path.join(js, ".claude-plugin", "marketplace.json"));
const codex = json(path.join(js, ".agents", "plugins", "marketplace.json"));
const [codexEntry] = codex.plugins;
claude.plugins = EDITIONS.map((edition) => ({ ...claude.plugins.find((item) => item.name === edition.name), source: `./${edition.folder}/claude-code` }));
codex.plugins = EDITIONS.map((edition) => ({ ...codexEntry, name: edition.name, source: { ...codexEntry.source, path: `./${edition.folder}/codex` } }));
write(path.join(out, ".claude-plugin", "marketplace.json"), claude);
write(path.join(out, ".agents", "plugins", "marketplace.json"), codex);
for (const file of ["LICENSE.md", "COMMERCIAL.md", "README.md"]) fs.copyFileSync(path.join(js, file), path.join(out, file));
// Git must not change a single byte: the shell launcher needs its line endings and the programs are binary.
fs.writeFileSync(path.join(out, ".gitattributes"), "* -text\n");
// Whoever downloads the packages can check every file: sha256sum -c SHA256SUMS
const sums = fs.readdirSync(out, { recursive: true, withFileTypes: true }).filter((item) => item.isFile())
  .map((item) => path.relative(out, path.join(item.parentPath, item.name)).replace(/\\/g, "/")).sort()
  .map((file) => `${crypto.createHash("sha256").update(fs.readFileSync(path.join(out, file))).digest("hex")}  ${file}\n`).join("");
fs.writeFileSync(path.join(out, "SHA256SUMS"), sums);
console.log(`SHA-256 of SHA256SUMS, for the release notes: ${crypto.createHash("sha256").update(sums).digest("hex")}`);
console.log(`Mil-AI ${versions[0]}: ${EDITIONS.map((edition) => edition.name).join(" and ")} in ${out}`);
