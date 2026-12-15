// Builds the template variables from server.json, package.json and settings.vars.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export function isPlaceholder(v) {
  return v === undefined || v === null || v === "" || /^<.*>$/.test(String(v).trim());
}

export function loadJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function buildContext({ root, settings, registryNameOverride }) {
  const pkg = loadJson(resolve(root, "package.json"));
  const serverPath = resolve(root, "server.json");
  const server = loadJson(serverPath);
  const registryName = registryNameOverride || settings.registry_name || server.name;
  const version = pkg.version || server.version;
  const repoUrl = (server.repository?.url || pkg.repository?.url || "").replace(/^git\+/, "").replace(/\.git$/, "");
  const vars = {};

  for (const [k, v] of Object.entries(settings.vars || {})) vars[k] = String(v);

  // Environment overrides for values kept out of the repo (support email, logo URL).
  if (process.env.LISTINGS_SUPPORT_EMAIL) vars.supportEmail = process.env.LISTINGS_SUPPORT_EMAIL;

  if (process.env.LISTINGS_LOGO_URL) vars.logoUrl = process.env.LISTINGS_LOGO_URL;

  const ctx = {
    ...vars,
    version,
    registryName,
    npmPackage: settings.npm_package || pkg.name,
    repoUrl,
    repoSlug: repoUrl.replace(/^https:\/\/github\.com\//, ""),
    description: vars.description || server.description,
    title: vars.title || server.title,
    glamaBacklinkUrl: `${repoUrl}#readme`,
    license: vars.license || pkg.license || "",
  };

  // JSON-quoted copies for YAML/JSON templates, so quotes or colons in a value keep the file valid.
  for (const k of ["title", "description", "logoUrl", "remoteUrl", "docsUrl", "version"]) {
    ctx[`${k}Json`] = JSON.stringify(String(ctx[k] ?? ""));
  }

  ctx.clineInstallTested = vars.clineInstallTested === "true" ? "x" : " ";
  ctx.clineStableConfirmed = vars.clineStableConfirmed === "true" ? "x" : " ";
  const warnings = [];

  if (server.name !== registryName) warnings.push(`server.json name (${server.name}) differs from settings.registry_name (${registryName})`);

  if (pkg.mcpName && pkg.mcpName !== registryName) warnings.push(`package.json mcpName (${pkg.mcpName}) differs from registry name (${registryName})`);

  if (!pkg.mcpName) warnings.push("package.json has no mcpName yet");

  if (server.version !== version) warnings.push(`server.json version (${server.version}) differs from package.json (${version}); package.json wins`);

  return { ctx, warnings, serverPath, pkg, server };
}

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

export function templateVars(text) {
  return [...new Set([...text.matchAll(PLACEHOLDER_RE)].map((m) => m[1]))];
}

export function render(text, ctx) {
  return text.replace(PLACEHOLDER_RE, (_, key) => {
    if (!(key in ctx)) throw new Error(`template uses unknown variable {{${key}}}`);

    return String(ctx[key]);
  });
}

// Which of the named variables (or variables used by the templates) are still placeholders.
export function missingVars(names, ctx) {
  return names.filter((n) => isPlaceholder(ctx[n]));
}
