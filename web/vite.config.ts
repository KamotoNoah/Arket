import {parseWebRelease} from "./src/release";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { helpMarkdown } from "./help-markdown.ts";

const root = fileURLToPath(new URL(".", import.meta.url));
export default defineConfig(({mode}) => {
  const release=process.env.ARKET_WEB_RELEASE===undefined?null:parseWebRelease(process.env.ARKET_WEB_RELEASE);
  if(mode==="native"&&release)throw new Error("Web release pins apply to browser builds only.");
  return {
    define:{__ARKET_WEB_RELEASE__:JSON.stringify(release)},
    root,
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
          : release ? {} : { lab: fileURLToPath(new URL("./trade-lab.html", import.meta.url)) }),
      } },
    },
  };
});
