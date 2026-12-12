import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import TitleBar from "./TitleBar";
import PreviewPopout from "./PreviewPopout";
import "./styles.css";

const preview = new URLSearchParams(window.location.search).get("preview") === "1";
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <div className="app-shell"><TitleBar preview={preview} /><div className="app-workspace">{preview ? <PreviewPopout /> : <App />}</div></div>
  </React.StrictMode>
);
