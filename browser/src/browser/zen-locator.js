// @ts-check
/**
 * The page-side locator script for the Zen lane.
 *
 * `zen-page.ts` ships this file as text and calls it inside the page:
 *
 *   (async () => { <this file>; return zenLocator(OP, SPEC, ARG, TARGET, FN); })()
 *
 * It runs in the browsing context, so it is self-contained: no imports and no
 * closure over module scope. It is checked by `tsconfig.dom.json` (DOM types),
 * never by the server project, exactly like `mobile/src/runtime.js`.
 *
 * `SPEC`/`TARGET` are query specs, `ARG` is the extra argument the engine
 * passed, and `FN` is the optional callback source for evaluate/evaluateAll.
 *
 * @param {string} OP
 * @param {any} SPEC
 * @param {any} ARG
 * @param {any} TARGET
 * @param {any} FN
 * @returns {Promise<any>}
 */
async function zenLocator(OP, SPEC, ARG, TARGET, FN) {
  /** @param {string} value */
  const normalize = (value) => value.replace(/\s+/g, " ").trim();
  /**
   * @param {any} value
   * @param {any} pattern
   */
  const matchesText = (value, pattern) => {
    if (value === null || value === undefined) return false;
    if (pattern.regex) {
      return new RegExp(pattern.text, pattern.flags || "").test(value);
    }
    const normalized = normalize(value);
    return pattern.exact
      ? normalized === pattern.text
      : normalized.toLowerCase().includes(pattern.text.toLowerCase());
  };
  /** @param {any} el */
  const visible = (el) => {
    const view = el.ownerDocument.defaultView;
    if (!view) return false;
    const style = view.getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  /** @param {any} el */
  const roleOf = (el) => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "button") return "button";
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return "combobox";
    if (tag === "nav") return "navigation";
    if (tag === "main") return "main";
    if (tag === "img") return "img";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "search") return "searchbox";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "button" || type === "submit" || type === "reset") {
        return "button";
      }
      return "textbox";
    }
    return "generic";
  };
  /** @param {any} el */
  const nameOf = (el) => {
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((/** @type {string} */ id) => el.ownerDocument.getElementById(id))
        .filter(Boolean)
        .map((/** @type {any} */ node) => normalize(node.textContent || ""));
      if (parts.length > 0) return parts.join(" ");
    }
    const aria = el.getAttribute("aria-label");
    if (aria) return aria;
    if (el.labels && el.labels.length > 0) {
      return normalize(
        Array.from(el.labels)
          .map((/** @type {any} */ label) => label.textContent || "")
          .join(" "),
      );
    }
    if (el.tagName.toLowerCase() === "img") return el.getAttribute("alt") || "";
    return normalize(el.textContent || "");
  };
  /**
   * @param {any} spec
   * @returns {any[]}
   */
  const resolve = (spec) => {
    switch (spec.kind) {
      case "css":
        return Array.from(document.querySelectorAll(spec.selector));
      case "text": {
        const all = Array.from(document.querySelectorAll("body *")).filter(
          (el) => matchesText(el.textContent, spec.pattern),
        );
        return all.filter(
          (el) => !Array.from(el.children).some((child) => all.includes(child)),
        );
      }
      case "role":
        return Array.from(document.querySelectorAll("*")).filter(
          (el) =>
            roleOf(el) === spec.role &&
            (spec.name === null || matchesText(nameOf(el), spec.name)),
        );
      case "placeholder":
        return Array.from(document.querySelectorAll("[placeholder]")).filter(
          (el) =>
            matchesText(el.getAttribute("placeholder") || "", spec.pattern),
        );
      case "or": {
        const seen = new Set();
        const out = [];
        for (const el of [...resolve(spec.left), ...resolve(spec.right)]) {
          if (!seen.has(el)) {
            seen.add(el);
            out.push(el);
          }
        }
        return out;
      }
      case "first":
        return resolve(spec.base).slice(0, 1);
      case "nth": {
        const list = resolve(spec.base);
        const index = spec.index < 0 ? list.length + spec.index : spec.index;
        return index >= 0 && index < list.length ? [list[index]] : [];
      }
      default:
        throw new Error("Unknown query kind " + JSON.stringify(spec));
    }
  };
  const found = resolve(SPEC);
  const strictOne = () => {
    if (found.length === 0) {
      throw new Error("No element matches " + JSON.stringify(SPEC));
    }
    if (found.length > 1) {
      throw new Error(
        "Strict mode violation: " +
          JSON.stringify(SPEC) +
          " resolved to " +
          found.length +
          " elements; use first() or nth() to narrow",
      );
    }
    return found[0];
  };
  /** @param {any} el */
  const centerOf = (el) => {
    el.scrollIntoView({ block: "center", inline: "center" });
    const rect = el.getBoundingClientRect();
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
  };

  switch (OP) {
    case "count":
      return found.length;
    case "visible": {
      if (found.length > 1) {
        throw new Error(
          "Strict mode violation: " +
            JSON.stringify(SPEC) +
            " resolved to " +
            found.length +
            " elements; use first() or nth() to narrow",
        );
      }
      return found.length === 1 && visible(found[0]);
    }
    case "wait":
      return JSON.stringify({
        count: found.length,
        visible: found.length === 1 && visible(found[0]),
      });
    case "click":
    case "hover":
      return JSON.stringify(centerOf(strictOne()));
    case "drag": {
      const source = strictOne();
      if (TARGET === null) throw new Error("drag needs a target spec");
      const targets = resolve(TARGET);
      if (targets.length !== 1) {
        throw new Error(
          "Strict mode violation: drag target resolved to " +
            targets.length +
            " elements",
        );
      }
      return JSON.stringify({
        from: centerOf(source),
        to: centerOf(targets[0]),
      });
    }
    case "fill": {
      const el = strictOne();
      el.focus();
      if (!("value" in el)) {
        if (!el.isContentEditable) {
          throw new Error("fill needs an input, textarea or contenteditable");
        }
        el.textContent = ARG;
      } else {
        const descriptor = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(el),
          "value",
        );
        if (descriptor && descriptor.set) descriptor.set.call(el, ARG);
        else el.value = ARG;
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    case "select": {
      const el = strictOne();
      if (!el.options) throw new Error("selectOption needs a <select>");
      const wanted = Array.isArray(ARG) ? ARG : [ARG];
      for (const option of Array.from(el.options)) {
        option.selected =
          wanted.includes(option.value) ||
          wanted.includes(normalize(option.text));
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return JSON.stringify(
        Array.from(el.selectedOptions || []).map(
          (/** @type {any} */ option) => option.value,
        ),
      );
    }
    case "check":
    case "uncheck": {
      const el = strictOne();
      if (el.type !== "checkbox" && el.type !== "radio") {
        throw new Error(OP + " needs a checkbox or radio input");
      }
      const wanted = OP === "check";
      if (el.checked !== wanted) {
        el.checked = wanted;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return el.checked;
    }
    case "press": {
      const el = strictOne();
      el.focus();
      return true;
    }
    case "scroll": {
      strictOne().scrollIntoView({ block: "center", inline: "center" });
      return true;
    }
    case "text":
      return strictOne().textContent || "";
    case "elementRef":
      return strictOne();
    case "evaluate": {
      const out = await FN(strictOne(), ARG);
      if (out === undefined) return JSON.stringify({ present: false });
      const json = JSON.stringify(out);
      if (json === undefined) {
        throw new Error(
          "evaluate callback returned a " +
            typeof out +
            ", which cannot be serialized",
        );
      }
      return '{"present":true,"value":' + json + "}";
    }
    case "evaluateAll": {
      const out = await FN(found, ARG);
      if (out === undefined) return JSON.stringify({ present: false });
      const json = JSON.stringify(out);
      if (json === undefined) {
        throw new Error(
          "evaluateAll callback returned a " +
            typeof out +
            ", which cannot be serialized",
        );
      }
      return '{"present":true,"value":' + json + "}";
    }
    default:
      throw new Error("Unknown page script op " + OP);
  }
}
