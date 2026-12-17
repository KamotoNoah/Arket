import {gunzipSync} from "fflate";

// Only after authenticating the whole message. Limit both the advertised size
// and the actual output. One extra byte detects a forged short gzip trailer.
export function decodeGzipText(data:Uint8Array,limit:number){
  if(data.length<18)throw new Error("Invalid compressed message.");
  const size=new DataView(data.buffer,data.byteOffset,data.byteLength).getUint32(data.length-4,true);
  if(size>limit)throw new Error("Compressed message is too large.");
  const output=new Uint8Array(size+1);
  try{
    const decoded=gunzipSync(data,{out:output});
    if(decoded.length!==size)throw new Error("Invalid compressed message size.");
    return new TextDecoder("utf-8",{fatal:true}).decode(decoded);
  }finally{output.fill(0);}
}
