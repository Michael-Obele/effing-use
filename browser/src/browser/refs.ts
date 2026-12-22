import type { EngineLocator, EnginePage } from "./engine-page.js";
import {
  getFingerprint,
  buildFingerprint,
  chooseRebindIndex,
  RAW_FP_SCRIPT,
  type Fingerprint,
  type RawFp,
  type RebindCandidate,
} from "./identity.js";

export class EngineError extends Error {
  code: string;
  hint: string;
  data?: Record<string, unknown>;
  constructor(
    code: string,
    message: string,
    hint: string,
    data?: Record<string, unknown>,
  ) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.data = data;
  }
}

const INTERACTIVE_SELECTOR =
  "button, a, input, select, textarea, [role=button], [tabindex]";

/** Resolve `eNN` snapshot refs via nth-match on interactive elements. */
export function resolveRef(page: EnginePage, ref: string): EngineLocator {
  const m = /^e(\d+)$/i.exec(ref.trim());
  if (!m) throw new Error("not an e-ref");
  return page.locator(INTERACTIVE_SELECTOR).nth(Number(m[1]));
}

export async function resolveLocator(
  page: EnginePage,
  target: string,
  sessionId?: string,
): Promise<EngineLocator> {
  const t = target.trim();
  // 0. eNN ref — with identity validation when sessionId is known
  if (/^e\d+$/i.test(t)) {
    const loc = resolveRef(page, t);
    if ((await loc.count()) === 0) {
      throw new EngineError(
        "E_NOT_FOUND",
        `No element matches "${t}".`,
        "Call browser_observe kind=snapshot first to refresh refs, then use a fresh e-ref.",
      );
    }
    if (sessionId) {
      const expected = getFingerprint(sessionId, t);
      if (expected) {
        // Validate against the SAME extractor that registered the snapshot
        const raws = (await page.evaluate(RAW_FP_SCRIPT).catch(() => null)) as
          RawFp[] | null;
        const idx = Number(t.slice(1));
        const actual = raws && raws[idx] ? buildFingerprint(raws[idx]) : null;
        if (actual) {
          const exact =
            expected.role === actual.role &&
            expected.accessibleName === actual.accessibleName &&
            expected.textHash === actual.textHash;
          if (!exact) {
            // Conservative rebind — ambiguous → E_STALE, never guess
            const rebound = await findRebound(page, expected, raws);
            if (rebound) {
              // Return rebound locator; caller can check rebound flag via session
              (page as unknown as Record<string, unknown>).__rebound = true;
              return rebound;
            }
            throw new EngineError(
              "E_STALE",
              `Ref ${t} is stale — element changed.`,
              "Call browser_observe kind=snapshot to refresh refs.",
              { expected, actual },
            );
          }
        }
      }
    }
    return loc;
  }
  // 1. role= selector passes through
  if (t.startsWith("role=")) return page.locator(t);
  // 2. CSS-ish (starts with #, ., [, //, or tag)
  if (/^[#.\[/a-zA-Z]/.test(t) && !t.includes(" ")) {
    try {
      const css = page.locator(`css=${t}`);
      if ((await css.count()) > 0) return css.first();
    } catch {
      /* fall through */
    }
  }
  // try as generic CSS anyway
  try {
    const any = page.locator(t);
    if ((await any.count()) > 0) return any.first();
  } catch {
    /* fall through to fuzzy */
  }
  // 3. fuzzy label on interactive roles
  const fuzzy = page
    .getByRole("button", { name: t })
    .or(page.getByRole("link", { name: t }))
    .or(page.getByRole("textbox", { name: t }))
    .or(page.getByText(t));
  if ((await fuzzy.count()) > 0) return fuzzy.first();
  throw new EngineError(
    "E_NOT_FOUND",
    `No element matches "${t}".`,
    "Call browser_observe kind=snapshot first, then use an e-ref, role= selector, or CSS selector.",
  );
}

/**
 * Find where the element `expected` used to describe lives now.
 * Uses the shared extractor + conservative chooser: only an UNAMBIGUOUS match
 * is returned; zero or several equally-good candidates → null → E_STALE
 * upstream (v0.2 bug: first-match rebind clicked toggle-all).
 */
async function findRebound(
  page: EnginePage,
  expected: Fingerprint,
  raws: RawFp[] | null,
): Promise<EngineLocator | null> {
  const list =
    raws ?? ((await page.evaluate(RAW_FP_SCRIPT).catch(() => [])) as RawFp[]);
  const candidates: RebindCandidate[] = list.map((r, i) => ({
    index: i,
    fp: buildFingerprint(r),
  }));
  const pick = chooseRebindIndex(expected, candidates);
  if (pick === null) return null;
  return page.locator(INTERACTIVE_SELECTOR).nth(pick);
}

/**
 * Resolve a portable, standalone selector for a target (plan §6.2 preference:
 * id → name → ARIA label → stable data-* → placeholder → recorded text).
 * Never returns nth-index or session-scoped e-refs; null when nothing unique
 * can be found (caller falls back to the raw target).
 */
export async function stableSelectorFor(
  page: EnginePage,
  target: string,
  sessionId?: string,
): Promise<string | null> {
  try {
    const loc = await resolveLocator(page, target, sessionId);
    const cands = await loc
      .first()
      .evaluate((el) => {
        const out: string[] = [];
        const tag = el.tagName.toLowerCase();
        const esc = (s: string) => {
          const c = (
            globalThis as unknown as {
              CSS?: { escape?: (x: string) => string };
            }
          ).CSS;
          return c && c.escape ? c.escape(s) : s;
        };
        const av = (s: string): string | null => {
          const bs = String.fromCharCode(92);
          if (s.indexOf('"') !== -1 || s.indexOf(bs) !== -1) return null;
          return '"' + s + '"';
        };
        const uniq = (s: string): boolean => {
          try {
            return document.querySelectorAll(s).length === 1;
          } catch {
            return false;
          }
        };
        // 1. stable id (skip framework-generated/dynamic ids)
        const id = el.getAttribute("id");
        if (
          id &&
          !/^(bits|radix|headlessui|react-aria|ember|react-|:)/.test(id) &&
          !/[-_]\d+$/.test(id) &&
          uniq("#" + esc(id))
        ) {
          out.push("#" + esc(id));
        }
        // 2. name attribute
        const name = el.getAttribute("name");
        if (name) {
          const a = av(name);
          if (a && uniq("[name=" + a + "]")) out.push("[name=" + a + "]");
        }
        // 3. ARIA label on the element itself
        const aria = el.getAttribute("aria-label");
        if (aria) {
          const a = av(aria);
          if (a && uniq(tag + "[aria-label=" + a + "]"))
            out.push(tag + "[aria-label=" + a + "]");
        }
        // 4. stable data-* (test attrs preferred; state/animation attrs skipped)
        const attrs = Array.prototype.slice.call(el.attributes) as Array<{
          name: string;
          value: string;
        }>;
        const dataAttrs = attrs.filter(
          (a) =>
            a.name.startsWith("data-") &&
            !/^data-(state|orientation|index|selected|active|highlighted|value|radix|size|style|theme)/.test(
              a.name,
            ),
        );
        dataAttrs.sort((a, b) => {
          const score = (n: string) =>
            /^data-(test|testid|cy)/.test(n) ? 0 : 1;
          return score(a.name) - score(b.name);
        });
        for (const a of dataAttrs) {
          const v = av(a.value);
          if (!v) continue;
          const s = tag + "[" + a.name + "=" + v + "]";
          if (uniq(s)) {
            out.push(s);
            break;
          }
        }
        // 5. placeholder (form controls with no name/id)
        const ph = el.getAttribute("placeholder");
        if (ph) {
          const a = av(ph);
          if (a && uniq(tag + "[placeholder=" + a + "]"))
            out.push(tag + "[placeholder=" + a + "]");
        }
        // 6. recorded text (Playwright exact text engine)
        const text = (el.textContent || "")
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 60);
        if (text && (tag === "button" || tag === "a")) {
          const a = av(text);
          if (a) out.push("text=" + a);
        }
        // 7. ARIA role + accessible name (plan §6.2 selector tier 3).
        // Last resort: ambiguous text (two "Pricing" links) is NOT unique, so
        // every candidate above fails `uniq` and the caller used to fall back
        // to the raw e-ref — producing a macro that cannot run standalone.
        // A role+name locator is unique *enough*: it re-resolves at replay time
        // and `.first()` pins DOM order deterministically.
        //
        // NOTE: this whole callback is serialised into the page, so it can
        // only use its own locals. Calling the module-level `implicitRole()`
        // from here threw `ReferenceError: implicitRole is not defined`,
        // which the `.catch` swallowed into an empty candidate list — the
        // selector silently degraded to the raw e-ref.
        const IMPLICIT_ROLE: Record<string, string> = {
          a: "link",
          button: "button",
          input: "textbox",
          select: "combobox",
          textarea: "textbox",
        };
        const role = el.getAttribute("role") || IMPLICIT_ROLE[tag] || "";
        const accName = aria || text;
        if (role && accName) {
          const a = av(accName.slice(0, 60));
          if (a) out.push(`role=${role}[name=${a}]`);
        }
        return out;
      })
      .catch((e: unknown) => {
        // A serialised page callback that references a module-scope helper
        // throws ReferenceError, and the old `.catch(() => [])` swallowed it
        // so the caller silently degraded to the raw e-ref. Surface it.
        if (process.env.EFFING_DEBUG) {
          console.error(
            "[effing-use] stableSelectorFor evaluate failed:",
            e instanceof Error ? e.message : String(e),
          );
        }
        return [] as string[];
      });
    for (const c of cands) {
      // `text=` and `role=` are Playwright engine selectors, not CSS — count
      // them with the engine (strict mode would throw, so use a raw count).
      const n = await countCandidate(page, c);
      if (n >= 1) return c;
    }
    return null;
  } catch {
    return null;
  }
}

async function countCandidate(page: EnginePage, c: string): Promise<number> {
  if (c.startsWith("role=")) {
    const m = /^role=([a-z]+)\[name="([\s\S]*)"\]$/.exec(c);
    if (m)
      return page
        .getByRole(m[1] as any, { name: m[2], exact: true })
        .count()
        .catch(() => 0);
  }
  if (c.startsWith("text=")) {
    return page
      .locator(c)
      .count()
      .catch(() => 0);
  }
  return page
    .locator(c)
    .count()
    .catch(() => 0);
}

/**
 * Compile a recorded selector into a Playwright expression that works
 * OUTSIDE a session (no e-refs). `role=` / `text=` engine selectors become
 * real Playwright calls; an unresolved e-ref becomes a comment rather than a
 * locator that throws.
 */
export function macroLocator(sel: string): string {
  const m = /^role=([a-z]+)\[name="([\s\S]*)"\]$/.exec(sel);
  if (m)
    return `page.getByRole(${JSON.stringify(m[1])}, { name: ${JSON.stringify(m[2])}, exact: true }).first()`;
  if (sel.startsWith("text="))
    return `page.locator(${JSON.stringify(sel)}).first()`;
  if (/^e\d+$/i.test(sel))
    return `/* UNRESOLVED: session e-ref "${sel}" has no stable selector — re-record with a unique label or add a data-testid */`;
  return `page.locator(${JSON.stringify(sel)})`;
}
