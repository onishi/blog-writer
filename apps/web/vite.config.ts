// The screens (ROADMAP 5-E): a React app built into dist/, served by the Worker as Static
// Assets (wrangler.jsonc). `npm run ui` serves it with hot reload and sends /api to
// `npm run dev` (wrangler dev, port 8787).
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "ui",
  plugins: [react()],
  build: { outDir: "../dist", emptyOutDir: true },
  server: { port: 5173, proxy: { "/api": "http://localhost:8787" } },
});
