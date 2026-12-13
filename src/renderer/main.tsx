// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { createRoot } from "react-dom/client";
import { createElement, StrictMode } from "react";
import "@xterm/xterm/css/xterm.css";
import { App } from "./app";
import { QuickChat } from "./components/QuickChat";

const el = document.getElementById("root");
if (!el) throw new Error("missing #root");
const initialScheme = window.tivano?.initialScheme;
if (initialScheme === "light" || initialScheme === "dark") {
  document.documentElement.dataset.appearance = initialScheme;
  document.documentElement.style.colorScheme = initialScheme;
}
// The quick-chat panel loads the same bundle with #quick (frozen: one
// responder, two window surfaces).
const quick = window.location.hash === "#quick";
document.documentElement.dataset.windowSurface = quick ? "quick" : "main";
createRoot(el).render(
  createElement(StrictMode, null, createElement(quick ? QuickChat : App)),
);
