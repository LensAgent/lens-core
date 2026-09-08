/* eslint-disable -- Isolated research probes intentionally use structural doubles and direct fixture access. */
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { fixture, root, repo, config, runTurn } from './fixture.mjs';
import { AiModelGateway } from '../../../src/runtime/model.ts';
import { launchCore } from '../../../src/core/host.ts';
const requests=[];
const provider=createServer(async(req,res)=>{
 const chunks=[];for await(const c of req)chunks.push(c);requests.push(JSON.parse(Buffer.concat(chunks).toString()));
 res.writeHead(200,{'content-type':'text/event-stream'});
 const emit=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({id:'research',object:'chat.completion.chunk',created:1,model:'mock',choices:[{index:0,delta,finish_reason}]})}\n\n`);
 if(requests.length===1){emit({role:'assistant',tool_calls:[{index:0,id:'wire-tool',type:'function',function:{name:'system_echo',arguments:'{}'}}]});emit({},'tool_calls');}else{emit({role:'assistant',content:'wire-done'});emit({},'stop');}
 res.end('data: [DONE]\n\n');
});
await new Promise(r=>provider.listen(0,'127.0.0.1',r));
const f=fixture('wire');
f.cfg.providers.openai={adapter:'@ai-sdk/openai-compatible',options:{baseURL:`http://127.0.0.1:${provider.address().port}/v1`},models:{'gpt-5':{contextWindowTokens:400000}}};
const gateway=new AiModelGateway(f.snapshot,{platform:'windows-x64',runtime:'node'});
f.gateway.stream=(...args)=>gateway.stream(...args);
let turn;
try{turn=await runTurn(f);if(requests.length!==2||turn.run.outcome!=='success')throw new Error('Wire loop did not complete');}
finally{await f.close();await new Promise(r=>provider.close(r));}
const loaded=grpc.loadPackageDefinition(protoLoader.loadSync(resolve(repo,'proto/executor.proto'),{keepCase:true,defaults:true}));
const executor=new grpc.Server();executor.addService(loaded.lens.executor.v1.Executor.service,{health:(_call,cb)=>cb(null,{status:'ready'})});
const grpcPort=await new Promise((r,j)=>executor.bindAsync('127.0.0.1:0',grpc.ServerCredentials.createInsecure(),(e,p)=>e?j(e):r(p)));
const temp=netServer();await new Promise(r=>temp.listen(0,'127.0.0.1',r));const port=temp.address().port;await new Promise(r=>temp.close(r));
const dir=resolve(root,'experiments/data',`startup-${Date.now()}`);mkdirSync(resolve(dir,'config'),{recursive:true});
const cfg=config();cfg.listen.port=port;cfg.executor.address=`127.0.0.1:${grpcPort}`;cfg.observability.logs.enabled=false;
writeFileSync(resolve(dir,'config/lens.jsonc'),JSON.stringify(cfg));
const before=process.memoryUsage(),cpu=process.cpuUsage(),t=performance.now();let runtime;
let report;
try{runtime=await launchCore({installRoot:dir});const ready=await fetch(`${runtime.url}/health/ready`);const latency=performance.now()-t;const memory=process.memoryUsage();const times=[];for(let i=0;i<30;i++){const t=performance.now();await (await fetch(`${runtime.url}/health/ready`)).text();times.push(performance.now()-t);}times.sort((a,b)=>a-b);report={launchToReadyMs:latency,readiness:await ready.json(),status:ready.status,memoryBefore:before,memoryAfter:memory,cpu:process.cpuUsage(cpu),healthWarmMedianMs:times[15],healthWarmP95Ms:times[28],activeResources:process.getActiveResourcesInfo()};}
finally{await runtime?.close();await new Promise(r=>executor.tryShutdown(r));}
writeFileSync(resolve(root,'experiments/wire-startup-results.json'),JSON.stringify({recordedAt:new Date().toISOString(),node:process.version,wire:{requests,run:turn.run,elapsedMs:turn.elapsedMs},startup:report,resourcesAfterClose:process.getActiveResourcesInfo()},null,2)+'\n');
console.log(JSON.stringify({wireRequests:requests.length,wireOutcome:turn.run.outcome,startup:report},null,2));
