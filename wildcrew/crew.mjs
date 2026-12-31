// Standalone local client. Default backend: direct loopback Ollama
// (qwen3.6:35b-coding @ 127.0.0.1:11434). OpenClaw Gateway backend is used
// only when WILDCREW_BACKEND=gateway, or token+model are both set.
import {mkdir,readFile,rename,open,unlink} from "node:fs/promises";
import {resolve,join} from "node:path";
import {randomUUID,createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
const digest=x=>createHash("sha256").update(x).digest("hex");
export function validate(spec){
 if(!spec||typeof spec.objective!=="string"||!spec.objective.trim()||spec.objective.length>4000)throw Error("objective required, max 4000 characters");
 if(!Array.isArray(spec.tasks)||spec.tasks.length<1||spec.tasks.length>8)throw Error("1–8 tasks required");
 const ids=new Set();
 for(const t of spec.tasks){
  if(!/^[a-z][a-z0-9-]{0,39}$/.test(t.id)||ids.has(t.id)||!/^[a-z][a-z0-9-]{0,39}$/.test(t.agent)||typeof t.instruction!=="string"||!t.instruction.trim()||t.instruction.length>3000)throw Error("invalid task");
  ids.add(t.id);
 }
 if(!Number.isInteger(spec.concurrency)||spec.concurrency<1||spec.concurrency>8)throw Error("concurrency must be 1–8");
 return spec;
}

const preDispatch=msg=>Object.assign(Error(msg),{preDispatch:true});
const isConnRefused=e=>e?.cause?.code==="ECONNREFUSED"||e?.code==="ECONNREFUSED";
export async function ollamaCall({agent,session,prompt,model="qwen3.6:35b-coding",baseUrl="http://127.0.0.1:11434"}){
 if(!/^[a-z][a-z0-9-]{0,39}$/.test(agent)||typeof model!=="string"||!model||/cloud/i.test(model))throw preDispatch("explicit local Ollama model required");
 let url;try{url=new URL(baseUrl)}catch{throw preDispatch("invalid Ollama base URL")}
 if(url.protocol!=="http:"||!["127.0.0.1","localhost","::1"].includes(url.hostname))throw preDispatch("Ollama base URL must be loopback http");
 let r;
 try{r=await fetch(url.origin+"/api/chat",{method:"POST",redirect:"error",signal:AbortSignal.timeout(300000),headers:{"content-type":"application/json"},body:JSON.stringify({model,stream:false,think:false,messages:[{role:"system",content:"You are the WildCrew "+agent+" agent. Session "+session},{role:"user",content:prompt}]})})}
 catch(e){if(isConnRefused(e))throw preDispatch("Ollama not reachable at "+url.origin+" (connection refused; nothing dispatched)");throw e}
 if(!r.ok)throw Error("Ollama HTTP "+r.status);
 const p=await r.json(),answer=p.message?.content;
 if(typeof answer!=="string"||!answer.trim()||answer.length>64000)throw Error("invalid result");
 return {answer,responseId:null,usage:{promptTokens:p.prompt_eval_count??null,completionTokens:p.eval_count??null},backend:"ollama",model:p.model??model};
}
export function selectCall(env=process.env){
 const backend=env.WILDCREW_BACKEND??((env.WILDCREW_GATEWAY_TOKEN&&env.WILDCREW_MODEL)?"gateway":"ollama");
 if(backend==="ollama"){const model=env.WILDCREW_OLLAMA_MODEL??env.WILDCREW_MODEL?.replace(/^ollama\//,"")??"qwen3.6:35b-coding";const baseUrl=env.WILDCREW_OLLAMA_URL??"http://127.0.0.1:11434";return args=>ollamaCall({...args,model,baseUrl})}
 if(backend==="gateway"){if(!env.WILDCREW_GATEWAY_TOKEN||!env.WILDCREW_MODEL)throw preDispatch("WILDCREW_BACKEND=gateway requires WILDCREW_GATEWAY_TOKEN and WILDCREW_MODEL=ollama/<model>");return args=>gatewayCall({...args,port:Number(env.WILDCREW_PORT??30728),token:env.WILDCREW_GATEWAY_TOKEN,model:env.WILDCREW_MODEL})}
 throw preDispatch("WILDCREW_BACKEND must be ollama or gateway");
}
export async function gatewayCall({port,token,agent,session,prompt,model}){
 if(!token||!Number.isInteger(port)||port<1||port>65535||!/^[a-z][a-z0-9-]{0,39}$/.test(agent)||typeof model!=="string"||!model.startsWith("ollama/")||/cloud/i.test(model))throw preDispatch("explicit local model and gateway auth required");
 let r;try{r=await fetch("http://127.0.0.1:"+port+"/v1/chat/completions",{method:"POST",redirect:"error",signal:AbortSignal.timeout(180000),headers:{authorization:"Bearer "+token,"content-type":"application/json","x-openclaw-session-key":session,"x-openclaw-model":model},body:JSON.stringify({model:"openclaw/"+agent,messages:[{role:"user",content:prompt}],stream:false})})}catch(e){if(isConnRefused(e))throw preDispatch("Gateway not reachable at 127.0.0.1:"+port+" (connection refused; nothing dispatched)");throw e}
 if(!r.ok)throw Error("gateway HTTP "+r.status);
 const p=await r.json(),answer=p.choices?.[0]?.message?.content;
 if(typeof answer!=="string"||!answer.trim()||answer.length>64000)throw Error("invalid result");
 return {answer,responseId:p.id??null,usage:p.usage??null};
}
// A live process retains exclusive ownership; stale PID-marked locks can be
// reconciled on restart. Ambiguous legacy locks require explicit inspection.
async function acquireLock(lock){
 const claim=async()=>{const fd=await open(lock,"wx",0o600);try{await fd.writeFile(JSON.stringify({pid:process.pid}));await fd.sync();return fd}catch(e){await fd.close();await unlink(lock);throw e}};
 try{return await claim()}catch(e){if(e.code!=="EEXIST")throw e}
 const guard=lock+".recover",gate=await open(guard,"wx",0o600);
 try{
  let record;
  try{record=JSON.parse(await readFile(lock,"utf8"))}catch(e){if(e.code==="ENOENT")return await claim();throw Error("Unmarked lock requires manual reconciliation")}
  if(!Number.isSafeInteger(record.pid)||record.pid<1)throw Error("Invalid lock owner");
  try{process.kill(record.pid,0);throw Error("Mission still owned by a live process")}catch(e){if(e.code!=="ESRCH")throw e}
  // The stale owner is absent; recovery contenders share the guard.
  await unlink(lock);return await claim();
 }finally{await gate.close();await unlink(guard)}
}
export async function run(spec,dir,call){
 validate(spec);await mkdir(dir,{recursive:true,mode:0o700});
 const lock=join(dir,"run.lock"),fd=await acquireLock(lock);
 const path=join(dir,"mission.json"),fingerprint=digest(JSON.stringify(spec));
 let state;
 async function save(){const tmp=join(dir,".state-"+randomUUID()),f=await open(tmp,"wx",0o600);try{await f.writeFile(JSON.stringify(state,null,2));await f.sync()}finally{await f.close()}await rename(tmp,path);const d=await open(dir,"r");try{await d.sync()}finally{await d.close()}}
 try{
  try{state=JSON.parse(await readFile(path,"utf8"))}catch(e){if(e.code!=="ENOENT")throw e;state={id:randomUUID(),fingerprint,status:"running",tasks:Object.fromEntries(spec.tasks.map(t=>[t.id,{status:"pending"}]))};await save()}
  if(state.fingerprint!==fingerprint)throw Error("mission specification mismatch");
  for(const r of Object.values(state.tasks))if(r.status==="inflight")r.status="uncertain";
  await save();
  let queue=Promise.resolve();
  const persist=fn=>{const next=queue.then(async()=>{fn();await save()});queue=next;return next};
  const pending=spec.tasks.filter(t=>["pending","failed"].includes(state.tasks[t.id].status));
  let cursor=0;
  async function worker(){
   while(cursor<pending.length){const t=pending[cursor++],r=state.tasks[t.id],session="agent:"+t.agent+":wildcrew-"+state.id+"-"+t.id;
    await persist(()=>{r.status="inflight";r.session=session;r.started=new Date().toISOString()});
    let result;
    try{result=await call({agent:t.agent,session,prompt:"Objective: "+spec.objective+"\nTask: "+t.instruction+"\nReturn concise evidence and limitations."})}
    catch(e){await persist(()=>{r.status=e.preDispatch?"failed":"uncertain";r.error=String(e.message).slice(0,300)});continue}
    await persist(()=>{r.status="collected";delete r.error;r.result=result;r.digest=digest(JSON.stringify(result));r.finished=new Date().toISOString()});
   }
  }
  const settled=await Promise.allSettled(Array.from({length:Math.min(spec.concurrency,pending.length)},worker));
  if(settled.some(x=>x.status==="rejected"))throw Error("durable state write failed");
  const st=Object.values(state.tasks).map(t=>t.status);state.status=st.every(x=>x==="collected")?"results_collected":st.includes("uncertain")?"needs_reconciliation":"failed";
  await save();return state;
 }finally{await fd.close();await unlink(lock)}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const [specPath,dir]=process.argv.slice(2);if(!specPath||!dir)throw Error("Usage: node crew.mjs mission.json state-directory");
 const spec=JSON.parse(await readFile(specPath,"utf8"));
 const call=selectCall();
 const state=await run(spec,resolve(dir),call);
 console.log(JSON.stringify({id:state.id,status:state.status,tasks:Object.fromEntries(Object.entries(state.tasks).map(([k,v])=>[k,v.status])),answers:Object.fromEntries(Object.entries(state.tasks).map(([k,v])=>[k,v.result?.answer??null])),errors:Object.fromEntries(Object.entries(state.tasks).map(([k,v])=>[k,v.error??null]))},null,2));
 if(state.status!=="results_collected")process.exitCode=1;
}
