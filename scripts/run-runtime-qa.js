"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { resolveRepositoryLayout } = require("./repository-layout");
const { cleanupRuntimeQaOwnershipLedger, cleanupRuntimeQaOwnershipLedgers } = require("./runtime-qa-ownership");

const pluginId = "local-image-compress";
const { repositoryRoot: repoRoot, sourceRoot } = resolveRepositoryLayout();
const runnerPath = path.join(__dirname, "runtime-qa.js");
const ownershipModulePath = path.join(__dirname, "runtime-qa-ownership.js");
const reportDir = path.join(repoRoot, "qa-backups");
const pluginInstallDir = resolvePluginInstallDirectory();
const vaultRoot = path.resolve(pluginInstallDir, "..", "..", "..");
const dataJsonPath = path.join(pluginInstallDir, "data.json");
const preQaSettingsBackupPath = path.join(reportDir, "pre-qa-data-backup.json");
const QA_STATE_MARKER = "QA-LIC-Runtime-";
const CLEANUP_INDEX_CHECK = "cleanup: the Vault and image index release this session";
const cliPath = process.env.OBSIDIAN_CLI || (
  process.platform === "win32" ? "C:\\Program Files\\Obsidian\\Obsidian.com" : "obsidian"
);
const DEFAULT_OBSIDIAN_CLI_TIMEOUT_MS = 10 * 60 * 1000;
const ACTIVE_RUNTIME_QA_SYMBOL_KEY = "local-image-compress.runtime-qa-active-v1";
let runtimeQaMayStillBeActive = false;
let runtimeQaReservationConfirmed = false;
let runtimeQaReservationToken = "";
let runtimeQaCleanupFailed = false;

const args = new Set(process.argv.slice(2));
const skipReload = args.has("--skip-reload");
const skipDevErrors = args.has("--skip-dev-errors");

function resolvePluginInstallDirectory() {
  const environmentPath = process.env.OBSIDIAN_DEV_PLUGIN_DIR?.trim();
  if (environmentPath) {
    return path.resolve(environmentPath);
  }
  const configPath = path.join(repoRoot, ".obsidian-dev.json");
  const config = readJsonSafe(configPath);
  return path.resolve(config?.pluginDir || repoRoot);
}

function printHelp() {
  const runnerDisplayPath = path.relative(repoRoot, runnerPath).replace(/\\/g, "/");
  console.log([
    "Usage: npm run qa:runtime [-- --skip-reload] [-- --skip-dev-errors]",
    "",
    `Runs ${runnerDisplayPath} inside a live Obsidian instance.`,
    "The DEV command builds and deploys the configured Vault copy before running.",
    "Set OBSIDIAN_DEV_PLUGIN_DIR to override .obsidian-dev.json.",
    "Set OBSIDIAN_CLI to override the Obsidian CLI executable path."
  ].join("\n"));
}

function timestampForFile() {
  return new Date().toISOString().replace(/[:.]/g, "-").replace(/Z$/, "");
}

function runObsidianCli(args, description, options = {}) {
  const cliArgs = [`vault=${path.basename(vaultRoot)}`, ...args];
  const timeoutMs = getObsidianCliTimeoutMs();
  const result = spawnSync(cliPath, cliArgs, {
    cwd: pluginInstallDir,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs
  });
  if (result.error) {
    if (result.error.code === "ETIMEDOUT") {
      throw new Error(`Obsidian CLI timed out during ${description} after ${timeoutMs}ms.\nCLI: ${cliPath}`);
    }
    throw new Error(`Failed to run Obsidian CLI for ${description}: ${result.error.message}\nCLI: ${cliPath}`);
  }
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error([
      `Obsidian CLI failed during ${description} with exit ${result.status}.`,
      result.stdout ? `stdout:\n${result.stdout}` : "",
      result.stderr ? `stderr:\n${result.stderr}` : ""
    ].filter(Boolean).join("\n"));
  }
  return result;
}

function getObsidianCliTimeoutMs() {
  const timeoutMs = Number(process.env.OBSIDIAN_CLI_TIMEOUT_MS);
  return Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_OBSIDIAN_CLI_TIMEOUT_MS;
}

function extractEvalPayload(stdout) {
  const markerIndex = stdout.lastIndexOf("=>");
  if (markerIndex === -1) {
    throw new Error(`Obsidian eval output did not contain a return marker.\nOutput:\n${stdout}`);
  }
  const payload = stdout.slice(markerIndex + 2).trim();
  if (!payload) {
    throw new Error("Obsidian eval return marker was empty.");
  }
  try {
    const parsed = JSON.parse(payload);
    return typeof parsed === "string" ? parsed : JSON.stringify(parsed);
  } catch (error) {
    const firstBrace = payload.indexOf("{");
    const lastBrace = payload.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return payload.slice(firstBrace, lastBrace + 1);
    }
    return payload;
  }
}

function parseRuntimeReport(stdout) {
  const reportJson = extractEvalPayload(stdout);
  try {
    return JSON.parse(reportJson);
  } catch (error) {
    throw new Error(`Could not parse runtime QA report: ${error.message}\nPayload:\n${reportJson.slice(0, 4000)}`);
  }
}

function buildReserveRuntimeQaExpression(token) {
  return `(() => {
    const key = Symbol.for(${JSON.stringify(ACTIVE_RUNTIME_QA_SYMBOL_KEY)});
    const current = globalThis[key];
    if (current) return { reserved: false, phase: current.phase || "unknown", startedAt: current.startedAt || null };
    globalThis[key] = { version: 1, token: ${JSON.stringify(token)}, owner: "wrapper", phase: "reserved", startedAt: new Date().toISOString() };
    return { reserved: true };
  })()`;
}

function reserveRuntimeQa(token) {
  const expression = buildReserveRuntimeQaExpression(token);
  const result = runObsidianCli(["eval", `code=${expression}`], "runtime QA single-run reservation");
  const reservation = JSON.parse(extractEvalPayload(result.stdout));
  if (reservation?.reserved !== true) {
    throw new Error(`Refusing overlapping runtime QA: another renderer-owned run is ${reservation?.phase || "active"}${reservation?.startedAt ? ` since ${reservation.startedAt}` : ""}. Wait for it to finish or fully restart Obsidian.`);
  }
}

function buildReleaseRuntimeQaExpression(token) {
  return `(() => {
    const key = Symbol.for(${JSON.stringify(ACTIVE_RUNTIME_QA_SYMBOL_KEY)});
    const current = globalThis[key];
    if (current?.version === 1 && current?.owner === "wrapper" && current?.token === ${JSON.stringify(token)} && (current?.phase === "reserved" || current?.phase === "settled")) {
      Reflect.deleteProperty(globalThis, key);
      return true;
    }
    return false;
  })()`;
}

function releaseUnusedRuntimeQaReservation(token) {
  const expression = buildReleaseRuntimeQaExpression(token);
  runObsidianCli(["eval", `code=${expression}`], "runtime QA reservation cleanup", { allowFailure: true });
}

function closeSettingsBeforeRuntimeQa() {
  runObsidianCli(
    ["dev:cdp", "method=Page.bringToFront", "params={}"],
    "pre-QA renderer activation"
  );
  const expression = "(() => { app.setting?.close?.(); return true; })()";
  const result = runObsidianCli(["eval", `code=${expression}`], "pre-QA settings close");
  if (JSON.parse(extractEvalPayload(result.stdout)) !== true) {
    throw new Error("Obsidian did not confirm that Settings was closed before runtime QA");
  }
}

function hasPluginRelevantDevErrors(output) {
  return /plugin:local-image-compress|local-image-compress|tinyLocal|Tiny Local/i.test(output);
}

function writeTextReport(prefix, text) {
  const filePath = path.join(reportDir, `${prefix}-${timestampForFile()}.txt`);
  fs.writeFileSync(filePath, text);
  return filePath;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    return null;
  }
}

function samePath(left, right) {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

function assertActiveVaultMatchesConfiguredVault() {
  const result = runObsidianCli(["eval", "code=app.vault.adapter.basePath"], "active vault preflight", { allowFailure: true });
  if (result.status !== 0) {
    throw new Error([
      `Obsidian CLI failed during active vault preflight with exit ${result.status}.`,
      result.stdout ? `stdout:\n${result.stdout}` : "",
      result.stderr ? `stderr:\n${result.stderr}` : ""
    ].filter(Boolean).join("\n"));
  }
  const activeVaultRoot = String(extractEvalPayload(result.stdout));
  if (!samePath(activeVaultRoot, vaultRoot)) {
    throw new Error([
      "Refusing runtime QA: active Obsidian vault does not match the configured DEV/QA vault.",
      `Active vault: ${path.resolve(activeVaultRoot)}`,
      `Expected vault: ${path.resolve(vaultRoot)}`
    ].join("\n"));
  }
}

// Runtime QA overwrites the real plugin data.json with isolated test settings (a "QA-LIC-Runtime-*"
// output folder / allowed root). These guards make the run transactional so a crashed or hard-killed
// run cannot leave those test settings behind as the user's real configuration.
function settingsLookPolluted(data) {
  if (!data || typeof data !== "object") {
    return false;
  }
  const outputFolder = String(data.outputFolder || "");
  const roots = Array.isArray(data.allowedRoots) ? data.allowedRoots : [];
  return outputFolder.includes(QA_STATE_MARKER) || roots.some((root) => String(root).includes(QA_STATE_MARKER));
}

function ensurePreQaSettingsBackup() {
  try {
    const current = readJsonSafe(dataJsonPath);
    if (!current) {
      return;
    }
    if (settingsLookPolluted(current)) {
      if (fs.existsSync(preQaSettingsBackupPath)) {
        fs.copyFileSync(preQaSettingsBackupPath, dataJsonPath);
        console.warn("Detected leftover QA settings in data.json; restored from the pre-QA backup before running.");
      } else {
        console.warn("data.json looks like leftover QA state, but no pre-QA backup exists to restore from.");
      }
      return;
    }
    fs.copyFileSync(dataJsonPath, preQaSettingsBackupPath);
  } catch (error) {
    console.warn(`Could not create pre-QA settings backup: ${error.message}`);
  }
}

function restoreSettingsIfPolluted() {
  try {
    const current = readJsonSafe(dataJsonPath);
    if (!settingsLookPolluted(current)) {
      return;
    }
    if (!fs.existsSync(preQaSettingsBackupPath)) {
      console.warn("Runtime QA left QA settings in data.json, but no pre-QA backup was found to restore from.");
      return;
    }
    fs.copyFileSync(preQaSettingsBackupPath, dataJsonPath);
    console.warn("Runtime QA left QA settings in data.json; restored your settings from the pre-QA backup.");
    try {
      runObsidianCli(["plugin:reload", `id=${pluginId}`], "post-QA settings restore reload", { allowFailure: true });
    } catch (error) {
      // Obsidian may be closed; the on-disk data.json is already restored for the next launch.
    }
  } catch (error) {
    console.error(`Failed to restore data.json after runtime QA: ${error.message}`);
  }
}

function cleanupRuntimeQaVaultArtifacts() {
  cleanupRuntimeQaOwnershipLedgers({
    vaultRoot,
    pluginInstallDir,
    onWarning: (sessionId, error) => {
      console.warn(`Retained runtime QA session ${sessionId} because exact ownership could not be proven: ${error.message}`);
    }
  });
}

function buildCleanupCheckExpression(token) {
  return `(async () => {
    const current = globalThis[Symbol.for(${JSON.stringify(ACTIVE_RUNTIME_QA_SYMBOL_KEY)})];
    if (current?.owner !== "wrapper" || current.phase !== "settled" || current.token !== ${JSON.stringify(token)}) {
      throw new Error("Runtime QA cleanup lost its reservation");
    }
    const root = ${JSON.stringify(QA_STATE_MARKER + token)};
    if (app.vault.getAbstractFileByPath(root)) return { ready: false };
    const plugin = app.plugins.getPlugin(${JSON.stringify(pluginId)});
    await plugin.rebuildImageIndex("runtime-qa-restore");
    await plugin.statusBarController.update();
    return { ready: plugin.imageIndex.isReady() && !plugin.getAllImageFiles().some(file => file.path.startsWith(root + "/")) };
  })()`;
}

async function finishRuntimeQaCleanup(report, token) {
  const start = Date.now();
  const check = { name: CLEANUP_INDEX_CHECK, status: "pass" };
  try {
    if (report.qaRoot !== QA_STATE_MARKER + token) throw new Error("Runtime QA reported a different session");
    assertActiveVaultMatchesConfiguredVault();
    let stateError;
    try {
      if (!cleanupRuntimeQaOwnershipLedger({ vaultRoot, pluginInstallDir, sessionId: token })) {
        throw new Error("Runtime QA directory ownership ledger is missing");
      }
    } catch (error) {
      // Reconcile visible file removals even if cleanup of hidden QA state failed.
      if (fs.existsSync(path.join(vaultRoot, report.qaRoot))) throw error;
      stateError = error;
    }
    const code = buildCleanupCheckExpression(token);
    for (;;) {
      const result = runObsidianCli(["eval", `code=${code}`], "runtime QA index verification");
      if (JSON.parse(extractEvalPayload(result.stdout)).ready === true) break;
      if (Date.now() - start > 10000) throw new Error("Obsidian retained deleted QA paths");
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (stateError) throw stateError;
    report.summary.passed++;
  } catch (error) {
    runtimeQaCleanupFailed = true;
    check.status = "fail";
    check.error = { message: error.message };
    report.failures.push(check);
    report.summary.failed++;
  }
  check.durationMs = Date.now() - start;
  report.checks.push(check);
  report.finishedAt = new Date().toISOString();
}

async function main() {
  if (args.has("--help") || args.has("-h")) {
    printHelp();
    return;
  }
  if (!fs.existsSync(runnerPath)) {
    throw new Error(`Missing runtime QA runner: ${runnerPath}`);
  }
  const installedManifest = readJsonSafe(path.join(pluginInstallDir, "manifest.json"));
  if (installedManifest?.id !== pluginId || !fs.existsSync(path.join(pluginInstallDir, "main.js"))) {
    throw new Error(`Configured runtime plugin is not a deployed ${pluginId} installation: ${pluginInstallDir}`);
  }
  console.log(`Runtime plugin directory: ${pluginInstallDir}`);
  assertActiveVaultMatchesConfiguredVault();
  const reservationToken = crypto.randomBytes(16).toString("hex");
  runtimeQaReservationToken = reservationToken;

  try {
    reserveRuntimeQa(reservationToken);
  } catch (error) {
    releaseUnusedRuntimeQaReservation(reservationToken);
    throw error;
  }
  runtimeQaReservationConfirmed = true;
  closeSettingsBeforeRuntimeQa();
  fs.mkdirSync(reportDir, { recursive: true });
  ensurePreQaSettingsBackup();
  cleanupRuntimeQaVaultArtifacts();

  if (!skipReload) {
    console.log(`Reloading ${pluginId} through Obsidian CLI...`);
    runObsidianCli(["plugin:reload", `id=${pluginId}`], "plugin reload");
  }

  console.log("Running Obsidian runtime QA...");
  const evalExpression = `globalThis.__tinyLocalRuntimeQaLaunchToken = ${JSON.stringify(reservationToken)}; globalThis.__tinyLocalRuntimeQaOwnershipModulePath = ${JSON.stringify(ownershipModulePath)}; eval(require("fs").readFileSync(${JSON.stringify(runnerPath)}, "utf8"))`;
  runtimeQaMayStillBeActive = true;
  const qaResult = runObsidianCli(["eval", `code=${evalExpression}`], "runtime QA", { allowFailure: true });
  runtimeQaMayStillBeActive = false;
  if (qaResult.status !== 0) {
    const rawPath = writeTextReport("runtime-qa-raw", `${qaResult.stdout || ""}\n${qaResult.stderr || ""}`);
    throw new Error(`Runtime QA eval failed with exit ${qaResult.status}. Raw output: ${rawPath}`);
  }

  const report = parseRuntimeReport(qaResult.stdout);
  await finishRuntimeQaCleanup(report, reservationToken);
  const reportPath = path.join(reportDir, `runtime-qa-report-${timestampForFile()}.json`);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

  const summary = report.summary || {};
  const failed = Number(summary.failed || report.failures?.length || 0);
  const warnings = Number(summary.warnings || report.warnings?.length || 0);
  const passed = Number(summary.passed || 0);
  console.log(`Runtime QA summary: ${passed} passed, ${failed} failed, ${warnings} warnings.`);
  console.log(`Runtime QA report: ${reportPath}`);

  let failedGate = failed > 0;
  if (failedGate) {
    for (const failure of report.failures || []) {
      console.error(`FAILED ${failure.name}: ${failure.error?.message || "unknown error"}`);
    }
  }

  if (!skipDevErrors) {
    console.log("Collecting Obsidian dev:errors...");
    const devErrors = runObsidianCli(["dev:errors"], "dev:errors", { allowFailure: true });
    const devErrorsText = `${devErrors.stdout || ""}${devErrors.stderr || ""}`.trim();
    const devErrorsPath = writeTextReport("runtime-qa-dev-errors", devErrorsText || "(no dev errors)");
    console.log(`dev:errors report: ${devErrorsPath}`);
    if (hasPluginRelevantDevErrors(devErrorsText)) {
      console.error("Plugin-relevant dev:errors were found after runtime QA.");
      failedGate = true;
    } else {
      console.log("No plugin-relevant dev:errors found.");
    }
  }

  if (failedGate) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => {
    if (!runtimeQaReservationConfirmed) {
      return;
    }
    if (runtimeQaMayStillBeActive) {
      console.warn("Runtime QA eval may still be active; skipped wrapper-side settings and artifact cleanup to avoid racing the renderer. Fully restart Obsidian before retrying.");
      return;
    }
    try {
      restoreSettingsIfPolluted();
      // A refused cleanup must not start a second traversal of changed directories.
      if (!runtimeQaCleanupFailed) cleanupRuntimeQaVaultArtifacts();
    } finally {
      try {
        releaseUnusedRuntimeQaReservation(runtimeQaReservationToken);
      } catch (error) {
        console.warn(`Could not release the settled runtime QA reservation; fully restart Obsidian before retrying: ${error.message}`);
      }
    }
  });
}

module.exports = {
  CLEANUP_INDEX_CHECK,
  ACTIVE_RUNTIME_QA_SYMBOL_KEY,
  buildCleanupCheckExpression,
  buildReleaseRuntimeQaExpression,
  buildReserveRuntimeQaExpression
};
