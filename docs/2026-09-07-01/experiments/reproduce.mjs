/* eslint-disable -- Isolated research probes intentionally use structural doubles and direct fixture access. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { resolve } from 'node:path';
import { fixture, config, root, runTurn } from './fixture.mjs';
import { ContextEngine } from '../../../src/runtime/context.ts';
import { resolveProfile } from '../../../src/runtime/profile.ts';
import { Scheduler } from '../../../src/runtime/scheduler.ts';
import { normalizeOutput } from '../../../src/runtime/results.ts';

const results = [];
const cfg = config();
const profile = resolveProfile(cfg);
const engine = new ContextEngine(null, { find() { return undefined; } });
const item = (i, role, content, extra = {}) => ({ id: `i${i}`, source_id: `i${i}`, kind: 'message', role, content, ordinal: i, revision: 0, visible: true, locked: false, ...extra });
const source = items => ({ agent: { id: 'a', context_revision: 0 }, items, overrides: [], capabilities: [] });
function orphanIds(messages) {
  const ids = new Set(messages.flatMap(m => (m.toolCalls ?? []).map(c => c.id)));
  return messages.filter(m => m.role === 'tool' && !ids.has(m.toolCallId)).map(m => m.toolCallId);
}
const history = [item(0, 'user', 'x'.repeat(18000)), item(1, 'assistant', 'working'), item(2, 'assistant', JSON.stringify(Array.from({length: 5}, (_,i) => ({ id: `t${i}`, name: 'system_echo', arguments: {} }))), { kind: 'tool_calls' }), ...Array.from({length:5},(_,i)=>item(3+i,'tool','ok',{kind:'result',tool_call_id:`t${i}`,tool_name:'system_echo'}))];
for (const stage of ['microcompact', 'contextCollapse']) {
  const c = structuredClone(cfg);
  c.contextBudget = { outputReserveTokens: 20, safetyMarginTokens: 20 };
  c.contextProjection = { [stage]: { triggerTokens: 100, projectedTokens: 100 } };
  const output = engine.prepareSource(source(history), c, 1000, profile, {});
  const orphans = orphanIds(output.messages);
  assert.ok(orphans.length > 0);
  results.push({ id: `projection-${stage}`, confirmed: true, orphans, decisions: output.decisions });
}
const f = fixture('reproductions');
try {
  const queued = f.store.enqueueMessage(f.project.id, f.agent.id, 'read something');
  const claimed = f.store.claimRun(f.project.id, f.agent.id);
  const partition = f.store.createPartition(f.project.id, claimed.step.id, 'serial');
  f.store.appendToolCalls(f.project.id, f.agent.id, claimed.step.id, [{id:'fail1',name:'system_echo',arguments:{}}]);
  const call = f.store.createCall(f.project.id,{workspaceId:f.workspace.id,agentId:f.agent.id,stepId:claimed.step.id,partitionId:partition.id,source:'llm',capabilityId:'system_echo',providerCallId:'fail1',callOrdinal:0,arguments:{},effect:'read_only',state:'QUEUED'});
  f.store.startCall(f.project.id,call.id);
  f.store.completeCall(f.project.id,call.id,'failed',{},'ENOENT','No such file');
  f.store.yieldResults(f.project.id,f.agent.id,[call.id]);
  const modelInput = f.context.prepare(f.project.id,f.agent.id,f.cfg,400000,f.profile);
  const visible = modelInput.messages.find(m=>m.role==='tool');
  assert.ok(!visible.content.includes('ENOENT'));
  results.push({id:'result-error-loss',confirmed:true,stored:f.store.getCall(f.project.id,call.id).result,modelVisible:visible});
  const last = f.store.contextSource(f.project.id,f.agent.id).items.at(-1);
  f.store.compactContext(f.project.id,f.agent.id,'summary',last.ordinal);
  const compacted = f.context.prepare(f.project.id,f.agent.id,f.cfg,400000,f.profile);
  assert.deepEqual(orphanIds(compacted.messages),['fail1']);
  results.push({id:'compaction-splits-group',confirmed:true,orphans:orphanIds(compacted.messages)});
  f.store.finishStep(f.project.id,claimed.step.id,'failed','RESEARCH_DONE');
} finally { await f.close(); }
for (const reason of ['length','content-filter','tool-calls']) {
  const g=fixture(`finish-${reason}`);
  g.gateway.stream = async function* () { yield {type:'thinking',text:'reasoning-state-marker'}; yield {type:'text',text:'incomplete'}; yield {type:'end',reason}; };
  try {
    const turn=await runTurn(g);
    assert.equal(turn.run.outcome,'success');
    const messages=g.context.prepare(g.project.id,g.agent.id,g.cfg,400000,g.profile).messages;
    assert.ok(!JSON.stringify(messages).includes('reasoning-state-marker'));
    results.push({id:`finish-${reason}`,confirmed:true,outcome:turn.run.outcome,reasoningRetained:false});
  } finally { await g.close(); }
}
const scheduler=new Scheduler({instanceMax:1,perAdapterMax:1,perStepMax:1});
const parent=new AbortController();
for(let i=0;i<20;i++){await scheduler.acquire(`c${i}`,'a','s',[],()=>{},parent.signal);scheduler.release(`c${i}`);}
const retainedListeners=getEventListeners(parent.signal,'abort').length;
assert.equal(retainedListeners,20);
parent.abort(); scheduler.close();
results.push({id:'scheduler-listener-retention',confirmed:true,completedCalls:20,retainedListeners});
const output=normalizeOutput({content:{text:'x'.repeat(70000)}},1048576);
assert.equal(output.content,null); assert.equal(output.artifacts.length,1);
results.push({id:'large-output-artifact-only',confirmed:true,content:output.content,artifactCount:output.artifacts.length,artifactBytes:output.artifacts[0].bytes.length});
writeFileSync(resolve(root,'experiments/results.json'),JSON.stringify({node:process.version,platform:process.platform,recordedAt:new Date().toISOString(),results},null,2)+'\n');
console.log(JSON.stringify(results.map(({id,confirmed})=>({id,confirmed})),null,2));
