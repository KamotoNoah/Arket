import {test} from "node:test";
import assert from "node:assert/strict";
import {paymentInput,rasterType} from "./payment-input";

test("shared requests remain verbatim and go through the payment parser",async()=>{
  for(const raw of ["bitcoin:tb1qTest?amount=0.1&label=A%20B","Lightning:lnbc123","alice@example.org",
    "tark1abc","ark:tark1abc","tb1qabc","lnurl1abc","lntbs123"]){
    assert.equal(await paymentInput({text:" "+raw+" "}),raw);
  }
  for(const raw of ["","https://sample.invalid/pay","file:///some/path","data:text/html,pay","javascript:alert()",
    "bitcoin:addr\nlightning:example","ark:tark1abc\0xyz","x".repeat(12_001),"A payment instruction"]){
    await assert.rejects(paymentInput({text:raw}));
  }
  await assert.rejects(paymentInput({text:"lightning:x",image:"aaaa"}));
  await assert.rejects(paymentInput({invalid:true,text:"lightning:x"}));
  await assert.rejects(paymentInput({image:"a".repeat(5_600_000)}));
});

test("QR imports limit decoded dimensions before invoking the image codec",()=>{
  function png(w:number,h:number){
    const bytes=new Uint8Array(32);
    bytes.set([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82]);
    const v=new DataView(bytes.buffer);v.setUint32(16,w);v.setUint32(20,h);
    return bytes;
  }
  assert.equal(rasterType(png(300,300)),"image/png");
  for(const bytes of [png(0,1),png(1,0),png(8000,8000),new Uint8Array(20),new Uint8Array(4*1024*1024+1),
    new TextEncoder().encode("<svg><script>alert('unsafe')</script></svg>")]){
    assert.throws(()=>rasterType(bytes));
  }
});
