import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/instrument-sans";
import App from "./App";
import { installTextCopyOnSelect } from "./copySelect";
import { applyStoredTheme } from "./theme";

applyStoredTheme();
installTextCopyOnSelect();

async function start() {
  // Outside Tauri (plain browser, dev only): fake the backend for UI work.
  if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
    (await import("./mock")).installMocks();
  }
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
start();
