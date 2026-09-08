/* eslint-disable -- Isolated mechanism experiments; these do not measure LLM task success. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { writeFileSync } from 'node:fs';
import { fixture, config } from '../experiments/fixture.mjs';
import { ContextEngine } from '../../../src/runtime/context.ts';
import { resolveProfile } from '../../../src/runtime/profile.ts';
import { estimateRequest } from '../../../src/runtime/tokenizer.ts';
import { normalizeOutput } from '../../../src/runtime/results.ts';
import { computeLineHash } from './data/repos/oh-my-openagent/packages/hashline-core/src/hash-computation.ts';
import { validateLineRef } from './data/repos/oh-my-openagent/packages/hashline-core/src/validation.ts';
const rows=[];
const line='const value = 1;';const anchor=`1#${computeLineHash(1,line)}`;
validateLineRef([line],anchor);let staleRejected=false;
for(let i=2;i<10;i++){const next=`const value = ${i};`;if(computeLineHash(1,next)!==computeLineHash(1,line)){try{validateLineRef([next],anchor);}catch{staleRejected=true;}break;}}
assert.equal(staleRejected,true);rows.push({id:'upstream-hashline-stale-reference',type:'executed-upstream-pure-function',staleRejected});
const seen=new Map();let collision;
for(let i=0;i<2000;i++){const text=`const value = ${i};`,hash=computeLineHash(1,text);if(seen.has(hash)){collision={first:seen.get(hash),second:text,hash};break;}seen.set(hash,text);}
assert.ok(collision);validateLineRef([collision.second],`1#${collision.hash}`);
rows.push({id:'upstream-hashline-collision-counterexample',type:'executed-upstream-pure-function',...collision,validatorAcceptedDifferentContent:true});
const f=fixture('expansion-retrieval');
try{
 const original=JSON.stringify({items:Array.from({length:1600},(_,i)=>({id:i,message:'normal'.repeat(6)})),diagnostic:'RARE_FAILURE_ZETA'});
 const normalized=normalizeOutput({content:JSON.parse(original)},1048576);
 assert.equal(normalized.content,null);
 const ids=await f.artifacts.save(f.project.id,normalized.artifacts);const doc=f.store.getArtifact(f.project.id,ids[0]);
 const restored=await f.artifacts.read(doc);
 assert.equal(JSON.parse(restored.toString()).diagnostic,'RARE_FAILURE_ZETA');
 const prototypeVisible={preview:'1600 entries plus diagnostic metadata',artifactId:ids[0],bytes:restored.length,retrieval:{tool:'proposed_read_artifact',id:ids[0]}};
 const roundTripJsonEqual=isDeepStrictEqual(JSON.parse(restored.toString()),JSON.parse(original));
 assert.ok(roundTripJsonEqual);
 rows.push({id:'artifact-retrieval-prototype',type:'production-storage-plus-research-only-tool-design',originalBytes:Buffer.byteLength(original),lensInlineContent:normalized.content,prototypePreviewBytes:Buffer.byteLength(JSON.stringify(prototypeVisible)),retrievedDiagnostic:true,roundTripJsonEqual,canonicalArtifactHashMatches:createHash('sha256').update(restored).digest('hex')===doc.sha256,note:'The user-facing retrieval tool is not implemented in Lens; this probe calls ArtifactStore directly. Original JSON lexical key order is not preserved by normalization.'});
}finally{await f.close();}
const cfg=config();cfg.contextBudget={outputReserveTokens:20,safetyMarginTokens:20};cfg.contextProjection={contextCollapse:{triggerTokens:100,projectedTokens:100}};
const originalConstraint='Do not modify database schema. SOURCE=user-message-1';
const source={agent:{id:'a',context_revision:0},capabilities:[],overrides:[],items:[{id:'i0',source_id:'user-message-1',revision:0,ordinal:0,visible:true,locked:false,kind:'message',role:'user',content:originalConstraint},...Array.from({length:20},(_,i)=>({id:`i${i+1}`,source_id:`m${i}`,revision:0,ordinal:i+1,visible:true,locked:false,kind:'message',role:i%2?'assistant':'user',content:'background '.repeat(80)})),{id:'latest',source_id:'latest',revision:0,ordinal:22,visible:true,locked:false,kind:'message',role:'user',content:'finish the task'}]};
const prepared=new ContextEngine(null,{find(){}}).prepareSource(source,cfg,1000,resolveProfile(cfg),{});
const before=JSON.stringify(prepared.messages).includes(originalConstraint);assert.equal(before,false);
const workingState={constraints:[{sourceId:'user-message-1',revision:0,content:originalConstraint}],status:'research-only visible user-sourced state'};
const withState=[...prepared.messages,{role:'user',content:JSON.stringify(workingState)}];assert.ok(JSON.stringify(withState).includes(originalConstraint));
rows.push({id:'visible-working-state-prototype',type:'production-projection-plus-research-only-state',beforeConstraintAvailable:before,afterConstraintAvailable:true,estimatedSafeTokens:estimateRequest(withState).safe,note:'Byte availability only; not evidence that a model follows the constraint.'});
const catalog=Array.from({length:500},(_,i)=>({name:`tool_${i}`,description:'Find and validate records with the specified query and identifier.',inputSchema:{type:'object',properties:{query:{type:'string'},limit:{type:'integer'}},required:['query']}}));
rows.push({id:'tool-schema-loading-sensitivity',type:'synthetic-frame-measurement',fullCatalogSafe:estimateRequest(catalog).safe,selected8Safe:estimateRequest(catalog.slice(0,8)).safe,note:'Selection is oracle-provided; discovery recall and model tool choice are not measured.'});
function prefix(a,b){let i=0;while(i<a.length&&i<b.length&&a[i]===b[i])i++;return i;}
const stable='SYSTEM: stable instructions and fixed tool definitions.\n'.repeat(150);
rows.push({id:'stable-prefix-byte-proof',type:'synthetic-layout',dynamicFirstCommonBytes:prefix(`step=1\n${stable}`,`step=2\n${stable}`),stableFirstCommonBytes:prefix(`${stable}step=1`,`${stable}step=2`),note:'Not provider cache-hit tokens or billing savings.'});
const evidence={command:'verify',revision:'r1',status:'passed'};const currentRevision='r2';
rows.push({id:'verification-freshness-counterexample',type:'deterministic-policy-example',everPassedAccepts:evidence.status==='passed',revisionBoundAccepts:evidence.status==='passed'&&evidence.revision===currentRevision});
writeFileSync(new URL('./mechanism-results.json',import.meta.url),JSON.stringify({recordedAt:new Date().toISOString(),node:process.version,modelCalls:0,rows},null,2)+'\n');
console.log(JSON.stringify(rows,null,2));
