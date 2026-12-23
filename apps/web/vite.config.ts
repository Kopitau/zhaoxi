import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

const pdfjs = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
const proxy: ProxyOptions = {
  target: "http://127.0.0.1:4789",
  changeOrigin: true,
  timeout: 0,
  proxyTimeout: 0,
  configure(server) {
    server.on("proxyReq", (request, source) => {
      if (
        source.headers.origin === "http://127.0.0.1:5178" ||
        source.headers.origin === "http://localhost:5178"
      ) {
        request.setHeader("origin", "http://127.0.0.1:4789");
      }
    });
  },
};

export default defineConfig({
  plugins: [
    react(),
    {
      name: "wagent-pdf-resources",
      buildStart() {
        for (const dir of ["cmaps", "standard_fonts", "wasm"]) {
          fs.cpSync(path.join(pdfjs, dir), path.resolve("public/pdfjs", dir), { recursive: true });
        }
      },
    },
  ],
  server: {
    host: "127.0.0.1",
    port: 5178,
    strictPort: true,
    proxy: { "/api": proxy, "/mcp": proxy },
  },
});
