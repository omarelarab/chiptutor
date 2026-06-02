import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, truthTable, stepClock } from '../public/simulator.js';

// ---------------------------------------------------------------------------
// Helpers to build small circuits per the shared contract.
// ---------------------------------------------------------------------------

// Two inputs (a, b) -> one 2-input gate -> one output (y).
function twoInputGate(gateType) {
  return {
    components: [
      { id: 'a', type: 'INPUT', label: 'a', x: 0, y: 0 },
      { id: 'b', type: 'INPUT', label: 'b', x: 0, y: 60 },
      { id: 'g', type: gateType, label: gateType, x: 120, y: 30 },
      { id: 'y', type: 'OUTPUT', label: 'y', x: 240, y: 30 },
    ],
    wires: [
      { id: 'w1', from: { comp: 'a', port: 'out' }, to: { comp: 'g', port: 'in0' } },
      { id: 'w2', from: { comp: 'b', port: 'out' }, to: { comp: 'g', port: 'in1' } },
      { id: 'w3', from: { comp: 'g', port: 'out' }, to: { comp: 'y', port: 'in0' } },
    ],
  };
}

// One input (a) -> NOT -> output (y).
function notGate() {
  return {
    components: [
      { id: 'a', type: 'INPUT', label: 'a', x: 0, y: 0 },
      { id: 'g', type: 'NOT', label: 'NOT', x: 120, y: 0 },
      { id: 'y', type: 'OUTPUT', label: 'y', x: 240, y: 0 },
    ],
    wires: [
      { id: 'w1', from: { comp: 'a', port: 'out' }, to: { comp: 'g', port: 'in0' } },
      { id: 'w2', from: { comp: 'g', port: 'out' }, to: { comp: 'y', port: 'in0' } },
    ],
  };
}

// Sort the rows of a truth table deterministically by their input bit pattern
// so comparisons are order-independent.
function sortRows(rows) {
  return [...rows].sort((r1, r2) => {
    const a = r1.in.join('');
    const b = r2.in.join('');
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function rowMap(tt) {
  const m = new Map();
  for (const r of tt.rows) m.set(r.in.join(''), r.out);
  return m;
}

// ---------------------------------------------------------------------------
// evaluate(): combinational gates.
// ---------------------------------------------------------------------------

test('evaluate AND gate over all input combos', () => {
  const c = twoInputGate('AND');
  assert.equal(evaluate(c, { a: 0, b: 0 }).outputs.y, 0);
  assert.equal(evaluate(c, { a: 0, b: 1 }).outputs.y, 0);
  assert.equal(evaluate(c, { a: 1, b: 0 }).outputs.y, 0);
  assert.equal(evaluate(c, { a: 1, b: 1 }).outputs.y, 1);
});

test('evaluate OR gate over all input combos', () => {
  const c = twoInputGate('OR');
  assert.equal(evaluate(c, { a: 0, b: 0 }).outputs.y, 0);
  assert.equal(evaluate(c, { a: 0, b: 1 }).outputs.y, 1);
  assert.equal(evaluate(c, { a: 1, b: 0 }).outputs.y, 1);
  assert.equal(evaluate(c, { a: 1, b: 1 }).outputs.y, 1);
});

test('evaluate XOR gate over all input combos', () => {
  const c = twoInputGate('XOR');
  assert.equal(evaluate(c, { a: 0, b: 0 }).outputs.y, 0);
  assert.equal(evaluate(c, { a: 0, b: 1 }).outputs.y, 1);
  assert.equal(evaluate(c, { a: 1, b: 0 }).outputs.y, 1);
  assert.equal(evaluate(c, { a: 1, b: 1 }).outputs.y, 0);
});

test('evaluate NOT gate inverts its input', () => {
  const c = notGate();
  assert.equal(evaluate(c, { a: 0 }).outputs.y, 1);
  assert.equal(evaluate(c, { a: 1 }).outputs.y, 0);
});

test('evaluate returns no error for an acyclic combinational circuit', () => {
  const res = evaluate(twoInputGate('AND'), { a: 1, b: 1 });
  assert.equal(res.error, undefined);
  assert.ok(res.outputs && typeof res.outputs === 'object');
});

// ---------------------------------------------------------------------------
// truthTable(): gates + half-adder.
// ---------------------------------------------------------------------------

test('truthTable AND has sorted inputs/outputs and correct rows', () => {
  const tt = truthTable(twoInputGate('AND'));
  assert.deepEqual(tt.inputs, ['a', 'b']);
  assert.deepEqual(tt.outputs, ['y']);
  assert.equal(tt.rows.length, 4);
  const m = rowMap(tt);
  assert.deepEqual(m.get('00'), [0]);
  assert.deepEqual(m.get('01'), [0]);
  assert.deepEqual(m.get('10'), [0]);
  assert.deepEqual(m.get('11'), [1]);
});

test('truthTable OR rows are correct', () => {
  const m = rowMap(truthTable(twoInputGate('OR')));
  assert.deepEqual(m.get('00'), [0]);
  assert.deepEqual(m.get('01'), [1]);
  assert.deepEqual(m.get('10'), [1]);
  assert.deepEqual(m.get('11'), [1]);
});

test('truthTable XOR rows are correct', () => {
  const m = rowMap(truthTable(twoInputGate('XOR')));
  assert.deepEqual(m.get('00'), [0]);
  assert.deepEqual(m.get('01'), [1]);
  assert.deepEqual(m.get('10'), [1]);
  assert.deepEqual(m.get('11'), [0]);
});

test('truthTable NOT rows are correct', () => {
  const tt = truthTable(notGate());
  assert.deepEqual(tt.inputs, ['a']);
  assert.deepEqual(tt.outputs, ['y']);
  const m = rowMap(tt);
  assert.deepEqual(m.get('0'), [1]);
  assert.deepEqual(m.get('1'), [0]);
});

test('truthTable half-adder: sum = a XOR b, carry = a AND b', () => {
  // inputs a,b ; outputs sum,carry
  const halfAdder = {
    components: [
      { id: 'a', type: 'INPUT', label: 'a', x: 0, y: 0 },
      { id: 'b', type: 'INPUT', label: 'b', x: 0, y: 60 },
      { id: 'x', type: 'XOR', label: 'XOR', x: 120, y: 0 },
      { id: 'n', type: 'AND', label: 'AND', x: 120, y: 80 },
      { id: 'sum', type: 'OUTPUT', label: 'sum', x: 240, y: 0 },
      { id: 'carry', type: 'OUTPUT', label: 'carry', x: 240, y: 80 },
    ],
    wires: [
      { id: 'w1', from: { comp: 'a', port: 'out' }, to: { comp: 'x', port: 'in0' } },
      { id: 'w2', from: { comp: 'b', port: 'out' }, to: { comp: 'x', port: 'in1' } },
      { id: 'w3', from: { comp: 'a', port: 'out' }, to: { comp: 'n', port: 'in0' } },
      { id: 'w4', from: { comp: 'b', port: 'out' }, to: { comp: 'n', port: 'in1' } },
      { id: 'w5', from: { comp: 'x', port: 'out' }, to: { comp: 'sum', port: 'in0' } },
      { id: 'w6', from: { comp: 'n', port: 'out' }, to: { comp: 'carry', port: 'in0' } },
    ],
  };

  const tt = truthTable(halfAdder);
  assert.deepEqual(tt.inputs, ['a', 'b']);
  // outputs sorted alphabetically: carry, sum
  assert.deepEqual(tt.outputs, ['carry', 'sum']);
  assert.equal(tt.rows.length, 4);

  // Rows must report outputs in the same order as tt.outputs (carry, sum).
  const ci = tt.outputs.indexOf('carry');
  const si = tt.outputs.indexOf('sum');
  const m = rowMap(tt);
  // a b -> carry, sum
  // 0 0 -> 0,0 ; 0 1 -> 0,1 ; 1 0 -> 0,1 ; 1 1 -> 1,0
  assert.equal(m.get('00')[si], 0); assert.equal(m.get('00')[ci], 0);
  assert.equal(m.get('01')[si], 1); assert.equal(m.get('01')[ci], 0);
  assert.equal(m.get('10')[si], 1); assert.equal(m.get('10')[ci], 0);
  assert.equal(m.get('11')[si], 0); assert.equal(m.get('11')[ci], 1);
});

test('truthTable enumerates all 2^n rows for n inputs', () => {
  const tt = truthTable(twoInputGate('AND'));
  const seen = new Set(sortRows(tt.rows).map((r) => r.in.join('')));
  assert.deepEqual([...seen].sort(), ['00', '01', '10', '11']);
});

// ---------------------------------------------------------------------------
// Combinational-cycle detection.
// ---------------------------------------------------------------------------

test('evaluate detects a pure combinational cycle', () => {
  // Two NOT gates feeding each other -> combinational loop with no DFF/CLOCK.
  const cyclic = {
    components: [
      { id: 'g1', type: 'NOT', label: 'NOT1', x: 0, y: 0 },
      { id: 'g2', type: 'NOT', label: 'NOT2', x: 120, y: 0 },
      { id: 'y', type: 'OUTPUT', label: 'y', x: 240, y: 0 },
    ],
    wires: [
      { id: 'w1', from: { comp: 'g1', port: 'out' }, to: { comp: 'g2', port: 'in0' } },
      { id: 'w2', from: { comp: 'g2', port: 'out' }, to: { comp: 'g1', port: 'in0' } },
      { id: 'w3', from: { comp: 'g2', port: 'out' }, to: { comp: 'y', port: 'in0' } },
    ],
  };
  const res = evaluate(cyclic, {});
  assert.equal(res.error, 'combinational cycle');
});

test('evaluate detects a single-gate self-feedback cycle', () => {
  const selfLoop = {
    components: [
      { id: 'a', type: 'INPUT', label: 'a', x: 0, y: 0 },
      { id: 'g', type: 'AND', label: 'AND', x: 120, y: 0 },
      { id: 'y', type: 'OUTPUT', label: 'y', x: 240, y: 0 },
    ],
    wires: [
      { id: 'w1', from: { comp: 'a', port: 'out' }, to: { comp: 'g', port: 'in0' } },
      // gate output feeds its own second input -> cycle
      { id: 'w2', from: { comp: 'g', port: 'out' }, to: { comp: 'g', port: 'in1' } },
      { id: 'w3', from: { comp: 'g', port: 'out' }, to: { comp: 'y', port: 'in0' } },
    ],
  };
  const res = evaluate(selfLoop, { a: 1 });
  assert.equal(res.error, 'combinational cycle');
});

// ---------------------------------------------------------------------------
// stepClock(): sequential DFF behaviour (Q <= D on rising clock).
// ---------------------------------------------------------------------------

test('stepClock captures D into Q on a clock step', () => {
  // INPUT d -> DFF.in0 ; CLOCK -> DFF.clk ; DFF.out -> OUTPUT q
  const seq = {
    components: [
      { id: 'd', type: 'INPUT', label: 'd', x: 0, y: 0 },
      { id: 'clk', type: 'CLOCK', label: 'clk', x: 0, y: 60 },
      { id: 'ff', type: 'DFF', label: 'ff', x: 120, y: 0 },
      { id: 'q', type: 'OUTPUT', label: 'q', x: 240, y: 0 },
    ],
    wires: [
      { id: 'w1', from: { comp: 'd', port: 'out' }, to: { comp: 'ff', port: 'in0' } },
      { id: 'w2', from: { comp: 'clk', port: 'out' }, to: { comp: 'ff', port: 'clk' } },
      { id: 'w3', from: { comp: 'ff', port: 'out' }, to: { comp: 'q', port: 'in0' } },
    ],
  };

  // Start with the flip-flop holding 0, drive D=1, step the clock.
  const r1 = stepClock(seq, { ff: 0 }, { d: 1 });
  assert.equal(r1.state.ff, 1, 'Q should capture D=1 after a rising clock');
  assert.equal(r1.outputs.q, 1, 'output q reflects the new Q');

  // Drive D=0 and step again -> Q becomes 0.
  const r2 = stepClock(seq, r1.state, { d: 0 });
  assert.equal(r2.state.ff, 0);
  assert.equal(r2.outputs.q, 0);
});
