// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// Gemini CLI runs one same command in PowerShell on Windows and in sh elsewhere, and no way of starting a program
// from a path with spaces works in both. Gemini CLI itself needs Node.js, so Node.js starts the program.
const path = require("node:path");
const program = path.join(__dirname, "bin", process.platform === "win32" ? "mil-ai.exe" : "mil-ai");
const result = require("node:child_process").spawnSync(program, ["hook", "gemini-cli"], { stdio: "inherit", windowsHide: true });
// Gemini CLI blocks the action on 2, and lets it through on 1.
process.exitCode = result.error || result.status !== 0 ? 2 : 0;
if (result.error) process.stderr.write(`[Mil-AI] The check could not start: ${result.error.message}`);
