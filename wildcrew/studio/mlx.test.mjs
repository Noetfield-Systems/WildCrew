import test from "node:test";
import assert from "node:assert/strict";
import {mlxProvider} from "./mlx.mjs";
const model="local-mlx-fixture";
test("single model, strict loopback, exact model and bounded response",async()=>{
 const requests=[];
 const provider=mlxProvider(async(u,opts)=>{requests.push([u,opts]);return {ok:true,json:async()=>u.endsWith("/models")?{data:[{id:model}]}:{choices:[{message:{content:'{"findings":[{"quote":"exact fixture","finding":"review"}]}'}}],usage:{prompt_tokens:12,completion_tokens:8}}}});
 assert.deepEqual(await provider.models(),[{name:model,bytes:null}]);
 const r=await provider.call(model,"fixture");assert.equal(r.provider,"mlx-local");assert.equal(r.usage.completionTokens,8);
 assert.equal(requests.at(-1)[0],"http://127.0.0.1:8080/v1/chat/completions");assert.equal(requests.at(-1)[1].redirect,"error");
 await assert.rejects(provider.call("wrong","fixture"),/resident/);
});
test("ambiguous model list or upstream failure fails closed",async()=>{
 const provider=mlxProvider(async()=>({ok:true,json:async()=>({data:[{id:"first"},{id:"second"}]})}));
 assert.deepEqual(await provider.models(),[]);await assert.rejects(provider.call("first","fixture"),/resident/);
 await assert.rejects(mlxProvider(async()=>({ok:false,status:503})).models(),/503/);
});
