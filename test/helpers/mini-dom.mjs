/**
 * Minimal deterministic DOM used only by the offline page-level regression.
 * It implements the small browser surface consumed by src/ui/app.js: element
 * creation, attributes/classes, text, focus/blur, event listeners, and a
 * static-HTML parser for the real src/ui/index.html.
 */

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function createStyle() {
  return {
    setProperty(name, value) {
      this[name] = String(value);
    },
    removeProperty(name) {
      delete this[name];
    },
  };
}

class MiniNode {
  constructor(tagName, ownerDocument, nodeType = 1) {
    this.tagName = String(tagName || "").toUpperCase();
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this._text = "";
    this._listeners = new Map();
    this.attributes = new Map();
    this.className = "";
    this.id = "";
    this.style = createStyle();
    this.dataset = {};
    this.title = "";
    this.placeholder = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.tabIndex = -1;
  }

  get classList() {
    const node = this;
    const names = () => (node.className || "").split(/\s+/).filter(Boolean);
    return {
      add(...values) {
        const set = new Set(names());
        for (const value of values) {
          for (const part of String(value).split(/\s+/).filter(Boolean)) {
            set.add(part);
          }
        }
        node.className = Array.from(set).join(" ");
      },
      remove(...values) {
        const remove = new Set(values.flatMap((value) => String(value).split(/\s+/).filter(Boolean)));
        node.className = names().filter((name) => !remove.has(name)).join(" ");
      },
      toggle(value, force) {
        const has = names().includes(value);
        const next = force === undefined ? !has : Boolean(force);
        if (next) {
          this.add(value);
        } else {
          this.remove(value);
        }
        return next;
      },
      contains(value) {
        return names().includes(value);
      },
    };
  }

  get textContent() {
    let text = this._text;
    for (const child of this.children) {
      text += child.textContent;
    }
    return text;
  }

  set textContent(value) {
    for (const child of this.children) {
      child.parentNode = null;
    }
    this.children = [];
    this._text = value === undefined || value === null ? "" : String(value);
  }

  get childNodes() {
    return this.children;
  }

  appendChild(node) {
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) {
      this.children.splice(index, 1);
      node.parentNode = null;
    }
    return node;
  }

  replaceChildren(...nodes) {
    for (const child of this.children) {
      child.parentNode = null;
    }
    this.children = [];
    this._text = "";
    for (const node of nodes) {
      this.appendChild(node);
    }
  }

  contains(node) {
    if (node === this) {
      return true;
    }
    return this.children.some((child) => child.contains(node));
  }

  setAttribute(name, value) {
    const key = String(name);
    const text = String(value);
    this.attributes.set(key, text);
    if (key === "id") {
      this.id = text;
      if (this.ownerDocument) {
        this.ownerDocument._indexId(this);
      }
    } else if (key === "class") {
      this.className = text;
    }
  }

  getAttribute(name) {
    const key = String(name);
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(String(name));
  }

  removeAttribute(name) {
    this.attributes.delete(String(name));
  }

  addEventListener(type, listener) {
    const key = String(type);
    if (!this._listeners.has(key)) {
      this._listeners.set(key, []);
    }
    this._listeners.get(key).push(listener);
  }

  removeEventListener(type, listener) {
    const listeners = this._listeners.get(String(type)) || [];
    this._listeners.set(String(type), listeners.filter((entry) => entry !== listener));
  }

  dispatchEvent(event) {
    if (!event.target) {
      event.target = this;
    }
    if (!event.currentTarget) {
      event.currentTarget = this;
    }
    if (typeof event.preventDefault !== "function") {
      event.defaultPrevented = false;
      event.preventDefault = function preventDefault() {
        this.defaultPrevented = true;
      };
    }
    for (const listener of [...(this._listeners.get(event.type) || [])]) {
      listener.call(this, event);
    }
    return !event.defaultPrevented;
  }

  _emit(type, extra = {}) {
    const event = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      ...extra,
    };
    for (const listener of [...(this._listeners.get(type) || [])]) {
      listener.call(this, event);
    }
    return event;
  }

  dispatchEvent(event) {
    if (!event.target) {
      event.target = this;
    }
    if (!event.currentTarget) {
      event.currentTarget = this;
    }
    if (typeof event.preventDefault !== "function") {
      event.defaultPrevented = false;
      event.preventDefault = function preventDefault() {
        this.defaultPrevented = true;
      };
    }
    for (const listener of [...(this._listeners.get(event.type) || [])]) {
      listener.call(this, event);
    }
    return !event.defaultPrevented;
  }

  click() {
    this.dispatchEvent({ type: "click" });
  }

  focus() {
    if (this.ownerDocument) {
      this.ownerDocument._focus(this);
    }
  }

  blur() {
    if (this.ownerDocument) {
      this.ownerDocument._blur(this);
    }
  }
}

class MiniDocument {
  constructor() {
    this._ids = new Map();
    this._listeners = new Map();
    this.activeElement = null;
    this.title = "";
    this.visibilityState = "visible";
    this.documentElement = null;
    this.body = null;
    this.defaultView = null;
  }

  createElement(tagName) {
    return new MiniNode(tagName, this);
  }

  createElementNS(_namespace, tagName) {
    return new MiniNode(tagName, this);
  }

  createTextNode(text) {
    const node = new MiniNode("#text", this, 3);
    node._text = String(text);
    return node;
  }

  _indexId(node) {
    if (node.id) {
      this._ids.set(node.id, node);
    }
  }

  getElementById(id) {
    return this._ids.get(id) || null;
  }

  addEventListener(type, listener) {
    const key = String(type);
    if (!this._listeners.has(key)) {
      this._listeners.set(key, []);
    }
    this._listeners.get(key).push(listener);
  }

  removeEventListener(type, listener) {
    const listeners = this._listeners.get(String(type)) || [];
    this._listeners.set(String(type), listeners.filter((entry) => entry !== listener));
  }

  dispatchEvent(event) {
    if (!event.target) {
      event.target = this;
    }
    if (!event.currentTarget) {
      event.currentTarget = this;
    }
    if (typeof event.preventDefault !== "function") {
      event.defaultPrevented = false;
      event.preventDefault = function preventDefault() {
        this.defaultPrevented = true;
      };
    }
    for (const listener of [...(this._listeners.get(event.type) || [])]) {
      listener.call(this, event);
    }
    return !event.defaultPrevented;
  }

  _focus(node) {
    if (this.activeElement === node) {
      return;
    }
    const previous = this.activeElement;
    if (previous) {
      previous._emit("blur", { relatedTarget: node });
    }
    this.activeElement = node;
    node._emit("focus", { relatedTarget: previous });
  }

  _blur(node) {
    if (this.activeElement !== node) {
      return;
    }
    this.activeElement = null;
    node._emit("blur", { relatedTarget: null });
  }
}

function applyAttribute(node, name, value) {
  node.setAttribute(name, value);
  if (name === "type") {
    node.type = value;
  } else if (name === "value") {
    node.value = value;
  } else if (name === "placeholder") {
    node.placeholder = value;
  } else if (name === "title") {
    node.title = value;
  } else if (name === "checked") {
    node.checked = true;
  } else if (name === "disabled") {
    node.disabled = true;
  }
}

function parseHtml(html, document) {
  const container = new MiniNode("#document", document);
  const stack = [container];
  const tokenPattern = /<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|<\/?[a-zA-Z][^>]*>/gi;
  let match;

  while ((match = tokenPattern.exec(html))) {
    const token = match[0];
    if (token.startsWith("<!--") || token.startsWith("<!DOCTYPE")) {
      continue;
    }
    if (token.startsWith("</")) {
      const name = token.slice(2, -1).trim().toUpperCase();
      while (stack.length > 1) {
        const node = stack.pop();
        if (node.tagName === name) {
          break;
        }
      }
      continue;
    }

    const nameMatch = token.match(/^<([a-zA-Z][\w-]*)/);
    if (!nameMatch) {
      continue;
    }
    const tagName = nameMatch[1];
    const selfClosing = token.endsWith("/>") || VOID_TAGS.has(tagName.toLowerCase());
    const rawAttributes = token.slice(
      nameMatch[0].length,
      token.length - (selfClosing ? (token.endsWith("/>") ? 2 : 1) : 1),
    );
    const node = new MiniNode(tagName, document);
    const attributePattern = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let attribute;
    while ((attribute = attributePattern.exec(rawAttributes))) {
      const value = attribute[2] ?? attribute[3] ?? attribute[4] ?? "";
      applyAttribute(node, attribute[1], value);
    }
    stack[stack.length - 1].appendChild(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  const htmlNode = container.children.find((child) => child.tagName === "HTML");
  return {
    container,
    htmlNode: htmlNode || null,
    bodyNode: htmlNode
      ? (function findBody(node) {
          if (node.tagName === "BODY") {
            return node;
          }
          for (const child of node.children) {
            const found = findBody(child);
            if (found) {
              return found;
            }
          }
          return null;
        })(htmlNode)
      : null,
  };
}

export function createDom(html) {
  const document = new MiniDocument();
  const parsed = parseHtml(html, document);
  document.documentElement = parsed.htmlNode;
  document.body = parsed.bodyNode;
  for (const node of [parsed.container, ...parsed.container.children]) {
    const collect = (current) => {
      if (current.id) {
        document._indexId(current);
      }
      for (const child of current.children) {
        collect(child);
      }
    };
    collect(node);
  }
  return document;
}

export function createWindow(document) {
  const window = {
    location: {
      pathname: "/",
      search: "",
      hash: "",
      replace() {},
      reload() {},
    },
    __MULTI_USAGE_TOKEN__: "offline-page-test-token",
    document,
  };
  document.defaultView = window;
  return window;
}

export function fireEvent(node, type, extra = {}) {
  const event = {
    type,
    target: node,
    currentTarget: node,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
    ...extra,
  };
  node.dispatchEvent(event);
  return event;
}

export function findByClass(root, className) {
  if (!root) {
    return null;
  }
  if (root.classList && root.classList.contains(className)) {
    return root;
  }
  for (const child of root.children || []) {
    const found = findByClass(child, className);
    if (found) {
      return found;
    }
  }
  return null;
}

export function findAllByClass(root, className, output = []) {
  if (!root) {
    return output;
  }
  if (root.classList && root.classList.contains(className)) {
    output.push(root);
  }
  for (const child of root.children || []) {
    findAllByClass(child, className, output);
  }
  return output;
}

export async function settleUntil(predicate, { attempts = 100, message = "page state did not settle" } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => queueMicrotask(resolve));
  }
  throw new Error(message);
}
