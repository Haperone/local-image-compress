"use strict";

const assert = require("node:assert/strict");

async function runReviewChecks({ plugin, createMockFile, compileTsModuleForTest }) {
  const { showReview } = compileTsModuleForTest("ui/review-modal.ts");
  const { BatchCompressionService } = compileTsModuleForTest("services/batch-compression-service.ts");
  const host = Object.assign(Object.create(plugin), {
    isUnloading: false,
    managedModals: new Set(),
    cache: { isAcceptingWrites: () => true },
    statusBarController: { update: async () => {} },
    moveService: { moveOperationInProgress: false },
    validateFileForCompression: async () => ({ valid: false, reason: "outside" }),
    withCompressionGuards: async task => await task()
  });
  const active = () => {
    assert.equal(host.managedModals.size, 1);
    return [...host.managedModals][0];
  };
  const button = (modal, cls) => modal.contentEl.querySelectorAll(".tiny-local-" + cls)[0];
  const click = element => element.dispatchEvent("click");
  for (const decision of ["confirm", "cancel", "close", "unload"]) {
    const pending = showReview(host, {
      title: "Test", confirm: "Proceed", action: "restore", rows: [],
      details: Array.from({ length: 41 }, (_, i) => ["Images/" + i, i])
    });
    const modal = active();
    const next = button(modal, "review-next");
    const previous = button(modal, "review-previous");
    const confirm = button(modal, "review-confirm");
    const cancel = button(modal, "review-close");
    const list = button(modal, "review-list");
    assert(cancel.focused && previous.disabled);
    list.ownerDocument = { activeElement: next };
    assert.equal(list.children.length, 20);
    click(next);
    assert.equal(list.children[0].children[0].getText(), "Images/20");
    click(next);
    assert.equal(list.children.length, 1);
    assert(next.disabled);
    assert(previous.focused, "Last page did not keep focus in the report");
    list.ownerDocument.activeElement = previous;
    click(previous);
    assert(!next.disabled);
    assert.equal(list.children.length, 20);
    click(previous);
    assert(next.focused, "First page did not keep focus in the report");
    assert(previous.disabled);
    if (decision === "unload") host.isUnloading = true;
    if (decision === "close") modal.close();
    else click(decision === "cancel" ? cancel : confirm);
    assert.equal(await pending, decision === "confirm");
    for (const element of [previous, next, cancel, confirm]) assert.equal(element._listeners.click.length, 0);
    assert.equal(host.managedModals.size, 0);
    host.isUnloading = false;
  }

  const batch = new BatchCompressionService(host);
  const own = createMockFile("Images/own.png", 100000);
  const other = createMockFile("Images/other.png", 100000);
  host.runCompressionBatch = async (files, options) => {
    const summary = await batch.runCompressionBatch(files, options);
    if (!host.moveService.moveOperationInProgress) await batch.runCompressionBatch([other]);
    return summary;
  };
  await batch.runCompressionBatch([other]);
  host.moveService.moveOperationInProgress = true;
  await batch.processBatchCompression([own], "Deferred");
  assert(active().cancelButton.disabled, "Deferred batch offered an unrelated report");
  active().close();
  host.moveService.moveOperationInProgress = false;
  await batch.processBatchCompression([own], "Manual");
  assert.equal(batch.lastReport.items[0][0], other.path);
  const report = active().cancelButton;
  assert(!report.disabled, "Report was not offered");
  click(report);
  const list = button(active(), "review-list");
  assert.equal(list.children[0].children[0].getText(), own.path, "A concurrent batch replaced a manual report");
  active().close();
  click(report);
  assert.equal(host.managedModals.size, 0);
}

module.exports = { runReviewChecks };
