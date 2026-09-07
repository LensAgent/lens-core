/* eslint-disable -- Isolated research probes intentionally use structural doubles and direct fixture access. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const directory=fileURLToPath(new URL('./sources/',import.meta.url));mkdirSync(directory,{recursive:true});
const sources=[
 ['claude-loop','https://code.claude.com/docs/en/how-claude-code-works.md'],
 ['claude-subagents','https://code.claude.com/docs/en/sub-agents.md'],
 ['claude-sandbox','https://code.claude.com/docs/en/sandboxing.md'],
 ['langgraph-persistence','https://docs.langchain.com/oss/python/langgraph/persistence.md'],
 ['langgraph-durable','https://docs.langchain.com/oss/python/langgraph/durable-execution.md'],
 ['opencode-agents','https://opencode.ai/docs/agents/'],
 ['opencode-permissions','https://opencode.ai/docs/permissions/'],
 ['aider-repomap','https://aider.chat/docs/repomap.html'],
 ['aider-testing','https://aider.chat/docs/usage/lint-test.html'],
 ['pydantic-agents','https://ai.pydantic.dev/agents/'],
 ['pydantic-output','https://ai.pydantic.dev/output/'],
 ['codex-sandbox','https://learn.chatgpt.com/docs/agent-approvals-security.md'],
 ['codex-subagents','https://developers.openai.com/codex/subagents.md']
];
const index=[];
for(const [id,url] of sources){try{const r=await fetch(url,{signal:AbortSignal.timeout(20000)});const body=await r.text();const html=body.includes('<html');const text=html?body.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,'').replace(/<[^>]+>/g,' ').replace(/\s+/g,' '):body;writeFileSync(`${directory}${id}.txt`,text);index.push({id,url,finalUrl:r.url,status:r.status,bytes:Buffer.byteLength(body),sha256:createHash('sha256').update(body).digest('hex'),textFile:`sources/${id}.txt`,retrievedAt:new Date().toISOString()});console.log(id,r.status,text.slice(0,90));}catch(e){index.push({id,url,error:String(e)});console.log(id,String(e));}}
writeFileSync(`${directory}index.json`,JSON.stringify(index,null,2)+'\n');
