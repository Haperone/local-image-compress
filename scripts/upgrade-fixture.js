"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const { createTestDirectory, removeTestDirectory } = require("./test-directory");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");

// Exercise the built plugin and real desktop storage without opening a user's vault.
const host = {
  Component: require("./smoke/mock-dom").Component,
  getLanguage: () => "en",
  requireApiVersion: () => true,
  Platform: { isDesktopApp: true, isWin: true },
  Plugin: class {
    constructor(app, manifest) { Object.assign(this, { app, manifest }); }
  },
  normalizePath: (value) => value.replace(/\\/g, "/").normalize("NFC"),
  TFile: class {},
  TFolder: class {},
  Modal: class {},
  Notice: class {},
  FuzzySuggestModal: class {},
  PluginSettingTab: class {}
};
host.TExternalFile = class extends host.TFile {};
global.window = {
  crypto: crypto.webcrypto, setTimeout, clearTimeout,
  localStorage: { getItem: () => "1".repeat(32) }
};
function loadPlugin(isWin) {
  const originalLoad = Module._load;
  const mock = { ...host, Platform: { ...host.Platform, isWin } };
  const artifact = require.resolve("../dist-ts/main.js");
  try {
    Module._load = function (request, ...args) {
      return request === "obsidian" ? mock : originalLoad.call(this, request, ...args);
    };
    delete require.cache[artifact];
    return require(artifact).default;
  } finally {
    Module._load = originalLoad;
  }
}
const Plugin = loadPlugin(true);

function vaultFixture(t, PluginClass = Plugin) {
  const root = createTestDirectory(path.join(os.tmpdir(), "lic-upgrade-"));
  const folder = path.join(root, ".obsidian", "plugins", "local-image-compress");
  const data = path.join(folder, "data.json");
  const cache = path.join(folder, "tinyLocal-cache.json");
  const files = [];
  const instances = [];
  async function stop(plugin) {
    await plugin.cache?.flushPendingCacheSave();
    plugin.onunload();
    instances.splice(instances.indexOf(plugin), 1);
  }
  t.after(async () => {
    for (const plugin of [...instances]) await stop(plugin);
    removeTestDirectory(root);
  });
  fs.mkdirSync(folder, { recursive: true });
  const vault = {
    configDir: ".obsidian",
    adapter: {
      getBasePath: () => root,
      async trashLocal(name) {
        const source = path.resolve(root, name);
        assert(source.startsWith(root + path.sep));
        const trash = path.join(root, ".trash");
        fs.mkdirSync(trash, { recursive: true });
        fs.renameSync(source, path.join(trash, path.basename(name)));
      }
    },
    readBinary: async (file) => Uint8Array.from(fs.readFileSync(path.join(root, file.path))).buffer,
    getFiles: () => files.slice(),
    getAbstractFileByPath: (name) => files.find((file) => file.path === name) || null,
    getFileByPath: (name) => files.find((file) => file.path === name) || null
  };
  function add(name, size, mtime) {
    const file = Object.assign(new host.TFile(), {
      path: name, name: path.basename(name), extension: name.split(".").pop(), stat: { size, mtime }
    });
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), Buffer.alloc(size, 65));
    files.push(file);
    return file;
  }
  function make() {
    const plugin = new PluginClass({ vault, workspace: {} }, { id: "local-image-compress" });
    instances.push(plugin);
    plugin.loadData = async () => fs.existsSync(data) ? JSON.parse(fs.readFileSync(data, "utf8")) : null;
    plugin.saveData = async (value) => fs.writeFileSync(data, JSON.stringify(value));
    return plugin;
  }
  async function start() {
    const plugin = make();
    await plugin.initializePlugin();
    plugin.cache.saveCacheDelayMs = 0;
    return plugin;
  }
  return { root, data, cache, add, make, start, stop, vault };
}

module.exports = { host, Plugin, loadPlugin, vaultFixture };
