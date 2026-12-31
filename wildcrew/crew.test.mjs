import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,writeFile,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {run,validate,ollamaCall,selectCall} from "./crew.mjs";
import {createServer} from "node:http";
const spec={objective:"Analyze a sample",concurrency:2,tasks:[{id:"one",agent:"research",instruction:"Find facts"},{id:"two",agent:"review",instruction:"Check facts"}]};
test("reject duplicate task IDs",()=>assert.throws(()=>validate({...spec,tasks:[spec.tasks[0],spec.tasks[0]]})));
test("bounded collection and no duplicate dispatch",async()=>{const dir=await mkdtemp(join(tmpdir(),"wildcrew-"));let active=0,peak=0,count=0;try{const call=async()=>{count++;active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,20));active--;return {answer:"fixture"}};const a=await run(spec,dir,call);assert.equal(a.status,"results_collected");assert.equal(peak,2);assert.equal((await run(spec,dir,call)).id,a.id);assert.equal(count,2)}finally{await rm(dir,{recursive:true,force:true})}});
test("uncertain effect is not replayed",async()=>{const dir=await mkdtemp(join(tmpdir(),"wildcrew-"));let count=0;try{const call=async()=>{count++;throw Error("timeout")};assert.equal((await run(spec,dir,call)).status,"needs_reconciliation");await run(spec,dir,call);assert.equal(count,2)}finally{await rm(dir,{recursive:true,force:true})}});

test("dead-owner lock recovery preserves uncertain effects",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"wildcrew-"));
 try{
  await run(spec,dir,async()=>({answer:"fixture"}));
  const s=JSON.parse(await readFile(join(dir,"mission.json"),"utf8"));
  s.tasks.one.status="inflight";s.tasks.two.status="pending";
  await writeFile(join(dir,"mission.json"),JSON.stringify(s));
  await writeFile(join(dir,"run.lock"),JSON.stringify({pid:2147483647}));
  let count=0;const r=await run(spec,dir,async()=>{count++;return {answer:"new result"}});
  assert.equal(count,1);assert.equal(r.tasks.one.status,"uncertain");assert.equal(r.tasks.two.status,"collected");
 }finally{await rm(dir,{recursive:true,force:true})}
});

test("pre-dispatch failure is failed and retried, never uncertain",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"wildcrew-"));let count=0;
 try{
  const bad=async()=>{count++;throw Object.assign(Error("Ollama not reachable (connection refused; nothing dispatched)"),{preDispatch:true})};
  const a=await run(spec,dir,bad);assert.equal(a.status,"failed");assert.equal(a.tasks.one.status,"failed");
  const b=await run(spec,dir,async()=>{count++;return {answer:"recovered"}});
  assert.equal(b.status,"results_collected");assert.equal(count,4);
 }finally{await rm(dir,{recursive:true,force:true})}
});
test("selectCall defaults to direct Ollama, gateway needs token+model",()=>{
 assert.equal(typeof selectCall({}),"function");
 assert.throws(()=>selectCall({WILDCREW_BACKEND:"gateway"}),/requires WILDCREW_GATEWAY_TOKEN/);
 assert.throws(()=>selectCall({WILDCREW_BACKEND:"cloud"}),/must be ollama or gateway/);
});
test("ollamaCall posts qwen model to /api/chat and returns exact answer",async()=>{
 let seen;const srv=createServer((req,res)=>{let b="";req.on("data",c=>b+=c);req.on("end",()=>{seen={url:req.url,body:JSON.parse(b)};res.setHeader("content-type","application/json");res.end(JSON.stringify({model:seen.body.model,message:{role:"assistant",content:"WILDCREW READY"},prompt_eval_count:9,eval_count:3}))})});
 await new Promise(r=>srv.listen(0,"127.0.0.1",r));
 try{
  const out=await ollamaCall({agent:"research",session:"s1",prompt:"Reply exactly: WILDCREW READY",baseUrl:"http://127.0.0.1:"+srv.address().port});
  assert.equal(out.answer,"WILDCREW READY");assert.equal(seen.url,"/api/chat");
  assert.equal(seen.body.model,"qwen3.6:35b-coding");assert.equal(seen.body.think,false);
 }finally{srv.close()}
});
test("ollamaCall connection refused is preDispatch",async()=>{
 const srv=createServer();await new Promise(r=>srv.listen(0,"127.0.0.1",r));const port=srv.address().port;await new Promise(r=>srv.close(r));
 await assert.rejects(ollamaCall({agent:"research",session:"s",prompt:"x",baseUrl:"http://127.0.0.1:"+port}),e=>e.preDispatch===true);
 await assert.rejects(ollamaCall({agent:"research",session:"s",prompt:"x",baseUrl:"http://example.com:11434"}),e=>e.preDispatch===true);
});
