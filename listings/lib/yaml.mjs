// Minimal YAML reader for listings/directories.yaml.
// Supports: block mappings, block sequences (including sequences of mappings),
// plain / single / double quoted scalars, flow sequences and flow mappings of
// scalars, literal (|) and folded (>) block scalars, comments, booleans, null
// and numbers. Anything else (anchors, aliases, tags, multi-document) throws.

class YamlError extends Error {}

function stripComment(line) {
  let quote = null;

  for (let i = 0; i < line.length; i++) {
    const c = line[i];

    if (quote) {
      if (c === quote) quote = null;
      continue;
    }

    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }

    if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }

  return line;
}

function splitFlow(inner) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let cur = "";

  for (const c of inner) {
    if (quote) {
      cur += c;

      if (c === quote) quote = null;
      continue;
    }

    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }

    if (c === "[" || c === "{") depth++;

    if (c === "]" || c === "}") depth--;

    if (c === "," && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }

    cur += c;
  }

  if (cur.trim() !== "") parts.push(cur);

  return parts.map((p) => p.trim());
}

function parseScalar(raw, lineNo) {
  const s = raw.trim();

  if (s === "") return null;

  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new YamlError(`line ${lineNo}: unterminated double-quoted string`);

    return JSON.parse(s.replace(/\\'/g, "'"));
  }

  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new YamlError(`line ${lineNo}: unterminated single-quoted string`);

    return s.slice(1, -1).replace(/''/g, "'");
  }

  if (s.startsWith("[")) {
    if (!s.endsWith("]")) throw new YamlError(`line ${lineNo}: unterminated flow sequence`);
    const inner = s.slice(1, -1).trim();

    return inner === "" ? [] : splitFlow(inner).map((p) => parseScalar(p, lineNo));
  }

  if (s.startsWith("{")) {
    if (!s.endsWith("}")) throw new YamlError(`line ${lineNo}: unterminated flow mapping`);
    const inner = s.slice(1, -1).trim();
    const obj = {};

    if (inner === "") return obj;

    for (const part of splitFlow(inner)) {
      const idx = findColon(part);

      if (idx < 0) throw new YamlError(`line ${lineNo}: flow mapping entry without ':'`);
      obj[String(parseScalar(part.slice(0, idx), lineNo))] = parseScalar(part.slice(idx + 1), lineNo);
    }

    return obj;
  }

  if (s.startsWith("&") || s.startsWith("*") || s.startsWith("!")) {
    throw new YamlError(`line ${lineNo}: anchors, aliases and tags are not supported`);
  }

  if (s === "true" || s === "True" || s === "TRUE") return true;

  if (s === "false" || s === "False" || s === "FALSE") return false;

  if (s === "null" || s === "~" || s === "Null" || s === "NULL") return null;

  if (/^-?\d+$/.test(s)) return Number(s);

  if (/^-?\d+\.\d+$/.test(s)) return Number(s);

  return s;
}

function findColon(text) {
  let quote = null;
  let depth = 0;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];

    if (quote) {
      if (c === quote) quote = null;
      continue;
    }

    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }

    if (c === "[" || c === "{") depth++;

    if (c === "]" || c === "}") depth--;

    if (c === ":" && depth === 0 && (i === text.length - 1 || /\s/.test(text[i + 1]))) return i;
  }

  return -1;
}

export function parseYaml(text) {
  const rawLines = text.replace(/\r\n?/g, "\n").split("\n");
  const lines = [];
  rawLines.forEach((raw, i) => {
    if (/^\s*---\s*$/.test(raw) || /^\s*\.\.\.\s*$/.test(raw)) {
      if (lines.length > 0 || raw.trim() === "...") throw new YamlError(`line ${i + 1}: multi-document YAML is not supported`);

      return;
    }

    const indent = raw.match(/^ */)[0].length;

    if (/^ *\t/.test(raw)) throw new YamlError(`line ${i + 1}: tabs are not allowed for indentation`);
    const content = stripComment(raw).trimEnd();
    lines.push({ indent, text: content.trim(), raw, no: i + 1, blank: content.trim() === "" });
  });

  let pos = 0;

  const skipBlank = () => {
    while (pos < lines.length && lines[pos].blank) pos++;
  };

  function readBlockScalar(parentIndent, style, _lineNo) {
    const collected = [];
    let blockIndent = null;

    while (pos < lines.length) {
      const l = lines[pos];

      if (l.raw.trim() === "") {
        collected.push("");
        pos++;
        continue;
      }

      if (l.indent <= parentIndent) break;

      if (blockIndent === null) blockIndent = l.indent;
      collected.push(l.raw.slice(blockIndent));
      pos++;
    }

    while (collected.length && collected[collected.length - 1] === "") collected.pop();

    if (style === "|") return collected.join("\n") + (collected.length ? "\n" : "");
    let out = "";

    for (let i = 0; i < collected.length; i++) {
      const cur = collected[i];

      if (i === 0) out = cur;
      else if (cur === "" ) out += "\n";
      else if (collected[i - 1] === "") out += cur;
      else out += " " + cur;
    }

    return out + (collected.length ? "\n" : "");
  }

  function parseValueAfterKey(rest, indent, lineNo) {
    const t = rest.trim();

    if (t === "|" || t === "|-" || t === ">" || t === ">-") {
      const v = readBlockScalar(indent, t[0], lineNo);

      return t.endsWith("-") ? v.replace(/\n$/, "") : v;
    }

    if (t === "") {
      skipBlank();

      if (pos < lines.length && (lines[pos].indent > indent || (lines[pos].indent === indent && lines[pos].text.startsWith("- ") ) || (lines[pos].indent === indent && lines[pos].text === "-"))) {
        return parseNode(lines[pos].indent);
      }

      return null;
    }

    return parseScalar(t, lineNo);
  }

  function parseNode(indent) {
    skipBlank();

    if (pos >= lines.length) return null;
    const l = lines[pos];

    if (l.text === "-" || l.text.startsWith("- ")) return parseSequence(indent);

    return parseMapping(indent);
  }

  function parseSequence(indent) {
    const arr = [];

    while (true) {
      skipBlank();

      if (pos >= lines.length) break;
      const l = lines[pos];

      if (l.indent !== indent || !(l.text === "-" || l.text.startsWith("- "))) break;
      const rest = l.text === "-" ? "" : l.text.slice(2);
      const restIndent = indent + (l.text.length - rest.trimStart().length);

      if (rest.trim() === "") {
        pos++;
        skipBlank();
        arr.push(pos < lines.length && lines[pos].indent > indent ? parseNode(lines[pos].indent) : null);
        continue;
      }

      const colon = findColon(rest.trim());

      if (colon >= 0 && !/^["'[{|>]/.test(rest.trim())) {
        // Sequence item that is a mapping: rewrite as a mapping starting at restIndent.
        l.indent = restIndent;
        l.text = rest.trim();
        arr.push(parseMapping(restIndent));
        continue;
      }

      pos++;
      arr.push(parseScalar(rest, l.no));
    }

    return arr;
  }

  function parseMapping(indent) {
    const obj = {};

    while (true) {
      skipBlank();

      if (pos >= lines.length) break;
      const l = lines[pos];

      if (l.indent < indent) break;

      if (l.indent > indent) throw new YamlError(`line ${l.no}: unexpected indentation`);

      if (l.text === "-" || l.text.startsWith("- ")) break;
      const colon = findColon(l.text);

      if (colon < 0) throw new YamlError(`line ${l.no}: expected 'key: value'`);
      const key = String(parseScalar(l.text.slice(0, colon), l.no));

      if (Object.hasOwn(obj, key)) throw new YamlError(`line ${l.no}: duplicate key '${key}'`);
      pos++;
      obj[key] = parseValueAfterKey(l.text.slice(colon + 1), indent, l.no);
    }

    return obj;
  }

  skipBlank();

  if (pos >= lines.length) return null;
  const result = parseNode(lines[pos].indent);
  skipBlank();

  if (pos < lines.length) throw new YamlError(`line ${lines[pos].no}: could not parse '${lines[pos].text}'`);

  return result;
}
