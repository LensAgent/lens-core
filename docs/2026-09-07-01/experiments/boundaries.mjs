/* eslint-disable -- Isolated research probes intentionally use structural doubles and direct fixture access. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fixture, root, runTurn } from './fixture.mjs';
const results=[];
const f=fixture('policy-partition');
try{
 f.store.replaceCapabilities(f.project.id,f.agent.id,{system_echo:'read_only',update_plan:'read_only'},['system_echo','update_plan']);
 f.gateway.stream=async function*(){for(const [ordinal,name,args] of [[0,'system_echo',{}],[1,'update_plan',{items:[]}]]){yield{type:'tool',ordinal,id:`t${ordinal}`,name,arguments:args};}yield{type:'end',reason:'tool-calls'};};
 const turn=await runTurn(f);const calls=f.store.listCalls(f.project.id,{limit:100}).items;
 assert.equal(turn.run.error_code,'POLICY_DENIED');assert.equal(calls[0].state,'QUEUED');
 results.push({id:'policy-denial-orphan-queued-call',confirmed:true,run:turn.run,calls});
}finally{await f.close();}
const g=fixture('slash-policy');let request=0;
try{
 g.store.replaceCapabilities(g.project.id,g.agent.id,{slash_command_run:'workspace_write',compact:'ask'},['slash_command_run','compact']);
 g.gateway.stream=async function*(){if(request++===0)yield{type:'tool',ordinal:0,id:'slash1',name:'slash_command_run',arguments:{command:'compact',arguments:{summary:'wrapped summary',preserve_from_ordinal:0}}};else yield{type:'text',text:'done'};yield{type:'end',reason:'stop'};};
 const turn=await runTurn(g);const items=g.store.contextSource(g.project.id,g.agent.id).items;
 const calls=g.store.listCalls(g.project.id,{limit:100}).items;
 assert.equal(turn.run.outcome,'success');assert.ok(!items.some(i=>i.kind==='compaction'));assert.equal(calls[0].outcome,'failed');
 results.push({id:'slash-command-argument-envelope-broken',confirmed:true,rejectedHypothesis:'No target-policy bypass demonstrated; envelope loses command before nested execution.',runOutcome:turn.run.outcome,persistedCalls:calls.map(c=>g.store.getCall(g.project.id,c.id))});
}finally{await g.close();}
const h=fixture('cancel-ledger');
try{
 h.store.enqueueMessage(h.project.id,h.agent.id,'do work');const claimed=h.store.claimRun(h.project.id,h.agent.id);
 const partition=h.store.createPartition(h.project.id,claimed.step.id,'serial');
 const call=h.store.createCall(h.project.id,{workspaceId:h.workspace.id,agentId:h.agent.id,stepId:claimed.step.id,partitionId:partition.id,source:'llm',capabilityId:'system_echo',providerCallId:'c',callOrdinal:0,arguments:{},effect:'read_only',state:'QUEUED'});
 h.store.startCall(h.project.id,call.id);
 h.agents.cancel(h.project.id,h.agent.id);
 const result=h.store.getCall(h.project.id,call.id);const ledgerBefore=h.database.prepare('SELECT COUNT(*) AS n FROM side_effect_ledgers').get().n;
 h.store.recover();const ledgerAfter=h.database.prepare('SELECT COUNT(*) AS n FROM side_effect_ledgers').get().n;
 results.push({id:'cancel-without-side-effect-ledger',confirmed:ledgerBefore===0&&ledgerAfter===0,callOutcome:result.outcome,result:result.result,ledgerBefore,ledgerAfter});
 assert.equal(ledgerAfter,0);
}finally{await h.close();}
const j=fixture('full-fork-current-turn');
try{
 j.store.enqueueMessage(j.project.id,j.agent.id,'CURRENT_GOAL_MARKER');j.store.claimRun(j.project.id,j.agent.id);
 const created=j.store.createSubagent(j.project.id,j.agent.id,{name:'child',model:'openai/gpt-5',modelReasoningEffort:'high',policyPreset:'Write',capabilities:{},loadedCapabilities:[],forkContext:'full'});
 const input=j.context.prepare(j.project.id,created.agent.id,j.cfg,400000,j.profile);
 assert.ok(!JSON.stringify(input.messages).includes('CURRENT_GOAL_MARKER'));
 results.push({id:'full-fork-excludes-current-open-turn',confirmed:true,childMessages:input.messages});
}finally{await j.close();}
writeFileSync(resolve(root,'experiments/boundary-results.json'),JSON.stringify({recordedAt:new Date().toISOString(),results},null,2)+'\n');
console.log(JSON.stringify(results.map(({id,confirmed})=>({id,confirmed})),null,2));
