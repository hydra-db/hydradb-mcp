// cli: LobeHub via @lobehub/market-cli (lhm), pinned to 0.0.51. The current listing is read from
// the public marketplace page; the update uses credentials saved by a one-time
// browser login (LOBEHUB_USER_CREDENTIALS, restored to ~/.lobehub-market/).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { execFile } from "node:child_process";
import { render } from "../context.mjs";

export function parseLobehubVersion(html) {
  // Only a version written right after the "Version" label counts, so other
  // numbers on the page (for example an MCP spec date) are not read as it.
  const text = html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
  const m = text.match(/\bVersion\b[\s:|]*v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);

  return m ? m[1] : null;
}

function cmpVersion(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);

  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }

  return 0;
}

// The CLI only needs PATH and HOME (credentials live in ~/.lobehub-market).
const cliEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME });

const run = (cmd, args, opts = {}) =>
  new Promise((res) => execFile(cmd, args, { timeout: 180000, env: cliEnv(), ...opts }, (err, stdout, stderr) => res({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));

export async function cli(entry, run_) {
  const { ctx, dryRun, listingsDir, state, outDir, fetchImpl = fetch, exec = run } = run_;
  const result = { id: entry.id, method: entry.method, actions: [], status: "planned" };
  const manifest = render(readFileSync(resolve(listingsDir, entry.template), "utf8"), ctx);
  JSON.parse(manifest);
  const dir = resolve(outDir, "lobehub");
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, "lhm.plugin.json"), manifest);
  result.preview = { file: "lobehub/lhm.plugin.json", content: manifest };

  let current = null;

  try {
    const res = await fetchImpl(entry.target, { headers: { "User-Agent": "hydradb-mcp-listings" } });

    if (res.ok) current = parseLobehubVersion(await res.text());
  } catch (e) {
    result.actions.push(`could not read the LobeHub listing: ${e.message}`);
  }

  result.currentVersion = current;

  if (current && cmpVersion(current, ctx.version) >= 0) {
    result.status = "up-to-date";
    result.actions.push(`skip: LobeHub lists ${current} (>= ${ctx.version})`);

    return result;
  }

  result.actions.push(`LobeHub lists ${current ?? "unknown"}; target ${ctx.version}`);
  result.actions.push(`would run: npx -y @lobehub/market-cli@0.0.51 auth status --output json`);
  result.actions.push(`would run: npx -y @lobehub/market-cli@0.0.51 plugin update --dir ${dir}`);
  result.status = "would-update";

  if (!process.env.LOBEHUB_USER_CREDENTIALS && !dryRun) {
    result.status = "blocked";
    result.actions.push("blocked: LOBEHUB_USER_CREDENTIALS is not set (one-time 'lhm login' + 'lhm github connect' by a person)");
    result.manual = ["Run 'lhm login' and 'lhm github connect' once, claim the listing, store ~/.lobehub-market/user-credentials.json as LOBEHUB_USER_CREDENTIALS."];

    return result;
  }

  if (!process.env.LOBEHUB_USER_CREDENTIALS) {
    result.actions.push("note: LOBEHUB_USER_CREDENTIALS not set; a real run would stop here until the one-time login is done");
  }

  if (dryRun) return result;

  const auth = await exec("npx", ["-y", "@lobehub/market-cli@0.0.51", "auth", "status", "--output", "json"]);

  if (auth.code !== 0) {
    result.status = "blocked";
    result.actions.push(`blocked: lhm auth status failed: ${(auth.stderr || auth.stdout).slice(0, 200)}`);

    return result;
  }

  const upd = await exec("npx", ["-y", "@lobehub/market-cli@0.0.51", "plugin", "update", "--dir", dir]);

  if (upd.code !== 0) {
    result.status = "error";
    result.actions.push(`lhm plugin update failed: ${(upd.stderr || upd.stdout).slice(0, 300)}`);

    return result;
  }

  result.status = "submitted";
  result.actions.push(`updated LobeHub to ${ctx.version}`);
  state.directories[entry.id] = { version: ctx.version, status: "submitted", at: new Date().toISOString() };

  return result;
}

export { cmpVersion };
