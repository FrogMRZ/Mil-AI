// Looks up the libraries of the Rust version in the public list of known flaws, osv.dev.
// Runs only on GitHub, never on users' computers: Mil-AI itself makes no network calls.
// Usage: node .github/check-libraries.mjs path/to/Cargo.lock
import { readFileSync } from "node:fs";

// A library with a known flaw: if it is not found, the check itself is broken.
const CONTROL = { name: "smallvec", version: "1.6.0" };

const text = readFileSync(process.argv[2], "utf8").replaceAll("\r", "");
const libraries = text.split("[[package]]\n").slice(1)
  .filter(block => /^source = /m.test(block))
  .map(block => ({ name: /^name = "(.+)"$/m.exec(block)[1], version: /^version = "(.+)"$/m.exec(block)[1] }));
if (!libraries.length) throw new Error("No libraries found: is this a Cargo.lock?");

const response = await fetch("https://api.osv.dev/v1/querybatch", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ queries: [CONTROL, ...libraries].map(({ name, version }) => ({ package: { name, ecosystem: "crates.io" }, version })) }),
  signal: AbortSignal.timeout(60_000)
});
if (!response.ok) throw new Error(`osv.dev answered ${response.status}`);
const { results } = await response.json();
if (results?.length !== libraries.length + 1) throw new Error("osv.dev gave an incomplete answer");
const [control, ...found] = results.map(result => (result.vulns ?? []).map(flaw => flaw.id));
if (!control.length) throw new Error("The known flaw was not found: this check cannot be trusted");

const flawed = libraries.map((library, i) => ({ ...library, flaws: found[i] })).filter(library => library.flaws.length);
for (const { name, version, flaws } of flawed) console.error(`${name} ${version}: ${flaws.map(id => `https://osv.dev/${id}`).join(" ")}`);
console.log(`${libraries.length} libraries checked, ${flawed.length} with known flaws.`);
if (flawed.length) process.exitCode = 1;
