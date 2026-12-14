import assert from "node:assert/strict";
import test from "node:test";

import { renderApiIndex, renderApiPage } from "./api-model.mjs";

/** @returns {import("./api-model.mjs").ApiDoc} */
function doc(overrides) {
  return {
    kind: "function",
    name: "f",
    anchor: "pkg.mod.f",
    dispname: "mod.f",
    summary: "",
    parameters: null,
    class: false,
    flat: false,
    bases: null,
    sections: null,
    init_sections: [],
    attributes_section: false,
    members: [],
    ...overrides,
  };
}

const add = doc({
  name: "add",
  anchor: "pkg.mod.add",
  dispname: "mod.add",
  summary: "Add two numbers.",
  parameters: [
    { name: "a", kind: "positional-only", default: null },
    { name: "b", kind: "positional or keyword", default: "1" },
    { name: "kwargs", kind: "variadic keyword", default: null },
  ],
  sections: [
    { heading: null, type: "text", text: "Add two numbers." },
    {
      heading: "Parameters",
      type: "table",
      style: "parameters",
      rows: [
        { name: "a", description: "First.", annotation: [{ name: "int", path: "int" }], default: null },
        { name: "b", description: "Second | other.", annotation: ["list[", { name: "int", path: "int" }, "]"], default: "1" },
      ],
    },
  ],
});

const Thing = doc({
  kind: "class",
  name: "Thing",
  anchor: "pkg.mod.Thing",
  dispname: "mod.Thing",
  summary: "A thing.",
  parameters: [],
  class: true,
  bases: [{ text: "Base[T]", name: "Base", path: "pkg._base.Base", local: true }],
  sections: [{ heading: null, type: "text", text: "A thing." }],
});

const mod = doc({
  kind: "module",
  name: "mod",
  anchor: "pkg.mod",
  dispname: "mod",
  summary: "The module.",
  sections: [{ heading: null, type: "text", text: "The module." }],
  members: [Thing, add],
});

test("API pages render signatures, sections and members", () => {
  assert.equal(
    renderApiPage({ docs: [mod], groups: null }),
    [
      "# mod { #pkg.mod }",
      "",
      "`mod`",
      "",
      "The module.",
      "",
      "## Classes [!toc]",
      "",
      "",
      "### Thing { #pkg.mod.Thing }",
      "",
      "```python\nmod.Thing()\n```",
      "",
      "Bases: [`Base`](#pkg._base.Base)`[T]`",
      "",
      "A thing.",
      "",
      "## Functions [!toc]",
      "",
      "",
      "### add { #pkg.mod.add }",
      "",
      "```python\nmod.add(a, /, b=1, **kwargs)\n```",
      "",
      "Add two numbers.",
      "",
      "#### Parameters [!toc] {.doc-section .doc-section-parameters}",
      "",
      "| Name | Description |",
      "| --- | --- |",
      "| `a` | First.<br /> **Type:** `int` |",
      "| `b` | Second \\| other.<br /> **Type:** `list[int]` **Default:** `1` |",
    ].join("\n"),
  );
});

test("API page groups order members under their headings", () => {
  const page = renderApiPage({
    docs: [mod],
    groups: [
      { title: "Functions", members: ["add"] },
      { title: "Types", members: ["Thing"] },
    ],
  });
  assert.match(page, /^## Functions\n\n### add \{ #pkg\.mod\.add \}[\s\S]*\n## Types\n\n### Thing /m);
  assert.doesNotMatch(page, /\[!toc\]\n\n\n/);
});

test("the API index lists each section's pages", () => {
  const model = {
    version: 1,
    package: "pkg",
    title: "Function reference",
    sections: [{ title: "pkg.mod", subtitle: null, desc: null, pages: ["mod"] }],
    pages: { mod: { docs: [mod], groups: null } },
  };
  assert.equal(
    renderApiIndex(model),
    "# Function reference {.doc .doc-index}\n\n## pkg.mod\n\n| | |\n| --- | --- |\n| [mod](mod.qmd#pkg.mod) | The module. |",
  );
});
