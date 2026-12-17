import {build} from "vite";

export async function buildProfileWorker(profile:"activity"|"maintenance"|"relay"){
  // The worker must load as one script from the fixture coordinator.
  const nodeEnv=process.env.NODE_ENV;
  try{
    const bundle=await build({configFile:false,logLevel:"silent",build:{
      write:false,minify:false,target:"esnext",
      rolldownOptions:{input:`web/test/${profile}-profile-worker.ts`,output:{codeSplitting:false}},
    }});
    if(Array.isArray(bundle)||!("output" in bundle))throw new Error("Profile worker build failed.");
    const chunks=bundle.output.filter(item=>item.type==="chunk");
    if(chunks.length!==1)throw new Error("Expected one profile worker script.");
    return chunks[0].code;
  }finally{
    // Vite sets NODE_ENV. Later React fixtures need the original environment.
    if(nodeEnv===undefined)delete process.env.NODE_ENV;
    else process.env.NODE_ENV=nodeEnv;
  }
}
