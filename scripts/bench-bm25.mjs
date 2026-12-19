// Node 24+. Replay the complete FiQA test split against two git revisions.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { cpus, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { loadCorpus, docText, loadQueries, parseQrels, evaluateRun } from '../packages/rag/src/beir.ts';

const directory = '.cache/phase6/beir/fiqa';
const files = JSON.parse(readFileSync('data/rag/beir/sources.lock.json')).datasets.fiqa.files;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function replay(source, profile) {
  for (const [file, info] of Object.entries(files)) {
    if (digest(readFileSync(join(directory, file))) !== info.sha256) throw Error('unverified input '+file);
  }
  const { createBm25 } = await import(pathToFileURL(source));
  const docs = loadCorpus(join(directory,'corpus.jsonl.gz')).map(doc => ({id:doc.id, text:docText(doc)}));
  const all = loadQueries(join(directory,'queries.jsonl.gz'));
  const qrels = parseQrels(readFileSync(join(directory,'test.tsv'),'utf8'));
  const queries = [...qrels.keys()].sort().map(id=>({id, text:all.get(id)}));
  if (queries.some(q=>!q.text) || queries.length !== 648 || docs.length !== 57638) throw Error('invalid split');
  const built = performance.now();
  const index = createBm25(docs);
  const indexMS = performance.now() - built;
  for (const q of queries.slice(-64)) index.search(q.text,100);
  let session;
  if (profile) {
    session = new Session();
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.setSamplingInterval', {interval:250});
    await session.post('Profiler.start');
  }
  const samples = [];
  const cpu = process.cpuUsage();
  const start = performance.now();
  const results = queries.map(({text})=>{
    const begin = performance.now();
    const hits = index.search(text,100);
    samples.push(performance.now()-begin);
    return hits;
  });
  const ms = performance.now()-start;
  const used = process.cpuUsage(cpu);
  const peakKiB = process.resourceUsage().maxRSS;
  const histogram = {};
  if (session) {
    const { profile: trace } = await session.post('Profiler.stop');
    session.disconnect();
    for (const {callFrame,hitCount} of trace.nodes) {
      const name=(callFrame.functionName || 'anonymous').replace(/[^a-z0-9(). _-]/gi,'');
      const key=callFrame.url.endsWith('.ts') ? name+'@'+(callFrame.lineNumber+1) : name;
      histogram[key]=(histogram[key]||0)+hitCount;
    }
  }
  const scores = createHash('sha256');
  const run = new Map();
  results.forEach((rows,i)=>{
    run.set(queries[i].id,rows.map(x=>x.id));
    scores.update(JSON.stringify([queries[i].id, rows.map(x=>x.id)]));
    for (const row of rows) {
      if (!Number.isFinite(row.score)) throw Error('invalid score');
      const buf = Buffer.alloc(8);
      buf.writeDoubleLE(row.score);scores.update(buf);
    }
  });
  for (const q of queries.slice(0,64)) index.search(q.text,100);
  samples.sort((a,b)=>a-b);
  return {ms,indexMS,peakKiB,used,histogram,queries:queries.length,
    quantilesMS:[.5,.95,.99,.999,1].map(p=>samples[Math.ceil(samples.length*p)-1]),
    scores:scores.digest('hex'),metrics:evaluateRun(run,qrels),qps:queries.length*1000/ms};
}

if (process.argv[2]==='--child') {
  console.log(JSON.stringify(await replay(process.argv[3],process.argv[4]==='profile')));
} else {
  const refs = process.argv.slice(2);
  if (refs.length<1 || refs.length>2) throw Error('usage: node scripts/bench-bm25.mjs BASE [CANDIDATE]');
  const revisions=refs.map(ref=>execFileSync('git',['rev-parse','--verify','--end-of-options',ref+'^{commit}'],{encoding:'utf8'}).trim());
  const tmp = mkdtempSync(join(tmpdir(),'bm25-'));
  const runs=[];
  try {
    const sources = revisions.map((rev,i)=>{
      const path=join(tmp,i+'.ts');
      writeFileSync(path,execFileSync('git',['show',rev+':packages/rag/src/bm25.ts']));
      return path;
    });
    for (let pair=0;pair<=(refs.length===1 ? 0 : 6);pair++) {
      const order=Array.from(sources.keys());
      if (pair>0 && pair%2===0) order.reverse();
      for (const arm of order) {
        const data=JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url),'--child',sources[arm],pair===0?'profile':'timed'],
          {encoding:'utf8'}));
        if (runs.length && data.scores !== runs[0].scores) throw Error('different ranking, result length or scores');
        runs.push({pair,arm,...data});
        console.error(pair,arm,Math.round(data.qps),data.scores.slice(0,12));
      }
    }
    console.log(JSON.stringify({revisions,node:process.version,cpu:cpus()[0].model,kernel:release(),runs},null,2));
  } finally {
    rmSync(tmp,{recursive:true,force:true});
  }
}
