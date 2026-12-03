// Browser-side fingerprint extractor — SINGLE SOURCE OF TRUTH shared by
// snapshot registration, stale-ref validation and rebind search.
//
// This is a real .js file so it can be highlighted and (with `// @ts-check`)
// type-checked. Playwright serializes a function passed to
// `page.evaluate`, so the caller hands it `extractRawFingerprints` directly; it
// must stay self-contained (no imports, no closure over module scope).
//
// v0.2 bug fixed here: fingerprints used tag-name roles ("input"), aria-label
// only, and own textContent (always "" for form controls), so every bare
// checkbox shared one identity — rebind then clicked the wrong element
// (TodoMVC: stale item toggle rebound to toggle-all). Now:
// - role: implicit ARIA role (input[type=checkbox] → "checkbox")
// - accessibleName: aria-label → <label> → alt → title → placeholder → text
// - textHash: own text, else contextual text (nearest li/label/td/row), else
//   placeholder — so item toggles carry their todo text
//
// @ts-check
function extractRawFingerprints() {
  var SEL = "button, a, input, select, textarea, [role=button], [tabindex]";
  /**
   * @param {string | null} s
   * @returns {string}
   */
  var norm = function (s) {
    return (s || "").trim().replace(/\s+/g, " ").slice(0, 80);
  };
  /**
   * @param {Element} el
   * @returns {string}
   */
  var implicitRole = function (el) {
    var r = el.getAttribute("role");
    if (r) return r;
    var tag = el.tagName.toLowerCase();
    if (tag === "a") return el.hasAttribute("href") ? "link" : "generic";
    if (tag === "button") return "button";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return "combobox";
    if (tag === "summary") return "button";
    if (tag === "input") {
      var t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "submit" || t === "button" || t === "reset" || t === "image")
        return "button";
      if (t === "range") return "slider";
      if (t === "hidden") return "hidden";
      return "textbox";
    }
    return tag;
  };
  /**
   * @param {Element} el
   * @returns {string}
   */
  var accName = function (el) {
    var aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return norm(aria);
    /** @type {HTMLInputElement & { labels?: NodeListOf<HTMLLabelElement> }} */
    var field = /** @type {any} */ (el);
    if (field.labels && field.labels.length > 0) {
      var t = norm(field.labels[0].textContent);
      if (t) return t;
    }
    var alt = el.getAttribute("alt");
    if (alt && alt.trim()) return norm(alt);
    var title = el.getAttribute("title");
    if (title && title.trim()) return norm(title);
    var ph = el.getAttribute("placeholder");
    if (ph && ph.trim()) return norm(ph);
    return norm(el.textContent);
  };
  /**
   * @param {Element} el
   * @returns {string}
   */
  var textOf = function (el) {
    var own = norm(el.textContent);
    if (own) return own;
    var ctx = el.closest("li, label, td, [role=listitem], [role=row]");
    if (ctx) {
      var t = norm(ctx.textContent);
      if (t) return t;
    }
    return norm(el.getAttribute("placeholder"));
  };
  /**
   * @param {Element} el
   * @returns {string}
   */
  var pathOf = function (el) {
    /** @type {string[]} */
    var parts = [];
    /** @type {Element | null} */
    var cur = el;
    while (cur && parts.length < 6) {
      parts.push(cur.tagName.toLowerCase());
      cur = cur.parentElement;
    }
    return parts.join(">");
  };
  var els = Array.from(document.querySelectorAll(SEL)).slice(0, 200);
  return els.map(function (el) {
    // No getBoundingClientRect(): it forces a full layout per element
    // (200x per snapshot + once per e-ref validation) and box is not used
    // by the hot-path identity check (role+name+textHash only). Zeros keep
    // fingerprintEquals stable across scrolls instead of fragile.
    return {
      role: implicitRole(el),
      accessibleName: accName(el),
      text: textOf(el),
      pathHash: pathOf(el),
      box: { x: 0, y: 0, w: 0, h: 0 },
    };
  });
}

/**
 * The extractor as a string, for callers that evaluate source rather than a
 * function. `new Function` also proves it is self-contained: an `import` here
 * would throw, on the machine, instead of silently reaching the page.
 */
export var RAW_FP_SCRIPT = "(" + extractRawFingerprints.toString() + ")()";

/** The function itself — pass this to `page.evaluate`. */
export { extractRawFingerprints };
