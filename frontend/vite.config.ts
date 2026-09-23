import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// The dev server binds to localhost only and proxies the API (also localhost-only).
const API = process.env.TCC_API_URL ?? "http://127.0.0.1:8000";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: API, changeOrigin: false },
      "/ws": { target: API.replace(/^http/, "ws"), ws: true },
    },
  },
  preview: { host: "127.0.0.1", port: 4173 },
  test: { environment: "jsdom" },
});
