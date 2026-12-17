"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// Only roots created by this test process qualify for recursive cleanup.
// Never use this helper for the runtime QA vault or individual user files.
const roots = new Map();

function createTestDirectory(prefix) {
  const parent = fs.realpathSync.native(path.dirname(prefix));
  const root = fs.mkdtempSync(prefix);
  const actual = fs.realpathSync.native(root);
  const info = fs.lstatSync(root, { bigint: true });
  assert.equal(path.dirname(actual), parent);
  assert(info.isDirectory() && !info.isSymbolicLink());
  roots.set(root, { actual, dev: info.dev, ino: info.ino });
  return root;
}

function removeTestDirectory(root) {
  const expected = roots.get(root);
  assert(expected, "Unknown test directory");
  const info = fs.lstatSync(root, { bigint: true, throwIfNoEntry: false });
  if (info) {
    assert(info.isDirectory() && !info.isSymbolicLink()
      && info.dev === expected.dev && info.ino === expected.ino
      && fs.realpathSync.native(root) === expected.actual, "Test directory was replaced");
    // Windows can keep a detached journal busy briefly after the final close.
    fs.rmSync(expected.actual, { recursive: true, maxRetries: 3, retryDelay: 100 });
  }
  roots.delete(root);
}

module.exports = { createTestDirectory, removeTestDirectory };
