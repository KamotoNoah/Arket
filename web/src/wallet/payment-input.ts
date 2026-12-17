import {fromBase64} from "../protocol";

export type PaymentInput={text?:string; image?:string; invalid?:boolean};

const MAX=4*1024*1024;
const unreadable="Share one payment address, invoice or clear payment QR code.";
function reject():never{throw Error(unreadable);}

// Reject oversized raster dimensions before asking a decoder to allocate
// pixels. Never load a remote URL, an SVG or an HTML attachment.
export function rasterType(bytes:Uint8Array){
  if(bytes.length<30||bytes.length>MAX)reject();
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  function check(width:number,height:number,type:string){
    if(!width||!height||width>8192||height>8192||width*height>16_000_000)reject();
    return type;
  }
  if(view.getUint32(0)===0x89504e47&&view.getUint32(4)===0x0d0a1a0a&&view.getUint32(12)===0x49484452)
    return check(view.getUint32(16),view.getUint32(20),"image/png");
  if(view.getUint32(0)===0x52494646&&view.getUint32(8)===0x57454250){
    const codec=view.getUint32(12);
    if(codec===0x56503858&&!(bytes[20]&2))return check((view.getUint32(24,true)&0xffffff)+1,(view.getUint32(26,true)>>>8)+1,"image/webp");
    if(codec===0x5650384c)return check((view.getUint16(21,true)&0x3fff)+1,((view.getUint32(21,true)>>>14)&0x3fff)+1,"image/webp");
    if(codec===0x56503820)return check(view.getUint16(26,true)&0x3fff,view.getUint16(28,true)&0x3fff,"image/webp");
  }
  if(view.getUint16(0)===0xffd8){
    for(let i=2;i+9<bytes.length&&bytes[i]===255;){
      const marker=bytes[i+1],length=view.getUint16(i+2);
      if(length<2||i+length+2>bytes.length)reject();
      if([0xc0,0xc1,0xc2].includes(marker))
        return check(view.getUint16(i+7),view.getUint16(i+5),"image/jpeg");
      if(marker===0xda||marker===0xd9)break;
      i+=length+2;
    }
  }
  return reject();
}

async function readPaymentImage(encoded:string){
  if(!encoded||encoded.length>4*Math.ceil(MAX/3))reject();
  const bytes=fromBase64(encoded);
  const type=rasterType(bytes);
  const bitmap=await createImageBitmap(new Blob([bytes],{type}));
  try{
    const canvas=document.createElement("canvas");
    const scale=Math.min(1,1600/Math.max(bitmap.width,bitmap.height));
    canvas.width=Math.max(1,Math.round(bitmap.width*scale));
    canvas.height=Math.max(1,Math.round(bitmap.height*scale));
    const ctx=canvas.getContext("2d")??reject();
    ctx.fillStyle="#fff";
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
    const {default:decode}=await import("jsqr");
    const {data,width,height}=ctx.getImageData(0,0,canvas.width,canvas.height);
    const result=decode(data,width,height);
    if(!result)reject();
    // Multiple visible requests are ambiguous. Mask the first symbol and
    // reject a second rather than silently picking its recipient.
    const points=result.location;
    ctx.beginPath();
    for(const point of [points.topLeftCorner,points.topRightCorner,points.bottomRightCorner,points.bottomLeftCorner])
      ctx.lineTo(point.x,point.y);
    ctx.closePath();ctx.fill();
    if(decode(ctx.getImageData(0,0,width,height).data,width,height))reject();
    return result.data;
  }finally{bitmap.close();}
}

// This only extracts a candidate. Network, amount, expiry, alternative
// payment rails and the final review all belong to the normal Send flow.
export async function paymentInput(input:PaymentInput){
  if(!input||input.invalid||!!input.text===!!input.image)reject();
  const raw=(input.text??await readPaymentImage(input.image!)).trim();
  if(!raw||raw.length>12000||/[\x00-\x1f\x7f]/.test(raw)||
      !/^(?:bitcoin:|lightning:|(?:ark:)?t?ark1|ln(?:bc|tb|tbs|bcrt|url)|(?:bc|tb|bcrt)1|[123mn][1-9A-HJ-NP-Za-km-z]{24,36}$|[^\s@:/?#]+@[a-z0-9.-]+$)/i.test(raw))reject();
  return raw;
}
