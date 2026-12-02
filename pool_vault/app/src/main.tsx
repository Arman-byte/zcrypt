// Entry point. `./polyfills` comes first on purpose — see that file.
import "./polyfills";
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./ui/App";
import "./ui/style.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
