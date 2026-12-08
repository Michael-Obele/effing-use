import { describe, expect, test } from "bun:test";
import { TargetRegistry } from "../src/relay/target-registry.js";

function registry(): TargetRegistry {
  const r = new TargetRegistry();
  r.add({ tabId: 1, targetId: "t1", url: "https://a.test/", owner: { kind: "agent", sessionId: "s1" } });
  r.add({ tabId: 2, targetId: "t2", url: "https://b.test/", owner: { kind: "agent", sessionId: "s2" } });
  r.add({ tabId: 3, targetId: "t3", url: "https://c.test/", owner: { kind: "user", access: "control" } });
  r.add({ tabId: 4, targetId: "t4", url: "https://d.test/", owner: { kind: "user", access: "read-only" } });
  return r;
}

describe("target registry", () => {
  test("a session sees only its own agent tabs plus lent tabs", () => {
    const r = registry();
    expect(r.listVisible("s1").map((t) => t.tabId).sort()).toEqual([1, 3, 4]);
    expect(r.listVisible("s2").map((t) => t.tabId).sort()).toEqual([2, 3, 4]);
  });

  test("a bare client sees no agent tabs unless trusted", () => {
    const r = registry();
    expect(r.listVisible(undefined).map((t) => t.tabId).sort()).toEqual([3, 4]);
    expect(r.listVisible(undefined, { trustLocal: true }).length).toBe(4);
  });

  test("revoking a lend removes it immediately", () => {
    const r = registry();
    r.remove(3);
    expect(r.listVisible("s1").map((t) => t.tabId)).not.toContain(3);
    expect(r.get(3)).toBeUndefined();
    expect(r.getByTargetId("t3")).toBeUndefined();
  });

  test("target info carries the default browser context and read-only state", () => {
    const r = registry();
    const info = r.info(r.get(4)!);
    expect(info.browserContextId).toBe("effing-use-default-context");
    expect(r.get(4)!.owner).toEqual({ kind: "user", access: "read-only" });
  });

  test("re-adding the same tab keeps its target id", () => {
    const r = registry();
    const before = r.get(1)!.targetId;
    r.add({ tabId: 1, targetId: "ignored", url: "https://a.test/next" });
    expect(r.get(1)!.targetId).toBe(before);
    expect(r.get(1)!.url).toBe("https://a.test/next");
  });
});
