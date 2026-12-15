// Idempotent markdown insertion for awesome-list style files.
// Every function returns { text, changed, reason }. If the marker is already
// present anywhere in the file, nothing changes.

function sectionBounds(lines, heading) {
  const start = lines.findIndex((l) => l.trim() === heading.trim());

  if (start < 0) throw new Error(`section heading not found: ${heading}`);
  const level = heading.match(/^#+/)[0].length;
  let end = lines.length;

  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#+)\s/);

    if (m && m[1].length <= level) { end = i; break; }
  }

  return { start, end };
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function listKey(line) {
  const m = line.match(/^- \[([^\]]+)\]/);

  return m ? m[1] : null;
}

// True if marker occurs and is not the start of a longer name, so
// "hydra-db/hydradb-mcp" does not match "hydra-db/hydradb-mcp-foo".
export function hasMarker(text, marker) {
  if (!marker) return false;

  for (let i = text.indexOf(marker); i !== -1; i = text.indexOf(marker, i + 1)) {
    const next = text[i + marker.length] ?? "";

    if (!/[A-Za-z0-9_-]/.test(next)) return true;
  }

  return false;
}

function already(text, marker) {
  return hasMarker(text, marker);
}

// Single-line list entries sorted alphabetically by the link text.
export function insertListAlpha(text, { section, key, marker }, entry) {
  if (already(text, marker)) return { text, changed: false, reason: "already listed" };
  const lines = text.split("\n");
  const { start, end } = sectionBounds(lines, section);
  let lastBefore = -1;
  let firstAfter = -1;

  for (let i = start + 1; i < end; i++) {
    const k = listKey(lines[i]);

    if (k === null) continue;

    if (norm(k) <= norm(key)) lastBefore = i;
    else if (firstAfter < 0) firstAfter = i;
  }

  const entryLines = entry.replace(/\n$/, "").split("\n");
  let at;

  if (lastBefore >= 0) {
    // Skip continuation lines of a multi-line entry (indented lines).
    at = lastBefore + 1;

    while (at < end && /^\s+\S/.test(lines[at])) at++;
  }
  else if (firstAfter >= 0) at = firstAfter;
  else at = end;
  lines.splice(at, 0, ...entryLines);

  return { text: lines.join("\n"), changed: true, reason: `inserted at line ${at + 1}` };
}

// Multi-line list entries: "- [Name](...) `url`" followed by indented lines.
export function insertListAlphaMultiline(text, opts, entry) {
  return insertListAlpha(text, opts, entry);
}

// Append at the bottom of a section's list (before trailing blank lines / <br />).
export function insertSectionEnd(text, { section, marker }, entry) {
  if (already(text, marker)) return { text, changed: false, reason: "already listed" };
  const lines = text.split("\n");
  const { start, end } = sectionBounds(lines, section);
  let at = end;

  while (at > start + 1 && (lines[at - 1].trim() === "" || lines[at - 1].trim() === "<br />")) at--;
  // Keep list items contiguous: if the last item block ended with a blank line
  // between items, just insert after the last "- " line.
  let lastItem = -1;

  for (let i = start + 1; i < at; i++) if (lines[i].startsWith("- ")) lastItem = i;

  if (lastItem >= 0) at = lastItem + 1;
  lines.splice(at, 0, ...entry.replace(/\n$/, "").split("\n"));

  return { text: lines.join("\n"), changed: true, reason: `inserted at line ${at + 1}` };
}

// Markdown table rows sorted alphabetically by the first column.
export function insertTableAlpha(text, { key, marker }, entry) {
  if (already(text, marker)) return { text, changed: false, reason: "already listed" };
  const lines = text.split("\n");
  const sep = lines.findIndex((l) => /^\|\s*-+/.test(l));

  if (sep < 0) throw new Error("table separator row not found");
  let end = sep + 1;

  while (end < lines.length && lines[end].startsWith("|")) end++;
  const rowName = (l) => l.split("|")[1]?.trim() ?? "";
  let at = end;

  for (let i = sep + 1; i < end; i++) {
    if (norm(rowName(lines[i])) > norm(key)) { at = i; break; }
  }

  lines.splice(at, 0, ...entry.replace(/\n$/, "").split("\n"));

  return { text: lines.join("\n"), changed: true, reason: `inserted at line ${at + 1}` };
}

export function insertEntry(text, insert, marker, entry) {
  const opts = { ...insert, marker };

  switch (insert.mode) {
    case "list-alpha": return insertListAlpha(text, opts, entry);
    case "list-alpha-multiline": return insertListAlphaMultiline(text, opts, entry);
    case "section-end": return insertSectionEnd(text, opts, entry);
    case "table-alpha": return insertTableAlpha(text, opts, entry);
    default: throw new Error(`unknown insert mode ${insert.mode}`);
  }
}
