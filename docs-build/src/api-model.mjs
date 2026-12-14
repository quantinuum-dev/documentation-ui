// @ts-check
/**
 * Render the API reference model (`api.json`, written by `apidoc/apidoc.py`)
 * into one Markdown page per documented module/object plus the API index.
 *
 * The pages keep the layout quartodoc produced (heading `{ #id }` anchors,
 * `{.doc-section}` section classes, member headings), so the existing API
 * conversion in generate.mjs applies unchanged.
 */
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {string | { name: string, path: string }} AnnotationToken
 * @typedef {{ name: string | null, description: string, annotation: AnnotationToken[] | null, default: string | null }} ApiRow
 * @typedef {{ heading: string | null, type: "text" | "see_also", text: string }
 *   | { heading: string | null, type: "table", style: "parameters" | "attributes" | "returns", rows: ApiRow[] }
 *   | { heading: string | null, type: "examples", parts: ({ code: string } | { text: string })[] }} ApiSection
 * @typedef {{ name: string, kind: string, default: string | null }} ApiParameter
 * @typedef {{ text: string, name: string, path: string, local: boolean }} ApiBase
 * @typedef {{
 *   kind: string, name: string, anchor: string, dispname: string, summary: string,
 *   parameters: ApiParameter[] | null, class: boolean, flat?: boolean,
 *   bases: ApiBase[] | null, sections: ApiSection[] | null, init_sections: ApiSection[],
 *   attributes_section: boolean, members: ApiDoc[],
 * }} ApiDoc
 * @typedef {{ docs: ApiDoc[], groups: { title: string, members: string[] }[] | null }} ApiPage
 * @typedef {{
 *   version: number, package: string, title: string,
 *   sections: { title: string | null, subtitle: string | null, desc: string | null, pages: string[] }[],
 *   pages: Record<string, ApiPage>,
 * }} ApiModel
 */

export const API_MODEL_FILE = "api.json";

/** The API model in `dir`, or null when the directory has none.
 * @param {string} dir @returns {ApiModel | null} */
export function loadApiModel(dir) {
  const file = path.join(dir, API_MODEL_FILE);
  if (!fs.existsSync(file)) return null;
  const model = JSON.parse(fs.readFileSync(file, "utf8"));
  if (model.version !== 1) {
    throw new Error(`${file}: unsupported API model version ${model.version}`);
  }
  return model;
}

/** Escape text for a Markdown table cell (quartodoc's `sanitize`).
 * @param {string} val @param {{ allowMarkdown?: boolean, escapeQuotes?: boolean }} [opts] */
function sanitize(val, { allowMarkdown = false, escapeQuotes = false } = {}) {
  let res = val.replaceAll("\n", " ").replaceAll("|", "\\|");
  if (escapeQuotes) res = res.replaceAll("'", "\\'").replaceAll('"', '\\"');
  return allowMarkdown ? res : res.replaceAll("[", "\\[").replaceAll("]", "\\]");
}

/** @param {AnnotationToken[] | null} tokens */
function renderAnnotation(tokens) {
  if (!tokens) return "";
  return tokens
    .map((t) => (typeof t === "string" ? sanitize(t, { escapeQuotes: true }) : sanitize(t.name)))
    .join("");
}

/** Inline code for a table cell from table-escaped text.
 * @param {string} text */
function cellCode(text) {
  // Backslash escapes show literally inside code; only `\|` is needed (GFM
  // splits cells before parsing inline code).
  return `\`${text.replaceAll("\\[", "[").replaceAll("\\]", "]").replaceAll("\\*", "*")}\``;
}

/** A description as one table cell, keeping paragraph breaks.
 * @param {string} text */
function cellText(text) {
  const paragraphs = text
    .trim()
    .split(/\n\s*\n/)
    .map((p) => p.split(/\s+/).filter(Boolean).join(" "));
  // One space keeps words apart for text extraction (search, prose checks).
  return paragraphs.filter(Boolean).join("<br /><br /> ").replaceAll("|", "\\|");
}

/** spaCy-style section table: name, then description with type/default below.
 * Raises/Warns (rows without a name) keep the exception type as the left
 * column; unnamed Returns/Yields drop the empty name column instead.
 * @param {ApiRow[]} rows @param {string} style */
function renderTable(rows, style) {
  if (rows.every((row) => row.name === null)) {
    const lines = ["| Type | Description |", "| --- | --- |"];
    for (const row of rows) {
      const anno = renderAnnotation(row.annotation);
      lines.push(`| ${anno ? cellCode(anno) : ""} | ${cellText(row.description || "")} |`);
    }
    return lines.join("\n");
  }
  const named = rows.some((row) => row.name);
  const lines = named ? ["| Name | Description |", "| --- | --- |"] : ["| Description |", "| --- |"];
  for (const row of rows) {
    let desc = cellText(row.description || "");
    const meta = [];
    const anno = renderAnnotation(row.annotation);
    if (anno) meta.push(`**Type:** ${cellCode(anno)}`);
    if (style === "parameters" && row.default !== null) {
      meta.push(`**Default:** ${cellCode(row.default.replaceAll("|", "\\|"))}`);
    }
    if (meta.length) desc = [desc, meta.join(" ")].filter(Boolean).join("<br /> ");
    const cells = named ? [row.name ? cellCode(row.name) : "", desc] : [desc];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

/** quartodoc's `convert_rst_link_to_md` for See Also sections.
 * @param {string} rst */
function convertRstLinkToMd(rst) {
  return rst.replace(
    /((:external(\+[a-zA-Z._]+))?(:[a-zA-Z._]+)?:[a-zA-Z._]+:`~?[a-zA-Z._]+`)/gm,
    "[]($1)",
  );
}

/** @param {ApiSection} section */
function renderSectionBody(section) {
  switch (section.type) {
    case "text":
      return section.text;
    case "see_also":
      return convertRstLinkToMd(section.text);
    case "table":
      return renderTable(section.rows, section.style);
    case "examples":
      return section.parts
        .map((p) => ("code" in p ? `\`\`\`python\n${p.code}\n\`\`\`` : p.text))
        .join("\n\n");
  }
}

/** @param {string} title @param {number} level */
function sectionHeading(title, level) {
  const anchor = title.toLowerCase().replaceAll(" ", "-").replace(/[^a-zA-Z0-9-]+/g, "");
  // Fumadocs leaves a heading ending in [!toc] out of the page's contents.
  return `${"#".repeat(level)} ${title} [!toc] {.doc-section .doc-section-${anchor}}`;
}

/** @param {ApiSection} section @param {number} level */
function renderSection(section, level) {
  const body = renderSectionBody(section);
  return section.heading ? `${sectionHeading(section.heading, level)}\n\n${body}` : body;
}

/** Sphinx's `:show-inheritance:` line: a class's bases, those in its own
 * package linked by canonical path.
 * @param {ApiBase[]} bases */
function basesLine(bases) {
  const parts = bases.map((b) => {
    if (!b.local) return `\`${b.text}\``;
    // A generic base (`Base[T]`) links its name; its arguments stay code.
    const args = b.text !== b.name ? `\`${b.text.slice(b.name.length)}\`` : "";
    return `[\`${b.name}\`](#${b.path})${args}`;
  });
  return parts.length ? `Bases: ${parts.join(", ")}` : "";
}

/** An object's docstring; a class's also has its bases and `__init__` sections.
 * @param {ApiDoc} doc @param {number} level */
function renderBody(doc, level) {
  const docstring = doc.sections?.map((s) => renderSection(s, level)).join("\n\n") ?? null;
  if (!doc.class) return docstring ?? "";
  return [
    basesLine(doc.bases ?? []),
    docstring,
    ...doc.init_sections.map((s) => renderSection(s, level)),
  ]
    .filter(Boolean)
    .join("\n\n");
}

const POSITIONAL_ONLY = "positional-only";
const KEYWORD_ONLY = "keyword-only";
const VAR_POSITIONAL = "variadic positional";
const VAR_KEYWORD = "variadic keyword";

/** @param {ApiParameter[]} params */
function renderParameters(params) {
  const pars = params.map((p) => {
    const splat = p.kind === VAR_KEYWORD ? "**" : p.kind === VAR_POSITIONAL ? "*" : "";
    const hasDefault = p.default && !splat;
    return hasDefault ? `${splat}${p.name}=${p.default}` : `${splat}${p.name}`;
  });
  const kwOnly = params.findIndex((p) => p.kind === KEYWORD_ONLY);
  let posOnly = -1;
  params.forEach((p, i) => {
    if (p.kind === POSITIONAL_ONLY) posOnly = i;
  });
  // A bare `*` marks the switch to keyword-only arguments, unless *args did.
  if (kwOnly > 0 && params[kwOnly - 1].kind !== VAR_POSITIONAL) pars.splice(kwOnly, 0, "*");
  if (posOnly !== -1) pars.splice(posOnly + 1, 0, "/");
  return pars;
}

/** @param {ApiDoc} doc */
function renderSignature(doc) {
  if (!doc.parameters) return `\`${doc.dispname}\``;
  const pars = renderParameters(doc.parameters);
  const flat = `${doc.dispname}(${pars.join(", ")})`;
  const sig =
    [...flat].length > 80
      ? [`${doc.dispname}(`, ...pars.map((p) => `    ${p},`), ")"].join("\n")
      : flat;
  return `\`\`\`python\n${sig}\n\`\`\``;
}

/** @param {string} link @param {string} description */
function summaryRow(link, description) {
  return `| ${link} | ${sanitize(description, { allowMarkdown: true })} |`;
}

/** @param {ApiDoc} doc */
function memberKind(doc) {
  return doc.class ? "class" : doc.kind;
}

/** @param {ApiDoc} doc @param {number} level @returns {string} */
function renderDoc(doc, level) {
  const title = `${"#".repeat(level)} ${doc.name} { #${doc.anchor} }`;
  const signature = renderSignature(doc);
  const body = renderBody(doc, level + 1);
  if (doc.kind !== "class" && doc.kind !== "module") {
    return [title, signature, body].join("\n\n");
  }
  /** @type {string[]} */
  const parts = [];
  const sub = "#".repeat(level + 1);
  const step = doc.flat ? 1 : 2;
  /** @type {[string, ApiDoc[]][]} */
  const groups = [
    ["Attributes", doc.members.filter((m) => memberKind(m) === "attribute")],
    ["Classes", doc.members.filter((m) => memberKind(m) === "class")],
    [doc.kind === "class" ? "Methods" : "Functions", doc.members.filter((m) => memberKind(m) === "function")],
  ];
  for (const [name, members] of groups) {
    // A docstring `Attributes:` section already documents them.
    if (!members.length || (name === "Attributes" && doc.attributes_section)) continue;
    const rows = members.map((m) => summaryRow(`[${m.name}](#${m.anchor})`, m.summary)).join("\n");
    parts.push(`${sub} ${name} [!toc]\n\n| Name | Description |\n| --- | --- |\n${rows}`);
    parts.push(...members.map((m) => renderDoc(m, level + step)));
  }
  return [title, signature, body, ...parts].join("\n\n");
}

// The member summary tables under `## Classes`/`## Methods`/...: each member is
// documented in full below them, and the page's contents already list them.
const SUMMARY_TABLE =
  /^(#+ (?:Attributes|Classes|Methods|Functions) \[!toc\])\n\n\| Name \| Description \|\n\| --- \| --- \|\n(?:\|[^\n]*(?:\n|$))+/gm;
const FENCE = /^(`{3,}|~{3,})/;
const KIND_HEADING = /^## (?:Attributes|Classes|Functions|Exceptions)(?: \[!toc\])?\s*$/;
const MEMBER_HEADING = /^### .*\{ #(?:\w+\.)*(\w+) \}\s*$/;

/** Re-order a module page's members (`###` blocks) under its groups' headings.
 * @param {string} text @param {{ title: string, members: string[] }[]} groups */
function groupMembers(text, groups) {
  /** @type {string[]} */
  const preamble = [];
  /** @type {Map<string, string[]>} */
  const blocks = new Map();
  let current = preamble;
  /** @type {string | null} */
  let fence = null;
  for (const line of text.split("\n")) {
    const f = line.match(FENCE);
    if (f) {
      fence = fence === f[1][0] ? null : fence || f[1][0];
    } else if (fence === null) {
      if (KIND_HEADING.test(line)) continue;
      const m = line.match(MEMBER_HEADING);
      if (m) {
        if (!blocks.has(m[1])) blocks.set(m[1], []);
        current = /** @type {string[]} */ (blocks.get(m[1]));
      }
    }
    current.push(line);
  }
  let out = `${preamble.join("\n").trimEnd()}\n\n`;
  for (const group of groups) {
    out += `## ${group.title}\n\n`;
    for (const name of group.members) {
      out += `${(blocks.get(name) ?? []).join("\n").trimEnd()}\n\n`;
    }
  }
  return out;
}

/** One API page (`<base>.qmd` in quartodoc's layout).
 * @param {ApiPage} page @returns {string} */
export function renderApiPage(page) {
  const text = page.docs.map((doc) => renderDoc(doc, 1)).join("\n\n");
  const stripped = text.replace(SUMMARY_TABLE, "$1\n\n");
  return page.groups ? groupMembers(stripped, page.groups) : stripped;
}

/** The API index: one `## <section>` per section, listing its pages.
 * @param {ApiModel} model @returns {string} */
export function renderApiIndex(model) {
  const sections = model.sections.map((sec) => {
    const desc = sec.desc != null ? `\n\n${sec.desc}` : "";
    const header =
      sec.title != null ? `## ${sec.title}${desc}` : sec.subtitle != null ? `### ${sec.subtitle}${desc}` : "";
    if (!sec.pages.length) return header;
    const rows = sec.pages.flatMap((base) =>
      model.pages[base].docs.map((doc) => summaryRow(`[${doc.name}](${base}.qmd#${doc.anchor})`, doc.summary)),
    );
    return `${header}\n\n${["| | |\n| --- | --- |", ...rows].join("\n")}`;
  });
  return `# ${model.title} {.doc .doc-index}\n\n${sections.join("\n\n")}`;
}
