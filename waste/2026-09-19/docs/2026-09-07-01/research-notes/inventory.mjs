/* eslint-disable -- Isolated research probes intentionally use structural doubles and direct fixture access. */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, relative } from 'node:path';
import ts from 'typescript';
import { root, repo } from '../experiments/fixture.mjs';
function files(dir){return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(resolve(dir,e.name)):[resolve(dir,e.name)]);}
const entries=files(resolve(repo,'src')).filter(p=>p.endsWith('.ts')).map(path=>{const text=readFileSync(path,'utf8'),ast=ts.createSourceFile(path,text,ts.ScriptTarget.Latest,true);const imports=[],symbols=[];function visit(n){if(ts.isImportDeclaration(n))imports.push({module:n.moduleSpecifier.text,typeOnly:n.importClause?.isTypeOnly??false});if((ts.isClassDeclaration(n)||ts.isMethodDeclaration(n)||ts.isFunctionDeclaration(n))&&n.name)symbols.push({name:n.name.getText(ast),line:ast.getLineAndCharacterOfPosition(n.getStart(ast)).line+1,endLine:ast.getLineAndCharacterOfPosition(n.end).line+1});ts.forEachChild(n,visit);}visit(ast);return{path:relative(repo,path).replaceAll('\\','/'),lines:text.split('\n').length,sha256:createHash('sha256').update(text).digest('hex'),imports,symbols};});
writeFileSync(resolve(root,'research-notes/source-inventory.json'),JSON.stringify({baseline:'3b974c47f84ca154e748b9ee02b62ee2384ddbbe',files:entries.length,lines:entries.reduce((s,e)=>s+e.lines,0),entries},null,2)+'\n');console.log(JSON.stringify({files:entries.length,lines:entries.reduce((s,e)=>s+e.lines,0)}));
