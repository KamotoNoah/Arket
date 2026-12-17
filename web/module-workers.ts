import {dirname, resolve} from "node:path";
import type {Plugin} from "vite";

// Keep Vite's normal Worker syntax in development. In production, emit both
// module workers into the page's build so the same hashed SDK files can be
// reused by the HTTP cache and embedded once in native apps.
export function moduleWorkers(): Plugin {
  return {
    name: "wallet-worker-entries",
    apply: "build",
    enforce: "pre",
    transform(code, id) {
      if (!id.endsWith("/wallet/client.ts") && !id.endsWith("/wallet/LnurlPayment.tsx")) return;
      const result = code.replace(/new Worker\(\s*new URL\(["']([^"']+)["'],\s*import\.meta\.url\)/g, (_, path: string) => {
        const entry = this.emitFile({type: "chunk", id: resolve(dirname(id), path)});
        return "new Worker(import.meta.ROLLUP_FILE_URL_" + entry;
      });
      if (result === code) this.error("Expected a module worker URL in " + id);
      return result;
    },
    generateBundle(_, bundle) {
      // A shared dependency grouped with UI code can bring React into a
      // worker even though there is no direct import from worker source.
      const files = new Set<string>();
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === "chunk" && chunk.isEntry && chunk.facadeModuleId?.endsWith("worker.ts"))
          files.add(chunk.fileName);
      }
      for (const file of files) {
        const chunk = bundle[file];
        if (chunk?.type !== "chunk") continue;
        const ui = chunk.moduleIds.find(id => /\.tsx$|\/node_modules\/react(-dom)?\//.test(id));
        if (ui) this.error("Worker dependency includes UI code in " + ui);
        for (const dependency of [...chunk.imports, ...chunk.dynamicImports]) files.add(dependency);
      }
    },
  };
}
