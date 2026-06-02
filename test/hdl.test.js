import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toVerilog } from '../public/hdl.js';

// Collapse all runs of whitespace to a single space so assertions are robust
// against formatting/indentation choices while still pinning the tokens that
// matter (port names, keywords, operators).
function norm(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// A known small combinational circuit: y = a AND b.
// ---------------------------------------------------------------------------

function andCircuit() {
  return {
    components: [
      { id: 'a', type: 'INPUT', label: 'a', x: 0, y: 0 },
      { id: 'b', type: 'INPUT', label: 'b', x: 0, y: 60 },
      { id: 'g', type: 'AND', label: 'AND', x: 120, y: 30 },
      { id: 'y', type: 'OUTPUT', label: 'y', x: 240, y: 30 },
    ],
    wires: [
      { id: 'w1', from: { comp: 'a', port: 'out' }, to: { comp: 'g', port: 'in0' } },
      { id: 'w2', from: { comp: 'b', port: 'out' }, to: { comp: 'g', port: 'in1' } },
      { id: 'w3', from: { comp: 'g', port: 'out' }, to: { comp: 'y', port: 'in0' } },
    ],
  };
}

test('toVerilog uses the provided module name', () => {
  const v = toVerilog(andCircuit(), 'my_chip');
  assert.match(v, /\bmodule\s+my_chip\b/);
  assert.match(v, /\bendmodule\b/);
});

test('toVerilog defaults the module name to user_circuit', () => {
  const v = toVerilog(andCircuit());
  assert.match(v, /\bmodule\s+user_circuit\b/);
});

test('toVerilog declares INPUT labels as inputs and OUTPUT labels as outputs', () => {
  const v = toVerilog(andCircuit());
  assert.match(v, /\binput\b[^;]*\ba\b/);
  assert.match(v, /\binput\b[^;]*\bb\b/);
  assert.match(v, /\boutput\b[^;]*\by\b/);
});

test('toVerilog emits an AND assign driving the output', () => {
  const v = toVerilog(andCircuit());
  const n = norm(v);
  // There must be a bitwise-AND somewhere wiring a & b together.
  assert.match(n, /\ba\s*&\s*b\b|\bb\s*&\s*a\b/);
  // The output y must be driven by an assign.
  assert.match(n, /assign\s+y\s*=/);
});

test('toVerilog output is deterministic / stable across calls', () => {
  assert.equal(toVerilog(andCircuit()), toVerilog(andCircuit()));
});

// ---------------------------------------------------------------------------
// NOT and OR/XOR operators appear with the right operators.
// ---------------------------------------------------------------------------

test('toVerilog emits ~ for NOT', () => {
  const c = {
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
  assert.match(norm(toVerilog(c)), /~\s*a\b/);
});

test('toVerilog emits | for OR and ^ for XOR', () => {
  const mk = (type) => ({
    components: [
      { id: 'a', type: 'INPUT', label: 'a', x: 0, y: 0 },
      { id: 'b', type: 'INPUT', label: 'b', x: 0, y: 60 },
      { id: 'g', type, label: type, x: 120, y: 30 },
      { id: 'y', type: 'OUTPUT', label: 'y', x: 240, y: 30 },
    ],
    wires: [
      { id: 'w1', from: { comp: 'a', port: 'out' }, to: { comp: 'g', port: 'in0' } },
      { id: 'w2', from: { comp: 'b', port: 'out' }, to: { comp: 'g', port: 'in1' } },
      { id: 'w3', from: { comp: 'g', port: 'out' }, to: { comp: 'y', port: 'in0' } },
    ],
  });
  assert.match(norm(toVerilog(mk('OR'))), /\|/);
  assert.match(norm(toVerilog(mk('XOR'))), /\^/);
});

// ---------------------------------------------------------------------------
// Sequential: DFF -> reg + always @(posedge clk) q <= d ; CLOCK -> clk input.
// ---------------------------------------------------------------------------

test('toVerilog renders a DFF as a reg with a posedge clk always block', () => {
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
  const v = toVerilog(seq);
  const n = norm(v);

  // CLOCK becomes the 'clk' module input.
  assert.match(n, /\binput\b[^;]*\bclk\b/);
  // A reg is declared for the flip-flop state.
  assert.match(n, /\breg\b/);
  // Edge-triggered always block on the clock.
  assert.match(n, /always\s*@\s*\(\s*posedge\s+clk\s*\)/);
  // Non-blocking assignment Q <= D.
  assert.match(n, /<=/);
});
