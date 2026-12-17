"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const hash = text => crypto.createHash("sha256").update(text).digest("hex");

// Use the same port contract for real desktop files and the mobile adapter.
// Recovery holds the mobile buffer token throughout, including journal verification.
async function assertReplacementSafety(port) {
  const root = "ReplacementSafety";
  await port.mkdir(root);
  const target = root + "/source.jpg";
  const stage = root + "/.source.jpg.tinylocal-recovery-1-1234567890abcdef.tmp";
  const expectedTargetSha256 = hash("compressed");
  const expectedStagedSha256 = hash("backup");
  const proof = { expectedTargetSha256, expectedStagedSha256 };
  const recover = { ...proof, allowMissingTarget: true };
  await port.writeText(stage, "backup");
  await assert.rejects(port.replaceFile(stage, target, proof), /target is missing/);
  assert(!await port.exists(target));
  await assert.rejects(port.replaceFile(stage, target, { ...recover, expectedStagedSha256: hash("foreign") }), /source changed/);
  assert(!await port.exists(target));
  await port.runBufferedOperation(async token => {
    await port.replaceFile(stage, target, { ...recover, bufferedOperationToken: token });
  });
  assert.equal(await port.readText(target), "backup");
  assert(!await port.exists(stage));

  await port.writeText(stage, "backup");
  await port.writeText(target, "newer sync data");
  await assert.rejects(port.replaceFile(stage, target, recover), /target changed/);
  assert.equal(await port.readText(target), "newer sync data");
  assert.equal(await port.readText(stage), "backup");

  const malformed = root + "/arbitrary.tmp";
  await port.writeText(target, "compressed");
  await port.writeText(malformed, "backup");
  await assert.rejects(port.replaceFile(malformed, target, proof), /invalid .*staged path/i);
  assert.equal(await port.readText(target), "compressed");
  assert.equal(await port.readText(malformed), "backup");
}

async function assertShortJournalSafety(port, writer, field) {
  const root = "JournalSafety";
  const stage = root + "/.source.jpg.tinylocal-2-1234567890abcdef.tmp";
  const target = root + "/source.jpg";
  await port.mkdir(root);
  await port.writeText(target, "original");
  await port.writeText(stage, "encoded");
  const original = writer[field];
  let damaged = null;
  try {
    writer[field] = async function (file, value) {
      if (!damaged && String(file).includes("-replacement-journal-v")) {
        damaged = file;
        return await original.call(this, file, "{");
      }
      return await original.call(this, file, value);
    };
    await assert.rejects(port.replaceFile(stage, target, {
      expectedTargetSha256: hash("original"), expectedStagedSha256: hash("encoded")
    }), /journal readback/i);
    assert(damaged);
    assert.equal(await port.readText(target), "original");
    assert.equal(await port.readText(stage), "encoded");
  } finally {
    writer[field] = original;
  }
  return damaged;
}

module.exports = { assertReplacementSafety, assertShortJournalSafety };
