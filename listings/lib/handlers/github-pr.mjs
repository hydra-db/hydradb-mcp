// github-pr: fork if needed, branch <prefix><version>, insert the entry
// idempotently, open or update the PR. Skips when the entry is already on the
// upstream default branch or a PR from our account was merged.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, missingVars } from "../context.mjs";
import { writeFileSync, mkdirSync } from "node:fs";
import { insertEntry, hasMarker } from "../insert.mjs";
import { GitHub } from "../github.mjs";

// Remember what we wrote, so a later rerun can tell our files from maintainer edits.
function recordWritten(state, entry, ctx, changes, url, status) {
  const written = { ...state.directories[entry.id]?.written };

  for (const c of changes) written[c.path] = c.content;
  state.directories[entry.id] = { version: ctx.version, status, url, at: new Date().toISOString(), written };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function planFiles(entry, ctx, listingsDir, upstreamFile) {
  const read = (p) => readFileSync(resolve(listingsDir, p), "utf8");

  if (entry.files) {
    const out = [];

    for (const [name, tpl] of Object.entries(entry.files)) {
      out.push({ path: `${entry.target.path}/${name}`, content: render(read(tpl), ctx) });
    }

    return { kind: "files", files: out };
  }

  const rendered = render(read(entry.template), ctx);

  return { kind: "insert", path: entry.target.path, rendered, upstreamFile };
}

export async function githubPr(entry, run) {
  const { gh, ctx, settings, dryRun, listingsDir, state } = run;
  const upstream = entry.target.repo;
  const result = { id: entry.id, method: entry.method, actions: [], status: "planned" };

  // 1. Requirements (logo URL, Glama connector, ...).
  const _tplText = entry.files
    ? Object.values(entry.files).map((p) => readFileSync(resolve(listingsDir, p), "utf8")).join("\n")
    : readFileSync(resolve(listingsDir, entry.template), "utf8");

  const bodyTpl = entry.pr_body ? readFileSync(resolve(listingsDir, entry.pr_body), "utf8") : "";
  const missing = missingVars(entry.requires ?? [], ctx);

  if (entry.id === "awesome-punkpeye") {
    const readme = await gh.file(settings.source_repo, "README.md");

    if (!readme?.content.includes(`glama.ai/mcp/servers/${ctx.repoSlug}`)) {
      result.status = "blocked";
      result.actions.push("blocked: the repo README has no Glama backlink yet (required by this list)");
      result.manual = ["Add the Glama badge to the hydra-db/hydradb-mcp README (needs repo write)."];

      return result;
    }
  }

  if (missing.length) {
    result.status = "blocked";
    result.missing = missing;
    result.actions.push(`blocked: missing ${missing.join(", ")}`);
  }

  // 2. Already listed upstream?
  const up = await gh.repo(upstream);

  if (up.archived) {
    result.status = "unavailable";
    result.actions.push(upstream + " is archived (read-only); PRs cannot be opened");

    return result;
  }

  const base = up.default_branch;
  let listed = false;

  if (entry.files) {
    listed = await gh.pathExists(upstream, entry.listed_marker, base);
  } else {
    const f = await gh.file(upstream, entry.target.path, base);
    listed = !!f && hasMarker(f.content, entry.listed_marker);
  }

  if (listed) {
    result.status = "listed";
    result.actions.push(`skip: already present on ${upstream}@${base}`);

    return result;
  }

  // 3. Existing PRs from our account.
  // The Actions token cannot call /user, so look up the login only with the bot token.
  let owner = settings.pr_account || "";

  if (!owner && process.env.LISTINGS_GITHUB_TOKEN) {
    try {
      owner = await gh.login();
    } catch (e) {
      if (!dryRun) throw e;
      result.actions.push(`could not read the bot account login (${e.message}); earlier PRs not checked`);
    }
  } else if (!owner) {
    result.actions.push("bot account unknown (no LISTINGS_GITHUB_TOKEN); earlier PRs not checked");
  }

  const prefix = settings.branch_prefix || "hydradb-mcp-";
  const branch = `${prefix}${ctx.version}`;
  let prs = [];

  if (owner) prs = await gh.pullsFromOwner(upstream, owner, prefix);
  const merged = prs.find((p) => p.merged_at);

  if (merged) {
    result.status = "merged";
    result.actions.push(`skip: PR #${merged.number} from ${owner} was merged`);

    return result;
  }

  const open = prs.find((p) => p.state === "open");
  const closed = prs.find((p) => p.state === "closed" && !p.merged_at);

  // 4. Compute the change against upstream.
  const body = bodyTpl ? render(bodyTpl, ctx) : "";
  const title = render(entry.pr_title, ctx);
  const changes = [];

  if (entry.files) {
    const plan = await planFiles(entry, ctx, listingsDir);

    for (const f of plan.files) {
      const cur = await gh.file(upstream, f.path, base);

      if (!cur || cur.content !== f.content) changes.push({ ...f, sha: cur?.sha, before: cur?.content ?? null });
    }
  } else {
    const cur = await gh.file(upstream, entry.target.path, base);

    if (!cur) throw new Error(`${upstream}/${entry.target.path} not found`);
    const rendered = render(readFileSync(resolve(listingsDir, entry.template), "utf8"), ctx);
    const noNewline = !cur.content.endsWith("\n");
    const ins = insertEntry(noNewline ? cur.content + "\n" : cur.content, entry.insert, entry.listed_marker, rendered);

    if (noNewline && ins.changed && ins.text.endsWith("\n")) ins.text = ins.text.slice(0, -1);
    result.preview = { path: entry.target.path, reason: ins.reason, entry: rendered };

    if (ins.changed) changes.push({ path: entry.target.path, content: ins.text, sha: cur.sha, before: cur.content });
  }

  if (entry.files) result.preview = { files: changes.map((c) => ({ path: c.path, content: c.content })) };
  // Save the planned file contents so a person can review the diff before approving.
  const pdir = resolve(run.outDir, "prs", entry.id);
  mkdirSync(pdir, { recursive: true });

  for (const c of changes) {
    const dest = resolve(pdir, c.path.replace(/\//g, "__"));
    writeFileSync(dest, c.content);

    if (c.before !== null) writeFileSync(dest + ".before", c.before);
  }

  writeFileSync(resolve(pdir, "pr.md"), `# ${title}\n\nTarget: ${upstream}\n\n${body}\n`);

  if (changes.length) result.actions.push(`planned content saved under prs/${entry.id}/`);

  const fork = owner ? GitHub.forkName(upstream, owner) : `<pr-account>/${upstream.replace("/", "-")}`;
  result.branch = branch;

  if (open) {
    result.actions.push(`found open PR #${open.number} (${open.html_url})`);

    if (open.head.ref === branch) {
      result.actions.push(dryRun ? `would check ${fork}:${branch} and update it only if the content differs` : `check ${fork}:${branch}`);
    } else {
      result.actions.push(`would push the ${ctx.version} content to the open PR branch ${open.head.ref} (no second PR)`);
    }

    result.status = result.status === "blocked" ? "blocked" : "open-pr";
  } else {
    if (closed) result.actions.push(`note: earlier PR #${closed.number} was closed without merge; a human should check why before reopening`);
    result.actions.push(`would fork ${upstream} to ${fork} if no fork exists`);
    result.actions.push(`would create branch ${branch} on ${fork} from ${upstream}@${base}`);

    for (const c of changes) result.actions.push(`would ${c.before === null ? "add" : "edit"} ${c.path}`);
    result.actions.push(`would open PR "${title}" from ${owner || "<pr-account>"}:${branch} to ${upstream}:${base}`);

    if (result.status !== "blocked") result.status = "would-open-pr";
  }

  if (dryRun || result.status === "blocked" || (closed && !open)) {
    if (closed && !open) { result.status = "needs-human"; result.manual = [`Check closed PR #${closed.number} on ${upstream} before resubmitting.`]; }

    return result;
  }

  // 5. Real run.
  const f = await gh.ensureFork(upstream, owner);

  if (f.pending) {
    for (let i = 0; i < 10; i++) {
      await sleep(3000);
      const r = await gh.get(`/repos/${f.fork}`);

      if (r.ok) break;
    }
  }

  const upSha = await gh.branchSha(upstream, base);

  if (!f.created) await gh.syncFork(f.fork, base);

  if (open) {
    // Keep edits that maintainers pushed to the open PR branch. List entries
    // are left alone; if our row is gone, a person decides. Whole files
    // (Docker) are replaced only if they still match what we wrote.
    const prBranch = open.head.ref;
    const prFork = open.head.repo?.full_name || f.fork;
    const written = state.directories[entry.id]?.written ?? {};
    const conflicts = [];
    const writes = [];

    // Check every file before writing any, so a conflict leaves the branch as is.
    // A whole file (Docker) is ours to replace if it matches what we last wrote,
    // what we plan to write, or the upstream file.
    for (const c of changes) {
      const cur = await gh.file(prFork, c.path, prBranch);

      if (!entry.files) {
        // Our row is already on the branch, or a maintainer removed it.
        // Either way leave the file alone; a missing row needs a person.
        if (!(cur && hasMarker(cur.content, entry.listed_marker))) conflicts.push(c.path);
      } else if (cur && cur.content !== c.content && cur.content !== c.before && cur.content !== written[c.path]) {
        conflicts.push(c.path);
      } else if (!cur || cur.content !== c.content) {
        writes.push({ ...c, sha: cur?.sha });
      }
    }

    if (!conflicts.length) {
      for (const c of writes) {
        await gh.putFile(prFork, c.path, prBranch, c.content, `Update HydraDB MCP listing for ${ctx.version}`, c.sha);
      }
    }

    if (conflicts.length) {
      result.status = "needs-human";
      result.url = open.html_url;
      result.actions.push(`PR #${open.number}: ${conflicts.join(", ")} changed on the PR branch or no longer has our entry; not overwritten`);
      result.manual = [`Review PR #${open.number} (${upstream}) and update ${conflicts.join(", ")} by hand.`];

      return result;
    }

    // Leave the PR title and body as they are; maintainers often edit them.
    result.actions.push(writes.length ? `updated PR #${open.number}` : `PR #${open.number} already up to date`);
    result.status = "open-pr";
    result.url = open.html_url;
    recordWritten(state, entry, ctx, changes, open.html_url, "open-pr");

    return result;
  }

  await gh.ensureBranch(f.fork, branch, upSha);

  for (const c of changes) {
    const cur = await gh.file(f.fork, c.path, branch);

    if (cur && cur.content === c.content) continue;
    await gh.putFile(f.fork, c.path, branch, c.content, `Add HydraDB MCP listing (${ctx.version})`, cur?.sha);
  }

  const pr = await gh.createPull(upstream, { title, body, head: `${owner}:${branch}`, base });
  result.actions.push(`opened PR #${pr.number}`);
  result.status = "submitted";
  result.url = pr.html_url;
  recordWritten(state, entry, ctx, changes, pr.html_url, "submitted");

  return result;
}
