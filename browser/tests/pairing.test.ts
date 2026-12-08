import { describe, expect, test } from "bun:test";
import { newPairingCode, normalizePairingCode, tokenMatches } from "../src/relay/pairing.js";

describe("pairing", () => {
  test("codes are unambiguous and formatted", () => {
    for (let i = 0; i < 50; i++) {
      const code = newPairingCode();
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      expect(code).not.toMatch(/[OIL]/);
    }
  });

  test("normalizes what a user pastes", () => {
    expect(normalizePairingCode("abcd-efgh")).toBe("ABCD-EFGH");
    expect(normalizePairingCode("ABCD EFGH")).toBe("ABCD-EFGH");
    expect(normalizePairingCode("abcdefgh")).toBe("ABCD-EFGH");
    expect(normalizePairingCode("short")).toBeNull();
    expect(normalizePairingCode("ABCD-EFGI")).toBeNull(); // I is ambiguous, not in alphabet
  });

  test("comparison is format-insensitive and rejects wrong codes", () => {
    expect(tokenMatches("abcd-efgh", "ABCDEFGH")).toBe(true);
    expect(tokenMatches("ABCD-EFGI", "ABCD-EFGH")).toBe(false);
    expect(tokenMatches("", "ABCD-EFGH")).toBe(false);
    expect(tokenMatches(null, "ABCD-EFGH")).toBe(false);
    expect(tokenMatches("ABCD-EFG", "ABCD-EFGH")).toBe(false);
  });
});
