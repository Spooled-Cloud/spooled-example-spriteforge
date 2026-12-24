// Runs the real public/app.js in Node: a small stand-in for the document, and
// fetch and EventSource that talk to a running server. Only what app.js uses.
import { readFileSync } from "node:fs";
import * as logFormat from "../../public/log-format.js";

const SOURCE = readFileSync(new URL("../../public/app.js", import.meta.url), "utf8")
  .replace(/^import \{([^}]*)\} from '\.\/log-format\.js';$/m, "const {$1} = logFormat;");

function element(id) {
  const listeners = {};
  const children = [];
  const classes = new Set();
  let html = "";
  const el = {
    id,
    children,
    style: {},
    dataset: {},
    value: "",
    textContent: "",
    hidden: false,
    disabled: false,
    get className() {
      return [...classes].join(" ");
    },
    set className(v) {
      classes.clear();
      for (const c of v.split(" ").filter(Boolean)) classes.add(c);
    },
    get innerHTML() {
      return html;
    },
    set innerHTML(v) {
      html = v;
      children.length = 0;
    },
    get firstChild() {
      return children[0] ?? null;
    },
    get lastChild() {
      return children.at(-1) ?? null;
    },
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    appendChild: (c) => children.push(c),
    insertBefore: (c) => children.unshift(c),
    removeChild: (c) => children.splice(children.indexOf(c), 1),
    addEventListener: (name, f) => (listeners[name] ??= []).push(f),
    // As in a browser, a disabled button gets no click.
    fire: (name) => el.disabled || (listeners[name] ?? []).forEach((f) => f({ preventDefault() {} })),
    setAttribute() {},
    closest: () => null,
    querySelector: () => (el.inner ??= element()),
    getContext: () => new Proxy({}, { get: () => () => {}, set: () => true }),
  };
  return el;
}

export function openPage(base, address) {
  const headers = { "cf-connecting-ip": address };
  const byId = new Map();
  const onDocument = {};
  const document = {
    hidden: false,
    getElementById: (id) => byId.get(id) ?? byId.set(id, element(id)).get(id),
    querySelectorAll: () => [],
    createElement: () => element(),
    addEventListener: (name, f) => (onDocument[name] ??= []).push(f),
  };
  const requests = [];
  const timers = new Set();
  const closing = new AbortController();
  const page = { base, live: true };

  const env = {
    logFormat,
    document,
    window: { matchMedia: () => ({ matches: false }), addEventListener() {} },
    console: { ...console, log() {} },
    requestAnimationFrame() {},
    setInterval: (f, ms) => {
      const t = setInterval(f, ms);
      timers.add(t);
      return t;
    },
    fetch: async (path, options) => {
      const request = { path, body: JSON.parse(options.body) };
      requests.push(request);
      const res = await fetch(page.base + path, { ...options, headers: { ...options.headers, ...headers } });
      request.status = res.status;
      return res;
    },
    EventSource: class {
      static CLOSED = 2;
      listeners = {};
      constructor(path) {
        void this.read(path);
      }
      addEventListener(name, f) {
        this.listeners[name] = f;
      }
      async read(path) {
        while (!closing.signal.aborted) {
          try {
            const res = await fetch(page.base + path, { headers, signal: closing.signal });
            let text = "";
            for await (const chunk of res.body) {
              text += Buffer.from(chunk).toString();
              const parts = text.split("\n\n");
              text = parts.pop();
              for (const part of parts) {
                const [, name, data] = /^event: (.*)\ndata: (.*)$/s.exec(part);
                if (name === "spooled" && !page.live) continue;
                this.listeners[name]?.({ data });
              }
            }
          } catch {
            // closed, or the server is away
          }
          if (closing.signal.aborted) return;
          this.onerror?.();
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    },
  };
  document.getElementById("frames").value = "4";
  document.getElementById("chaos").value = "0";
  document.getElementById("sticky-forge");
  new Function(...Object.keys(env), SOURCE)(...Object.values(env));

  const el = (id) => document.getElementById(id);
  return Object.assign(page, {
    el,
    requests,
    asked: (path) => requests.filter((r) => r.path === path),
    pressShortcut: () =>
      onDocument.keydown.forEach((f) => f({ key: "Enter", ctrlKey: true, preventDefault() {} })),
    status: () => el("preview-status").textContent,
    message: () => el("preview-meta").textContent,
    step: () => [1, 2, 3, 4, 5].find((n) => el(`step-${n}`).classList.contains("active")) ?? 0,
    rows: () => el("jobs").children.length,
    log: () => el("log").children.map((c) => c.innerHTML.replace(/<[^>]+>/g, "")).reverse(),
    close: () => {
      closing.abort();
      timers.forEach(clearInterval);
    },
  });
}
