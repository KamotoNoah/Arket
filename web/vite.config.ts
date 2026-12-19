import {parseWebProxyPreview,parseWebRelease} from "./src/release.ts";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { moduleWorkers } from "./module-workers.ts";
import { compressWeb } from "./compress.ts";
import { helpMarkdown } from "./help-markdown.ts";

const root = fileURLToPath(new URL(".", import.meta.url));
export default defineConfig(({mode}) => {
  // Vite copies public assets regardless of Git ignore rules.
  const recording=readdirSync(new URL("./public/", import.meta.url), {recursive:true,encoding:"utf8"})
    .find(path=>/\.(mp4|m4v|webm|mov|mkv|avi|mpg|mpeg|wmv|flv|ogv|m2ts|mts|mxf|vob|asf|3g2|3gp|gif)$/i.test(path));
  if(recording)throw new Error(`Move the recording out of web/public before building: ${recording}`);
  const release=process.env.ARKET_WEB_RELEASE===undefined?null:parseWebRelease(process.env.ARKET_WEB_RELEASE);
  const proxyPreview=process.env.ARKET_WEB_PROXY_PREVIEW===undefined?null:parseWebProxyPreview(process.env.ARKET_WEB_PROXY_PREVIEW);
  const nativeBackupAuthRelays=mode==="native"?JSON.parse(process.env.ARKET_NATIVE_BACKUP_AUTH_RELAYS??"{}"):{};
  if(release&&proxyPreview)throw new Error("Choose either a fixed browser release or a proxied preview.");
  if(mode==="native"&&(release||proxyPreview))throw new Error("Web release pins apply to browser builds only.");
  return {
    define:{__ARKET_NATIVE_IDENTITY__:mode==="native"?process.env.ARKET_NATIVE_IDENTITY??"null":"null",__ARKET_WEB_RELEASE__:JSON.stringify(release),__ARKET_WEB_PROXY_PREVIEW__:JSON.stringify(proxyPreview),
      __ARKET_NATIVE_BACKUP_AUTH_RELAYS__:JSON.stringify(nativeBackupAuthRelays)},
    root,
    plugins: [react(), helpMarkdown(), moduleWorkers(), {
      name: "compressed-assets",
      apply: "build",
      async writeBundle({dir}) {
        if (dir && mode !== "native") await compressWeb(dir);
      },
    }, {
      name: "trade-lab-entry",
      configureServer(server) {
        server.middlewares.use((request, _response, next) => {
          if (request.url?.split("?")[0] === "/__dev/trade-lab")
            request.url = request.url.replace("/__dev/trade-lab", "/trade-lab.html");
          next();
        });
      },
    }],
    preview: { host: "127.0.0.1", port: 8195, strictPort: true },
    server: { host: "127.0.0.1", port: 8195, strictPort: true, proxy: { "/service.json": "http://127.0.0.1:8086" } },
    build: {
      // Preload page transitions in parallel. Worker imports must never try
      // to insert preload links into a document.
      modulePreload: {
        polyfill: false,
        resolveDependencies: (_, files, {hostId, hostType}) =>
          hostType === "html" || /^assets\/(app|start|main)-/.test(hostId) ? files : [],
      },
      license: {fileName:"licenses/browser-dependencies.md"},
      outDir: "dist", emptyOutDir: true,
      rolldownOptions: {
        // Each group includes its static dependencies by default. Keep the
        // startup and shared worker roots ahead of settlement and swap code.
        output: {codeSplitting: {groups: [
          {name:"react",test:/[/\\]help[/\\]navigation\.ts$|[/\\]node_modules[/\\](react|react-dom|scheduler)[/\\]/},
          {name:"deploy",test:/vite\/preload-helper|[/\\](deployment|release|tor-capability)\.ts$/},
          {name:"common",test:/[/\\](protocol|vault|reload-session|types|command-admission|timings|notice-target)\.ts$/},
          {name:"controls",test:/[/\\]ui[/\\](controls|Brand|NetworkLabel)\.tsx$|[/\\]lucide-react[/\\]/},
          {name:"seed",test:/[/\\]@scure[/\\]bip39[/\\]/},
          {name:"lnurl",test:/[/\\]wallet[/\\]lnurl-payer\.ts$/},
          {name:"market",test:/[/\\]trade[/\\](lifecycle|follow-up|offer-limits|rates|storage|view)\.ts$/},
          {name:"settlement",test:/[/\\]trade[/\\]model\.ts$/},
          {name:"actions",test:/[/\\]wallet[/\\](ark|trade-runtime)\.ts$/},
        ]}},
        input: {
          app: fileURLToPath(new URL("./index.html", import.meta.url)),
          ...(mode === "native"
            ? { connection: fileURLToPath(new URL("./connection.html", import.meta.url)) }
            : release || proxyPreview ? {} : { lab: fileURLToPath(new URL("./trade-lab.html", import.meta.url)) }),
        },
      },
    },
  };
});
