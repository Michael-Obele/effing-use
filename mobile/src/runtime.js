// The one script that runs inside the WebView.
//
// Deliberate choices:
// - A single injected runtime (`window.__effing`) instead of a new expression
//   per call: with `Page.addScriptToEvaluateOnNewDocument` it survives reloads,
//   and every action costs one small CDP round trip.
// - Shadow DOM is pierced only for the native control. Ionic's `ion-input`
//   renders the real `<input>` in a shadow root; clicking the host by
//   coordinates works, but `fill` must reach the native control or the value
//   never lands in the app's state.
// - Refs are indices into a per-snapshot array on the page. Elements are
//   checked with `isConnected` at act time, so a re-render produces E_STALE
//   instead of a click on a detached node.
// - This is a real .js file, not a string literal, so it is highlighted and
//   (with `// @ts-check`) type-checked like any other source file. It must
//   stay self-contained: one `import` anywhere here makes `new Function(RUNTIME)`
//   throw, and the WebView would get a script that cannot parse.
//
// @ts-check
(function () {
  /**
   * @typedef {{ el: Element, host: Element }} Ref
   * @typedef {{
   *   plugin: string, method: string, callbackId: string, args: unknown,
   *   at: number, ok?: boolean, ms?: number, error?: string
   * }} PluginCall
   * @typedef {{
   *   refs: Ref[], plugins: PluginCall[], hooked: boolean, errors: number
   * }} RuntimeState
   * @typedef {{
   *   point: { x: number, y: number }, scroller: string, isDocument: boolean,
   *   left: number, top: number, maxLeft: number, maxTop: number,
   *   viewport: { w: number, h: number }
   * }} ScrollProbe
   * @typedef {{
   *   x: number, y: number, w: number, h: number, tag: string,
   *   hit: boolean, coveredBy?: string
   * }} TargetBox
   */

  var W = /** @type {any} */ (window);
  if (W.__effing) {
    try {
      W.__effing.hook();
    } catch (e) {}
    return "ready";
  }

  var SEL = [
    "a[href]",
    "button",
    "input",
    "select",
    "textarea",
    "summary",
    "ion-button",
    "ion-item",
    "ion-input",
    "ion-textarea",
    "ion-searchbar",
    "ion-select",
    "ion-toggle",
    "ion-checkbox",
    "ion-radio",
    "ion-tab-button",
    "ion-fab-button",
    "ion-menu-button",
    "ion-back-button",
    "ion-chip",
    "ion-segment-button",
    "ion-datetime-button",
    "ion-router-link",
    "[contenteditable=''],[contenteditable=true]",
    "[role=button]",
    "[role=link]",
    "[role=tab]",
    "[role=checkbox]",
    "[role=switch]",
    "[role=menuitem]",
    "[role=option]",
    "[role=textbox]",
    "[role=searchbox]",
    "[role=combobox]",
    "[role=radio]",
    "[role=slider]",
    "[role=spinbutton]",
  ].join(",");

  /** @type {RuntimeState} */
  var state = { refs: [], plugins: [], hooked: false, errors: 0 };
  W.__effingState = state;

  /**
   * What the user can actually see: laid out, not hidden, not aria-hidden.
   * @param {Element | null} el
   * @returns {boolean}
   */
  function visible(el) {
    if (!el || !el.isConnected) return false;
    var r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    var cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    if (cs.opacity !== "" && Number(cs.opacity) === 0) return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    return true;
  }

  /**
   * The native control behind a web component, if any. Value-bearing elements
   * only: a shadow <button> inside ion-button would duplicate the host.
   * @param {Element} host
   * @returns {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null}
   */
  function nativeControl(host) {
    var sr = /** @type {any} */ (host).shadowRoot;
    if (!sr) return null;
    var inner = sr.querySelector("input:not([type=hidden]),textarea,select");
    if (inner && typeof inner.value === "string") return inner;
    return null;
  }

  /**
   * @param {Element} el
   * @returns {boolean}
   */
  function candidate(el) {
    try {
      if (el.matches && el.matches(SEL)) return true;
    } catch (e) {}
    // Any custom element wrapping a control counts, even if its tag is unknown
    // to us: Capacitor apps are built from Ionic/Stencil/Shoelace components
    // whose real input lives in a shadow root.
    return !!nativeControl(el);
  }

  /**
   * Document-order walk that descends into open shadow roots. Nodes inside a
   * shadow root are never refs of their own — the host is, because that is what
   * a tap has to hit and what the app's own listeners watch.
   * @returns {Element[]}
   */
  function collect() {
    /** @type {Element[]} */
    var out = [];
    /**
     * @param {Document | ShadowRoot} root
     * @param {boolean} inShadow
     */
    function visit(root, inShadow) {
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      var node = /** @type {Element | null} */ (walker.nextNode());
      while (node) {
        if (!inShadow && candidate(node)) out.push(node);
        if (node.shadowRoot) visit(node.shadowRoot, true);
        node = /** @type {Element | null} */ (walker.nextNode());
      }
    }
    visit(document, false);
    return out;
  }

  /**
   * @param {Element} el
   * @returns {string}
   */
  function label(el) {
    // Deliberately not el.value: a filled input would then rename itself on
    // every keystroke and a delta would report the app changing when only the
    // text did. The fill response echoes the value; the snapshot stays stable.
    var field =
      /** @type {HTMLElement & { labels?: NodeListOf<HTMLLabelElement> }} */ (
        el
      );
    var raw =
      (field.innerText || "").trim() ||
      el.getAttribute("aria-label") ||
      el.getAttribute("placeholder") ||
      el.getAttribute("name") ||
      (field.labels && field.labels[0] && field.labels[0].innerText) ||
      el.getAttribute("title") ||
      "";
    return String(raw).replace(/\s+/g, " ").trim().slice(0, 60);
  }

  /**
   * Ionic puts the label on the host, plain custom elements put it on the
   * shadow control; use whichever carries it so the line is never empty.
   * @param {Element} host
   * @returns {string}
   */
  function describe(host) {
    var ctl = nativeControl(host);
    var hostText = /** @type {HTMLElement & Element} */ (host).innerText;
    var el = ctl && !(hostText || "").trim() ? ctl : host;
    var tag = host.tagName.toLowerCase();
    /** @type {string[]} */
    var parts = [];
    var aria = /** @type {Element} */ (el).getAttribute("aria-label");
    if (aria) parts.push('aria="' + aria.slice(0, 40) + '"');
    var nm = /** @type {Element} */ (el).getAttribute("name");
    if (nm) parts.push("name=" + nm);
    var id = /** @type {Element} */ (el).getAttribute("id");
    if (id) parts.push("#" + id);
    var type = /** @type {Element} */ (el).getAttribute("type");
    if (type) parts.push(type);
    var ph = /** @type {Element} */ (el).getAttribute("placeholder");
    if (ph) parts.push('ph="' + ph.slice(0, 30) + '"');
    /** @type {string[]} */
    var flags = [];
    var formLike = /** @type {any} */ (el);
    if (formLike.checked || host.getAttribute("aria-checked") === "true")
      flags.push("checked");
    if (formLike.disabled || host.getAttribute("aria-disabled") === "true")
      flags.push("disabled");
    if (formLike.required) flags.push("required");
    return (
      tag +
      ' "' +
      label(el) +
      '"' +
      (parts.length ? " " + parts.join(" ") : "") +
      (flags.length ? " [" + flags.join(",") + "]" : "")
    );
  }

  /**
   * @param {{ max?: number }} [opts]
   * @returns {{ url: string, title: string, count: number, lines: string }}
   */
  function snapshot(opts) {
    opts = opts || {};
    var max = opts.max || 150;
    /** @type {Ref[]} */
    var refs = [];
    var cands = collect();
    for (var i = 0; i < cands.length; i++) {
      var host = cands[i];
      // Visibility is a property of the element the user sees, so test the
      // host: the inner control of an ion-toggle is transparent by design.
      if (!visible(host)) continue;
      refs.push({ el: nativeControl(host) || host, host: host });
      if (refs.length >= max) break;
    }
    state.refs = refs;
    /** @type {string[]} */
    var lines = [];
    for (var j = 0; j < refs.length; j++) {
      lines.push("[e" + j + "] " + describe(refs[j].host));
    }
    return {
      url: location.href,
      title: document.title,
      count: refs.length,
      lines: lines.join("\n"),
    };
  }

  /**
   * @param {number} i
   * @returns {Ref | null}
   */
  function ref(i) {
    var r = state.refs[i];
    if (!r || !r.host.isConnected || !r.el.isConnected) return null;
    return r;
  }

  /**
   * Where a tap would land, and whether something else would receive it.
   * @param {number} i
   * @returns {TargetBox | { stale: true }}
   */
  function box(i) {
    var r = ref(i);
    if (!r) return { stale: true };
    try {
      r.host.scrollIntoView({ block: "center", inline: "center" });
    } catch (e) {}
    var b = r.host.getBoundingClientRect();
    var x = Math.round(b.left + b.width / 2);
    var y = Math.round(b.top + b.height / 2);
    // Hit test before the tap: a toast, a loading overlay or a sticky header
    // will swallow the touch, and the agent would see "tap ok" plus an
    // unexplained lack of change.
    /** @type {TargetBox} */
    var out = {
      x: x,
      y: y,
      w: Math.round(b.width),
      h: Math.round(b.height),
      tag: r.host.tagName.toLowerCase(),
      hit: true,
    };
    try {
      var top = document.elementFromPoint(x, y);
      if (
        top &&
        top !== r.el &&
        top !== r.host &&
        !r.host.contains(top) &&
        !r.el.contains(top)
      ) {
        out.hit = false;
        out.coveredBy =
          top.tagName.toLowerCase() + (top.id ? "#" + top.id : "");
      }
    } catch (e) {}
    return out;
  }

  /**
   * @param {string} sel
   * @returns {{
   *   x: number, y: number, w: number, h: number, tag: string
   * } | { notFound: true } | { badSelector: string }}
   */
  function domBox(sel) {
    /** @type {Element | null} */
    var el;
    try {
      el = document.querySelector(sel);
    } catch (e) {
      return {
        badSelector: String((e && /** @type {Error} */ (e).message) || e),
      };
    }
    if (!el) return { notFound: true };
    try {
      el.scrollIntoView({ block: "center", inline: "center" });
    } catch (e) {}
    var b = el.getBoundingClientRect();
    return {
      x: Math.round(b.left + b.width / 2),
      y: Math.round(b.top + b.height / 2),
      w: Math.round(b.width),
      h: Math.round(b.height),
      tag: el.tagName.toLowerCase(),
    };
  }

  /**
   * composed: true is what a real keystroke does. Without it the event stops
   * at the shadow boundary and an app listening on document never sees the
   * change (verified against Chrome: the fill "worked" but nobody knew).
   * @param {Element} el
   * @param {string} type
   */
  function fire(el, type) {
    el.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
  }

  /**
   * @param {number} i
   * @param {string} value
   * @returns {{ ok: true, value: string } | { stale: true }}
   */
  function fill(i, value) {
    var r = ref(i);
    if (!r) return { stale: true };
    var el = /** @type {any} */ (r.el);
    if (el.isContentEditable) {
      el.focus();
      el.textContent = value;
      fire(r.el, "input");
      fire(r.el, "change");
      return { ok: true, value: el.textContent };
    }
    try {
      el.focus();
    } catch (e) {}
    var proto =
      el.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : el.tagName === "SELECT"
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, "value");
    // The native setter bypasses React/Vue's value tracker, then the events
    // tell the framework a user typed: the only reliable way to fill a
    // controlled input from outside.
    if (desc && desc.set) desc.set.call(el, String(value));
    else el.value = String(value);
    fire(r.el, "input");
    fire(r.el, "change");
    return { ok: true, value: el.value };
  }

  /**
   * @param {number} i
   * @returns {TargetBox | { stale: true }}
   */
  function focusBox(i) {
    var r = ref(i);
    if (!r) return { stale: true };
    try {
      /** @type {HTMLElement} */ (r.el).focus();
    } catch (e) {}
    return box(i);
  }

  /**
   * @param {number} [cap]
   * @returns {{ text: string }}
   */
  function text(cap) {
    var body = document.body
      ? /** @type {HTMLElement} */ (document.body).innerText
      : "";
    return { text: String(body || "").slice(0, cap || 20000) };
  }

  /**
   * @param {number} [cap]
   * @returns {{ html: string }}
   */
  function html(cap) {
    return { html: document.documentElement.outerHTML.slice(0, cap || 20000) };
  }

  /**
   * @param {string} [sel]
   * @returns {{ rows: string[][] } | { notFound: true } | { badSelector: string }}
   */
  function table(sel) {
    /** @type {Element | null} */
    var t;
    try {
      t = document.querySelector(sel || "table");
    } catch (e) {
      return { badSelector: String(e) };
    }
    if (!t) return { notFound: true };
    /**
     * @param {Element} root
     * @returns {string[]}
     */
    var cells = function (root) {
      return Array.from(root.querySelectorAll("th,td")).map(
        function (/** @type {Element} */ c) {
          var cell = /** @type {HTMLElement} */ (c);
          return (cell.innerText || "").trim();
        },
      );
    };
    var rows = Array.from(t.querySelectorAll("tr")).map(
      function (/** @type {Element} */ tr) {
        return cells(tr);
      },
    );
    return { rows: rows };
  }

  /**
   * @param {string} sel
   * @returns {{
   *   count: number, items: Array<{ tag: string, text: string, href?: string, value?: string }>
   * } | { badSelector: string }}
   */
  function query(sel) {
    /** @type {NodeListOf<Element>} */
    var els;
    try {
      els = document.querySelectorAll(sel);
    } catch (e) {
      return {
        badSelector: String((e && /** @type {Error} */ (e).message) || e),
      };
    }
    /** @type {Array<{ tag: string, text: string, href?: string, value?: string }>} */
    var out = [];
    for (var i = 0; i < els.length && out.length < 100; i++) {
      var el = /** @type {any} */ (els[i]);
      out.push({
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 200),
        href: el.getAttribute("href") || undefined,
        value: typeof el.value === "string" ? el.value : undefined,
      });
    }
    return { count: els.length, items: out };
  }

  /**
   * A cheap fingerprint of what the user would see, used only to decide that the
   * DOM has stopped moving after an input. Text length plus control count is
   * enough to notice an overlay mounting, a list filtering, or a route swap,
   * and it costs one string compare per poll instead of a full snapshot.
   * @returns {string}
   */
  function sig() {
    var body = document.body;
    var visibleCount = 0;
    var els = document.querySelectorAll(SEL);
    for (var i = 0; i < els.length; i++) {
      if (visibleEl(els[i])) visibleCount++;
    }
    return (
      location.href +
      "|" +
      (body ? /** @type {HTMLElement} */ (body).innerText.length : 0) +
      "|" +
      els.length +
      "|" +
      visibleCount +
      "|" +
      document.title
    );
  }

  /**
   * Containment check without the layout work visible() does for snapshots:
   * only used by sig(), where parent-chain truth is enough.
   * @param {Element | null} el
   * @returns {boolean}
   */
  function visibleEl(el) {
    if (!el || !el.isConnected) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  /**
   * The nearest ancestor that actually scrolls on this axis.
   * @param {Element} el
   * @param {"x" | "y" | "both"} axis
   * @returns {HTMLElement | null}
   */
  function scrollable(el, axis) {
    /** @type {Element | null} */
    var node = el;
    while (
      node &&
      node !== document.body &&
      node !== document.documentElement
    ) {
      var sc = /** @type {HTMLElement} */ (node);
      var cs = getComputedStyle(sc);
      var sx =
        (cs.overflowX === "auto" || cs.overflowX === "scroll") &&
        sc.scrollWidth > sc.clientWidth + 1;
      var sy =
        (cs.overflowY === "auto" || cs.overflowY === "scroll") &&
        sc.scrollHeight > sc.clientHeight + 1;
      if (
        (axis === "x" && sx) ||
        (axis === "y" && sy) ||
        (axis === "both" && (sx || sy))
      )
        return sc;
      node = sc.parentElement;
    }
    return null;
  }

  /**
   * A short selector-shaped name for an element, used in scroll results.
   * @param {Element | null} el
   * @returns {string}
   */
  function nameOf(el) {
    if (!el || el === document.documentElement || el === document.body)
      return "document";
    return (
      el.tagName.toLowerCase() +
      (el.id ? "#" + el.id : "") +
      (el.className && typeof el.className === "string"
        ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
        : "")
    );
  }

  /**
   * Where a scroll would go, and where it already is.
   *
   * Resolves a ref, a CSS selector, or the viewport centre to a point, finds the
   * nearest scrollable ancestor for the requested axis, and reports the scroll
   * position plus the maximum. The host dispatches the gesture and calls this
   * again to prove something moved: a scroll that silently does nothing is the
   * same lie as a tap that reports ok and changes nothing.
   * @param {number | string | null} target
   * @param {"x" | "y"} axis
   * @returns {ScrollProbe | { stale: true } | { notFound: true } | { badSelector: string }}
   */
  function scrollProbe(target, axis) {
    /** @type {"x" | "y"} */
    var ax = axis === "x" ? "x" : "y";
    /** @type {Element | null} */
    var el = null;
    if (typeof target === "number") {
      var r = ref(target);
      if (!r) return { stale: true };
      el = r.host;
    } else if (typeof target === "string" && target) {
      try {
        el = document.querySelector(target);
      } catch (e) {
        return {
          badSelector: String((e && /** @type {Error} */ (e).message) || e),
        };
      }
      if (!el) return { notFound: true };
    } else {
      el = document.elementFromPoint(
        Math.round(innerWidth / 2),
        Math.round(innerHeight / 2),
      );
    }
    if (!el) return { notFound: true };

    var scroller = scrollable(el, ax);
    var rect = el.getBoundingClientRect();
    var point = {
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
    };
    // Keep the point on screen: an element scrolled off-screen has an
    // off-viewport centre, and a gesture there goes nowhere.
    point.x = Math.max(1, Math.min(point.x, innerWidth - 2));
    point.y = Math.max(1, Math.min(point.y, innerHeight - 2));
    // ...and inside the scroll region itself. At the end of a horizontal
    // scroller the centred element sits past the right edge, so the clamped
    // point lands in the page margin and the gesture bubbles past the scroller
    // (measured: scrollLeft stuck at max while a "successful" scroll was
    // reported). Intersect with the scroller's own visible box instead.
    if (scroller) {
      var sb = scroller.getBoundingClientRect();
      var left = Math.max(sb.left, 0) + 4;
      var right = Math.min(sb.right, innerWidth) - 4;
      var top = Math.max(sb.top, 0) + 4;
      var bottom = Math.min(sb.bottom, innerHeight) - 4;
      if (right > left) point.x = Math.round((left + right) / 2);
      if (bottom > top) point.y = Math.round((top + bottom) / 2);
    }

    var doc = /** @type {HTMLElement} */ (
      document.scrollingElement || document.documentElement
    );
    var s = scroller || doc;
    var maxLeft = Math.max(0, s.scrollWidth - s.clientWidth);
    var maxTop = Math.max(0, s.scrollHeight - s.clientHeight);
    return {
      point: point,
      scroller: scroller ? nameOf(scroller) : "document",
      isDocument: !scroller,
      left: Math.round(s.scrollLeft),
      top: Math.round(s.scrollTop),
      maxLeft: maxLeft,
      maxTop: maxTop,
      viewport: { w: innerWidth, h: innerHeight },
    };
  }

  /**
   * @returns {Record<string, unknown>}
   */
  function stateOf() {
    var C = W.Capacitor;
    var http = false;
    try {
      if (W.CapacitorNativeConfig)
        http = W.CapacitorNativeConfig.httpEnabled === true;
      else if (W.CapacitorHttpAndroidInterface)
        http = W.CapacitorHttpAndroidInterface.isEnabled() === true;
    } catch (e) {}
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
      platform: C && C.getPlatform ? C.getPlatform() : "unknown",
      capacitor: !!C,
      plugins: C && C.Plugins ? Object.keys(C.Plugins) : [],
      capacitorHttp: http,
      refs: state.refs.length,
    };
  }

  /**
   * @param {unknown} v
   * @returns {unknown}
   */
  function redact(v) {
    if (v === null || typeof v !== "object") {
      return typeof v === "string" ? v.slice(0, 120) : v;
    }
    /** @type {Record<string, unknown>} */
    var out = {};
    for (var k in v) {
      if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
      if (/pass|secret|token|otp|pin|auth|key/i.test(k)) {
        out[k] = "[redacted]";
        continue;
      }
      var val = /** @type {Record<string, unknown>} */ (v)[k];
      out[k] =
        typeof val === "string"
          ? val.slice(0, 120)
          : val && typeof val === "object"
            ? "[object]"
            : val;
    }
    return out;
  }

  /**
   * @template T
   * @param {T[]} arr
   * @param {number} n
   */
  function trim(arr, n) {
    if (arr.length > n) arr.splice(0, arr.length - n);
  }

  /**
   * Every Capacitor plugin call funnels through cap.toNative();
   * cap.fromNative() answers with the matching callbackId. Hooking the pair is
   * what turns "the camera failed" into plugin + method + args + duration.
   * @returns {boolean}
   */
  function hook() {
    var C = W.Capacitor;
    if (!C || C.__effingHooked || typeof C.toNative !== "function")
      return false;
    C.__effingHooked = true;
    var toNative = C.toNative;
    var fromNative = C.fromNative;
    C.toNative = function (
      /** @type {string} */ pluginName,
      /** @type {string} */ methodName,
      /** @type {unknown} */ options,
    ) {
      var id = toNative.apply(C, arguments);
      try {
        state.plugins.push({
          plugin: String(pluginName),
          method: String(methodName),
          callbackId: /** @type {string} */ (id),
          args: redact(options),
          at: Date.now(),
        });
        trim(state.plugins, 80);
      } catch (e) {}
      return id;
    };
    C.fromNative = function (/** @type {any} */ result) {
      try {
        if (result && result.callbackId != null) {
          for (var i = state.plugins.length - 1; i >= 0; i--) {
            var p = state.plugins[i];
            if (p.callbackId === result.callbackId && p.ms === undefined) {
              p.ok = result.success !== false;
              p.ms = Date.now() - p.at;
              if (result.success === false) {
                p.error = String(
                  (result.error && result.error.message) || result.error || "",
                ).slice(0, 200);
              }
              break;
            }
          }
        }
      } catch (e) {}
      return fromNative ? fromNative.apply(C, arguments) : undefined;
    };
    return true;
  }

  /**
   * @returns {{ hooked: boolean, calls: PluginCall[] }}
   */
  function plugins() {
    return {
      hooked: state.hooked || (!!W.Capacitor && !!W.Capacitor.__effingHooked),
      calls: state.plugins.slice(-50),
    };
  }

  state.hooked = hook();
  var tries = 0;
  var timer = setInterval(function () {
    tries += 1;
    if (hook() || tries > 50) clearInterval(timer);
  }, 200);
  W.addEventListener("error", function () {
    state.errors += 1;
  });
  W.addEventListener("unhandledrejection", function () {
    state.errors += 1;
  });

  W.__effing = {
    snapshot: snapshot,
    box: box,
    domBox: domBox,
    focusBox: focusBox,
    fill: fill,
    text: text,
    html: html,
    table: table,
    query: query,
    state: stateOf,
    plugins: plugins,
    hook: hook,
    sig: sig,
    scrollProbe: scrollProbe,
  };
  return "ready";
})();
