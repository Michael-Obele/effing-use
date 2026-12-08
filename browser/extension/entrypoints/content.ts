/**
 * The in-page "Your turn" card.
 *
 * This runs as a content script, not as part of the Svelte app: it must survive
 * the navigation a login causes, stay out of the page's own styles (closed
 * shadow root), and cost almost nothing on pages where the agent never waits.
 * It renders only after the relay sends a page status.
 */
import { defineContentScript } from "wxt/utils/define-content-script";
import type { PageStatus } from "../shared/protocol";

interface Position {
  host: HTMLDivElement;
  root: ShadowRoot;
  card: HTMLDivElement;
  title: HTMLSpanElement;
  origin: HTMLParagraphElement;
  message: HTMLParagraphElement;
  continueButton: HTMLButtonElement;
  pill: HTMLDivElement;
  pillLabel: HTMLSpanElement;
}

let ui: Position | undefined;
let handoffId: string | undefined;
let busy = false;

const STYLE = `
  :host { all: initial; position: fixed; inset: auto 0 0 auto; z-index: 2147483647;
    display: flex; flex-direction: column; align-items: flex-end; gap: 10px;
    padding: 0 12px 12px; pointer-events: none; }
  * { box-sizing: border-box; }
  .card, .pill { --bg: #161616; --fg: #ededed; --muted: #a0a0a0; --faint: #707070;
    --ring: rgba(255,255,255,.09); --waiting: #4c8dff; --button: #ededed; --button-fg: #111;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    font-style: normal; font-synthesis: none; text-align: left; -webkit-font-smoothing: antialiased;
    color: var(--fg); }
  .pill { display: inline-flex; align-items: center; gap: 7px; height: 26px; padding: 0 10px;
    border-radius: 999px; background: color-mix(in srgb, var(--bg) 92%, transparent);
    box-shadow: 0 0 0 1px var(--ring), 0 6px 16px rgba(0,0,0,.22);
    backdrop-filter: blur(10px); font-size: 12px; font-weight: 500; line-height: 26px;
    letter-spacing: -.01em; white-space: nowrap; }
  .light { width: 6px; height: 6px; border-radius: 999px; background: var(--waiting);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--waiting) 24%, transparent); }
  .card { width: 320px; max-width: calc(100vw - 24px); padding: 12px 12px 12px 14px;
    border-radius: 12px; background: var(--bg); pointer-events: auto; user-select: text;
    box-shadow: 0 0 0 1px var(--ring), 0 18px 44px rgba(0,0,0,.34);
    animation: enter .22s cubic-bezier(.2,.8,.2,1) both; }
  .head { display: flex; align-items: center; gap: 8px; height: 20px; }
  .dot { width: 7px; height: 7px; border-radius: 999px; background: var(--waiting);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--waiting) 24%, transparent); }
  .title { font-size: 13px; font-weight: 600; line-height: 20px; letter-spacing: -.01em; }
  .source { margin-left: auto; color: var(--faint); font-size: 11.5px; font-weight: 500; line-height: 20px; }
  .origin { margin: 6px 0 0; color: var(--fg); font-size: 12px; font-weight: 500; line-height: 17px;
    overflow-wrap: anywhere; }
  .message { margin: 6px 0 12px; color: var(--muted); font-size: 13px; line-height: 19px;
    overflow-wrap: anywhere; }
  .actions { display: flex; justify-content: flex-end; }
  button { all: unset; box-sizing: border-box; cursor: pointer; height: 28px; padding: 0 12px;
    border-radius: 7px; background: var(--button); color: var(--button-fg);
    font-family: inherit; font-size: 13px; font-weight: 500; line-height: 28px; }
  button:hover { background: #fff; }
  button:focus-visible { outline: 2px solid var(--waiting); outline-offset: 2px; }
  button:disabled { cursor: default; opacity: .6; }
  @keyframes enter { from { opacity: 0; transform: translateY(6px) scale(.98); } }
  @media (prefers-color-scheme: light) {
    .card, .pill { --bg: #ffffff; --fg: #171717; --muted: #5f5f5f; --faint: #8f8f8f;
      --ring: rgba(0,0,0,.09); --waiting: #2563eb; --button: #171717; --button-fg: #fff; }
  }
  @media (prefers-reduced-motion: reduce) { .card { animation: none; } }
`;

function ensureUi(): Position {
  if (ui) return ui;
  const host = document.createElement("div");
  host.setAttribute("data-effing-use", "page-status");
  const root = host.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = STYLE;
  const card = document.createElement("div");
  card.className = "card";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "false");
  card.innerHTML = `
    <div class="head"><span class="dot"></span><span class="title">Your turn</span><span class="source">effing-use</span></div>
    <p class="origin"></p>
    <p class="message"></p>
    <div class="actions"><button type="button">Continue</button></div>`;
  const pill = document.createElement("div");
  pill.className = "pill";
  pill.setAttribute("role", "status");
  pill.setAttribute("aria-live", "polite");
  pill.innerHTML = `<span class="light"></span><span class="label">Agent is working</span>`;
  root.append(style, card, pill);
  document.documentElement.append(host);

  const continueButton = card.querySelector("button") as HTMLButtonElement;
  continueButton.addEventListener("click", () => {
    if (!handoffId || busy) return;
    busy = true;
    continueButton.disabled = true;
    continueButton.textContent = "Continuing…";
    chrome.runtime.sendMessage({ type: "effing.handoff.complete", handoffId }).catch(() => {
      busy = false;
      continueButton.disabled = false;
      continueButton.textContent = "Continue";
    });
  });

  ui = {
    host,
    root,
    card,
    title: card.querySelector(".title") as HTMLSpanElement,
    origin: card.querySelector(".origin") as HTMLParagraphElement,
    message: card.querySelector(".message") as HTMLParagraphElement,
    continueButton,
    pill,
    pillLabel: pill.querySelector(".label") as HTMLSpanElement,
  };
  return ui;
}

function render(status: PageStatus): void {
  const view = ensureUi();
  if (status.state === "waiting") {
    handoffId = status.handoffId;
    busy = false;
    view.continueButton.disabled = false;
    view.continueButton.textContent = "Continue";
    view.title.textContent = "Your turn";
    view.origin.textContent = location.origin === "null" ? location.href : location.origin;
    view.message.textContent = status.message ?? "Finish this step, then continue.";
    view.card.style.display = "block";
    view.pill.style.display = "none";
    return;
  }
  view.card.style.display = "none";
  view.pill.style.display = "inline-flex";
  view.pillLabel.textContent =
    status.state === "running" ? "Agent is working" : "Agent is attached";
}

function clear(): void {
  handoffId = undefined;
  busy = false;
  if (!ui) return;
  ui.card.remove();
  ui.pill.remove();
  ui.host.remove();
  ui = undefined;
}

export default defineContentScript({
  matches: ["<all_urls>"],
  runAt: "document_idle",
  main() {
    chrome.runtime.onMessage.addListener((message) => {
      const type = (message as { type?: string } | undefined)?.type;
      if (type === "effing.pageStatus.set") {
        const status = (message as { status: PageStatus }).status;
        if (status) render(status);
      }
      if (type === "effing.pageStatus.clear") clear();
      return false;
    });
  },
});
