"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { vaultFixture } = require("./upgrade-fixture");

// These JSON files came from the archived writers. Generating keys or records
// with today's implementation would make a format change invisible to this test.
// The v1.0.0 tag supplies its Cache class only. Later versions include settings.
const fixtures = path.join(__dirname, "fixtures", "upgrades");
const writers = {
  "1.0.0": "22bcf23", "1.0.1": "a813fbc", "1.0.2": "c6868e7",
  "1.0.3": "15167f1", "1.1.0": "8c4abf3", "1.1.1": "6c25463"
};
const expected = {
  originalSize: 81200, currentSize: 41200, savedSize: 40000, savedPercentage: 49,
  totalFiles: 2, processedFiles: 2, estimatedFiles: 0
};

for (const [version, rev] of Object.entries(writers)) {
  test(`${version} history survives indexing, compaction, save and a second load`, async (t) => {
    const sample = JSON.parse(fs.readFileSync(path.join(fixtures, version + ".json"), "utf8"));
    assert.equal(sample.version, version);
    assert.equal(sample.rev, rev);
    assert.deepEqual(sample.files.map(file => file.path), ["Фото/окно.jpg", "Фото/ночь.png"]);
    const f = vaultFixture(t);
    const files = sample.files.map(({ path: name, size, mtime, byte }) => {
      const file = f.add(name, size, mtime);
      fs.writeFileSync(path.join(f.root, name), Buffer.alloc(size, byte));
      return file;
    });
    const settings = JSON.stringify(sample.settings);
    const original = JSON.stringify(sample.cache);
    if (sample.settings) fs.writeFileSync(f.data, settings);
    fs.writeFileSync(f.cache, original);
    let keys;
    for (let launch = 0; launch < 2; launch++) {
      const plugin = await f.start();
      if (sample.settings) {
        assert.equal(fs.readFileSync(f.data, "utf8"), settings);
        assert.equal(plugin.settings.jpegQuality, 77);
        assert.deepEqual(plugin.settings.allowedRoots, ["Фото"]);
        assert.equal(plugin.settings.autoCompressNewFiles, false);
        assert.equal(plugin.settings.autoBackgroundCompression, false);
      }
      await plugin.imageIndex.rebuild(plugin.cache);
      assert.deepEqual(await plugin.getImageCompressionCounts(), { totalImages: 2, uncompressedImages: 0 });
      assert.deepEqual((await plugin.getStatsSnapshot()).savings, expected);
      const { folders, formats } = await plugin.savingsCalculator.getSavingsBreakdown();
      assert.deepEqual(folders.get("Фото"), expected);
      assert.equal(formats.get("JPEG").savedSize, 40000);
      assert.equal(formats.get("PNG").savedSize, 0);
      assert.equal((await plugin.cache.compactCache()).removed, 0);
      assert.equal(await plugin.cache.saveCache(), true);
      await f.stop(plugin);

      const saved = JSON.parse(fs.readFileSync(f.cache, "utf8"));
      assert.equal(saved.version, "2.0.0");
      const entries = Object.values(saved.entries);
      assert.deepEqual(entries.map(entry => entry.state).sort(), ["moved", "skipped"]);
      assert.equal(entries.find(entry => entry.state === "skipped").skipReason, "too_small");
      const nextKeys = Object.keys(saved.entries).sort();
      if (sample.cache.version === "2.0.0") assert.deepEqual(nextKeys, Object.keys(sample.cache.entries).sort());
      if (keys) assert.deepEqual(nextKeys, keys);
      keys = nextKeys;
    }
    if (sample.cache.version === "1.0.0") {
      const backups = path.join(f.root, ".local-image-compress/backups/cache");
      assert(fs.readdirSync(backups).some(name => fs.readFileSync(path.join(backups, name), "utf8") === original));
    }
    for (const [index, file] of files.entries()) {
      const { byte, size } = sample.files[index];
      assert.deepEqual(fs.readFileSync(path.join(f.root, file.path)), Buffer.alloc(size, byte));
    }
  });
}
