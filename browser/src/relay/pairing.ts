/**
 * Pairing for a relay that is not on this machine.
 *
 * The local case needs none: the relay only accepts loopback or an explicitly
 * trusted private peer, and the extension Origin is checked. A relay on
 * another computer is different - anyone on that network can open a socket -
 * so it can require a bearer code. The code is generated when the relay starts
 * with EFFING_PAIRING=1 and typed into the extension once.
 *
 * This is deliberately a shared secret, not a handshake: plain `ws://` is not
 * private anyway, so the honest guidance is an SSH tunnel or a TLS terminator.
 * A mutual-HMAC exchange can replace it later without changing the UX.
 */

export function newPairingCode(): string {
  // Crockford-ish alphabet: no O, I or L, so a typed code cannot be ambiguous.
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

/** Accept `XXXX-XXXX`, `xxxxxxxx`, or any case/spacing the user pasted. */
export function normalizePairingCode(input: string): string | null {
  const raw = input.replace(/[\s-]/g, "").toUpperCase();
  if (raw.length !== 8) return null;
  if (!/^[0-9A-HJKMNP-TV-Z]+$/.test(raw)) return null;
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/**
 * Length-safe, constant-time-ish comparison: the loop always runs over the
 * expected value, and every mismatch accumulates instead of returning early.
 */
export function tokenMatches(provided: string | null | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = provided.replace(/[\s-]/g, "").toUpperCase();
  const b = expected.replace(/[\s-]/g, "").toUpperCase();
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
