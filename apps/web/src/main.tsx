import { windows } from "./platform.ts";
import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.tsx";
import "./styles.css";

if ("__WAGENT_MAC__" in window) document.documentElement.dataset.desktop = "mac";
else if (windows) document.documentElement.dataset.desktop = "windows";

// An app update can replace a lazy-loaded chunk while a window stays open.
// Offer a manual reload so a failed route never leaves the window blank.
class AppBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="recovery" role="alert" data-tauri-drag-region="deep">
        <div className="brand">
          <span>zhaoxi</span>
        </div>
        <h1>页面暂时无法显示</h1>
        <p>
          请重新载入页面。若问题仍在，可通过{windows ? "系统托盘" : "菜单栏"}的 zhaoxi 重新启动本地服务。
        </p>
        <button type="button" className="btn btn-primary" onClick={() => location.reload()}>
          重新载入
        </button>
      </main>
    );
  }
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppBoundary>
      <App />
    </AppBoundary>
  </StrictMode>,
);
