// @ts-check
/**
 * Render the API reference model (`api.json`, written by `apidoc/apidoc.py`)
 * as Markdown: one page per documented module/object plus the API index.
 * Headings carry Fumadocs `[#id]` anchors and admonition-style docstring
 * sections become <Callout>s; generate.mjs then converts the docstrings' own
 * markup and makes the result MDX-safe.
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
 * @typedef {{
 *   level?: number,
 *   titleLevel?: number | null,
 *   kindHeadings?: boolean,
 *   callouts?: Record<string, string>,
 *   link?: (path: string) => string | null,
 * }} RenderOptions
 *   `level`: heading level of the page's object (default 1). `titleLevel`: of
 *   its own heading, or null to leave it out (default `level`). `kindHeadings`:
 *   whether its members sit under `Classes`/`Functions`/... headings (default
 *   true). `callouts`: <Callout> type by docstring section (`warning`,
 *   `see-also`). `link`: the anchor a base class documented at `path` links
 *   to, or null to leave it unlinked (default `path`).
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

/** The index's titled sections with the pages under them (an untitled
 * section's pages join the one before). Sections without pages are dropped.
 * @param {ApiModel} model @returns {{ title: string, bases: string[] }[]} */
export function apiSections(model) {
  /** @type {{ title: string, bases: string[] }[]} */
  const sections = [];
  /** @type {{ title: string, bases: string[] } | null} */
  let current = null;
  for (const sec of model.sections) {
    if (sec.title != null) {
      current = { title: sec.title.trim(), bases: [] };
      sections.push(current);
    }
    current?.bases.push(...sec.pages);
  }
  return sections.filter((s) => s.bases.length > 0);
}

/** Escape text for a Markdown table cell.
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

/** A heading's leading hashes; Markdown has no level below 6.
 * @param {number} level */
function hashes(level) {
  return "#".repeat(Math.min(level, 6));
}

/** A heading for `text`; a dotted name (`pkg.mod`) is its own id, so `:ref:`
 * labels can target it. @param {number} level @param {string} text */
function plainHeading(level, text) {
  const dotted = /^[A-Za-z_]\w*(?:\.\w+)+$/.test(text.trim());
  return `${hashes(level)} ${dotted ? `${text.trim()} [#${text.trim()}]` : text}`;
}

/** @param {ApiSection} section @param {number} level @param {RenderOptions} opts */
function renderSection(section, level, opts) {
  const body = renderSectionBody(section);
  if (!section.heading) return body;
  const kind = section.heading.toLowerCase().replaceAll(" ", "-").replace(/[^a-zA-Z0-9-]+/g, "");
  const callout = opts.callouts?.[kind];
  if (callout) return `<Callout type="${callout}">\n\n${body.trim()}\n\n</Callout>`;
  // Fumadocs leaves a heading ending in [!toc] out of the page's contents.
  return `${hashes(level)} ${section.heading} [!toc]\n\n${body}`;
}

/** Sphinx's `:show-inheritance:` line: a class's bases, those in its own
 * package linked to where they're documented.
 * @param {ApiBase[]} bases @param {RenderOptions} opts */
function basesLine(bases, opts) {
  const parts = bases.map((b) => {
    const anchor = b.local ? (opts.link ? opts.link(b.path) : b.path) : null;
    if (!anchor) return `\`${b.text}\``;
    // A generic base (`Base[T]`) links its name; its arguments stay code.
    const args = b.text !== b.name ? `\`${b.text.slice(b.name.length)}\`` : "";
    return `[\`${b.name}\`](#${anchor})${args}`;
  });
  return parts.length ? `Bases: ${parts.join(", ")}` : "";
}

/** An object's docstring; a class's also has its bases and `__init__` sections.
 * @param {ApiDoc} doc @param {number} level @param {RenderOptions} opts */
function renderBody(doc, level, opts) {
  const docstring = doc.sections?.map((s) => renderSection(s, level, opts)).join("\n\n") ?? null;
  if (!doc.class) return docstring ?? "";
  return [
    basesLine(doc.bases ?? [], opts),
    docstring,
    ...doc.init_sections.map((s) => renderSection(s, level, opts)),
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

/** A class's or module's documented members by kind (`Classes`, `Methods`, ...).
 * @param {ApiDoc} doc @returns {[string, ApiDoc[]][]} */
function memberGroups(doc) {
  if (doc.kind !== "class" && doc.kind !== "module") return [];
  const kind = (/** @type {ApiDoc} */ m) => (m.class ? "class" : m.kind);
  /** @type {[string, ApiDoc[]][]} */
  const groups = [
    ["Attributes", doc.members.filter((m) => kind(m) === "attribute")],
    ["Classes", doc.members.filter((m) => kind(m) === "class")],
    [doc.kind === "class" ? "Methods" : "Functions", doc.members.filter((m) => kind(m) === "function")],
  ];
  // A docstring `Attributes:` section already documents them.
  return groups.filter(([name, members]) => members.length && !(name === "Attributes" && doc.attributes_section));
}

/** A page's own members in a configured group, in order.
 * @param {ApiDoc} doc @param {{ members: string[] }} group */
function groupDocs(doc, group) {
  const members = memberGroups(doc).flatMap(([, docs]) => docs);
  return group.members.map((name) => members.filter((m) => m.name === name));
}

/** @param {ApiDoc} doc @param {number} level @param {RenderOptions} opts @param {boolean} [top] */
function renderDoc(doc, level, opts, top = false) {
  const titleLevel = top && opts.titleLevel !== undefined ? opts.titleLevel : level;
  /** @type {string[]} */
  const parts = titleLevel === null ? [] : [`${hashes(titleLevel)} ${doc.name} [#${doc.anchor}]`];
  parts.push(renderSignature(doc), renderBody(doc, level + 1, opts));
  const step = doc.flat ? 1 : 2;
  for (const [name, members] of memberGroups(doc)) {
    if (!top || opts.kindHeadings !== false) parts.push(`${hashes(level + 1)} ${name} [!toc]`);
    parts.push(...members.map((m) => renderDoc(m, level + step, opts)));
  }
  return parts.join("\n\n");
}

/** A module page whose members are listed under its configured groups.
 * @param {ApiDoc} doc @param {NonNullable<ApiPage["groups"]>} groups @param {number} level @param {RenderOptions} opts */
function renderGrouped(doc, groups, level, opts) {
  let out = `${renderDoc({ ...doc, members: [] }, level, opts, true).trimEnd()}\n\n`;
  for (const group of groups) {
    out += `${plainHeading(level + 1, group.title)}\n\n`;
    for (const docs of groupDocs(doc, group)) {
      out += `${docs.map((m) => renderDoc(m, level + 2, opts)).join("\n\n").trimEnd()}\n\n`;
    }
  }
  return out;
}

/** One API page. @param {ApiPage} page @param {RenderOptions} [opts] @returns {string} */
export function renderApiPage(page, opts = {}) {
  const level = opts.level ?? 1;
  return page.docs
    .map((doc) => (page.groups ? renderGrouped(doc, page.groups, level, opts) : renderDoc(doc, level, opts, true)))
    .join("\n\n");
}

/** Every heading anchor on a page with its level (as rendered at level 1),
 * in page order. @param {ApiPage} page @returns {{ anchor: string, depth: number }[]} */
export function apiAnchors(page) {
  /** @type {{ anchor: string, depth: number }[]} */
  const out = [];
  const walk = (/** @type {ApiDoc} */ doc, /** @type {number} */ depth) => {
    out.push({ anchor: doc.anchor, depth });
    for (const [, members] of memberGroups(doc)) {
      for (const m of members) walk(m, depth + (doc.flat ? 1 : 2));
    }
  };
  for (const doc of page.docs) {
    if (!page.groups) {
      walk(doc, 1);
      continue;
    }
    out.push({ anchor: doc.anchor, depth: 1 });
    for (const group of page.groups) {
      for (const docs of groupDocs(doc, group)) for (const m of docs) walk(m, 3);
    }
  }
  return out;
}

/** The API index body: one `##` heading per section, listing its pages.
 * @param {ApiModel} model @param {(base: string) => string} url a page's URL
 * @returns {string} */
export function renderApiIndex(model, url) {
  return model.sections
    .map((sec) => {
      const desc = sec.desc != null ? `\n\n${sec.desc}` : "";
      const header =
        sec.title != null
          ? `${plainHeading(2, sec.title)}${desc}`
          : sec.subtitle != null
            ? `${plainHeading(3, sec.subtitle)}${desc}`
            : "";
      if (!sec.pages.length) return header;
      const rows = sec.pages.flatMap((base) =>
        model.pages[base].docs.map(
          (doc) => `| [${doc.name}](${url(base)}) | ${sanitize(doc.summary, { allowMarkdown: true })} |`,
        ),
      );
      return `${header}\n\n${["| | |\n| --- | --- |", ...rows].join("\n")}`;
    })
    .join("\n\n");
}
