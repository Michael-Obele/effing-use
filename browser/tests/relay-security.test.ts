import { describe, expect, test } from "bun:test";
import {
  hasForwardedHeaders,
  isAllowedExtensionOrigin,
  isLoopbackPeer,
  isPrivatePeer,
  parseExtensionId,
  peerAllowed,
} from "../src/relay/security.js";

const ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

describe("relay security", () => {
  test("loopback addresses", () => {
    for (const ok of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "127.1.2.3"]) {
      expect(isLoopbackPeer(ok)).toBe(true);
    }
    for (const no of ["172.17.0.1", "10.0.0.2", "192.168.1.4", "8.8.8.8", undefined, ""]) {
      expect(isLoopbackPeer(no as string | undefined)).toBe(false);
    }
  });

  test("private ranges are recognised but not trusted by default", () => {
    expect(isPrivatePeer("172.17.0.1")).toBe(true);
    expect(isPrivatePeer("192.168.1.4")).toBe(true);
    expect(isPrivatePeer("8.8.8.8")).toBe(false);
    expect(peerAllowed("172.17.0.1")).toBe(false);
    expect(peerAllowed("172.17.0.1", { allowPrivatePeers: true })).toBe(true);
    expect(peerAllowed("8.8.8.8", { allowPrivatePeers: true })).toBe(false);
    expect(peerAllowed("127.0.0.1")).toBe(true);
  });

  test("forwarded headers are refused even from loopback", () => {
    expect(hasForwardedHeaders(new Headers())).toBe(false);
    expect(hasForwardedHeaders(new Headers({ "x-forwarded-for": "1.2.3.4" }))).toBe(true);
    expect(hasForwardedHeaders(new Headers({ "x-real-ip": "1.2.3.4" }))).toBe(true);
    expect(hasForwardedHeaders(new Headers({ forwarded: "for=1.2.3.4" }))).toBe(true);
  });

  test("only chrome-extension origins, and only allowlisted ids", () => {
    expect(parseExtensionId(`chrome-extension://${ID}`)).toBe(ID);
    expect(parseExtensionId("https://example.com")).toBeUndefined();
    expect(isAllowedExtensionOrigin(`chrome-extension://${ID}`, [ID])).toBe(true);
    expect(isAllowedExtensionOrigin(`chrome-extension://${ID}`, [])).toBe(false);
    expect(isAllowedExtensionOrigin(`chrome-extension://${ID}`, [], true)).toBe(true);
    expect(isAllowedExtensionOrigin("https://example.com", [], true)).toBe(false);
    expect(isAllowedExtensionOrigin(null, [ID])).toBe(false);
  });
});
