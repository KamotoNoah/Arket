import {parseWebProxyPreview,parseWebRelease} from "./src/release.ts";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { helpMarkdown } from "./help-markdown.ts";

const root = fileURLToPath(new URL(".", import.meta.url));
export default defineConfig(({mode}) => {
  const release=process.env.ARKET_WEB_RELEASE===undefined?null:parseWebRelease(process.env.ARKET_WEB_RELEASE);
  const proxyPreview=process.env.ARKET_WEB_PROXY_PREVIEW===undefined?null:parseWebProxyPreview(process.env.ARKET_WEB_PROXY_PREVIEW);
  const nativeBackupAuthRelays=mode==="native"?JSON.parse(process.env.ARKET_NATIVE_BACKUP_AUTH_RELAYS??"{}"):{};
  if(release&&proxyPreview)throw new Error("Choose either a fixed browser release or a proxied preview.");
  if(mode==="native"&&(release||proxyPreview))throw new Error("Web release pins apply to browser builds only.");
  return {
    define:{__ARKET_NATIVE_IDENTITY__:mode==="native"?process.env.ARKET_NATIVE_IDENTITY??"null":"null",__ARKET_WEB_RELEASE__:JSON.stringify(release),__ARKET_WEB_PROXY_PREVIEW__:JSON.stringify(proxyPreview),
      __ARKET_NATIVE_BACKUP_AUTH_RELAYS__:JSON.stringify(nativeBackupAuthRelays)},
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
    worker: {
      format: "es",
      rolldownOptions: {output: {codeSplitting: {groups: [
        // Keep the wallet's startup dependencies together for Brotli while
        // leaving its dynamically imported recovery tools independently cached.
        {name: "wallet-core", test: /[\\/]wallet[\\/]worker\.ts$/},
      ]}}},
    },
    preview: { host: "127.0.0.1", port: 8195, strictPort: true },
    server: { host: "127.0.0.1", port: 8195, strictPort: true, proxy: { "/service.json": "http://127.0.0.1:8086" } },
    build: {
      license: {fileName:"licenses/browser-dependencies.md"},
      outDir: "dist", emptyOutDir: true,
      rolldownOptions: { input: {
        app: fileURLToPath(new URL("./index.html", import.meta.url)),
        ...(mode === "native"
          ? { connection: fileURLToPath(new URL("./connection.html", import.meta.url)) }
          : release || proxyPreview ? {} : { lab: fileURLToPath(new URL("./trade-lab.html", import.meta.url)) }),
      } },
    },
  };
});
