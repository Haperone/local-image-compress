"use strict";

const assert = require("node:assert/strict");
const { createMockElement } = require("./mock-dom");

async function runStatusBarChecks({ plugin, captureConsoleWarn }) {
  const originalSetTimeout = plugin.setWindowTimeout;
  const originalClearTimeout = plugin.clearWindowTimeout;
  const originalGetActiveDocumentForMenu = plugin.getActiveDocument;
  const originalGetActiveWindowForMenu = plugin.getActiveWindow;
  const originalGetCompressedFilesCountForMenu = plugin.moveService.getCompressedFilesCount;
  const originalMoveCompressedToFilesForMenu = plugin.moveService.moveCompressedToFiles;
  const menuDocument = {
    body: createMockElement(),
    _listeners: {},
    createElement: () => createMockElement(),
    addEventListener(name, callback) {
      this._listeners[name] = this._listeners[name] || [];
      this._listeners[name].push(callback);
    },
    removeEventListener(name, callback) {
      this._listeners[name] = (this._listeners[name] || []).filter((listener) => listener !== callback);
    }
  };
  const menuWindow = {
    innerWidth: 1200,
    innerHeight: 800,
    _listeners: {},
    addEventListener(name, callback) {
      this._listeners[name] = this._listeners[name] || [];
      this._listeners[name].push(callback);
    },
    removeEventListener(name, callback) {
      this._listeners[name] = (this._listeners[name] || []).filter((listener) => listener !== callback);
    }
  };
  let statusMenuMoveCalls = 0;
  const createVisibleStatusMenuTarget = () => {
    const target = createMockElement();
    target.getBoundingClientRect = () => ({ left: 25, top: 120, width: 80, height: 20, bottom: 140 });
    return target;
  };
  try {
    plugin.getActiveDocument = () => menuDocument;
    plugin.getActiveWindow = () => menuWindow;
    plugin.setWindowTimeout = (callback) => {
      callback();
      return null;
    };
    plugin.moveService.getCompressedFilesCount = async () => 1;
    plugin.moveService.moveCompressedToFiles = async () => {
      statusMenuMoveCalls += 1;
    };
    const hiddenStatusMenuTarget = createMockElement();
    const hiddenStatusMenuWarnings = captureConsoleWarn();
    try {
      await plugin.statusBarController.showMenu({ target: hiddenStatusMenuTarget, preventDefault() {} });
    } finally {
      hiddenStatusMenuWarnings.restore();
    }
    assert(hiddenStatusMenuWarnings.messages.some((message) => message.includes("Status menu skipped because the status bar item is not visible")), "Hidden status menu did not emit the expected warning");
    assert(menuDocument.body.children.length === 0, "Status menu rendered for a hidden zero-size status bar item");
    await plugin.statusBarController.showMenu({ target: createVisibleStatusMenuTarget(), preventDefault() {} });
    const menu = menuDocument.body.children[0];
    assert(menu.attributes.role === "menu", "Status menu is missing role=menu");
    const moveItem = menu.children[menu.children.length - 1];
    assert(moveItem.tag === "button", "Status menu action is not rendered as a button");
    assert(moveItem.type === "button", "Status menu action button is missing type=button");
    assert(moveItem.attributes.role === "menuitem", "Status menu action button is missing role=menuitem");
    assert(plugin.statusBarItem.attributes["aria-expanded"] === "true", "Status bar aria-expanded did not change when menu opened");
    moveItem.dispatchEvent("click");
    assert(statusMenuMoveCalls === 1, "Status menu item did not run its action");
    assert(!menuDocument.body.contains(menu), "Status menu click did not remove the menu");
    assert(plugin.statusBarItem.attributes["aria-expanded"] === "false", "Status bar aria-expanded did not reset after menu action");
    assert((menuDocument._listeners.click || []).length === 0, "Status menu click left document click listeners behind");
    assert((menuDocument._listeners.keydown || []).length === 0, "Status menu click left document keydown listeners behind");
    assert((menuWindow._listeners.blur || []).length === 0, "Status menu click left window blur listeners behind");

    await plugin.statusBarController.showMenu({ keyboard: true, returnFocusTo: plugin.statusBarItem, target: createVisibleStatusMenuTarget() });
    const keyboardMenu = menuDocument.body.children[0];
    moveItem.dispatchEvent("click");
    moveItem.dispatchEvent("keydown", { key: "Enter", preventDefault() {} });
    assert.equal(statusMenuMoveCalls, 1, "Detached menu item still dispatches actions");
    assert(menuDocument.body.contains(keyboardMenu), "Detached item dismissed the next menu");
    assert.equal(moveItem._listeners.click.length + moveItem._listeners.keydown.length, 0);
    const firstKeyboardItem = keyboardMenu.children[1];
    const keyboardMoveItem = keyboardMenu.children[keyboardMenu.children.length - 1];
    assert(firstKeyboardItem.focused === true, "Keyboard-opened status menu did not focus the first menu item");
    let enterPreventedForMenuItem = false;
    keyboardMoveItem.dispatchEvent("keydown", {
      key: "Enter",
      preventDefault() {
        enterPreventedForMenuItem = true;
      }
    });
    assert(enterPreventedForMenuItem && statusMenuMoveCalls === 2, "Status menu Enter key did not run item action");
    assert(!menuDocument.body.contains(keyboardMenu), "Status menu Enter action did not close the menu");

    await plugin.statusBarController.showMenu({ keyboard: true, returnFocusTo: plugin.statusBarItem, target: createVisibleStatusMenuTarget() });
    const escapeMenu = menuDocument.body.children[0];
    plugin.statusBarItem.focused = false;
    let escapePreventedForMenu = false;
    menuDocument._listeners.keydown[0]?.({
      key: "Escape",
      preventDefault() {
        escapePreventedForMenu = true;
      },
      stopPropagation() {},
      stopImmediatePropagation() {}
    });
    assert(escapePreventedForMenu, "Status menu Escape key did not prevent default");
    assert(!menuDocument.body.contains(escapeMenu), "Status menu Escape key did not close the menu");
    assert(plugin.statusBarItem.focused === true, "Status menu Escape key did not restore focus");
    assert(plugin.statusBarItem.attributes["aria-expanded"] === "false", "Status bar aria-expanded did not reset after Escape");

    menuWindow.innerWidth = 800;
    menuWindow.innerHeight = 600;
    const edgeStatusMenuTarget = createMockElement();
    edgeStatusMenuTarget.getBoundingClientRect = () => ({ left: 790, top: 580, width: 20, height: 20, bottom: 600 });
    await plugin.statusBarController.showMenu({ target: edgeStatusMenuTarget, preventDefault() {} });
    const edgeMenu = menuDocument.body.children[0];
    const edgeLeft = Number.parseInt(edgeMenu.style.getPropertyValue("--local-image-compress-status-menu-left"), 10);
    const edgeTop = Number.parseInt(edgeMenu.style.getPropertyValue("--local-image-compress-status-menu-top"), 10);
    assert(edgeLeft === 430, `Right-edge status menu left was not clamped to the viewport: ${edgeLeft}`);
    assert(edgeTop >= 10 && edgeTop <= 430, `Bottom-edge status menu top was not clamped to the viewport: ${edgeTop}`);
    plugin.statusBarController.closeMenu();

    const capturedMenuDocument = {
      body: createMockElement(),
      _listeners: {},
      createElement() {
        const element = createMockElement();
        element.ownerDocumentName = "captured";
        return element;
      },
      addEventListener(name, callback) {
        this._listeners[name] = this._listeners[name] || [];
        this._listeners[name].push(callback);
      },
      removeEventListener(name, callback) {
        this._listeners[name] = (this._listeners[name] || []).filter((listener) => listener !== callback);
      }
    };
    const switchedMenuDocument = {
      body: createMockElement(),
      createElement() {
        const element = createMockElement();
        element.ownerDocumentName = "switched";
        return element;
      },
      addEventListener() {},
      removeEventListener() {}
    };
    let activeDocumentReadsDuringMenuOpen = 0;
    plugin.getActiveDocument = () => {
      activeDocumentReadsDuringMenuOpen += 1;
      return activeDocumentReadsDuringMenuOpen === 1 ? capturedMenuDocument : switchedMenuDocument;
    };
    await plugin.statusBarController.showMenu({ target: createVisibleStatusMenuTarget(), preventDefault() {} });
    assert(activeDocumentReadsDuringMenuOpen === 1, "Status menu re-read activeDocument after async count lookup");
    assert(capturedMenuDocument.body.children.length === 1 && switchedMenuDocument.body.children.length === 0, "Status menu was created in a different document than the one captured at open");
    plugin.statusBarController.closeMenu();
  } finally {
    plugin.statusBarController.closeMenu();
    plugin.getActiveDocument = originalGetActiveDocumentForMenu;
    plugin.getActiveWindow = originalGetActiveWindowForMenu;
    plugin.moveService.getCompressedFilesCount = originalGetCompressedFilesCountForMenu;
    plugin.moveService.moveCompressedToFiles = originalMoveCompressedToFilesForMenu;
    plugin.setWindowTimeout = originalSetTimeout;
  }

  const deferredMenuDocument = {
    body: createMockElement(),
    _listeners: {},
    createElement: () => createMockElement(),
    addEventListener(name, callback) {
      this._listeners[name] = this._listeners[name] || [];
      this._listeners[name].push(callback);
    },
    removeEventListener(name, callback) {
      this._listeners[name] = (this._listeners[name] || []).filter((listener) => listener !== callback);
    }
  };
  const deferredMenuWindow = {
    innerWidth: 1200,
    _listeners: {},
    addEventListener(name, callback) {
      this._listeners[name] = this._listeners[name] || [];
      this._listeners[name].push(callback);
    },
    removeEventListener(name, callback) {
      this._listeners[name] = (this._listeners[name] || []).filter((listener) => listener !== callback);
    }
  };
  const deferredMenuTimers = [];
  try {
    plugin.getActiveDocument = () => deferredMenuDocument;
    plugin.getActiveWindow = () => deferredMenuWindow;
    plugin.setWindowTimeout = (callback, delay) => {
      const timer = { callback, delay, cleared: false };
      deferredMenuTimers.push(timer);
      return timer;
    };
    plugin.clearWindowTimeout = (timer) => {
      if (timer) timer.cleared = true;
    };
    plugin.moveService.getCompressedFilesCount = async () => 0;
    await plugin.statusBarController.showMenu({ target: createVisibleStatusMenuTarget(), preventDefault() {} });
    assert(deferredMenuTimers.length === 1, `Status menu did not schedule exactly one deferred click listener: ${deferredMenuTimers.length}`);
    plugin.statusBarController.closeMenu();
    assert(deferredMenuTimers[0].cleared === true, "closeMenu() did not cancel the deferred status-menu click listener");
    assert(deferredMenuDocument.body.children.length === 0, "closeMenu() left the status menu DOM behind");
    assert((deferredMenuDocument._listeners.click || []).length === 0, "closeMenu() left document click listeners behind");
    assert((deferredMenuDocument._listeners.keydown || []).length === 0, "closeMenu() left document keydown listeners behind");
    assert((deferredMenuWindow._listeners.blur || []).length === 0, "closeMenu() left window blur listeners behind");
  } finally {
    plugin.getActiveDocument = originalGetActiveDocumentForMenu;
    plugin.getActiveWindow = originalGetActiveWindowForMenu;
    plugin.moveService.getCompressedFilesCount = originalGetCompressedFilesCountForMenu;
    plugin.setWindowTimeout = originalSetTimeout;
    plugin.clearWindowTimeout = originalClearTimeout;
    plugin.statusBarController.closeMenu();
  }

  await runOverlappingStatusChecks(plugin);
}

async function runOverlappingStatusChecks(plugin) {
  const doc = Object.assign(createMockElement(), { body: createMockElement() });
  const win = Object.assign(createMockElement(), { innerWidth: 1200, innerHeight: 800 });
  const timers = [];
  const frames = [];
  const trigger = Object.assign(createMockElement(), {
    getBoundingClientRect: () => ({ left: 30, top: 50, width: 20, height: 20 }),
    show() {}, hide() {}, isConnected: true, ownerDocument: doc
  });
  const host = Object.assign(Object.create(plugin), {
    getActiveDocument: () => doc,
    getActiveWindow: () => win,
    setWindowTimeout(callback) {
      const timer = { callback, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearWindowTimeout(timer) { timer.cleared = true; },
    requestWindowAnimationFrame(callback) { frames.push(callback); },
    moveService: { getCompressedFilesCount: async () => 1 },
    statusBarItem: trigger
  });
  const controller = new plugin.statusBarController.constructor(host);
  host.statusBarController = controller;
  const open = () => controller.showMenu({ target: trigger, keyboard: true, returnFocusTo: trigger });
  const counts = (n) => ({ totalImages: 10, uncompressedImages: n });
  const startRead = (operation) => {
    let finish, fail;
    host.getImageCompressionCounts = () => new Promise((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const waiting = operation();
    host.getImageCompressionCounts = async () => counts(2);
    return { waiting, finish, fail };
  };
  const old = startRead(open);
  await open();
  const current = doc.body.children[0];
  old.finish(counts(1));
  await old.waiting;
  assert.equal(doc.body.children.length, 1, "Late counts added another status menu");
  assert.equal(doc.body.children[0], current);
  assert.equal(doc._listeners.keydown.length, 1);
  assert.equal(win._listeners.blur.length, 1);
  const oldTimer = timers.at(-1);
  let moveCalls = 0;
  host.moveService.moveCompressedToFiles = async () => { moveCalls++; };
  const detached = current.children.at(-1);
  const oldAction = detached._listeners.click[0];
  controller.closeMenu(true);
  assert(oldTimer.cleared);
  await open();
  trigger.focused = false;
  oldTimer.callback();
  const replacement = doc.body.children[0];
  detached.dispatchEvent("click");
  detached.dispatchEvent("keydown", { key: "Enter", preventDefault() {} });
  oldAction();
  assert.equal(moveCalls, 0, "A detached or queued menu action ran after close");
  assert.equal(doc.body.children[0], replacement);
  assert.equal(detached._listeners.click.length + detached._listeners.keydown.length, 0);
  host.isUnloading = true;
  replacement.children.at(-1).dispatchEvent("click");
  assert.equal(moveCalls, 0, "A menu action ran during unload");
  host.isUnloading = false;
  for (const frame of frames.splice(0)) frame();
  assert(!trigger.focused, "A previous menu stole keyboard focus");
  controller.closeMenu();
  assert(timers.at(-1).cleared, "An old timer cleared the replacement timer handle");
  assert.equal(doc.body.children.length, 0);
  assert.equal(doc._listeners.keydown.length, 0);
  assert.equal(win._listeners.blur.length, 0);

  const addEvent = win.addEventListener;
  win.addEventListener = () => { throw new Error("window closed"); };
  await assert.rejects(open(), /window closed/);
  win.addEventListener = addEvent;
  assert.equal(doc.body.children.length, 0, "Failed registration left a partial status menu");
  assert.equal(doc._listeners.keydown.length, 0);
  assert.equal(trigger.attributes["aria-expanded"], "false");
  assert(timers.at(-1).cleared);

  const makeDiv = doc.body.createDiv.bind(doc.body);
  doc.body.createDiv = () => {
    const menu = makeDiv();
    menu.createEl = () => { throw new Error("render failed"); };
    return menu;
  };
  await assert.rejects(open(), /render failed/);
  doc.body.createDiv = makeDiv;
  assert.equal(doc.body.children.length, 0, "Failed rendering left an orphaned status menu");

  await open();
  timers.at(-1).callback();
  const oldOutside = doc._listeners.click[0];
  const oldEscape = doc._listeners.keydown[0];
  const oldBlur = win._listeners.blur[0];
  await open();
  const live = doc.body.children[0];
  oldOutside({ target: null });
  oldEscape({ key: "Escape", stopPropagation() { assert.fail("Detached menu handled Escape"); } });
  oldBlur();
  assert.equal(doc.body.children[0], live);
  controller.closeMenu();
  assert.equal(doc._listeners.click.length + doc._listeners.keydown.length + win._listeners.blur.length, 0);

  const clearTimer = host.clearWindowTimeout;
  await open();
  const pending = timers.at(-1);
  host.clearWindowTimeout = () => { throw new Error("detached window"); };
  controller.closeMenu();
  host.clearWindowTimeout = clearTimer;
  pending.callback();
  assert.equal(doc.body.children.length, 0);
  assert.equal(doc._listeners.click.length + doc._listeners.keydown.length + win._listeners.blur.length, 0);

  const dismissed = startRead(open);
  controller.closeMenu();
  dismissed.finish(counts(1));
  await dismissed.waiting;
  assert.equal(doc.body.children.length, 0, "A closed menu reopened after its count loaded");

  const staleError = startRead(open);
  await open();
  staleError.fail(new Error("superseded"));
  await staleError.waiting;
  assert.equal(doc.body.children.length, 1);
  assert.equal(trigger.attributes["aria-expanded"], "true");
  controller.closeMenu(true);
  trigger.focused = false;
  doc.activeElement = createMockElement();
  for (const frame of frames.splice(0)) frame();
  assert(!trigger.focused, "Closing a menu stole focus from another control");
  doc.activeElement = null;
  const activeError = startRead(open);
  activeError.fail(new Error("current read failed"));
  await assert.rejects(activeError.waiting, /current read failed/);

  const oldStatus = startRead(() => controller.update());
  await controller.update();
  const currentLabel = trigger.getText();
  assert.match(currentLabel, /2 \/ 10/);
  oldStatus.finish(counts(1));
  await oldStatus.waiting;
  assert.equal(trigger.getText(), currentLabel, "Older status overwrote the latest counts");
  const afterUnload = startRead(() => controller.update());
  host.isUnloading = true;
  afterUnload.finish(counts(5));
  await afterUnload.waiting;
  assert.equal(trigger.getText(), currentLabel, "Unloaded status bar still receives writes");
}

module.exports = { runStatusBarChecks, runOverlappingStatusChecks };
