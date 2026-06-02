// Independent verification of every gradable level's truth table.
// Re-derives each function from scratch and compares to the merged curriculum.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadMergedCurriculum } from './curriculum-loader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { levels, files } = loadMergedCurriculum(__dirname);
console.log(`Merged ${files.length} tier files: ${files.join(', ')}`);
console.log(`Merged level order: ${levels.map(l => l.id).join(',')}\n`);

// Canonical functions. Each takes the named inputs (in file order) and returns
// outputs in the file's declared `outputs` order.
const F = {
  '1':  (a)        => ({ y: a }),                                   // identity
  '2':  (a)        => ({ y: a ^ 1 }),                               // NOT
  '3':  (a,b)      => ({ y: a & b }),                               // AND
  '4':  (a,b)      => ({ y: a | b }),                               // OR
  '5':  (a,b)      => ({ y: (a & b) ^ 1 }),                         // NAND
  '6':  (a,b)      => ({ y: (a | b) ^ 1 }),                         // NOR
  '7':  (a,b)      => ({ y: a ^ b }),                               // XOR
  '8':  (a,b,s)    => ({ y: s ? b : a }),                           // 2:1 MUX
  '9':  (i,s)      => ({ y0: i & (s ^ 1), y1: i & s }),             // DEMUX
  '10': (a,b)      => ({ carry: a & b, sum: a ^ b }),              // half adder
  '11': (a,b,cin)  => { const s=a+b+cin; return { cout: s>=2?1:0, sum: s&1 }; }, // full adder
  '12': (a,b,c,d)  => { const A=2*a+b, B=2*c+d, s=A+B; return { cout:(s>>2)&1, s0:s&1, s1:(s>>1)&1 }; }, // 2-bit ripple
  '13': (a,b,op)   => ({ cout: op ? (a&b) : 0, r: op ? (a^b) : (a&b) }), // 1-bit ALU
  '14': (a,b,op)   => { const r = op ? (a^b) : (a&b); return { r, zero: r ^ 1 }; }, // ALU + zero
  '20': (a,b)      => { const code=2*a+b; return { op0:code===0?1:0, op1:code===1?1:0, op2:code===2?1:0, op3:code===3?1:0 }; }, // 2-bit decoder
};

const sorted = (arr) => arr.every((v,i)=> i===0 || arr[i-1] <= v);
let allOk = true;
const report = [];

for (const lvl of levels) {
  if (!lvl.target) continue; // free-build
  const { inputs, outputs, rows } = lvl.target;
  const fn = F[lvl.id];
  const issues = [];

  // The grader sorts labels alphabetically — file must already be sorted.
  if (!sorted(inputs))  issues.push(`inputs not alphabetical: ${inputs}`);
  if (!sorted(outputs)) issues.push(`outputs not alphabetical: ${outputs}`);

  if (!fn) {
    issues.push('NO reference function defined for this id');
  } else {
    // Enumerate all input combos and compare to file rows.
    const n = inputs.length;
    if (rows.length !== (1 << n)) issues.push(`row count ${rows.length} != ${1<<n}`);
    for (const row of rows) {
      const exp = fn(...row.in);
      const expOut = outputs.map(o => exp[o]);
      const got = row.out;
      if (expOut.length !== got.length || expOut.some((v,i)=>v!==got[i])) {
        issues.push(`in=[${row.in}] expected out=[${expOut}] but file has [${got}]`);
      }
    }
  }

  const ok = issues.length === 0;
  if (!ok) allOk = false;
  report.push({ id: lvl.id, title: lvl.title, ok, issues });
}

for (const r of report) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  L${r.id}  ${r.title}`);
  for (const i of r.issues) console.log(`        - ${i}`);
}
const grad = levels.filter(l=>l.target).length;
const free = levels.length - grad;
console.log(`\nGradable checked: ${report.length}/${grad}   Free-build (target:null): ${free}`);
console.log(allOk ? 'ALL GRADABLE TARGETS VERIFIED CORRECT ✓' : 'SOME TARGETS FAILED ✗');
