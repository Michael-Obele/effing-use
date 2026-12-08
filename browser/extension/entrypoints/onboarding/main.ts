import { mount } from "svelte";
import App from "./App.svelte";

const target = document.getElementById("app");
if (!target) throw new Error("onboarding: #app is missing");
mount(App, { target });
