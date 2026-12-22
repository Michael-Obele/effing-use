import type { EnginePage } from "./engine-page.js";

export type Fingerprint = {
  role: string;
  accessibleName: string;
  textHash: string;
  box: { x: number; y: number; w: number; h: number };
  pathHash: string;
};

/** Raw per-element data as extracted inside the page (before normalization). */
export type RawFp = {
  role: string;
  accessibleName: string;
  text: string;
  pathHash: string;
  box: { x: number; y: number; w: number; h: number };
};

/**
 * Browser-side fingerprint extractor, authored in `raw-fp.js`.
 *
 * It lives in a real .js file so it is highlighted, linted and type-checked
 * (`// @ts-check` + tsconfig.dom.json), and is exported from here as the script
 * string Playwright evaluates. The semantics (implicit ARIA role, accessible
 * name, contextual text) are documented at the top of `raw-fp.js`.
 */
import { RAW_FP_SCRIPT } from "./raw-fp.js";

export { RAW_FP_SCRIPT, extractRawFingerprints } from "./raw-fp.js";

/** Extract fingerprints for every snapshot-visible element, as e-refs. */
export async function extractFingerprints(
  page: EnginePage,
): Promise<Array<{ ref: string; fp: Fingerprint }>> {
  const raw = (await page
    .evaluate(RAW_FP_SCRIPT)
    .catch(() => [] as RawFp[])) as RawFp[];
  return raw.map((r, i) => ({ ref: `e${i}`, fp: buildFingerprint(r) }));
}

function hashText(s: string): string {
  return s.trim().replace(/\s+/g, " ").slice(0, 80);
}

function boxKey(box: { x: number; y: number; w: number; h: number }): string {
  return `${Math.round(box.x)}:${Math.round(box.y)}:${Math.round(box.w)}:${Math.round(box.h)}`;
}

// Per-session registry: sessionId -> Map<ref, Fingerprint>
const registry = new Map<string, Map<string, Fingerprint>>();

export function registerFingerprints(
  sessionId: string,
  entries: Array<{ ref: string; fp: Fingerprint }>,
): void {
  let m = registry.get(sessionId);
  if (!m) {
    m = new Map();
    registry.set(sessionId, m);
  }
  // Never recycle within session — but allow overwrite on fresh snapshot
  for (const { ref, fp } of entries) m.set(ref, fp);
}

export function getFingerprint(
  sessionId: string,
  ref: string,
): Fingerprint | undefined {
  return registry.get(sessionId)?.get(ref);
}

export function clearRegistry(sessionId: string): void {
  registry.delete(sessionId);
}

export type RebindCandidate = { index: number; fp: Fingerprint };

/**
 * Conservative rebind ladder (P0 fix): pick an element only when the match is
 * UNAMBIGUOUS — never guess among equals.
 *
 * 1. loose match (role + accessibleName + textHash) — unique → take it
 * 2. multiple loose → narrow by identical pathHash; still >1 → give up
 * 3. no loose → fuzzy (role + name/text contains) under the same rules
 *
 * Returns the chosen candidate index, or null when zero or more than one
 * candidate survives — callers turn null into E_STALE (fail loud) instead of
 * clicking the wrong element.
 */
export function chooseRebindIndex(
  expected: Fingerprint,
  candidates: RebindCandidate[],
): number | null {
  const narrow = (pool: RebindCandidate[]): number | null => {
    if (pool.length === 1) return pool[0].index;
    if (pool.length > 1 && expected.pathHash) {
      const byPath = pool.filter((c) => c.fp.pathHash === expected.pathHash);
      if (byPath.length === 1) return byPath[0].index;
    }
    return null;
  };
  const loose = candidates.filter((c) => looseMatch(expected, c.fp));
  if (loose.length > 0) return narrow(loose);
  const fuzzy = candidates.filter((c) => fuzzyMatch(expected, c.fp));
  return narrow(fuzzy);
}

export function fingerprintEquals(a: Fingerprint, b: Fingerprint): boolean {
  return (
    a.role === b.role &&
    a.accessibleName === b.accessibleName &&
    a.textHash === b.textHash &&
    boxKey(a.box) === boxKey(b.box) &&
    a.pathHash === b.pathHash
  );
}

// Loose match for rebind: role + name + textHash (ignore box/path)
export function looseMatch(a: Fingerprint, b: Fingerprint): boolean {
  return (
    a.role === b.role &&
    a.accessibleName === b.accessibleName &&
    a.textHash === b.textHash
  );
}

export function fuzzyMatch(a: Fingerprint, b: Fingerprint): boolean {
  // fuzzy: role must match, and either name or textHash matches (case-insensitive contains)
  if (a.role !== b.role) return false;
  const an = a.accessibleName.toLowerCase();
  const bn = b.accessibleName.toLowerCase();
  const at = a.textHash.toLowerCase();
  const bt = b.textHash.toLowerCase();
  const nameMatch = an && bn && (an.includes(bn) || bn.includes(an));
  const textMatch = at && bt && (at.includes(bt) || bt.includes(at));
  return Boolean(nameMatch || textMatch);
}

// Build fingerprint from evaluated element data
export function buildFingerprint(data: {
  role: string;
  accessibleName: string;
  text: string;
  box: { x: number; y: number; w: number; h: number };
  pathHash: string;
}): Fingerprint {
  return {
    role: data.role || "generic",
    accessibleName: (data.accessibleName || "").trim().slice(0, 80),
    textHash: hashText(data.text || ""),
    box: {
      x: Math.round(data.box.x),
      y: Math.round(data.box.y),
      w: Math.round(data.box.w),
      h: Math.round(data.box.h),
    },
    pathHash: data.pathHash || "",
  };
}
