// form: web forms and portals are never submitted by the runner. It writes a
// prefilled-answers file and a checklist entry for a person. Headless-browser
// submission is deliberately not implemented: these forms sit behind sign-ins,
// partner review or bot protection, and automated submission is not sanctioned.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { render, missingVars } from "../context.mjs";

const isString = (v) => Object.prototype.toString.call(v) === "[object String]";

const isObject = (v) => Object.prototype.toString.call(v) === "[object Object]";

function renderDeep(v, ctx) {
  if (isString(v)) return render(v, ctx);

  if (Array.isArray(v)) return v.map((x) => renderDeep(x, ctx));

  if (v && isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, renderDeep(x, ctx)]));

  return v;
}

export async function form(entry, run) {
  const { ctx, listingsDir, outDir, state } = run;
  const result = { id: entry.id, method: entry.method, actions: [], status: "manual" };
  const tpl = JSON.parse(readFileSync(resolve(listingsDir, entry.template), "utf8"));
  const filled = renderDeep(tpl, ctx);
  const missing = missingVars(entry.requires ?? [], ctx);
  const prev = state.directories?.[entry.id];
  const dir = resolve(outDir, "forms");
  mkdirSync(dir, { recursive: true });
  const jsonPath = resolve(dir, `${entry.id}.json`);
  writeFileSync(jsonPath, JSON.stringify(filled, null, 2) + "\n");
  const md = [`# ${filled.directory}`, "", `Submit at: ${filled.submitUrl}`, "", "| Field | Answer |", "| --- | --- |"];

  for (const [k, v] of Object.entries(filled.answers ?? {})) md.push(`| ${k} | ${String(v).replace(/\|/g, "\\|")} |`);

  if (filled.pluginFiles) {
    for (const [name, content] of Object.entries(filled.pluginFiles)) {
      md.push("", `## ${name}`, "", "```json", JSON.stringify(content, null, 2), "```");
    }
  }

  md.push("", "## Checklist", "", ...(filled.checklist ?? []).map((c) => `- [ ] ${c}`), "");
  writeFileSync(resolve(dir, `${entry.id}.md`), md.join("\n"));
  result.preview = { file: `forms/${entry.id}.md` };

  if (prev?.status === "submitted-manually") {
    result.status = "submitted-manually";
    result.actions.push(`marked submitted manually at version ${prev.version}; nothing to do`);

    return result;
  }

  result.actions.push(`wrote prefilled answers: forms/${entry.id}.md`);

  if (missing.length) {
    result.status = "blocked";
    result.missing = missing;
    result.actions.push(`needs ${missing.join(", ")} before a person submits`);
  }

  result.manual = [`Submit ${entry.name} by hand at ${entry.target}${missing.length ? ` (first fill ${missing.join(", ")})` : ""}.`];

  return result;
}
