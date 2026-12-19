import assert from "node:assert/strict";
import {test} from "node:test";
import {AdminRequestError,post} from "./admin-api";

for(const [path,status,body,expected] of [
  ["review",404,{code:"trade_missing",message:"Disputed trade not found."},"Disputed trade not found."],
  ["ruling",409,{code:"trade_dispute",message:"Review the current submissions."},"Review the current submissions."],
  ["review",422,"The coordinator could not verify this case operation.\n","The coordinator could not verify this case operation."],
  ["case-status",404,"Case unavailable.\n","Case unavailable."],
  ["challenge",404,"404 page not found\n","Amber access is not configured."],
  ["login",403,"invalid login\n","Could not verify this sign-in. Check the Amber account and sign a fresh request."],
  ["challenge",429,"busy\n","The dashboard is busy. Wait a moment and try signing in again."],
  ["query",500,{code:"internal",message:null},"The admin request failed (HTTP 500)."],
  ["query",400,{code:"invalid",message:"x".repeat(210)},"x".repeat(200)],
] as const)test(`admin ${path} shows the error message for HTTP ${status}`,async t=>{
  t.mock.method(globalThis,"fetch",async()=>typeof body==="string"?new Response(body,{status}):Response.json(body,{status}));
  await assert.rejects(post(path),error=>{
    assert.ok(error instanceof AdminRequestError);
    assert.equal(error.status,status);
    assert.equal(error.message,expected);
    return true;
  });
});
