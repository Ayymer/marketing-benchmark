import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { resolveManualChunk } from "./src/lib/manual-chunks";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:3001",
      "/mcp": "http://127.0.0.1:3001",
      "/health": "http://127.0.0.1:3001",
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
        onlyExplicitManualChunks: true,
      },
    },
  },
});
