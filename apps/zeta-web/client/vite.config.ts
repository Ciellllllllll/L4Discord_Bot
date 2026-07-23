import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: {
    outDir: "../dist/client",
    emptyOutDir: true,
  },
  server: {
    host: "127.0.0.1",
    port: 8791,
    proxy: {
      "/api": "http://127.0.0.1:8790",
      "/auth": "http://127.0.0.1:8790",
      "/health": "http://127.0.0.1:8790",
      "/ready": "http://127.0.0.1:8790",
    },
  },
});
