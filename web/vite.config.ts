import {parseWebProxyPreview,parseWebRelease} from "./src/release.ts";
import { defineConfig, normalizePath, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { moduleWorkers } from "./module-workers.ts";
import { compressWeb } from "./compress.ts";
import { helpMarkdown } from "./help-markdown.ts";

const root = fileURLToPath(new URL(".", import.meta.url));
// Match the same entry points as the wallet. Nested copies used only by
// Nostr stay off the initial page and may have a different version.
function dependencies(...names: string[]) {
  const entries = new Set(names.map(name => normalizePath(fileURLToPath(import.meta.resolve(name)))));
  return (id: string) => entries.has(normalizePath(id));
}

// Vite otherwise serves every HTML entry from the wallet origin.
function walletPages({middlewares}:Pick<ViteDevServer,"middlewares">){
  middlewares.use((req,res,next)=>{
    const path=req.url?.split("?")[0];
    if(path && /^\/(admin|trade-lab)(?:\.html)?\/?$/.test(path)){
      res.writeHead(404).end();
      return;
    }
    next();
  });
}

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
  // Keep Host and Origin paired when the development coordinator advertises /relay.
  const coordinator = "http://127.0.0.1:8195";
  const proxy = {
    "^/service[.]json(?:[?]|$)": coordinator,
    "^/relay(?:[?]|$)": {target: coordinator, ws: true},
  };
  return {
    define:{__ARKET_NATIVE_IDENTITY__:mode==="native"?process.env.ARKET_NATIVE_IDENTITY??"null":"null",__ARKET_WEB_RELEASE__:JSON.stringify(release),__ARKET_WEB_PROXY_PREVIEW__:JSON.stringify(proxyPreview),
      __ARKET_NATIVE_BACKUP_AUTH_RELAYS__:JSON.stringify(nativeBackupAuthRelays)},
    root,
    plugins: [react(), helpMarkdown(), moduleWorkers(), mode!=="native" && {
      name: "wallet-pages",
      configureServer: walletPages,
      configurePreviewServer: walletPages,
    }, {
      name: "compressed-assets",
      apply: "build",
      async writeBundle({dir}) {
        if (dir && mode !== "native") await compressWeb(dir);
      },
    }],
    preview: { host: "127.0.0.1", port: 8199, strictPort: true, proxy },
    server: { host: "127.0.0.1", port: 8198, strictPort: true, proxy },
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
          {name:"hashes",test:dependencies("@noble/hashes/sha2.js","@noble/hashes/hmac.js")},
          {name:"common",test:/[/\\](protocol|vault|reload-session|types|command-admission|timings|notice-target)\.ts$/},
          {name:"controls",test:/[/\\]ui[/\\](controls|Brand|NetworkLabel)\.tsx$|[/\\]lucide-react[/\\]/},
          {name:"seed",test:/[/\\]@scure[/\\]bip39[/\\]/},
          {name:"curves",test:dependencies("@noble/curves/secp256k1.js","@scure/base")},
          {name:"lnurl",test:/[/\\]wallet[/\\]lnurl-payer\.ts$/},
          {name:"market",test:/[/\\]trade[/\\](lifecycle|follow-up|offer-limits|rates|storage|view)\.ts$/},
          // Keep SDK imports independent of deployment pins and trade code.
          {name:"ark-sdk",test:/[/\\]node_modules[/\\]@arkade-os[/\\]sdk[/\\]/},
          {name:"settlement",test:/[/\\]trade[/\\]model\.ts$/},
          {name:"actions",test:/[/\\]wallet[/\\](ark|trade-runtime)\.ts$/},
        ]}},
        input: {
          app: fileURLToPath(new URL("./index.html", import.meta.url)),
          ...(mode === "native"
            ? { connection: fileURLToPath(new URL("./connection.html", import.meta.url)) }
            : { admin: fileURLToPath(new URL("./admin.html", import.meta.url)) }),
          ...(mode !== "native" && !release && !proxyPreview
            ? { lab: fileURLToPath(new URL("./trade-lab.html", import.meta.url)) } : {}),
        },
      },
    },
  };
});
