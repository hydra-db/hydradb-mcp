import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, main, upsertSummaryIssue } from "../sync.mjs";
import { buildContext } from "../lib/context.mjs";
import { GitHub } from "../lib/github.mjs";
import { githubPr } from "../lib/handlers/github-pr.mjs";
import { registrySync } from "../lib/handlers/registry-sync.mjs";
import { MockGitHub, mockFetch } from "./mock-github.mjs";

const listingsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const cfg = loadConfig(join(listingsDir, "directories.yaml"));

const entry = (id) => cfg.directories.find((d) => d.id === id);

function fakeRoot() {
  const root = mkdtempSync(join(tmpdir(), "listings-review-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@hydradb/mcp", version: "1.11.4", mcpName: "com.hydradb/mcp" }));
  writeFileSync(join(root, "server.json"), readFileSync(join(listingsDir, "..", "server.json")));

  return root;
}

function runCtx(gh, extra = {}) {
  const { ctx } = buildContext({ root: fakeRoot(), listingsDir, settings: cfg.settings });

  return { gh, ctx: { ...ctx, logoUrl: "https://example.com/logo.png" }, settings: { ...cfg.settings, pr_account: "hydradb-listings-bot" }, dryRun: false, listingsDir, state: { directories: {} }, outDir: mkdtempSync(join(tmpdir(), "listings-review-out-")), ...extra };
}

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });

test("fork names differ for upstream repos with the same name, and the fork is created with that name", async () => {
  assert.equal(GitHub.forkName("punkpeye/awesome-remote-mcp-servers", "bot"), "bot/punkpeye-awesome-remote-mcp-servers");
  assert.notEqual(GitHub.forkName("punkpeye/awesome-remote-mcp-servers", "bot"), GitHub.forkName("jaw9c/awesome-remote-mcp-servers", "bot"));
  assert.notEqual(GitHub.forkName("punkpeye/awesome-mcp-servers", "bot"), GitHub.forkName("TensorBlock/awesome-mcp-servers", "bot"));
  const calls = [];

  const gh = new GitHub({
    allowWrites: true,
    fetchImpl: async (url, opts) => {
      calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined });

      if (opts.method === "GET" && url.endsWith("/repos/jaw9c/awesome-remote-mcp-servers")) return json(200, { name: "awesome-remote-mcp-servers", default_branch: "main" });

      if (opts.method === "GET") return json(404, {});

      return json(202, {});
    },
  });

  const f = await gh.ensureFork("jaw9c/awesome-remote-mcp-servers", "bot");
  assert.equal(f.fork, "bot/jaw9c-awesome-remote-mcp-servers");
  const post = calls.find((c) => c.method === "POST");
  assert.equal(post.body.name, "jaw9c-awesome-remote-mcp-servers");
});

test("PR history lookup searches only our account's PRs, whatever the upstream PR count", async () => {
  const urls = [];

  const gh = new GitHub({
    fetchImpl: async (url) => {
      urls.push(url);

      if (url.includes("/search/issues")) {
        const q = new URL(url).searchParams.get("q");
        assert.match(q, /repo:punkpeye\/awesome-mcp-servers is:pr author:bot/);

        return json(200, { total_count: 2, incomplete_results: false, items: [{ number: 7 }, { number: 9 }] });
      }

      if (url.endsWith("/pulls/7")) return json(200, { number: 7, state: "closed", head: { ref: "hydradb-mcp-1.11.3", user: { login: "bot" } } });

      if (url.endsWith("/pulls/9")) return json(200, { number: 9, state: "open", head: { ref: "other-branch", user: { login: "bot" } } });

      return json(404, {});
    },
  });

  const prs = await gh.pullsFromOwner("punkpeye/awesome-mcp-servers", "bot", "hydradb-mcp-");
  assert.equal(prs.length, 1);
  assert.equal(prs[0].number, 7);
  assert.ok(!urls.some((u) => u.includes("/pulls?")));
});

test("issue search reads every page and fails on incomplete results", async () => {
  const gh = new GitHub({
    fetchImpl: async (url) => {
      const page = Number(new URL(url).searchParams.get("page"));
      const items = page === 1 ? Array.from({ length: 100 }, (_, i) => ({ number: i })) : [{ number: 500, title: "HydraDB" }];

      return json(200, { total_count: 101, incomplete_results: false, items });
    },
  });

  assert.equal((await gh.searchIssues("cline/mcp-marketplace", '"hydradb" is:issue')).length, 101);
  const bad = new GitHub({ fetchImpl: async () => json(200, { total_count: 1, incomplete_results: true, items: [] }) });
  await assert.rejects(() => bad.searchIssues("cline/mcp-marketplace", "x"), /incomplete/);
});

// Mock whose files depend on the ref, so the PR branch can differ from upstream.
class BranchMock extends MockGitHub {
  constructor(opts) { super(opts); this.refFiles = {}; }
  async file(full, path, ref) {
    const k = `${full}:${path}@${ref}`;

    if (k in this.refFiles) return { content: this.refFiles[k], sha: "sha-" + k };

    return super.file(full, path);
  }
}

const jaw = "| Name | Category | URL | Authentication | Maintainer |\n|------|---|---|---|---|\n| Instant | S | x | y | z |\n";

test("rerun on an open list PR keeps a maintainer edit on the PR branch", async () => {
  const up = "jaw9c/awesome-remote-mcp-servers";
  const gh = new BranchMock({ repos: { [up]: {} }, files: { [`${up}:README.md`]: jaw } });
  const run = runCtx(gh);
  assert.equal((await githubPr(entry("awesome-jaw9c"), run)).status, "submitted");
  const fork = "hydradb-listings-bot/jaw9c-awesome-remote-mcp-servers";
  const ours = gh.files[`${fork}:README.md`];
  // Maintainer removes our row and adds a note elsewhere on the branch.
  gh.refFiles[`${fork}:README.md@hydradb-mcp-1.11.4`] = jaw + "\nMaintainer note.\n";
  const before = gh.writes.length;
  const r = await githubPr(entry("awesome-jaw9c"), run);
  assert.equal(r.status, "needs-human");
  assert.equal(gh.writes.slice(before).filter((w) => w.method === "PUT" || w.method === "PATCH").length, 0);
  // Maintainer keeps our row but edits the title and adds a note: no write either.
  gh.refFiles[`${fork}:README.md@hydradb-mcp-1.11.4`] = ours + "\nMaintainer note.\n";
  gh.pulls[up][0].title = "Renamed by maintainer";
  const r2 = await githubPr(entry("awesome-jaw9c"), run);
  assert.equal(r2.status, "open-pr");
  assert.equal(gh.writes.slice(before).filter((w) => w.method === "PUT" || w.method === "PATCH").length, 0);
  assert.ok(ours.includes("| HydraDB |"));
});

test("rerun on an open Docker PR does not overwrite a file edited on the branch", async () => {
  const up = "docker/mcp-registry";
  const gh = new BranchMock({ repos: { [up]: {} }, files: {} });
  const run = runCtx(gh);
  assert.equal((await githubPr(entry("docker-mcp-catalog"), run)).status, "submitted");
  const fork = "hydradb-listings-bot/docker-mcp-registry";
  gh.refFiles[`${fork}:servers/hydradb/readme.md@hydradb-mcp-1.11.4`] = "# Edited by Docker\n";
  const before = gh.writes.length;
  const r = await githubPr(entry("docker-mcp-catalog"), run);
  assert.equal(r.status, "needs-human");
  assert.equal(gh.writes.slice(before).filter((w) => w.method === "PUT").length, 0);
});

test("GitHub MCP Registry match uses the exact registry name", async () => {
  const { ctx } = buildContext({ root: fakeRoot(), listingsDir, settings: cfg.settings });

  const run = {
    ctx, settings: cfg.settings, gh: new MockGitHub({}),
    fetchImpl: mockFetch({
      "registry.modelcontextprotocol.io": { status: 404 },
      "api.mcp.github.com": { body: { servers: [
        { server: { name: "io.github.someone/hydradb-helper", description: "works with hydradb" } },
        { server: { name: "com.hydradb/mcp", version: "1.11.4" } },
      ] } },
    }),
  };

  const r = await registrySync(entry("github-mcp-registry"), run);
  assert.equal(r.status, "up-to-date");

  const onlyOther = await registrySync(entry("github-mcp-registry"), { ...run, fetchImpl: mockFetch({
    "registry.modelcontextprotocol.io": { status: 404 },
    "api.mcp.github.com": { body: { servers: [{ server: { name: "io.github.someone/hydradb-helper" } }] } },
  }) });

  assert.equal(onlyOther.status, "waiting-registry");
});

test("summary issue: finds it past the first page, fails on a failed read or update", async () => {
  const settings = cfg.settings;
  const title = settings.summary_issue_title;
  const first = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, title: "other" }));
  const patches = [];

  const gh = {
    async openIssues() { return [...first, { number: 900, title }]; },
    async request(_method, path) { patches.push(path);

 return { ok: true, status: 200 }; },
    async createIssue() { throw new Error("should not create"); },
  };

  assert.equal(await upsertSummaryIssue(gh, settings, "body"), 900);
  const badUpdate = { ...gh, async request() { return { ok: false, status: 403 }; } };
  await assert.rejects(() => upsertSummaryIssue(badUpdate, settings, "body"), /updating summary issue #900/);
  const badRead = { async openIssues() { throw new Error("listing issues on x: 500"); } };
  await assert.rejects(() => upsertSummaryIssue(badRead, settings, "body"), /listing issues/);
});

test("apply run writes the summary issue with the workflow token client", async () => {
  const out = mkdtempSync(join(tmpdir(), "listings-review-summary-"));
  const submit = new MockGitHub({ repos: {} });
  const summary = new MockGitHub({ repos: {} });
  await main(["--apply", "--summary-issue", "--only", "smithery", "--root", fakeRoot(), "--out", out, "--state", join(out, "state.json")], {
    gh: submit,
    summaryGh: summary,
    fetchImpl: mockFetch({}),
  });
  assert.equal(summary.writes.filter((w) => w.path.endsWith("/issues")).length, 1);
  assert.equal(submit.writes.length, 0);
});
