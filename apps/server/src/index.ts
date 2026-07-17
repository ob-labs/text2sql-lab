import express from 'express';
import cors from 'cors';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CaseResult, ComponentId, Difficulty, ExperimentCase, ExperimentGroup, ModelConfig, RunSummary, TraceStep } from '@lab/shared';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../');
const datasetDir = path.join(root, 'bird-dev-dataset');
const raw = JSON.parse(fs.readFileSync(path.join(datasetDir, 'dev.json'), 'utf8')) as any[];
const corrections = JSON.parse(fs.readFileSync(path.join(datasetDir, 'corrections.json'), 'utf8')) as Record<string,Partial<{question:string;evidence:string;SQL:string}>>;
const levels: Difficulty[] = ['simple', 'moderate', 'challenging'];
const eligibleDatabases = [...new Set(raw.map(x=>x.db_id as string))].filter(dbId=>levels.every(d=>raw.some(x=>x.db_id===dbId&&x.difficulty===d)));
const cases: ExperimentCase[] = eligibleDatabases.flatMap(dbId=>levels.map(d=>raw.find(x=>x.db_id===dbId&&x.difficulty===d))).map(x => ({
  questionId: x.question_id, dbId: x.db_id, question: corrections[x.question_id]?.question ?? x.question, evidence: corrections[x.question_id]?.evidence ?? x.evidence ?? '', goldSql: corrections[x.question_id]?.SQL ?? x.SQL, difficulty: x.difficulty, corrected: Boolean(corrections[x.question_id])
}));

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

function dbFor(dbId: string) { return new Database(path.join(datasetDir, 'dev_databases', dbId, `${dbId}.sqlite`), { readonly: true }); }
function schema(db: Database.Database) {
  const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {name:string,sql:string}[];
  return tables.map(t => t.sql).join('\n');
}
function profile(db: Database.Database) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {name:string}[];
  return tables.map(({name}) => {
    const cols = db.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all() as {name:string,type:string}[];
    return cols.map(c => {
      let vals: unknown[] = [];
      try { vals = (db.prepare(`SELECT DISTINCT ${JSON.stringify(c.name)} v FROM ${JSON.stringify(name)} WHERE ${JSON.stringify(c.name)} IS NOT NULL LIMIT 5`).all() as any[]).map(x=>x.v); } catch {}
      return `${name}.${c.name} (${c.type}) examples=${JSON.stringify(vals)}`;
    }).join('\n');
  }).join('\n');
}
function extractSql(text: string) {
  const fenced = text.match(/```(?:sql)?\s*([\s\S]*?)```/i)?.[1];
  return (fenced ?? text).trim().replace(/^SQL\s*:\s*/i, '').replace(/;\s*$/, '');
}
async function llm(config: ModelConfig, messages: {role:string;content:string}[], model=config.model) {
  const url = `${config.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const res = await fetch(url, { method: 'POST', headers: { 'content-type':'application/json', authorization:`Bearer ${config.apiKey}` }, body: JSON.stringify({ model, temperature:config.temperature, messages }) });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0,300)}`);
  const json:any = await res.json();
  return json.choices?.[0]?.message?.content ?? '';
}
function system(extra = '') { return `You are a SQLite Text-to-SQL expert. Return only one executable SELECT query, without explanation. Never modify data. ${extra}`; }
async function generate(components: ComponentId[], c: ExperimentCase, config: ModelConfig, db: Database.Database) {
  const ddl = schema(db); let user = `Database schema:\n${ddl}\n\nQuestion: ${c.question}`;
  const instructions:string[]=[]; const trace:TraceStep[]=[
    {title:'用户问题',kind:'input',summary:c.question,content:c.question},
    {title:'数据库 Schema',kind:'input',summary:`${(ddl.match(/CREATE TABLE/gi)||[]).length} 张表的 DDL`,content:ddl}
  ];
  if(components.includes('schema-linking')) { instructions.push('First silently identify the smallest relevant tables, columns and join path.'); trace.push({title:'Schema Linking',kind:'process',summary:'筛选相关表、列、外键与 Join 路径'}); }
  if(components.includes('value-retrieval')) { const p=profile(db); user+=`\n\nDatabase profile and values:\n${p}`; instructions.push('Use the supplied real value samples to map literals exactly.'); trace.push({title:'真实值与画像',kind:'input',summary:'字段类型 + 每列最多 5 个真实值',content:p}); }
  if(components.includes('knowledge')) { user+=`\n\nAuthoritative evidence:\n${c.evidence || '(none)'}`; instructions.push('The evidence is authoritative and every relevant rule must be reflected in SQL.'); trace.push({title:'业务知识',kind:'input',summary:c.evidence||'本题没有附加 evidence',content:c.evidence||'(none)'}); }
  if(components.includes('decomposition')) { instructions.push('Silently decompose the task into ordered subproblems, verify joins and aggregation, then output only final SQL.'); trace.push({title:'复杂问题分解',kind:'process',summary:'拆成有依赖顺序的子问题，再合成 SQL'}); }
  const multi=components.includes('multi-path')||components.includes('execution-selector');
  if (!multi) { const sql=extractSql(await llm(config,[{role:'system',content:system(instructions.join(' '))},{role:'user',content:user}])); trace.push({title:'最终 SQL',kind:'output',summary:'单路径生成结果',content:sql}); return { sql, trace }; }
  const prompts = [
    'Silently write a query plan first, then output only final SQL.',
    'Silently solve by divide-and-conquer with subqueries, then output only final SQL.',
    'Silently invent a relevant solved example, adapt it, then output only final SQL.'
  ];
  const candidates = await Promise.all(prompts.map(p => llm(config,[{role:'system',content:system(`${instructions.join(' ')} ${p}`)},{role:'user',content:user}]).then(extractSql)));
  trace.push({title:'三路候选生成',kind:'process',summary:'Query Plan · Divide & Conquer · Online Sample',content:candidates.map((x,i)=>`#${i+1}\n${x}`).join('\n\n')});
  if (!components.includes('execution-selector')) { trace.push({title:'最终 SQL',kind:'output',summary:'多路径默认采用 Query Plan 候选',content:candidates[0]}); return { sql: candidates[0], candidates, trace }; }
  const observations = candidates.map((sql,i) => { try { const rows=db.prepare(sql).all(); return `Candidate ${i+1}: ${sql}\nExecution: ${rows.length} rows, sample=${JSON.stringify(rows.slice(0,3))}`; } catch(e) { return `Candidate ${i+1}: ${sql}\nExecution error: ${String(e)}`; } }).join('\n\n');
  trace.push({title:'安全执行与结果体检',kind:'process',summary:'逐个执行候选，检查报错、行数和样例',content:observations});
  const selectorModel=config.selectorModel||config.model;
  const selected = extractSql(await llm(config,[{role:'system',content:system('Select or repair the candidate that best answers the question using execution and semantic evidence.')},{role:'user',content:`${user}\n\n${observations}`}],selectorModel))
  trace.push({title:'强模型选择最终 SQL',kind:'output',summary:`使用 ${selectorModel} 依据执行证据选择或修复`,content:selected}); return { sql:selected, candidates, trace };
}
function value(v:unknown) { return typeof v === 'number' ? Number(v.toFixed(6)) : v; }
function normalizedRows(rows:Record<string,unknown>[],indices?:number[]) {
  return rows.map(r => { const vals=Object.values(r).map(value); return JSON.stringify(indices?indices.map(i=>vals[i]):vals); }).sort();
}
function comparison(predicted:Record<string,unknown>[],gold:Record<string,unknown>[]):'exact'|'column-subset'|'mismatch' {
  if(predicted.length!==gold.length)return'mismatch';
  const a=normalizedRows(predicted),b=normalizedRows(gold);
  if(a.every((x,i)=>x===b[i]))return'exact';
  const predictedCols=predicted[0]?Object.keys(predicted[0]).length:0,goldCols=gold[0]?Object.keys(gold[0]).length:0;
  if(!goldCols||predictedCols<=goldCols)return'mismatch';
  // Try ordered projections first, then all column combinations. Cap protects wide analytical tables.
  let checked=0;const chosen:number[]=[];
  const search=(start:number):boolean=>{
    if(chosen.length===goldCols){checked++;const projected=normalizedRows(predicted,chosen);return projected.every((x,i)=>x===b[i]);}
    for(let i=start;i<=predictedCols-(goldCols-chosen.length);i++){chosen.push(i);if(search(i+1))return true;chosen.pop();if(checked>=10000)return false;}
    return false;
  };
  return search(0)?'column-subset':'mismatch';
}

app.get('/api/cases', (_req,res) => res.json(cases));
async function executeCase(group:ExperimentGroup, c:ExperimentCase, config:ModelConfig):Promise<CaseResult> {
  const t=Date.now(),db=dbFor(c.dbId);
  try { const out=await generate(group.components,c,config,db); const predictedRows=db.prepare(out.sql).all() as Record<string,unknown>[],goldRows=db.prepare(c.goldSql).all() as Record<string,unknown>[],comparisonMode=comparison(predictedRows,goldRows); return {...c,predictedSql:out.sql,candidates:out.candidates,trace:out.trace,correct:comparisonMode!=='mismatch',comparisonMode,durationMs:Date.now()-t,preview:predictedRows.slice(0,5),goldPreview:goldRows.slice(0,5),predictedRowCount:predictedRows.length,goldRowCount:goldRows.length}; }
  catch(e) { return {...c,correct:false,durationMs:Date.now()-t,error:e instanceof Error?e.message:String(e)}; }
  finally { db.close(); }
}

app.post('/api/run-all', async (req,res) => {
  const { groups, config, concurrency=20 } = req.body as { groups:ExperimentGroup[]; config:ModelConfig; concurrency?:number };
  if (!groups?.length || !config?.baseUrl || !config?.model || !config?.apiKey) return res.status(400).json({error:'Missing experiment groups or model configuration'});
  const poolSize=Math.max(1,Math.min(20,Number(concurrency)||20));
  res.setHeader('Content-Type','application/x-ndjson');res.setHeader('Cache-Control','no-cache');res.flushHeaders();
  const started=Date.now(),results=new Map(groups.map(g=>[g.id,[] as CaseResult[]]));
  // Round-robin keeps every comparison group active while all jobs share one pool.
  const queue=cases.flatMap((_,i)=>groups.map(group=>({group,c:cases[i]})));
  let cursor=0,active=0,finished=0;
  res.write(JSON.stringify({type:'start',poolSize,total:queue.length})+'\n');
  await new Promise<void>(resolve=>{
    const schedule=()=>{
      while(active<poolSize&&cursor<queue.length){
        const job=queue[cursor++];active++;
        res.write(JSON.stringify({type:'slot',event:'start',groupId:job.group.id,questionId:job.c.questionId,active,queued:queue.length-cursor})+'\n');
        executeCase(job.group,job.c,config).then(result=>{
          results.get(job.group.id)!.push(result);finished++;
          res.write(JSON.stringify({type:'case',groupId:job.group.id,result,active,finished,total:queue.length})+'\n');
        }).finally(()=>{active--;res.write(JSON.stringify({type:'slot',event:'end',groupId:job.group.id,questionId:job.c.questionId,active,queued:queue.length-cursor})+'\n');if(finished===queue.length)resolve();else schedule()});
      }
    };schedule();
  });
  for(const group of groups){
    const order=new Map(cases.map((c,i)=>[c.questionId,i]));const groupResults=results.get(group.id)!.sort((a,b)=>order.get(a.questionId)!-order.get(b.questionId)!);
    const byDifficulty=Object.fromEntries(levels.map(d=>[d,{correct:groupResults.filter(x=>x.difficulty===d&&x.correct).length,total:groupResults.filter(x=>x.difficulty===d).length}])) as RunSummary['byDifficulty'];
    const summary:RunSummary={method:group.name,groupId:group.id,total:groupResults.length,correct:groupResults.filter(x=>x.correct).length,accuracy:groupResults.filter(x=>x.correct).length/groupResults.length,durationMs:Date.now()-started,byDifficulty,results:groupResults};
    res.write(JSON.stringify({type:'done',groupId:group.id,summary})+'\n');
  }
  res.write(JSON.stringify({type:'all-done',durationMs:Date.now()-started})+'\n');res.end();
});
app.post('/api/run', async (req,res) => {
  const { group, config } = req.body as { group:ExperimentGroup; config:ModelConfig };
  if (!group || !config?.baseUrl || !config?.model || !config?.apiKey) return res.status(400).json({error:'Missing experiment group or model configuration'});
  res.setHeader('Content-Type','application/x-ndjson'); res.setHeader('Cache-Control','no-cache'); res.flushHeaders();
  const started=Date.now(); const results:CaseResult[]=[];
  for (const c of cases) {
    results.push(await executeCase(group,c,config));
    res.write(JSON.stringify({type:'case',result:results.at(-1)})+'\n');
  }
  const byDifficulty=Object.fromEntries(levels.map(d=>[d,{correct:results.filter(x=>x.difficulty===d&&x.correct).length,total:results.filter(x=>x.difficulty===d).length}])) as RunSummary['byDifficulty'];
  const summary:RunSummary={method:group.name,groupId:group.id,total:results.length,correct:results.filter(x=>x.correct).length,accuracy:results.filter(x=>x.correct).length/results.length,durationMs:Date.now()-started,byDifficulty,results};
  res.write(JSON.stringify({type:'done',summary})+'\n'); res.end();
});
app.listen(8787,()=>console.log('Text2SQL lab API: http://localhost:8787'));
