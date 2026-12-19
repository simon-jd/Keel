// Diagnostic build only. Boundaries are inserted in temporary copies, never timed arms.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const tmp = mkdtempSync(join(tmpdir(),'bm25-profile-'));
try {
  const src = execFileSync('git',['show','8b956f4dec15166ac9868334f2fef8e476a95c92:packages/rag/src/bm25.ts'],{encoding:'utf8'});
  const text = src.replace('const scores = new Map','const begin=performance.now(); const scores = new Map')
    .replace('return [...scores]', 'const ranked=performance.now(); const result = [...scores]')
    .replace('.slice(0, k);', '.slice(0, k); accumulate(ranked-begin,performance.now()-ranked,scores.size); return result;');
  const file = join(tmp,'profile.ts');
  writeFileSync(file, text + `
let seq=0, score=0, rank=0, candidates=0;
function accumulate(s:number,r:number,c:number){
  seq++;
  if(seq>64 && seq<=64+648){score+=s;rank+=r;candidates+=c;}
  if(seq===64+648) console.error(JSON.stringify({score,rank,candidates}));
}
`);
  execFileSync(process.execPath,['scripts/bench-bm25.mjs','--child',file,'timed'],{stdio:'inherit'});
} finally {
  rmSync(tmp,{recursive:true,force:true});
}
