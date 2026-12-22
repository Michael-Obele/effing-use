/**
 * The structural page surface the engine uses.
 *
 * This is a shape, not a vendor: there is deliberately no Playwright import
 * here. Playwright's `Page` satisfies it (proven at compile time in
 * `engine.ts`), and the Zen / WebDriver BiDi page can satisfy it too without a
 * cast.
 */

/** The subset of a locator chain the engine drives. */
export interface EngineLocator {
  click(options?: {
    button?: "left" | "middle" | "right";
    timeout?: number;
  }): Promise<void>;
  dblclick(options?: { timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  selectOption(value: string, options?: { timeout?: number }): Promise<unknown>;
  check(options?: { timeout?: number }): Promise<void>;
  uncheck(options?: { timeout?: number }): Promise<void>;
  hover(options?: { timeout?: number }): Promise<void>;
  dragTo(target: EngineLocator, options?: { timeout?: number }): Promise<void>;
  scrollIntoViewIfNeeded(options?: { timeout?: number }): Promise<void>;
  waitFor(options?: { timeout?: number }): Promise<void>;
  nth(index: number): EngineLocator;
  first(): EngineLocator;
  or(other: EngineLocator): EngineLocator;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  evaluate<R>(fn: (el: Element) => R): Promise<R>;
  evaluate<R, A>(fn: (el: Element, arg: A) => R, arg: A): Promise<R>;
  evaluateAll<R>(
    fn: (els: Element[], arg: string) => R,
    arg: string,
  ): Promise<R>;
}

/** A page dialog, as armed by `once("dialog", …)`. */
interface EngineDialog {
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}

interface EngineKeyboard {
  type(text: string, options?: { delay?: number }): Promise<void>;
  press(key: string): Promise<void>;
}

interface EngineMouse {
  wheel(deltaX: number, deltaY: number): Promise<void>;
}

/** The slice of the browser context the engine reaches through a page. */
interface EngineBrowserContext {
  tracing: {
    start(options?: {
      screenshots?: boolean;
      snapshots?: boolean;
    }): Promise<void>;
    stop(options?: { path?: string }): Promise<void>;
  };
}

export interface EnginePage {
  url(): string;
  title(): Promise<string>;
  goto(
    url: string,
    options?: { waitUntil?: "domcontentloaded"; timeout?: number },
  ): Promise<unknown>;
  goBack(options?: {
    waitUntil?: "domcontentloaded";
    timeout?: number;
  }): Promise<unknown>;
  goForward(options?: {
    waitUntil?: "domcontentloaded";
    timeout?: number;
  }): Promise<unknown>;
  reload(options?: {
    waitUntil?: "domcontentloaded";
    timeout?: number;
  }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  waitForLoadState(
    state?: "networkidle",
    options?: { timeout?: number },
  ): Promise<void>;
  evaluate<R>(fn: () => R): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R>;
  evaluate<R>(expression: string, arg?: unknown): Promise<R>;
  keyboard: EngineKeyboard;
  mouse: EngineMouse;
  locator(selector: string): EngineLocator;
  getByText(text: string | RegExp): EngineLocator;
  getByRole(
    role: string,
    options?: { name?: string | RegExp; exact?: boolean },
  ): EngineLocator;
  getByPlaceholder(text: string | RegExp): EngineLocator;
  content(): Promise<string>;
  once(event: "dialog", listener: (dialog: EngineDialog) => void): void;
  pdf(options?: { path?: string }): Promise<unknown>;
  screenshot(options?: { path?: string; fullPage?: boolean }): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  setInputFiles(
    selector: string,
    files: string[],
    options?: { timeout?: number },
  ): Promise<void>;
  bringToFront(): Promise<void>;
  context(): EngineBrowserContext;
}
