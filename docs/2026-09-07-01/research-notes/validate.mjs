/* eslint-disable -- Research artifact validation uses untyped parsed evidence, not production contracts. */
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url)),repo=resolve(root,'../..');
const failures=[],checks=[];
function walk(dir){return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?(['data','sources'].includes(e.name)?[]:walk(resolve(dir,e.name))):[resolve(dir,e.name)]);}
const files=walk(root),markdown=files.filter(p=>p.endsWith('.md'));
for(const path of markdown){const text=readFileSync(path,'utf8');if(text.split('\n').filter(l=>l.startsWith('```')).length%2)failures.push(`Unbalanced fence: ${path}`);for(const m of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)){const target=m[1].split('#')[0];if(!target||/^(https?:|mailto:)/.test(target))continue;if(!existsSync(resolve(dirname(path),decodeURIComponent(target))))failures.push(`Missing link in ${relative(root,path)}: ${target}`);}if(/[ \t]+\r?$/m.test(text))failures.push(`Trailing whitespace: ${path}`);}
checks.push({name:'authored-markdown-links-fences-whitespace',files:markdown.length});
const inventory=JSON.parse(readFileSync(resolve(root,'research-notes/source-inventory.json'),'utf8'));
for(const e of inventory.entries){const actual=createHash('sha256').update(readFileSync(resolve(repo,e.path))).digest('hex');if(actual!==e.sha256)failures.push(`Source changed: ${e.path}`);}checks.push({name:'production-source-hashes',files:inventory.entries.length});
const expected={spec:'f614af76a48760c1c7e6970a56fa44dfed8096af8dd00266148c05cb8ef95d15',html:'6f79bccdc9b422e5496ecbb5d85e202fba7ca93dffc6921494ff21a814b77332'};
for(const [kind,name] of [['spec','architecture.json'],['html','architecture.html']]){if(createHash('sha256').update(readFileSync(resolve(root,name))).digest('hex')!==expected[kind])failures.push(`Diagram changed: ${name}`);}checks.push({name:'frozen-diagram-hashes'});
for(const path of files.filter(p=>p.endsWith('.mjs'))){try{execFileSync(process.execPath,['--check',path],{stdio:'pipe'});}catch{failures.push(`Script syntax: ${path}`);}}checks.push({name:'script-syntax'});
const tracked=execFileSync('git',['diff','--name-only'],{cwd:repo,encoding:'utf8'}).trim();if(tracked)failures.push('Unexpected tracked changes');checks.push({name:'tracked-worktree-preserved'});
for(const result of ['experiments/results.json','experiments/boundary-results.json']){const parsed=JSON.parse(readFileSync(resolve(root,result),'utf8'));if(parsed.results.some(r=>r.confirmed!==true))failures.push(`Unconfirmed reproduction: ${result}`);}checks.push({name:'13-recorded-reproduction-cases'});
const output={recordedAt:new Date().toISOString(),ok:failures.length===0,checks,failures};writeFileSync(resolve(root,'research-notes/validation-results.json'),JSON.stringify(output,null,2)+'\n');console.log(JSON.stringify(output,null,2));if(failures.length)process.exitCode=1;
