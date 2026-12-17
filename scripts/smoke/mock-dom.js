"use strict";

function createMockElement() {
  const classes = new Set();
  const listeners = {};
  const children = [];
  const styleState = {};
  const style = {};
  Object.defineProperty(style, "width", {
    get() {
      return styleState.width;
    },
    set(value) {
      styleState.width = value;
      if (Array.isArray(global.__progressWidthUpdates)) {
        global.__progressWidthUpdates.push(value);
      }
    }
  });
  style.setProperty = (name, value) => {
    styleState[name] = String(value);
    style[name] = String(value);
    if (name === "--local-image-compress-progress-width" && Array.isArray(global.__progressWidthUpdates)) {
      global.__progressWidthUpdates.push(value);
    }
  };
  style.getPropertyValue = (name) => styleState[name] || "";
  const element = {
    attributes: {},
    style,
    children,
    _listeners: listeners,
    classList: {
      add(...names) {
        for (const name of names) classes.add(name);
        element.className = Array.from(classes).join(" ");
      },
      remove(...names) {
        for (const name of names) classes.delete(name);
        element.className = Array.from(classes).join(" ");
      },
      contains(name) {
        return classes.has(name);
      }
    },
    className: "",
    addClass(name) {
      this.classList.add(name);
    },
    removeClass(name) {
      this.classList.remove(name);
    },
    setCssProps(props) {
      for (const [name, value] of Object.entries(props)) {
        style.setProperty(name, value);
      }
    },
    empty() {
      for (const child of children.splice(0)) child.parentElement = null;
      this.textContent = "";
    },
    appendChild(child) {
      if (child.parentElement?.removeChild) {
        child.parentElement.removeChild(child);
      }
      children.push(child);
      child.parentElement = element;
    },
    removeChild(child) {
      const index = children.indexOf(child);
      if (index !== -1) {
        children.splice(index, 1);
      }
      child.parentElement = null;
    },
    contains(child) {
      return child === element || children.includes(child) || children.some((nested) => nested.contains && nested.contains(child));
    },
    createEl(tag, opts) {
      const child = Object.assign(createMockElement(), {
        tag,
        opts,
        textContent: opts && opts.text
      });
      if (opts && opts.cls) {
        child.classList.add(...String(opts.cls).split(/\s+/));
      }
      this.appendChild(child);
      return child;
    },
    createDiv(opts) {
      const child = Object.assign(createMockElement(), { opts });
      if (opts && opts.cls) {
        child.classList.add(...String(opts.cls).split(/\s+/));
      }
      this.appendChild(child);
      return child;
    },
    createSpan(opts) {
      return this.createEl("span", opts);
    },
    setText(text) {
      this.text = text;
    },
    getText() {
      return this.text || this.textContent || "";
    },
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    getAttribute(name) {
      return this.attributes[name] ?? null;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 0, height: 0 };
    },
    addEventListener(name, callback) {
      listeners[name] = listeners[name] || [];
      listeners[name].push(callback);
    },
    removeEventListener(name, callback) {
      if (!listeners[name]) return;
      listeners[name] = listeners[name].filter((listener) => listener !== callback);
    },
    dispatchEvent(name, event = {}) {
      for (const listener of listeners[name] || []) {
        listener(event);
      }
    },
    querySelectorAll(selector) {
      if (!String(selector || "").startsWith(".")) {
        return [];
      }
      const className = String(selector).slice(1);
      const result = [];
      const visit = (node) => {
        if (node.classList?.contains?.(className)) {
          result.push(node);
        }
        for (const child of node.children || []) {
          visit(child);
        }
      };
      visit(element);
      return result;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    toggle() {},
    focus() {
      this.focused = true;
    }
  };
  return element;
}

function createMockDocument() {
  const doc = {
    activeElement: null,
    body: createMockElement(),
    createElement(tag) {
      const element = Object.assign(createMockElement(), {
        tag,
        id: "",
        value: "",
        textContent: ""
      });
      element.focus = () => {
        doc.activeElement = element;
      };
      return element;
    }
  };
  return doc;
}

class Component {
  constructor() {
    this.registeredCallbacks = [];
  }
  load() {
    this.loaded = true;
  }
  register(callback) {
    this.registeredCallbacks.push(callback);
  }
  registerDomEvent(element, type, callback) {
    if (!this.loaded) throw new Error("Unloaded Component registered a DOM listener: " + type);
    element.addEventListener(type, callback);
    this.register(() => element.removeEventListener(type, callback));
  }
  unload() {
    this.loaded = false;
    for (const callback of this.registeredCallbacks.splice(0).reverse()) {
      callback();
    }
  }
}

module.exports = { Component, createMockDocument, createMockElement };
