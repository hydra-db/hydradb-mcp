// github-issue: open one submission issue per directory, never twice.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, missingVars } from "../context.mjs";
import { hasMarker } from "../insert.mjs";

export async function githubIssue(entry, run) {
  const { gh, ctx, settings, dryRun, listingsDir, state } = run;
  const repo = entry.target.repo;
  const result = { id: entry.id, method: entry.method, actions: [], status: "planned" };
  const body = render(readFileSync(resolve(listingsDir, entry.template), "utf8"), ctx);
  const title = render(entry.issue_title, ctx);
  result.preview = { title, body };

  const missing = missingVars(entry.requires ?? [], ctx);

  if (entry.id === "cline-marketplace" && (ctx.clineInstallTested !== "x" || ctx.clineStableConfirmed !== "x")) {
    missing.push("cline install-test confirmation");
  }

  if (missing.length) {
    result.status = "blocked";
    result.missing = missing;
    result.actions.push(`blocked: missing ${missing.join(", ")}`);
  }

  // Already in the marketplace catalog?
  if (entry.catalog_path) {
    const cat = await gh.file(repo, entry.catalog_path);

    if (cat && hasMarker(cat.content, entry.listed_marker)) {
      result.status = "listed";
      result.actions.push(`skip: already in ${repo}/${entry.catalog_path}`);

      return result;
    }
  }

  const found = await gh.searchIssues(repo, `"${entry.listed_marker}" is:issue`);
  const marker = entry.listed_marker.toLowerCase();
  // Only issues opened by our account count as ours.
  const owner = (settings.pr_account || "").toLowerCase();

  const ours = found.filter((i) =>
    (!owner || (i.user?.login ?? "").toLowerCase() === owner) &&
    hasMarker(((i.title ?? "") + "\n" + (i.body ?? "")).toLowerCase(), marker));

  const openIssue = ours.find((i) => i.state === "open");
  const closedIssue = ours.find((i) => i.state === "closed");

  if (openIssue) {
    result.status = "open-issue";
    result.url = openIssue.html_url;
    result.actions.push(`skip: submission issue already open #${openIssue.number} (${openIssue.html_url})`);

    return result;
  }

  if (closedIssue) {
    result.status = "needs-human";
    result.url = closedIssue.html_url;
    result.actions.push(`earlier issue #${closedIssue.number} is closed (${closedIssue.state_reason ?? "unknown"}); check whether it was accepted or rejected`);
    result.manual = [`Review closed issue #${closedIssue.number} on ${repo}.`];

    return result;
  }

  result.actions.push(`would open issue "${title}" on ${repo}`);

  if (result.status !== "blocked") result.status = "would-open-issue";

  if (dryRun || result.status === "blocked") return result;

  const issue = await gh.createIssue(repo, { title, body, labels: entry.labels });
  result.status = "submitted";
  result.url = issue.html_url;
  result.actions.push(`opened issue #${issue.number}`);
  state.directories[entry.id] = { version: ctx.version, status: "submitted", url: issue.html_url, at: new Date().toISOString() };

  return result;
}
