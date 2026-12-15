import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, main } from "../sync.mjs";
import { buildContext } from "../lib/context.mjs";
import { registrySync } from "../lib/handlers/registry-sync.mjs";
import { MockGitHub, mockFetch } from "./mock-github.mjs";

const listingsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const cfg = loadConfig(join(listingsDir, "directories.yaml"));

const entry = (id) => cfg.directories.find((d) => d.id === id);

function setup() {
  const root = mkdtempSync(join(tmpdir(), "listings-registry-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@hydradb/mcp", version: "1.11.4", mcpName: "com.hydradb/mcp" }));
  writeFileSync(join(root, "server.json"), readFileSync(join(listingsDir, "..", "server.json")));
  const { ctx } = buildContext({ root, listingsDir, settings: cfg.settings });

  return { root, ctx };
}

const registryBody = (version) => ({ server: { name: "com.hydradb/mcp", version }, _meta: { "io.modelcontextprotocol.registry/official": { status: "active" } } });

async function check(id, routes) {
  const { ctx } = setup();
  const run = { ctx, settings: cfg.settings, fetchImpl: mockFetch(routes), gh: new MockGitHub({ repos: {} }) };

  return registrySync(entry(id), run);
}

test("official registry: npm has the new version but the manual registry publish has not happened -> pending, not an error", async () => {
  const notListed = await check("official-registry", {
    "registry.modelcontextprotocol.io": { status: 404 },
    "registry.npmjs.org": { body: { version: "1.11.4" } },
  });

  assert.equal(notListed.status, "waiting-manual-publish");
  assert.ok(notListed.actions.some((a) => a.includes("waiting for manual registry publish")));
  assert.equal(notListed.manual.length, 1);

  const stale = await check("official-registry", {
    "registry.modelcontextprotocol.io": { body: registryBody("1.11.3") },
    "registry.npmjs.org": { body: { version: "1.11.4" } },
  });

  assert.equal(stale.status, "waiting-manual-publish");
  assert.match(stale.actions[0], /registry has 1\.11\.3/);
});

test("official registry: not listed and not on npm yet -> not-listed; listed current version -> up-to-date", async () => {
  const noNpm = await check("official-registry", {
    "registry.modelcontextprotocol.io": { status: 404 },
    "registry.npmjs.org": { status: 404 },
  });

  assert.equal(noNpm.status, "not-listed");

  const current = await check("official-registry", {
    "registry.modelcontextprotocol.io": { body: registryBody("1.11.4") },
  });

  assert.equal(current.status, "up-to-date");
});

test("entries that depend on the Official Registry wait instead of erroring while it is not published", async () => {
  const routes = {
    "registry.modelcontextprotocol.io": { status: 404 },
    "registry.npmjs.org": { body: { version: "1.11.4" } },
    "api.mcp.github.com": { body: { servers: [] } },
    "glama.ai/mcp/connectors": { body: "<html></html>" },
  };

  assert.equal((await check("github-mcp-registry", routes)).status, "waiting-registry");
  assert.equal((await check("glama-connector", routes)).status, "waiting-registry");
  assert.equal((await check("pulsemcp", routes)).status, "waiting-registry");
});

test("a full run while the registry publish is pending exits 0 and lists the manual publish step", async () => {
  const { root } = setup();
  const out = mkdtempSync(join(tmpdir(), "listings-registry-out-"));

  const gh = new MockGitHub({
    repos: { "hydra-db/hydradb-mcp": {}, "docker/mcp-registry": {}, "punkpeye/awesome-mcp-servers": {}, "punkpeye/awesome-remote-mcp-servers": {}, "appcypher/awesome-mcp-servers": {}, "jaw9c/awesome-remote-mcp-servers": {}, "TensorBlock/awesome-mcp-servers": {} },
    files: { "hydra-db/hydradb-mcp:README.md": "readme" },
  });

  const code = await main(["--root", root, "--out", out, "--only", "official-registry,github-mcp-registry,glama-connector,pulsemcp"], {
    gh,
    fetchImpl: mockFetch({
      "registry.modelcontextprotocol.io": { status: 404 },
      "registry.npmjs.org": { body: { version: "1.11.4" } },
      "api.mcp.github.com": { body: { servers: [] } },
      "glama.ai/mcp/connectors": { body: "<html></html>" },
    }),
  });

  assert.equal(code, 0);
  const res = JSON.parse(readFileSync(join(out, "results.json"), "utf8"));
  assert.ok(!res.results.some((r) => r.status === "error"), JSON.stringify(res.results));
  assert.equal(res.results.find((r) => r.id === "official-registry").status, "waiting-manual-publish");
  assert.match(readFileSync(join(out, "summary.md"), "utf8"), /manual registry publish/);
  assert.equal(gh.writes.length, 0);
});
