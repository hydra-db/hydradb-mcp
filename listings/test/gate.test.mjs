import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const listingsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const gate = join(listingsDir, "gate.sh");

function sh(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// A bare "origin" plus a clone with full history, like actions/checkout with fetch-depth: 0.
function setup() {
  const base = mkdtempSync(join(tmpdir(), "listings-gate-"));
  const origin = join(base, "origin.git");
  const work = join(base, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" });
  // Safety: this test repo's origin must be the throwaway bare repo, never GitHub.
  const url = sh(work, "remote", "get-url", "origin");

  if (url !== origin || !origin.startsWith(tmpdir())) throw new Error(`refusing to run: test origin is ${url}`);
  sh(work, "config", "user.name", "test");
  sh(work, "config", "user.email", "test@example.com");
  mkdirSync(join(work, "listings"));
  mkdirSync(join(work, ".github", "workflows"), { recursive: true });
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "@hydradb/mcp", version: "1.11.3" }, null, 2) + "\n");
  writeFileSync(join(work, "listings", "directories.yaml"), "directories: []\n");
  writeFileSync(join(work, "server.json"), "{}\n");
  writeFileSync(join(work, ".github", "workflows", "sync-mcp-listings.yaml"), "name: Sync MCP listings\n");
  writeFileSync(join(work, "README.md"), "readme\n");
  commit(work, "initial 1.11.3");
  sh(work, "push", "-q", "origin", "main");

  return { base, origin, work };
}

function commit(work, msg) {
  sh(work, "add", "-A");
  sh(work, "commit", "-q", "-m", msg);

  return sh(work, "rev-parse", "HEAD");
}

function setVersion(work, v) {
  const p = join(work, "package.json");
  const pkg = JSON.parse(readFileSync(p, "utf8"));
  pkg.version = v;
  writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
}

// Publish state.json to the listings-state branch of origin.
function putState(work, state) {
  const f = join(work, "..", "state.json");
  writeFileSync(f, state.constructor === String ? state : JSON.stringify(state));
  const blob = sh(work, "hash-object", "-w", f);
  const tree = execFileSync("git", ["mktree"], { cwd: work, input: "100644 blob " + blob + "\tstate.json\n", encoding: "utf8" }).trim();
  const c = sh(work, "commit-tree", tree, "-m", "state");
  sh(work, "push", "-q", "-f", "origin", c + ":refs/heads/listings-state");
}

function runGate(work, event, sha) {
  const out = join(work, "..", "gh_output");
  const summary = join(work, "..", "gh_summary");
  writeFileSync(out, "");
  writeFileSync(summary, "");

  const r = spawnSync("bash", [gate], {
    cwd: work,
    encoding: "utf8",
    env: { ...process.env, EVENT: event, RELEASED_SHA: sha ?? "", GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary, STATE_BRANCH: "listings-state" },
  });

  const m = readFileSync(out, "utf8").match(/^relevant=(true|false)$/m);

  return { code: r.status, relevant: m ? m[1] : null, log: r.stdout + r.stderr, summary: readFileSync(summary, "utf8") };
}

test("gate: two-commit release (version bump, then a follow-up commit) is relevant", () => {
  const { work } = setup();
  const synced = sh(work, "rev-parse", "HEAD");
  putState(work, { version: 1, directories: {}, lastRun: { version: "1.11.3", sha: synced } });
  setVersion(work, "1.11.4");
  commit(work, "release 1.11.4");
  writeFileSync(join(work, "README.md"), "readme\nfollow-up\n");
  const tip = commit(work, "docs: follow-up after the bump");
  // The tip commit alone did not change the version; the old parent comparison skipped this.
  const r = runGate(work, "workflow_run", tip);
  assert.equal(r.code, 0);
  assert.equal(r.relevant, "true", r.log);
  assert.match(r.log, /differs from the last synced version 1\.11\.3/);
});

test("gate: repeated push of a version that was already synced is skipped", () => {
  const { work } = setup();
  setVersion(work, "1.11.4");
  const released = commit(work, "release 1.11.4");
  putState(work, { version: 1, directories: {}, lastRun: { version: "1.11.4", sha: released } });
  writeFileSync(join(work, "README.md"), "readme\nlater\n");
  const tip = commit(work, "docs: unrelated change, same version");
  const r = runGate(work, "workflow_run", tip);
  assert.equal(r.code, 0);
  assert.equal(r.relevant, "false", r.log);
  assert.match(r.log, /nothing listing-relevant changed, skipping/);
  assert.match(r.summary, /nothing listing-relevant changed, skipping/);
});

test("gate: same commit as the last synced one is skipped", () => {
  const { work } = setup();
  setVersion(work, "1.11.4");
  const released = commit(work, "release 1.11.4");
  putState(work, { version: 1, directories: {}, lastRun: { version: "1.11.4", sha: released } });
  assert.equal(runGate(work, "workflow_run", released).relevant, "false");
});

test("gate: dependency-only package.json change with the same version is skipped", () => {
  const { work } = setup();
  const synced = sh(work, "rev-parse", "HEAD");
  putState(work, { version: 1, directories: {}, lastRun: { version: "1.11.3", sha: synced } });
  const p = join(work, "package.json");
  const pkg = JSON.parse(readFileSync(p, "utf8"));
  pkg.dependencies = { "@hydradb/sdk": "2.1.11" };
  writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
  const tip = commit(work, "chore(deps): bump sdk");
  assert.equal(runGate(work, "workflow_run", tip).relevant, "false");
});

test("gate: listings/, server.json or workflow change without a version change is relevant", () => {
  for (const file of ["listings/directories.yaml", "server.json", ".github/workflows/sync-mcp-listings.yaml"]) {
    const { work } = setup();
    const synced = sh(work, "rev-parse", "HEAD");
    putState(work, { version: 1, directories: {}, lastRun: { version: "1.11.3", sha: synced } });
    writeFileSync(join(work, file), "changed\n");
    const mid = commit(work, "change " + file);
    writeFileSync(join(work, "README.md"), "readme\nlater\n");
    const tip = commit(work, "unrelated follow-up");
    const r = runGate(work, "workflow_run", tip);
    assert.equal(r.relevant, "true", file + ": " + r.log);
    assert.ok(mid);
  }
});

test("gate: manual and scheduled runs are always relevant", () => {
  const { work } = setup();
  const synced = sh(work, "rev-parse", "HEAD");
  putState(work, { version: 1, directories: {}, lastRun: { version: "1.11.3", sha: synced } });
  assert.equal(runGate(work, "workflow_dispatch", "").relevant, "true");
  assert.equal(runGate(work, "schedule", "").relevant, "true");
});

test("gate: fails open when there is no state branch, no recorded commit, or the fetch fails", () => {
  const { work, origin } = setup();
  const head = sh(work, "rev-parse", "HEAD");
  let r = runGate(work, "workflow_run", head);
  assert.equal(r.relevant, "true", r.log);
  assert.match(r.log, /no listings-state branch yet/);

  putState(work, { version: 1, directories: {} });
  r = runGate(work, "workflow_run", head);
  assert.equal(r.relevant, "true", r.log);
  assert.match(r.log, /no synced version/);

  putState(work, { version: 1, directories: {}, lastRun: { version: "1.11.3" } });
  r = runGate(work, "workflow_run", head);
  assert.equal(r.relevant, "true", r.log);
  assert.match(r.log, /not available/);

  // Remote unreachable: ls-remote fails with something other than "not found".
  sh(work, "remote", "set-url", "origin", join(origin, "..", "does-not-exist.git"));
  r = runGate(work, "workflow_run", head);
  assert.equal(r.code, 0);
  assert.equal(r.relevant, "true", r.log);
  assert.match(r.log, /running to be safe/);
});

test("runner records the synced version and commit in state on apply, not on dry run", async () => {
  const { main } = await import("../sync.mjs");
  const { MockGitHub, mockFetch } = await import("./mock-github.mjs");
  const repo = mkdtempSync(join(tmpdir(), "listings-state-root-"));
  const g = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
  g("init", "-q");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "@hydradb/mcp", version: "1.11.4", mcpName: "com.hydradb/mcp" }));
  writeFileSync(join(repo, "server.json"), readFileSync(join(listingsDir, "..", "server.json")));
  g("add", "-A");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

  const fetchImpl = mockFetch({
    "registry.modelcontextprotocol.io": { status: 404 },
    "api.mcp.github.com": { body: { servers: [] } },
    "glama.ai": { body: "<html></html>" },
    "market.lobehub.com": { body: "" },
  });

  const repos = { "hydra-db/hydradb-mcp": {}, "docker/mcp-registry": {}, "punkpeye/awesome-mcp-servers": {}, "punkpeye/awesome-remote-mcp-servers": {}, "appcypher/awesome-mcp-servers": {}, "jaw9c/awesome-remote-mcp-servers": {}, "TensorBlock/awesome-mcp-servers": {} };

  const dryOut = mkdtempSync(join(tmpdir(), "listings-state-dry-"));
  await main(["--root", repo, "--out", dryOut, "--state", join(dryOut, "state.json")], { gh: new MockGitHub({ repos, files: {} }), fetchImpl });
  assert.ok(!existsSync(join(dryOut, "state.json")), "dry run writes no state");

  const files = {
    "hydra-db/hydradb-mcp:README.md": "readme",
    "punkpeye/awesome-mcp-servers:README.md": "### 🧠 <a name=\"knowledge--memory\"></a>Knowledge & Memory\n- [huggingface/funes](x)\n",
    "punkpeye/awesome-remote-mcp-servers:README.md": "### 🧠 <a name=\"knowledge--memory\"></a>Knowledge & Memory\n- [Hunchful](h)\n",
    "appcypher/awesome-mcp-servers:README.md": "## 🗄️ <a name=\"databases\"></a>Databases\n- a\n",
    "jaw9c/awesome-remote-mcp-servers:README.md": "| Name | Category | URL | Authentication | Maintainer |\n|------|---|---|---|---|\n| Instant | S | x | y | z |\n",
    "TensorBlock/awesome-mcp-servers:docs/knowledge-management--memory.md": "## 🧠 Knowledge Management & Memory\n- a\n",
  };

  const out = mkdtempSync(join(tmpdir(), "listings-state-apply-"));
  await main(["--apply", "--root", repo, "--out", out, "--state", join(out, "state.json")], { gh: new MockGitHub({ repos, files }), fetchImpl });
  const state = JSON.parse(readFileSync(join(out, "state.json"), "utf8"));
  assert.equal(state.lastRun.version, "1.11.4");
  assert.equal(state.lastRun.sha, head);
});

test("a partial (--only) apply or a failed apply does not move lastRun forward", async () => {
  const { main } = await import("../sync.mjs");
  const { MockGitHub, mockFetch } = await import("./mock-github.mjs");
  const repo = mkdtempSync(join(tmpdir(), "listings-state-partial-"));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "@hydradb/mcp", version: "1.11.4", mcpName: "com.hydradb/mcp" }));
  writeFileSync(join(repo, "server.json"), readFileSync(join(listingsDir, "..", "server.json")));
  const fetchImpl = mockFetch({ "registry.modelcontextprotocol.io": { status: 404 }, "api.mcp.github.com": { body: { servers: [] } }, "glama.ai": { body: "" }, "market.lobehub.com": { body: "" } });
  const previous = { version: 1, directories: {}, lastRun: { version: "1.11.3", sha: "abc" } };

  const partial = mkdtempSync(join(tmpdir(), "listings-state-partial-out-"));
  writeFileSync(join(partial, "state.json"), JSON.stringify(previous));
  await main(["--apply", "--only", "official-registry", "--root", repo, "--out", partial, "--state", join(partial, "state.json")], { gh: new MockGitHub({ repos: {} }), fetchImpl });
  assert.deepEqual(JSON.parse(readFileSync(join(partial, "state.json"), "utf8")).lastRun, previous.lastRun);

  // Full apply where a directory errors (upstream README missing).
  const failed = mkdtempSync(join(tmpdir(), "listings-state-failed-out-"));
  writeFileSync(join(failed, "state.json"), JSON.stringify(previous));
  const repos = { "hydra-db/hydradb-mcp": {}, "jaw9c/awesome-remote-mcp-servers": {} };
  const code = await main(["--apply", "--root", repo, "--out", failed, "--state", join(failed, "state.json")], { gh: new MockGitHub({ repos, files: {} }), fetchImpl });
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(failed, "state.json"), "utf8")).lastRun, previous.lastRun);
});
