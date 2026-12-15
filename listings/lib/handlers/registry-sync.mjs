import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { render } from "../context.mjs";

// registry-sync: never submits. Checks that a listing fed by the Official
// Registry (or a crawler) reflects the current version, and reports drift.
const UA = { "User-Agent": "hydradb-mcp-listings", Accept: "application/json, text/html" };

async function get(fetchImpl, url, headers = UA) {
  try {
    const res = await fetchImpl(url, { headers });
    const text = await res.text();

    return { status: res.status, ok: res.ok, text };
  } catch (e) {
    return { status: 0, ok: false, text: "", error: e.message };
  }
}

export async function officialRegistryStatus(fetchImpl, settings, ctx) {
  const base = settings.registry_url.replace(/\/$/, "");
  const name = encodeURIComponent(ctx.registryName);
  const r = await get(fetchImpl, `${base}/v0/servers/${name}/versions/latest`);

  if (r.status === 404) return { listed: false, detail: `${ctx.registryName} is not in the Official Registry` };

  if (!r.ok) return { listed: false, unknown: true, detail: `registry answered ${r.status || r.error}` };
  let version = null;
  let status = null;

  try {
    const j = JSON.parse(r.text);
    version = j.server?.version ?? null;
    const meta = j._meta ?? {};
    status = meta["io.modelcontextprotocol.registry/official"]?.status ?? null;
  } catch {}

  return { listed: true, version, status, detail: `latest listed version ${version}${status ? ` (${status})` : ""}` };
}

// Publishing to the Official MCP Registry is manual. After npm has a new
// version and before a person publishes server.json, the registry is behind.
// That is a pending human step, not an error.
export const MANUAL_PUBLISH_STEP =
  "waiting for manual registry publish: run 'mcp-publisher login http --domain hydradb.com', then 'mcp-publisher publish' (owner: TBD)";

async function npmHasVersion(fetchImpl, ctx) {
  const name = encodeURIComponent(ctx.npmPackage).replace(/^%40/, "@");
  const r = await get(fetchImpl, `https://registry.npmjs.org/${name}/${encodeURIComponent(ctx.version)}`);

  return r.ok;
}

function cmpVersion(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);

  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }

  return 0;
}

export async function registrySync(entry, run) {
  const { ctx, settings, fetchImpl = fetch } = run;
  const result = { id: entry.id, method: entry.method, actions: [], status: "planned" };
  const reg = await officialRegistryStatus(fetchImpl, settings, ctx);
  result.registry = reg;

  switch (entry.check) {
    case "official-registry": {
      if (reg.unknown) { result.status = "unknown"; result.actions.push(reg.detail); break; }

      const behind = !reg.listed || (reg.version !== ctx.version && (!reg.version || cmpVersion(reg.version, ctx.version) < 0));

      if (behind && (await npmHasVersion(fetchImpl, ctx))) {
        result.status = "waiting-manual-publish";
        result.actions.push(reg.listed ? `registry has ${reg.version}, npm and package.json have ${ctx.version}` : reg.detail);
        result.actions.push(MANUAL_PUBLISH_STEP);
        result.manual = [`Publish ${ctx.registryName} ${ctx.version} to the Official MCP Registry by hand: mcp-publisher login http --domain hydradb.com, then mcp-publisher publish (owner: TBD).`];
        break;
      }

      if (!reg.listed) {
        result.status = "not-listed";
        result.actions.push(reg.detail);
        result.actions.push(`${ctx.npmPackage}@${ctx.version} is not on npm yet; the registry can list it only after the npm publish`);
        break;
      }

      if (reg.version === ctx.version) {
        result.status = "up-to-date";
      } else {
        result.status = "stale";
        result.actions.push(`registry has ${reg.version}, package.json has ${ctx.version}`);
      }

      result.actions.push(reg.detail);
      break;
    }

    case "github-registry": {
      const r = await get(fetchImpl, `${settings.github_registry_url.replace(/\/$/, "")}/v0.1/servers?search=hydradb`);
      let servers = [];

      try { servers = JSON.parse(r.text).servers ?? []; } catch {}

      const want = ctx.registryName.toLowerCase();
      const hit = servers.find((s) => String(s.server?.name ?? s.name ?? "").toLowerCase() === want);

      if (!r.ok) { result.status = "unknown"; result.actions.push(`GitHub MCP Registry answered ${r.status || r.error}`); break; }

      if (hit) {
        const v = hit.server?.version;
        result.status = v && v !== ctx.version ? "stale" : "up-to-date";
        result.actions.push(`listed in the GitHub MCP Registry${v ? ` at ${v}` : ""}`);
        break;
      }

      result.status = "not-listed";
      result.actions.push("not in the GitHub MCP Registry");

      if (!reg.listed) {
        result.status = "waiting-registry";
        result.actions.push(`onboarding request waits until ${ctx.registryName} is published to the Official Registry (manual publish, owner TBD)`);
      } else {
        result.actions.push(`would post the onboarding comment in ${entry.onboarding_discussion.repo} discussion #${entry.onboarding_discussion.number} (a person posts it)`);

        if (entry.template && run.outDir) {
          mkdirSync(run.outDir, { recursive: true });
          writeFileSync(resolve(run.outDir, "github-onboarding.md"), render(readFileSync(resolve(run.listingsDir, entry.template), "utf8"), ctx));
          result.actions.push("draft saved to github-onboarding.md");
        }

        result.manual = ["Approve posting the GitHub onboarding comment (draft in the output folder)."];
      }

      break;
    }

    case "glama-connector": {
      const r = await get(fetchImpl, "https://glama.ai/mcp/connectors?query=hydradb", { "User-Agent": "Mozilla/5.0 hydradb-mcp-listings" });

      if (!r.ok) { result.status = "unknown"; result.actions.push(`Glama connectors answered ${r.status || r.error}`); break; }

      const ns = ctx.glamaConnectorNs && !String(ctx.glamaConnectorNs).startsWith("<") ? ctx.glamaConnectorNs : "hydradb";
      const listed = new RegExp(`mcp/connectors/(?:[^"'\\s/]+/)?${ns.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[/"'\\s?#]|$)`, "i").test(r.text);
      result.status = listed ? "listed" : reg.listed ? "not-listed" : "waiting-registry";
      result.actions.push(listed ? "Glama connector found" : `no Glama connector found${reg.listed ? " yet (Glama imports from the Official Registry hourly)" : "; it appears after the manual Official Registry publish"}`);

      if (listed) result.manual = ["One-time: claim the Glama connector and set its test profile."];
      break;
    }

    case "pulsemcp": {
      result.status = reg.listed ? "waiting-on-pulsemcp" : "waiting-registry";
      result.actions.push("PulseMCP submissions are paused; it says it will ingest Official Registry entries when it reopens");
      result.actions.push(reg.listed ? `Official Registry has ${reg.version}` : reg.detail);
      break;
    }

    default:
      result.status = "unknown";
      result.actions.push(`no check defined for ${entry.check}`);
  }

  return result;
}

export async function manualCheck(entry, run) {
  const { fetchImpl = fetch, ctx } = run;
  const result = { id: entry.id, method: entry.method, actions: [], status: "manual" };

  if (entry.check === "glama-server") {
    const r = await get(fetchImpl, `https://glama.ai/mcp/servers/${ctx.repoSlug}`, { "User-Agent": "Mozilla/5.0 hydradb-mcp-listings" });

    if (!r.ok) { result.status = "unknown"; result.actions.push(`Glama answered ${r.status || r.error}`); }
    else {
      const unclaimed = />\s*Claim\s*</.test(r.text) || /Claim this server/i.test(r.text);
      const stale = r.text.includes("HYDRA_DB_API_KEY");
      result.status = unclaimed ? "unclaimed" : "claimed";
      result.actions.push(`Glama listing is ${unclaimed ? "unclaimed" : "claimed"}${stale ? "; schema still shows legacy HYDRA_DB_* env vars" : ""}`);
    }

    result.manual = ["Claim the Glama listing (hydra-db org member), fix metadata, add glama.json and the README badge."];
  } else if (entry.check === "smithery") {
    result.status = "no-route";
    result.actions.push("Smithery has no self-publish route since 31 Oct 2026; nothing to submit");
  } else {
    result.actions.push("manual directory; see template");
  }

  return result;
}
