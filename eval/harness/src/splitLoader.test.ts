import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSplit } from "./splitLoader.js";

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

function makeFixtureRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "kavach-splitloader-"));
  mkdirSync(path.join(root, "splits"), { recursive: true });
  mkdirSync(path.join(root, "data", "splits"), { recursive: true });
  return root;
}

test("loadSplit refuses `test` without --final", () => {
  const root = makeFixtureRoot();
  try {
    assert.throws(() => loadSplit("test", { evalRoot: root }), /without --final/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadSplit refuses `test` when the manifest hash does not match the locked hash", () => {
  const root = makeFixtureRoot();
  try {
    const manifestContent = '{"id":"a","label":"attack"}\n';
    writeFileSync(path.join(root, "splits", "test.manifest.jsonl"), manifestContent);
    // Lock a WRONG hash to simulate tampering / corruption.
    writeFileSync(path.join(root, "splits", "test.manifest.sha256"), "0".repeat(64));
    writeFileSync(path.join(root, "data", "splits", "test.jsonl"), '{"id":"a","text":"x","label":"attack","source":"s"}\n');

    assert.throws(() => loadSplit("test", { final: true, evalRoot: root }), /hash mismatch/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadSplit succeeds for `test` when --final is passed and the hash matches", () => {
  const root = makeFixtureRoot();
  try {
    const manifestContent = '{"id":"a","label":"attack"}\n';
    writeFileSync(path.join(root, "splits", "test.manifest.jsonl"), manifestContent);
    writeFileSync(path.join(root, "splits", "test.manifest.sha256"), sha256(manifestContent));
    writeFileSync(
      path.join(root, "data", "splits", "test.jsonl"),
      '{"id":"a","text":"x","label":"attack","source":"s"}\n',
    );

    const examples = loadSplit("test", { final: true, evalRoot: root });
    assert.equal(examples.length, 1);
    assert.equal(examples[0].id, "a");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadSplit for `val` needs neither --final nor a hash lock", () => {
  const root = makeFixtureRoot();
  try {
    writeFileSync(
      path.join(root, "data", "splits", "val.jsonl"),
      '{"id":"b","text":"y","label":"benign","source":"s"}\n',
    );
    const examples = loadSplit("val", { evalRoot: root });
    assert.equal(examples.length, 1);
    assert.equal(examples[0].id, "b");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
