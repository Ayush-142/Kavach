#!/usr/bin/env node
/**
 * Pattern guard (D3, Phase 1 review): four separate bugs this session traced back to
 * the same root cause - a tsconfig.json `rootDir`/`include` change moved compiled
 * output (e.g. dist/server.js -> dist/src/server.js), and a hardcoded `dist/...` path
 * somewhere else (package.json's `main`/`scripts`, a runtime `import.meta.dirname`
 * resolution) kept pointing at the old location. Each one was found by tripping over
 * it manually, serially, days apart.
 *
 * This script makes the NEXT occurrence loud and immediate instead: for every
 * workspace package, it extracts every `dist/...` path referenced in package.json's
 * `main` field and `scripts` entries, and asserts the file actually exists on disk.
 * Run after building (see root package.json's `verify-build-paths` script). Deliberately
 * simple - a filesystem existence check, not a full import/execution trace - per the
 * "don't over-engineer it" guidance: one assertion that fails fast is enough.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..");
const packagesDir = path.join(repoRoot, "packages");
const evalHarnessDir = path.join(repoRoot, "eval", "harness");

function findPackageDirs() {
  const dirs = [evalHarnessDir];
  for (const name of readdirSync(packagesDir)) {
    const full = path.join(packagesDir, name);
    if (statSync(full).isDirectory()) dirs.push(full);
  }
  return dirs;
}

function extractDistPaths(pkgJson) {
  const paths = new Set();
  const distPattern = /dist\/[^\s"'&|]+\.js/g;

  if (typeof pkgJson.main === "string" && pkgJson.main.startsWith("dist/")) {
    paths.add(pkgJson.main);
  }
  for (const script of Object.values(pkgJson.scripts ?? {})) {
    for (const match of String(script).matchAll(distPattern)) {
      // Shell glob patterns (e.g. `dist/**/*.test.js`, used for `node --test`) are
      // expanded by the shell at runtime, not literal paths - checking them with
      // existsSync is a guaranteed false positive (caught by running this script for
      // real during D3: it flagged every workspace package's glob as "missing").
      if (match[0].includes("*")) continue;
      paths.add(match[0]);
    }
  }
  return [...paths];
}

function main() {
  let failures = 0;
  let checked = 0;

  for (const dir of findPackageDirs()) {
    const pkgJsonPath = path.join(dir, "package.json");
    if (!existsSync(pkgJsonPath)) continue;

    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
    const distPaths = extractDistPaths(pkgJson);
    const pkgName = pkgJson.name ?? path.basename(dir);

    for (const relPath of distPaths) {
      checked++;
      const fullPath = path.join(dir, relPath);
      if (!existsSync(fullPath)) {
        failures++;
        console.error(
          `FAIL  ${pkgName}: package.json references '${relPath}', but it doesn't exist at ${fullPath}. ` +
            `Did tsconfig.json's rootDir/include change without updating this path? (Build the package first if you haven't.)`,
        );
      } else {
        console.log(`ok    ${pkgName}: ${relPath}`);
      }
    }
  }

  console.log(`\nChecked ${checked} dist path(s) across all workspace packages.`);
  if (failures > 0) {
    console.error(`${failures} FAILED. See above.`);
    process.exit(1);
  }
  console.log("All referenced dist paths exist.");
}

main();
