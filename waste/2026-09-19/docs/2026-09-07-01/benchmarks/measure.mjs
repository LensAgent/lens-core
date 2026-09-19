/* eslint-disable -- Isolated research probes intentionally use structural doubles and direct fixture access. */
import { writeFileSync, mkdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { cpus } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fixture, root, repo, config, runTurn } from '../experiments/fixture.mjs';
import { ContextEngine } from '../../../src/runtime/context.ts';
import { resolveProfile } from '../../../src/runtime/profile.ts';
import { planCache } from '../../../src/runtime/cache.ts';
import { EventLog } from '../../../src/store/event-log.ts';
import { CapabilityRegistry } from '../../../src/runtime/capabilities.ts';
import { capabilityManifest } from '../../../src/runtime/manifests.ts';

const rows=[];
const cfg=config(), profile=resolveProfile(cfg);
const engine=new ContextEngine(null,{find(){}});
function measure(name, fn, n=9) {
  fn(); global.gc?.();
  const before=process.memoryUsage(), cpu=process.cpuUsage(), samples=[];
  let last;
  for(let i=0;i<n;i++){const t=performance.now();last=fn();samples.push(performance.now()-t);}
  const after=process.memoryUsage(), usage=process.cpuUsage(cpu);
  samples.sort((a,b)=>a-b);
  const row={name,n,medianMs:samples[Math.floor(n/2)],p95Ms:samples[Math.min(n-1,Math.floor(n*.95))],cpuMs:(usage.user+usage.system)/1000,heapDeltaBytes:after.heapUsed-before.heapUsed,rssBytes:after.rss};
  rows.push(row); console.log(JSON.stringify(row)); return last;
}
function source(n,bytes=1024){return {agent:{id:'a',context_revision:n},overrides:[],capabilities:[],items:Array.from({length:n},(_,i)=>({id:`i${i}`,source_id:`i${i}`,revision:0,ordinal:i,visible:true,locked:false,kind:'message',role:i%2?'assistant':'user',content:'abcd '.repeat(Math.ceil(bytes/5)).slice(0,bytes)}))};}
for(const n of [10,100,1000]){
 const s=source(n);
 const out=measure(`context-${n}x1024`,()=>engine.prepareSource(s,cfg,10000000,profile,{}));
 measure(`cache-disabled-${n}`,()=>planCache(out.messages,[],false,1024,4,profile.value.cache.segmentStability));
 const collapse={...cfg,contextBudget:{outputReserveTokens:20,safetyMarginTokens:20},contextProjection:{contextCollapse:{triggerTokens:100,projectedTokens:100}}};
 measure(`collapse-${n}`,()=>engine.prepareSource(s,collapse,1000,profile,{}),n===1000?3:9);
}
for(const n of [10,100,500]){
 const defs=Array.from({length:n},(_,i)=>({id:`tool${i}`,title:`Tool ${i}`,description:'Find data and return evidence',inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query']},effect:'read_only',adapterId:'research',loadMode:'deferred',outputLimitBytes:4096,defaultAssignment:'configured'}));
 measure(`register-${n}`,()=>{const r=new CapabilityRegistry({platform:'windows-x64',runtime:'node'});for(const definition of defs)r.register({definition,adapter:{id:'research',execute:async()=>({content:{}})},manifest:capabilityManifest(definition),claims:()=>[]});return r;},5);
 const tools=defs.map(d=>({id:d.id,description:d.description,inputSchema:d.inputSchema}));
 measure(`tools-frame-${n}`,()=>engine.prepareSource(source(10),cfg,10000000,profile,{tools}));
}
for(const withTool of [false,true]){
 const f=fixture(`loop-${withTool}`,{disk:true}); let requests=0;
 f.gateway.stream=async function*(){requests++;if(withTool&&requests%2===1){yield {type:'toolStart',ordinal:0,id:`t${requests}`,name:'system_echo'};yield {type:'tool',ordinal:0,id:`t${requests}`,name:'system_echo',arguments:{}};}else yield {type:'text',text:'done'};yield {type:'end',reason:'stop'};};
 const times=[];
 try { for(let i=0;i<30;i++){times.push((await runTurn(f,`turn ${i}`)).elapsedMs);}const sorted=[...times].sort((a,b)=>a-b);rows.push({name:`disk-agent-${withTool?'one-tool':'text-only'}`,n:times.length,medianMs:sorted[15],p95Ms:sorted[28],first10MeanMs:times.slice(0,10).reduce((a,b)=>a+b)/10,last10MeanMs:times.slice(-10).reduce((a,b)=>a+b)/10,requests,rssBytes:process.memoryUsage().rss}); }
 finally {await f.close();}
}
for(const enabled of [false,true]){
 const dir=resolve(root,'benchmarks/data',`eventlog-${Date.now()}-${enabled}`);mkdirSync(dir,{recursive:true});
 const log=enabled?new EventLog(dir,'events.jsonl',false):undefined; await log?.load();
 const f=fixture(`eventlog-${enabled}`,{eventLog:log,disk:true});
 const times=[],before=process.memoryUsage();const start=performance.now();
 for(let i=0;i<150;i++){const t=performance.now();f.store.enqueueMessage(f.project.id,f.agent.id,'x'.repeat(2048));times.push(performance.now()-t);}
 const queuedMs=performance.now()-start,queuedMemory=process.memoryUsage();await f.close();
 rows.push({name:`eventlog-${enabled}`,n:150,queuedMs,totalWithDrainMs:performance.now()-start,first25MeanMs:times.slice(0,25).reduce((a,b)=>a+b)/25,last25MeanMs:times.slice(-25).reduce((a,b)=>a+b)/25,heapGrowthBytes:queuedMemory.heapUsed-before.heapUsed,rssBytes:queuedMemory.rss,logBytes:enabled?statSync(log.path).size:0});
}
for(let i=0;i<3;i++){
 const t=performance.now();const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',"const t=performance.now(); await import('./src/core/host.ts'); console.log(JSON.stringify({importMs:performance.now()-t,memory:process.memoryUsage()}))"],{cwd:repo,encoding:'utf8',timeout:30000});
 if(child.status!==0)throw new Error(child.stderr);rows.push({name:'fresh-process-source-import',wallMs:performance.now()-t,...JSON.parse(child.stdout)});
}
writeFileSync(resolve(root,'benchmarks/results.json'),JSON.stringify({recordedAt:new Date().toISOString(),node:process.version,platform:process.platform,arch:process.arch,cpu:cpus()[0]?.model,logicalCpus:cpus().length,method:'Single process serial cohorts; warmup once; explicit GC before sync cohorts; mock model zero network; source tsx import is not full startup.',rows},null,2)+'\n');
console.log('Saved benchmarks/results.json');
