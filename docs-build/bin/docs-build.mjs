#!/usr/bin/env node
// Builds a documentation repo's generated pages (notebooks, API reference) into
// Fumadocs MDX, alongside any committed MDX prose.
//
//   docs-build                      use ./docs-build.config.json
//   docs-build --config <file>      use another config
//   docs-build --skip-api           reuse the existing API reference (api.json)
//   docs-build --freeze <globs>     also re-freeze these RST pages (comma-separated
//                                   page globs, e.g. '**') into each module's
//                                   mergedProse dir; --freeze-nav also writes
//                                   the sidebar (see `freeze` in src/generate.mjs)
//   docs-build cutover <freeze dir> [--dry-run]
//                                   replace frozen MDX with its git-moved sources
//                                   (see src/cutover.mjs)
//
// Config (paths are relative to the config file):
//   {
//     "outDir": "build/mdx",
//     "modules": [{
//       "name": "lambeq",
//       "sourceDir": "docs",              // notebooks + index live here
//       "indexFile": "index.rst",
//       "mergedProse": "docs",            // committed MDX staged into the output
//       "apiProject": "api-docs",         // API reference project (uv) whose build_api.py
//                                         // writes <apiSource>/api.json (see apidoc/)
//       "apiSource": "api-docs/reference",
//       "execute": { "project": "." },    // optional: run notebooks in this uv project
//       "sourceGenerators": "docs-generators.json" // optional: scripts writing pages first
//     }]
//   }
//
// Output: <outDir>/content/<name>/** (MDX + meta.json),
// <outDir>/content/<name>-{nav-titles,nav-nesting,xref-manifest}.json and
// <outDir>/public/<name>-assets/**. Any other module field is passed through
// to the converter unchanged (see DocsModule in src/generate.mjs).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { convertModules } from "../src/generate.mjs";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const apidocDir = path.join(packageDir, "apidoc");

if (process.argv[2] === "cutover") {
  const args = process.argv.slice(3);
  const dir = args.find((a) => !a.startsWith("--"));
  if (!dir) {
    console.error("usage: docs-build cutover <freeze dir> [--dry-run]");
    process.exit(1);
  }
  const { cutover } = await import("../src/cutover.mjs");
  try {
    cutover(dir, { dryRun: args.includes("--dry-run") });
  } catch (err) {
    console.error(`docs-build: ${/** @type {Error} */ (err).message}`);
    process.exit(1);
  }
  process.exit(0);
}

const argv = process.argv.slice(2);
let configArg = "docs-build.config.json";
let skipApi = false;
let freezeNav = false;
/** @type {string[]} */
const freezePages = [];

/** @param {string} flag @param {number} index */
function requireValue(flag, index) {
  if (index + 1 >= argv.length) {
    console.error(`docs-build: missing value for ${flag}`);
    process.exit(1);
  }
  return argv[index + 1];
}

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--config") {
    configArg = requireValue(arg, i++);
  } else if (arg === "--skip-api") {
    skipApi = true;
  } else if (arg === "--freeze-nav") {
    freezeNav = true;
  } else if (arg === "--freeze") {
    const pages = requireValue(arg, i++)
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (pages.length === 0) {
      console.error("docs-build: --freeze needs comma-separated page globs, e.g. '**'");
      process.exit(1);
    }
    freezePages.push(...pages);
  } else {
    console.error(
      `docs-build: unexpected argument ${JSON.stringify(arg)} (quote globs such as '--freeze "**"')`,
    );
    process.exit(1);
  }
}

const configFile = path.resolve(configArg);

if (!fs.existsSync(configFile)) {
  console.error(`docs-build: no config found at ${configFile}`);
  process.exit(1);
}

const configDir = path.dirname(configFile);
const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
/** @param {string | undefined} p */
const resolve = (p) => (p ? path.resolve(configDir, p) : undefined);

const outDir = resolve(config.outDir ?? "build/mdx");

const modules = (config.modules ?? []).map((entry) => {freezeNav
  const { sourceDir, apiProject, ...rest } = entry;
  return {
    contentSubdir: "",
    ...rest,
    sphinxRoot: resolve(sourceDir),
    mergedProse: resolve(entry.mergedProse),
    apiSource: resolve(entry.apiSource) ?? null,
    doxygen: entry.doxygen
      ? { ...entry.doxygen, input: resolve(entry.doxygen.input) }
      : undefined,
    execute: entry.execute
      ? { ...entry.execute, project: resolve(entry.execute.project) }
      : undefined,
    executeBlocks: entry.executeBlocks
      ? { ...entry.executeBlocks, project: resolve(entry.executeBlocks.project) }
      : undefined,
    sourceGenerators: resolve(entry.sourceGenerators),
    apiProject: resolve(apiProject),
  };
});

for (const mod of modules) {
  if (!freezePages.length) break;
  if (!mod.mergedProse) {
    console.error(`docs-build: --freeze: ${mod.name} has no mergedProse dir to freeze into`);
    process.exit(1);
  }
  mod.freeze = { pages: freezePages, outDir: mod.mergedProse, nav: argv.includes("--freeze-nav") };
}

for (const mod of modules) {
  if (!mod.apiProject || skipApi) continue;
  console.log(`docs-build: ${mod.name}: building the API reference`);
  fs.rmSync(path.join(mod.apiProject, "reference"), { recursive: true, force: true });
  // build_api.py imports the extractor from this package.
  const result = spawnSync("uv", ["run", "--frozen", "python", "build_api.py"], {
    cwd: mod.apiProject,
    stdio: "inherit",
    env: {
      ...process.env,
      PYTHONPATH: [apidocDir, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
    },
  });
  if (result.error) {
    console.error(`docs-build: could not run uv: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

convertModules(
  modules.map(({ apiProject, ...mod }) => mod),
  {
    outputRoot: path.join(outDir, "content"),
    publicRoot: path.join(outDir, "public"),
    cacheRoot: outDir,
    logRoot: configDir,
  },
);
