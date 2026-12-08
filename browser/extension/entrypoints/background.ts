import { defineBackground } from "wxt/utils/define-background";
import { initRelay } from "../background/relay";

export default defineBackground(() => {
  initRelay();

  chrome.runtime.onInstalled.addListener((details) => {
    if (details.reason === "install") {
      void chrome.tabs.create({ url: chrome.runtime.getURL("onboarding.html") });
    }
  });
});
