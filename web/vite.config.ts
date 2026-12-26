import {parseWebProxyPreview,parseWebRelease} from "./src/release.ts";
import { defineConfig, normalizePath, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import { readdirSync, readFileSync } from "node:fs";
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

// Root-relative URLs keep each install on the origin selected by the user.
// The manifest scope describes the app window. It grants no worker control.
function installableWallet(mainnet: boolean): Plugin {
  const shortName = mainnet ? "Arket" : "Arket Test";
  const icons = [
    {src: "/assets/brand/arket-192.png", sizes: "192x192", type: "image/png"},
    {src: "/assets/brand/arket-512.png", sizes: "512x512", type: "image/png"},
    {src: "/assets/brand/arket-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable"},
  ];
  const manifest = JSON.stringify({
    id: "/", start_url: "/", scope: "/", display: "standalone",
    name: mainnet ? "Arket" : "Arket Mutinynet", short_name: shortName,
    theme_color: "#111113", background_color: "#111113", icons,
  });
  // Regenerate the browser icons with node scripts/native-icons.mjs web web/src/assets.
  const files = [
    {url: "/manifest.json", type: "application/manifest+json", source: manifest},
    ...icons.map(({src, type}) => ({url: src, type, source: readFileSync(
      new URL("./src/assets/" + src.split("/").at(-1), import.meta.url))})),
  ];
  return {
    name: "wallet-pages",
    configureServer(server) {
      walletPages(server);
      server.middlewares.use((req, res, next) => {
        const file = files.find(item => item.url === req.url);
        if (!file) return next();
        res.writeHead(200, {"Content-Type": file.type}).end(file.source);
      });
    },
    configurePreviewServer: walletPages,
    generateBundle() {
      for (const {url, source} of files)
        this.emitFile({type: "asset", fileName: url.slice(1), source});
    },
    transformIndexHtml(_, {filename}) {
      if (!filename.endsWith("index.html")) return;
      return [
        {tag: "link", attrs: {rel: "manifest", href: "/manifest.json"}},
        {tag: "link", attrs: {rel: "apple-touch-icon", href: icons[0].src}},
        {tag: "meta", attrs: {name: "apple-mobile-web-app-title", content: shortName}},
      ];
    },
  };
}

export default defineConfig(({mode}) => {
  // Vite copies public assets regardless of Git ignore rules.
  const recording=readdirSync(new URL("./public/", import.meta.url), {recursive:true,encoding:"utf8"})
    .find(path=>/\.(mp4|m4v|webm|mov|mkv|avi|mpg|mpeg|wmv|flv|ogv|m2ts|mts|mxf|vob|asf|3g2|3gp|gif)$/i.test(path));
  if(recording)throw new Error(`Move the recording out of web/public before building: ${recording}`);
  const release=process.env.ARKET_WEB_RELEASE===undefined?null:parseWebRelease(process.env.ARKET_WEB_RELEASE);
  const proxyPreview=process.env.ARKET_WEB_PROXY_PREVIEW===undefined?null:parseWebProxyPreview(process.env.ARKET_WEB_PROXY_PREVIEW);
  const nativeIdentity=mode==="native"?JSON.parse(process.env.ARKET_NATIVE_IDENTITY??"null"):null;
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
    define:{__ARKET_NATIVE_IDENTITY__:JSON.stringify(nativeIdentity,["network","coordinator","service","relays"]),__ARKET_WEB_RELEASE__:JSON.stringify(release),__ARKET_WEB_PROXY_PREVIEW__:JSON.stringify(proxyPreview),
      __ARKET_NATIVE_BACKUP_AUTH_RELAYS__:JSON.stringify(nativeBackupAuthRelays)},
    root,
    plugins: [react(), helpMarkdown(), moduleWorkers(), mode!=="native" && installableWallet(release?.network==="mainnet"), {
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
