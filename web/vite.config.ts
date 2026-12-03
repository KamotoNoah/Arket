import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { lightningProvider } from "./src/wallet/lightning-provider.ts";
import { helpMarkdown } from "./help-markdown.ts";

const root = fileURLToPath(new URL(".", import.meta.url));
export default defineConfig(({mode}) => ({
  root,
  define: {
    "import.meta.env.VITE_ARKET_LIGHTNING_PROVIDER": JSON.stringify(lightningProvider(
      loadEnv(mode, root, "VITE_ARKET_LIGHTNING_PROVIDER").VITE_ARKET_LIGHTNING_PROVIDER,
    )),
  },
  plugins: [react(), helpMarkdown(), {
    name: "trade-lab-entry",
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        if (request.url?.split("?")[0] === "/__dev/trade-lab")
          request.url = request.url.replace("/__dev/trade-lab", "/trade-lab.html");
        next();
      });
    },
  }],
  worker: { format: 'es' },
  preview: { host: "127.0.0.1", port: 8195, strictPort: true },
  server: { host: "127.0.0.1", port: 8195, strictPort: true, proxy: { "/service.json": "http://127.0.0.1:8086" } },
  build: {
    outDir: "dist", emptyOutDir: true,
    rolldownOptions: { input: {
      app: fileURLToPath(new URL("./index.html", import.meta.url)),
      ...(mode === "native"
        ? { connection: fileURLToPath(new URL("./connection.html", import.meta.url)) }
        : { lab: fileURLToPath(new URL("./trade-lab.html", import.meta.url)) }),
    } },
  },
}));
