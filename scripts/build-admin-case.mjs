import {build} from "esbuild";
await build({entryPoints:["scripts/admin-case.ts"],outfile:"web/admin-case.cjs",bundle:true,platform:"node",format:"cjs",target:"node22",minify:true,
  banner:{js:'const adminRelease = {network:process.env.ARKET_CASE_NETWORK,coordinator:process.env.ARKET_CASE_COORDINATOR};'},
  define:{__ARKET_WEB_RELEASE__:"adminRelease","import.meta.env":"{}"},logLevel:"error"});
