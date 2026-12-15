#!/usr/bin/env node
// HydraDB MCP directory listing runner.
//
//   node listings/sync.mjs                      # dry run (default): plan only, no writes anywhere but --out
//   node listings/sync.mjs --only docker-mcp-catalog
//   node listings/sync.mjs --apply              # real submissions (needs secrets); never used in tests
//   node listings/sync.mjs --verify             # read-only checks, same as dry run for write methods
//   node listings/sync.mjs --summary-issue      # with --apply: create/update the summary issue in the source repo
//
// Exit code 1 only on unexpected errors; blocked or manual items are reported, not failed.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./lib/yaml.mjs";
import { buildContext } from "./lib/context.mjs";
import { GitHub } from "./lib/github.mjs";
import { githubPr } from "./lib/handlers/github-pr.mjs";
import { githubIssue } from "./lib/handlers/github-issue.mjs";
import { cli } from "./lib/handlers/cli.mjs";
import { registrySync, manualCheck } from "./lib/handlers/registry-sync.mjs";
import { form } from "./lib/handlers/form.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export const HANDLERS = {
  "github-pr": githubPr,
  "github-issue": githubIssue,
  cli,
  "registry-sync": registrySync,
  form,
  manual: manualCheck,
  api: async (entry) => ({ id: entry.id, method: "api", status: "manual", actions: ["api handler not configured for this directory"], manual: [`Handle ${entry.name} by hand.`] }),
};

export function parseArgs(argv) {
  const args = { dryRun: true, only: [], verify: false, summaryIssue: false, json: false };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];

    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--apply") args.dryRun = false;
    else if (a === "--verify") { args.verify = true; args.dryRun = true; }
    else if (a === "--summary-issue") args.summaryIssue = true;
    else if (a === "--json") args.json = true;
    else if (a === "--only") args.only.push(...String(argv[++i] ?? "").split(",").filter(Boolean));
    else if (a.startsWith("--only=")) args.only.push(...a.slice(7).split(",").filter(Boolean));
    else if (a === "--config") args.config = argv[++i];
    else if (a === "--state") args.state = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--root") args.root = argv[++i];
    else if (a === "--registry-name") args.registryName = argv[++i];
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error(`unknown argument ${a}`);
  }

  return args;
}

export function loadConfig(path) {
  const cfg = parseYaml(readFileSync(path, "utf8"));
  const ids = new Set();
  const methods = new Set(Object.keys(HANDLERS));

  for (const d of cfg.directories ?? []) {
    if (!d.id) throw new Error("directory entry without id");

    if (ids.has(d.id)) throw new Error(`duplicate directory id ${d.id}`);
    ids.add(d.id);

    if (!methods.has(d.method)) throw new Error(`${d.id}: unknown method ${d.method}`);
  }

  return cfg;
}

function gitHead(root) {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

export function loadState(path) {
  if (path && existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));

  return { version: 1, directories: {} };
}

export function summaryMarkdown({ ctx, results, dryRun, warnings, entries }) {
  const byId = Object.fromEntries(entries.map((e) => [e.id, e]));
  const lines = [];
  lines.push(`## MCP directory listings for ${ctx.npmPackage} ${ctx.version}`, "");
  lines.push(`Registry name: \`${ctx.registryName}\`. Mode: ${dryRun ? "dry run (nothing submitted)" : "apply"}.`, "");

  if (warnings.length) lines.push(...warnings.map((w) => `- warning: ${w}`), "");
  lines.push("| # | Directory | Method | Automation | Status | Detail |", "| --- | --- | --- | --- | --- | --- |");

  for (const r of results) {
    const e = byId[r.id];
    const detail = (r.url ? `${r.url} ` : "") + (r.actions ?? []).join("; ");
    lines.push(`| ${e.checklist_item ?? ""} | ${e.name} | ${e.method} | ${e.automation ?? ""} | ${r.status} | ${detail.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")} |`);
  }

  const manual = results.flatMap((r) => (r.manual ?? []).map((m) => `- [ ] **${byId[r.id].name}**: ${m}`));
  lines.push("", "### Manual steps remaining", "");
  lines.push(...(manual.length ? manual : ["- none"]));
  lines.push("");

  return lines.join("\n");
}

export async function main(argv, overrides = {}) {
  const args = parseArgs(argv);

  if (args.help) {
    console.log("usage: node listings/sync.mjs [--dry-run|--apply] [--verify] [--only id[,id]] [--config f] [--state f] [--out dir] [--root dir] [--registry-name name] [--summary-issue] [--json]");

    return 0;
  }

  const listingsDir = overrides.listingsDir ?? here;
  const root = resolve(args.root ?? overrides.root ?? resolve(listingsDir, ".."));
  const cfg = loadConfig(resolve(args.config ?? resolve(listingsDir, "directories.yaml")));
  const settings = cfg.settings ?? {};
  const outDir = resolve(args.out ?? resolve(root, settings.out_dir ?? "listings-out"));
  const statePath = resolve(args.state ?? resolve(outDir, "state.json"));
  mkdirSync(outDir, { recursive: true });
  const state = loadState(statePath);
  state.directories ??= {};

  const { ctx, warnings } = buildContext({ root, listingsDir, settings, registryNameOverride: args.registryName ?? process.env.LISTINGS_REGISTRY_NAME });
  const dryRun = args.dryRun;
  const token = process.env.LISTINGS_GITHUB_TOKEN || (dryRun ? process.env.GITHUB_TOKEN || "" : "");

  if (!dryRun && !process.env.LISTINGS_GITHUB_TOKEN) warnings.push("LISTINGS_GITHUB_TOKEN is not set; GitHub submissions cannot run");
  const gh = overrides.gh ?? new GitHub({ token, allowWrites: !dryRun });

  // Fill in the bot account name from its token, so issue lookups can tell our issues from others.
  if (!settings.pr_account && process.env.LISTINGS_GITHUB_TOKEN) {
    try {
      settings.pr_account = await gh.login();
    } catch (e) {
      warnings.push(`could not read the bot account login: ${e.message}`);
    }
  }

  let entries = cfg.directories;

  if (args.only.length) {
    const unknown = args.only.filter((id) => !entries.some((e) => e.id === id));

    if (unknown.length) throw new Error(`unknown --only id(s): ${unknown.join(", ")}`);
    entries = entries.filter((e) => args.only.includes(e.id));
  }

  if (args.verify) entries = entries.filter((e) => ["registry-sync", "manual"].includes(e.method) || e.version_update);

  const run = { gh, ctx, settings, dryRun, listingsDir, state, outDir, fetchImpl: overrides.fetchImpl ?? fetch, exec: overrides.exec };
  const results = [];

  for (const entry of entries) {
    try {
      results.push(await HANDLERS[entry.method](entry, run));
    } catch (e) {
      results.push({ id: entry.id, method: entry.method, status: "error", actions: [e.message] });
    }
  }

  const summary = summaryMarkdown({ ctx, results, dryRun, warnings, entries });
  writeFileSync(resolve(outDir, "summary.md"), summary);
  writeFileSync(resolve(outDir, "results.json"), JSON.stringify({ version: ctx.version, registryName: ctx.registryName, dryRun, warnings, results }, null, 2) + "\n");

  if (!dryRun) {
    // lastRun is what listings/gate.sh compares the next release against.
    // Only a successful run over all directories moves it forward, so a
    // partial (--only) or failed run cannot make the next release skip.
    const failed = results.some((r) => r.status === "error");

    if (!args.only.length && !failed) {
      const sha = gitHead(root);
      state.lastRun = { version: ctx.version, at: new Date().toISOString() };

      if (sha) state.lastRun.sha = sha;
    }

    writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
  }

  if (args.json) console.log(JSON.stringify(results, null, 2));
  else {
    console.log(`HydraDB MCP listings: ${ctx.npmPackage} ${ctx.version}, registry name ${ctx.registryName}, ${dryRun ? "DRY RUN" : "APPLY"}`);

    for (const w of warnings) console.log(`  warning: ${w}`);

    for (const r of results) {
      console.log(`\n[${r.id}] ${r.method} -> ${r.status}`);

      for (const a of r.actions ?? []) console.log(`    - ${a}`);
    }

    console.log(`\nSummary written to ${resolve(outDir, "summary.md")}`);

    if (gh.writes.length) console.log(`GitHub writes performed: ${gh.writes.length}`);
    else console.log("GitHub writes performed: 0");
  }

  if (args.summaryIssue && !dryRun) {
    // The summary issue lives in this repo. Use the workflow token, since the
    // submission token may only have access to public repos elsewhere.
    const summaryGh = overrides.summaryGh ?? (process.env.GITHUB_TOKEN ? new GitHub({ token: process.env.GITHUB_TOKEN, allowWrites: true }) : gh);
    await upsertSummaryIssue(summaryGh, settings, summary);
  }

  return results.some((r) => r.status === "error") ? 1 : 0;
}

export async function upsertSummaryIssue(gh, settings, summary) {
  const repo = settings.source_repo;
  const title = settings.summary_issue_title;
  const issues = await gh.openIssues(repo);
  const existing = issues.find((i) => i.title === title && !i.pull_request);

  if (existing) {
    const u = await gh.request("PATCH", `/repos/${repo}/issues/${existing.number}`, { body: summary });

    if (!u.ok) throw new Error(`updating summary issue #${existing.number} on ${repo}: ${u.status}`);

    return existing.number;
  }

  const issue = await gh.createIssue(repo, { title, body: summary });

  return issue.number;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });
}
