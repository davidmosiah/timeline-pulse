import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(new URL(".", import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
assert.ok(Array.isArray(pkg.files) ? pkg.files.includes("skill") : existsSync(join(root, "skill/SKILL.md")));
assert.equal(existsSync(join(root, "skill/SKILL.md")), true);
const skill = readFileSync(join(root, "skill/SKILL.md"), "utf8");
assert.doesNotMatch(skill, /^[A-Z][A-Z0-9_]*_ALLOW_MUTATIONS\s*=\s*true$/m);
assert.match(skill, /call timeline_agent_manifest/);

const bin = join(root, "dist/index.js");
function run(entry, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const symDir = mkdtempSync(join(tmpdir(), "timeline-pulse-skill-bin-"));
const symBinDir = join(symDir, "node_modules", ".bin");
mkdirSync(symBinDir, { recursive: true });
const symBin = join(symBinDir, "timeline-pulse");
symlinkSync(bin, symBin);

try {
  // Invoked via .bin symlink (npx semantics)
  const manifestRes = await run(symBin, ["call", "timeline_agent_manifest", "--json", "{}"]);
  assert.equal(manifestRes.code, 0, manifestRes.stderr);
  assert.ok(manifestRes.stdout.trim().length > 0, manifestRes.stderr);

  // Verifies Zod default limit=10 applies in CLI call (regression: limit=undefined previously returned [])
  const searchRes = await run(symBin, ["call", "timeline_search_reports", "--json", "{}"]);
  assert.equal(searchRes.code, 0, searchRes.stderr);
  const searchContent = JSON.parse(searchRes.stdout);
  const searchBody = JSON.parse(searchContent[0].text);
  assert.equal(searchBody.total_matches, 20);
  assert.equal(searchBody.returned, 10);
  assert.equal(searchBody.reports.length, 10);
  assert.equal(searchBody.next_cursor, "10");

  const badJson = await run(symBin, ["call", "timeline_search_reports", "--json", "{bad"]);
  assert.equal(badJson.code, 1);
  assert.match(badJson.stderr, /Invalid JSON/i);

  const missingReq = await run(symBin, ["call", "timeline_compare_sources", "--json", "{}"]);
  assert.equal(missingReq.code, 1);

  const unknown = await run(symBin, ["call", "not_a_real_tool_name"]);
  assert.equal(unknown.code === 1 || unknown.code === 2, true);
} finally {
  rmSync(symDir, { recursive: true, force: true });
}
console.log(JSON.stringify({ ok: true, suite: "skill-surface", tool: "timeline_agent_manifest" }, null, 2));
