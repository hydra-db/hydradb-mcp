import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "../lib/yaml.mjs";
import { render, buildContext, missingVars } from "../lib/context.mjs";
import { insertEntry } from "../lib/insert.mjs";
import { GitHub } from "../lib/github.mjs";
import { githubPr } from "../lib/handlers/github-pr.mjs";
import { githubIssue } from "../lib/handlers/github-issue.mjs";
import { parseLobehubVersion, cmpVersion } from "../lib/handlers/cli.mjs";
import { loadConfig, parseArgs, main } from "../sync.mjs";
import { MockGitHub, mockFetch } from "./mock-github.mjs";

const listingsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fakeRoot(version = "1.11.4", mcpName = "com.hydradb/mcp") {
  const root = mkdtempSync(join(tmpdir(), "listings-root-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@hydradb/mcp", version, mcpName, license: "Apache-2.0" }));
  writeFileSync(join(root, "server.json"), readFileSync(join(listingsDir, "..", "server.json")));
  return root;
}

const cfg = loadConfig(join(listingsDir, "directories.yaml"));
const entry = (id) => cfg.directories.find((d) => d.id === id);

function runCtx(gh, root, extra = {}) {
  const { ctx } = buildContext({ root, listingsDir, settings: cfg.settings });
  const outDir = mkdtempSync(join(tmpdir(), "listings-out-"));
  return { gh, ctx: { ...ctx, logoUrl: "https://example.com/logo.png", ...(extra.ctx ?? {}) }, settings: { ...cfg.settings, pr_account: "hydradb-listings-bot" }, dryRun: extra.dryRun ?? false, listingsDir, state: { directories: {} }, outDir };
}

test("yaml reader handles the config shape", () => {
  const y = parseYaml(`
a: 1
b: "x: y"   # comment
c: [1, two, 'three']
d: { k: v, n: 2 }
list:
  - id: one
    flags: [a, b]
    nested: { repo: x/y, path: README.md }
    text: |
      line1
      line2
  - plain
e:
  f: true
  g: null
`);
  assert.deepEqual(y, { a: 1, b: "x: y", c: [1, "two", "three"], d: { k: "v", n: 2 }, list: [{ id: "one", flags: ["a", "b"], nested: { repo: "x/y", path: "README.md" }, text: "line1\nline2\n" }, "plain"], e: { f: true, g: null } });
  assert.throws(() => parseYaml("a: *anchor"), /not supported/);
});

test("config: 21 entries covering all 19 checklist rows, valid methods", () => {
  assert.equal(cfg.directories.length, 21);
  const rows = new Set(cfg.directories.map((d) => d.checklist_item));
  for (let i = 1; i <= 19; i++) assert.ok(rows.has(i), "checklist row " + i);
  assert.equal(cfg.settings.registry_name, "com.hydradb/mcp");
  for (const d of cfg.directories) {
    const tpls = [d.template, d.pr_body, ...Object.values(d.files ?? {})].filter(Boolean);
    for (const t of tpls) assert.ok(existsSync(join(listingsDir, t)), d.id + " template " + t);
  }
});

test("context comes from package.json and settings; namespace is configurable", () => {
  const root = fakeRoot();
  const a = buildContext({ root, listingsDir, settings: cfg.settings });
  assert.equal(a.ctx.version, "1.11.4");
  assert.equal(a.ctx.registryName, "com.hydradb/mcp");
  assert.equal(a.ctx.repoSlug, "hydra-db/hydradb-mcp");
  const b = buildContext({ root, listingsDir, settings: cfg.settings, registryNameOverride: "io.github.hydra-db/hydradb-memory" });
  assert.equal(b.ctx.registryName, "io.github.hydra-db/hydradb-memory");
  assert.ok(b.warnings.some((w) => w.includes("differs")));
  assert.deepEqual(missingVars(["logoUrl", "supportEmail", "title"], a.ctx), ["logoUrl", "supportEmail"]);
});

test("render substitutes and rejects unknown variables", () => {
  assert.equal(render("v{{version}} {{ title }}", { version: "1.0.0", title: "H" }), "v1.0.0 H");
  assert.throws(() => render("{{nope}}", {}), /unknown variable/);
});

test("insert: alphabetical list, idempotent", () => {
  const text = "### K\n\n- [a/one](x)\n- [huggingface/funes](x)\n- [hyunjae-labs/lore](x)\n\n### Next\n";
  const opts = { mode: "list-alpha", section: "### K", key: "hydra-db/hydradb-mcp" };
  const r = insertEntry(text, opts, "[hydra-db/hydradb-mcp]", "- [hydra-db/hydradb-mcp](y)\n");
  assert.equal(r.text, "### K\n\n- [a/one](x)\n- [huggingface/funes](x)\n- [hydra-db/hydradb-mcp](y)\n- [hyunjae-labs/lore](x)\n\n### Next\n");
  const again = insertEntry(r.text, opts, "[hydra-db/hydradb-mcp]", "- [hydra-db/hydradb-mcp](y)\n");
  assert.equal(again.changed, false);
});

test("insert: multi-line entries are not split", () => {
  const text = "### K\n- [Hunchful](h)\n  badge\n  desc\n- [Imashime](i)\n  badge\n";
  const r = insertEntry(text, { mode: "list-alpha-multiline", section: "### K", key: "HydraDB" }, "[HydraDB]", "- [HydraDB](d)\n  badge\n  desc\n");
  assert.equal(r.text, "### K\n- [Hunchful](h)\n  badge\n  desc\n- [HydraDB](d)\n  badge\n  desc\n- [Imashime](i)\n  badge\n");
});

test("insert: table alphabetical and section end", () => {
  const table = "| Name | C |\n|---|---|\n| Hive | x |\n| Instant | x |\n\nafter\n";
  const r = insertEntry(table, { mode: "table-alpha", key: "HydraDB" }, "| HydraDB |", "| HydraDB | Database |\n");
  assert.equal(r.text, "| Name | C |\n|---|---|\n| Hive | x |\n| HydraDB | Database |\n| Instant | x |\n\nafter\n");
  const sec = "## D\n\n- a\n- b\n\n<br />\n\n## E\n";
  const s = insertEntry(sec, { mode: "section-end", section: "## D" }, "HydraDB", "- HydraDB\n");
  assert.equal(s.text, "## D\n\n- a\n- b\n- HydraDB\n\n<br />\n\n## E\n");
  assert.throws(() => insertEntry(sec, { mode: "section-end", section: "## Missing" }, "x", "y"), /not found/);
});

test("GitHub client refuses writes unless writes are allowed", async () => {
  let calls = 0;
  const gh = new GitHub({ allowWrites: false, fetchImpl: async () => { calls++; return new Response("{}"); } });
  await assert.rejects(() => gh.request("POST", "/repos/x/y/forks", {}), /writes are disabled/);
  await assert.rejects(() => gh.createIssue("x/y", { title: "t" }), /writes are disabled/);
  assert.equal(calls, 0);
});

const jaw = "| Name | Category | URL | Authentication | Maintainer |\n|------|---|---|---|---|\n| Hive Intelligence | Crypto | x | y | z |\n| Instant | S | x | y | z |\n";

test("github-pr apply: forks, branches, writes and opens one PR; rerun is idempotent", async () => {
  const gh = new MockGitHub({ repos: { "jaw9c/awesome-remote-mcp-servers": {} }, files: { "jaw9c/awesome-remote-mcp-servers:README.md": jaw } });
  const run = runCtx(gh, fakeRoot());
  const r1 = await githubPr(entry("awesome-jaw9c"), run);
  assert.equal(r1.status, "submitted");
  assert.deepEqual(gh.writes.map((w) => w.method), ["POST", "POST", "PUT", "POST"]);
  assert.ok(gh.writes.some((w) => w.branch === "hydradb-mcp-1.11.4"));
  assert.ok(gh.files["hydradb-listings-bot/jaw9c-awesome-remote-mcp-servers:README.md"].includes("| HydraDB | Database |"));
  const r2 = await githubPr(entry("awesome-jaw9c"), run);
  assert.equal(r2.status, "open-pr");
  assert.equal(gh.writes.filter((w) => w.path.endsWith("/pulls")).length, 1, "no second PR");
});

test("github-pr skips when already listed upstream or PR merged", async () => {
  const listed = new MockGitHub({ repos: { "jaw9c/awesome-remote-mcp-servers": {} }, files: { "jaw9c/awesome-remote-mcp-servers:README.md": jaw + "| HydraDB | Database | x |\n" } });
  assert.equal((await githubPr(entry("awesome-jaw9c"), runCtx(listed, fakeRoot()))).status, "listed");
  assert.equal(listed.writes.length, 0);
  const merged = new MockGitHub({ repos: { "jaw9c/awesome-remote-mcp-servers": {} }, files: { "jaw9c/awesome-remote-mcp-servers:README.md": jaw }, pulls: { "jaw9c/awesome-remote-mcp-servers": [{ number: 7, state: "closed", merged_at: "2026-12-01", head: { ref: "hydradb-mcp-1.11.3", user: { login: "hydradb-listings-bot" } } }] } });
  assert.equal((await githubPr(entry("awesome-jaw9c"), runCtx(merged, fakeRoot()))).status, "merged");
  assert.equal(merged.writes.length, 0);
});

test("github-pr dry run plans but writes nothing; missing values block", async () => {
  const gh = new MockGitHub({ repos: { "docker/mcp-registry": {}, "hydra-db/hydradb-mcp": {} }, files: { "hydra-db/hydradb-mcp:README.md": "no badge" } });
  const run = runCtx(gh, fakeRoot(), { dryRun: true, ctx: { logoUrl: "<LOGO_URL>" } });
  const r = await githubPr(entry("docker-mcp-catalog"), run);
  assert.equal(r.status, "blocked");
  assert.ok(r.actions.some((a) => a.includes("would open PR")));
  assert.equal(gh.writes.length, 0);
  const p = await githubPr(entry("awesome-punkpeye"), runCtx(gh, fakeRoot()));
  assert.equal(p.status, "blocked");
  assert.match(p.actions[0], /Glama backlink/);
});

test("github-issue: opens once, skips when an issue exists, blocks without confirmations", async () => {
  const gh = new MockGitHub({ repos: {} });
  const e = entry("cline-marketplace");
  const blocked = await githubIssue(e, runCtx(gh, fakeRoot()));
  assert.equal(blocked.status, "blocked");
  const ok = { logoUrl: "https://example.com/l.png", clineInstallTested: "x", clineStableConfirmed: "x" };
  const r1 = await githubIssue(e, runCtx(gh, fakeRoot(), { ctx: ok }));
  assert.equal(r1.status, "submitted");
  const r2 = await githubIssue(e, runCtx(gh, fakeRoot(), { ctx: ok }));
  assert.equal(r2.status, "open-issue");
  assert.equal(gh.writes.length, 1);
  const dry = new MockGitHub({});
  const r3 = await githubIssue(e, runCtx(dry, fakeRoot(), { dryRun: true, ctx: ok }));
  assert.equal(r3.status, "would-open-issue");
  assert.equal(dry.writes.length, 0);
});

test("lobehub version parsing and comparison", () => {
  const html = "<table><tr><td>Version</td><td>1.2.0</td></tr></table>";
  assert.equal(parseLobehubVersion(html), "1.2.0");
  assert.ok(cmpVersion("1.2.0", "1.11.4") < 0);
  assert.equal(cmpVersion("1.11.4", "1.11.4"), 0);
});

test("CLI args: dry run is the default, --apply opts in", () => {
  assert.equal(parseArgs([]).dryRun, true);
  assert.equal(parseArgs(["--apply"]).dryRun, false);
  assert.deepEqual(parseArgs(["--only", "a,b", "--only=c"]).only, ["a", "b", "c"]);
  assert.equal(parseArgs(["--verify"]).dryRun, true);
});

test("main dry run over all entries with mocks performs no writes and writes the summary", async () => {
  const root = fakeRoot();
  const out = mkdtempSync(join(tmpdir(), "listings-main-"));
  const gh = new MockGitHub({
    repos: { "hydra-db/hydradb-mcp": {}, "docker/mcp-registry": {}, "punkpeye/awesome-mcp-servers": {}, "punkpeye/awesome-remote-mcp-servers": {}, "appcypher/awesome-mcp-servers": {}, "jaw9c/awesome-remote-mcp-servers": {}, "TensorBlock/awesome-mcp-servers": {} },
    files: {
      "hydra-db/hydradb-mcp:README.md": "readme",
      "punkpeye/awesome-mcp-servers:README.md": "### 🧠 <a name=\"knowledge--memory\"></a>Knowledge & Memory\n- [huggingface/funes](x)\n",
      "punkpeye/awesome-remote-mcp-servers:README.md": "### 🧠 <a name=\"knowledge--memory\"></a>Knowledge & Memory\n- [Hunchful](h)\n",
      "appcypher/awesome-mcp-servers:README.md": "## 🗄️ <a name=\"databases\"></a>Databases\n- a\n",
      "jaw9c/awesome-remote-mcp-servers:README.md": jaw,
      "TensorBlock/awesome-mcp-servers:docs/knowledge-management--memory.md": "## 🧠 Knowledge Management & Memory\n- a\n",
    },
  });
  const fetchImpl = mockFetch({
    "registry.modelcontextprotocol.io": { status: 404 },
    "api.mcp.github.com": { body: { servers: [] } },
    "glama.ai/mcp/connectors": { body: "<html></html>" },
    "glama.ai/mcp/servers": { body: "<button>Claim</button> HYDRA_DB_API_KEY" },
    "market.lobehub.com": { body: "<td>Version</td><td>1.2.0</td>" },
  });
  const code = await main(["--root", root, "--out", out], { gh, fetchImpl });
  assert.equal(code, 0);
  assert.equal(gh.writes.length, 0);
  const res = JSON.parse(readFileSync(join(out, "results.json"), "utf8"));
  assert.equal(res.results.length, 21);
  assert.equal(res.dryRun, true);
  assert.ok(!res.results.some((r) => r.status === "error"), JSON.stringify(res.results.filter((r) => r.status === "error")));
  assert.ok(existsSync(join(out, "summary.md")));
  assert.ok(existsSync(join(out, "forms", "mcpservers-org.md")));
  assert.ok(!existsSync(join(out, "state.json")), "dry run does not write state");
});
