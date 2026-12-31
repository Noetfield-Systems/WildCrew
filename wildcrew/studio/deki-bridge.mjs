// Source-owned bounded local workflow bridge. No tokens, shell commands, remote provider, or new queue.
import {mlxProvider} from "./mlx.mjs";
import {review,contract} from "./review.mjs";
import {mkdir} from "node:fs/promises";
import {join} from "node:path";
import {homedir} from "node:os";
import {randomUUID} from "node:crypto";
const provider=mlxProvider();
const mode=process.argv[2];
try{
 if(mode==="status"){
  const models=await provider.models();console.log(JSON.stringify({type:"wildcrew-status",available:models.length===1,provider:"mlx-local",mode:"bounded-document-review",nativeGateway:false}));
 }else if(mode==="review"){
  let raw="";for await(const c of process.stdin){raw+=c;if(Buffer.byteLength(raw)>12000)throw Error("Input too large")}
  const data=JSON.parse(raw);
  const models=await provider.models();if(models.length!==1)throw Error("Exact resident MLX model unavailable");
  const spec=contract({objective:data.objective,source:data.source,roles:data.roles,concurrency:data.concurrency,model:models[0].name});
  const root=join(homedir(),".wildcrew","deki-receipts");await mkdir(root,{recursive:true,mode:0o700});
  const id=randomUUID();const result=await review(spec,join(root,id),provider.call);
  // Report only the bounded workflow and verified source excerpts, not path or secret.
  console.log(JSON.stringify({type:"wildcrew-receipt",id,status:result.status,workers:result.workers,findings:result.findings,sourceHash:result.sourceHash,verification:result.verification,provider:"mlx-local",nativeGateway:false}));
 }else throw Error("Unknown bridge mode");
}catch(e){console.log(JSON.stringify({type:"wildcrew-error",message:String(e.message).slice(0,180)}));process.exitCode=1}
