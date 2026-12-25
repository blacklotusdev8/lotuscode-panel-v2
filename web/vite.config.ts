import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const webRoot = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(webRoot, "..");

export default defineConfig({
  root: webRoot,
  plugins: [react()],
  resolve: {
    alias: {
      "@shared": path.resolve(projectRoot, "shared"),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    fs: {
      allow: [projectRoot],
    },
    proxy: {
      "/api": {
        target: "http://localhost:8787",
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: path.resolve(webRoot, "dist"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
  },
});
