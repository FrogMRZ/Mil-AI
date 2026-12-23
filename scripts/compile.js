// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// Compiles the programs. Rust writes the folders of whoever compiles into them: here they become neutral names,
// so that a program does not reveal the name of a user. "--all" compiles for every system.
const { execFileSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

const root = path.join(__dirname, "..");
const TARGETS = ["x86_64-pc-windows-gnu", "x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl", "x86_64-apple-darwin", "aarch64-apple-darwin"];
const system = execFileSync("rustc", ["--print", "sysroot"], { encoding: "utf8" }).trim();
// The last matching name wins, so the most general folder comes first.
const folders = [[os.homedir(), "/home"], [process.env.CARGO_HOME || path.join(os.homedir(), ".cargo"), "/cargo"], [system, "/rust"], [root, "/mil-ai"]];
const flags = folders.flatMap(([folder, name]) => [...new Set([folder, path.resolve(folder)])].map((item) => `--remap-path-prefix=${item}=${name}`));
const args = process.argv.includes("--all") ? ["zigbuild", ...TARGETS.flatMap((target) => ["--target", target])] : ["build"];
execFileSync("cargo", [...args, "--release", "--locked"], { cwd: root, stdio: "inherit", env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") } });
