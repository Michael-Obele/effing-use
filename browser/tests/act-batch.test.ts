import { describe, expect, test } from "bun:test";
import { needsPlaywrightContext } from "../src/tools/act.js";

/**
 * `doBatch` forwards the same opts into `doAct`, so the tool must fetch a
 * Playwright context when a batch contains `tab_new`, not only when `tab_new`
 * is the top-level action. This is the regression guard for that condition.
 */
describe("act context need", () => {
  test("a top-level tab_new needs a context", () => {
    expect(needsPlaywrightContext("tab_new")).toBe(true);
  });

  test("a batch containing tab_new needs a context", () => {
    expect(
      needsPlaywrightContext("batch", [
        { action: "click" },
        { action: "tab_new" },
      ]),
    ).toBe(true);
  });

  test("other actions and batches without tab_new do not", () => {
    expect(needsPlaywrightContext("click")).toBe(false);
    expect(
      needsPlaywrightContext("batch", [
        { action: "click" },
        { action: "fill" },
      ]),
    ).toBe(false);
    expect(needsPlaywrightContext("batch")).toBe(false);
  });
});
