/* eslint-disable -- Isolated research probes intentionally use structural doubles and direct fixture access. */
import { Session } from 'node:inspector';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config, root } from '../experiments/fixture.mjs';
import { ContextEngine } from '../../../src/runtime/context.ts';
import { resolveProfile } from '../../../src/runtime/profile.ts';
import { Scheduler } from '../../../src/runtime/scheduler.ts';
const cfg=config();cfg.contextBudget={outputReserveTokens:20,safetyMarginTokens:20};cfg.contextProjection={contextCollapse:{triggerTokens:100,projectedTokens:100}};
const source={agent:{id:'a',context_revision:0},overrides:[],capabilities:[],items:Array.from({length:500},(_,i)=>({id:`i${i}`,source_id:`i${i}`,ordinal:i,revision:0,visible:true,locked:false,kind:'message',role:'user',content:'abcd '.repeat(205)}))};
const session=new Session();session.connect();const post=(method)=>new Promise((r,j)=>session.post(method,(e,v)=>e?j(e):r(v)));
await post('Profiler.enable');await post('Profiler.start');
const t=performance.now();let delay;const timer=new Promise(r=>setTimeout(()=>{delay=performance.now()-t;r();},0));
new ContextEngine(null,{find(){}}).prepareSource(source,cfg,1000,resolveProfile(cfg),{});
const synchronousMs=performance.now()-t;await timer;
const {profile}=await post('Profiler.stop');session.disconnect();
const nodes=new Map(profile.nodes.map(n=>[n.id,n]));const weights=new Map();
profile.samples.forEach((id,i)=>weights.set(id,(weights.get(id)??0)+(profile.timeDeltas[i]??0)));
const hottest=[...weights].sort((a,b)=>b[1]-a[1]).slice(0,15).map(([id,microseconds])=>({frame:nodes.get(id).callFrame,sampledSelfMs:microseconds/1000}));
const concurrency=[];
for(const limit of [1,4]){const scheduler=new Scheduler({instanceMax:limit,perStepMax:limit,perAdapterMax:limit});let active=0,max=0;const start=performance.now();await Promise.all(Array.from({length:12},(_,i)=>(async()=>{await scheduler.acquire(`c${i}`,'a','s',[],()=>{active++;max=Math.max(max,active)});await new Promise(r=>setTimeout(r,20));active--;scheduler.release(`c${i}`)})()));scheduler.close();concurrency.push({limit,observedMax:max,elapsedMs:performance.now()-start});}
mkdirSync(resolve(root,'benchmarks/data'),{recursive:true});writeFileSync(resolve(root,'benchmarks/data/context.cpuprofile'),JSON.stringify(profile));
const result={recordedAt:new Date().toISOString(),node:process.version,synchronousMs,timerDelayMs:delay,hottest,concurrency};writeFileSync(resolve(root,'benchmarks/profile-results.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));
