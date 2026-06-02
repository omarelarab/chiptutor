// simulator.js — the logic engine for ChipTutor.
//
// This module is the SOURCE OF TRUTH for circuit correctness. The browser
// uses it to evaluate a circuit, build truth tables, and step a sequential
// clock. It is pure (no DOM, no I/O) so it can be unit-tested with node:test.
//
// A "circuit" is a plain JSON object:
//   {
//     components: [ { id, type, label, x, y } ],
//     wires:      [ { id, from:{comp,port}, to:{comp,port} } ]
//   }
//
// Component types and their ports:
//   INPUT  -> outputs: ["out"];            no inputs.  label = signal name.
//   OUTPUT -> inputs:  ["in0"];            no outputs. label = signal name.
//   NOT    -> inputs:  ["in0"];            outputs: ["out"].
//   AND/OR/XOR -> inputs: ["in0","in1"];   outputs: ["out"].
//   CLOCK  -> outputs: ["out"];            no inputs.
//   DFF    -> inputs:  ["in0"(=D),"clk"];  outputs: ["out"(=Q)].

// ---------------------------------------------------------------------------
// Port metadata. Used for validation and wiring lookups.
// ---------------------------------------------------------------------------
const PORTS = {
  INPUT:  { in: [],             out: ["out"] },
  OUTPUT: { in: ["in0"],        out: []      },
  NOT:    { in: ["in0"],        out: ["out"] },
  AND:    { in: ["in0", "in1"], out: ["out"] },
  OR:     { in: ["in0", "in1"], out: ["out"] },
  XOR:    { in: ["in0", "in1"], out: ["out"] },
  CLOCK:  { in: [],             out: ["out"] },
  DFF:    { in: ["in0", "clk"], out: ["out"] },
};

// Gate types that compute a value combinationally from their inputs.
const COMBINATIONAL_GATES = new Set(["AND", "OR", "NOT", "XOR"]);

// Coerce any truthy/falsy value to a strict 0|1.
function bit(v) {
  return v ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Internal helpers shared by evaluate / truthTable / stepClock.
// ---------------------------------------------------------------------------

// Index components by id for O(1) lookup.
function indexComponents(circuit) {
  const byId = new Map();
  for (const c of circuit.components || []) byId.set(c.id, c);
  return byId;
}

// Build a map from a destination port key "comp:port" -> wire feeding it,
// and a list of wires for general traversal. A destination port can be
// driven by at most one wire (we keep the last one if duplicated).
function indexWires(circuit) {
  const driverOf = new Map(); // "comp:port" -> { comp, port } source endpoint
  const wireToDest = new Map(); // wireId -> dest "comp:port"
  for (const w of circuit.wires || []) {
    const destKey = `${w.to.comp}:${w.to.port}`;
    driverOf.set(destKey, { comp: w.from.comp, port: w.from.port });
    wireToDest.set(w.id, destKey);
  }
  return { driverOf, wireToDest };
}

// Compute the output value for a single component given the resolved values
// of the signals on its input ports.
//   compValues: Map componentId -> output bit (its "out" port value).
// For OUTPUT, the "value" is simply the bit arriving on in0.
function computeGate(type, inBits) {
  switch (type) {
    case "NOT":
      return bit(!inBits[0]);
    case "AND":
      return bit(inBits[0] && inBits[1]);
    case "OR":
      return bit(inBits[0] || inBits[1]);
    case "XOR":
      return bit(!!inBits[0] !== !!inBits[1]);
    default:
      return 0;
  }
}

// ---------------------------------------------------------------------------
// evaluate(circuit, inputValues)
//   -> { outputs:{label:0|1}, signals:{wireId:0|1}, error?:string }
//
// Combinational evaluation in topological order.
//   - INPUT components take their value from inputValues[label] (default 0).
//   - CLOCK is treated as a held value of 0 for purely combinational eval
//     (its dynamics belong to stepClock). It still drives wires.
//   - DFF output (Q) is read from circuit (initial 0) — its feedback edge is
//     NOT part of the combinational graph, so it never causes a cycle here.
//   - If a combinational cycle exists among gates, return { error:"combinational cycle" }.
// ---------------------------------------------------------------------------
export function evaluate(circuit, inputValues = {}, options = {}) {
  const byId = indexComponents(circuit);
  const { driverOf, wireToDest } = indexWires(circuit);

  // dffState: optional map DFF id -> current Q. Used by stepClock so that a
  // register's stored value drives the combinational network this cycle.
  const dffState = options.dffState || {};

  // The resolved output bit on each component's "out" port.
  const outValue = new Map();

  // Seed values that are NOT computed combinationally from gate inputs:
  //   INPUT  -> from inputValues
  //   CLOCK  -> from options.clockValue (default 0); combinational eval holds it.
  //   DFF    -> from dffState (its stored Q); not derived from D this instant.
  const clockValue = bit(options.clockValue);
  for (const c of circuit.components || []) {
    if (c.type === "INPUT") {
      outValue.set(c.id, bit(inputValues[c.label]));
    } else if (c.type === "CLOCK") {
      outValue.set(c.id, clockValue);
    } else if (c.type === "DFF") {
      outValue.set(c.id, bit(dffState[c.id]));
    }
  }

  // Build the dependency graph over the COMBINATIONAL gates only.
  // A combinational gate depends on the source component of each input wire,
  // but ONLY when that source is itself a combinational gate (INPUT/CLOCK/DFF
  // are already resolved "leaves" and break any feedback path).
  const gates = (circuit.components || []).filter((c) =>
    COMBINATIONAL_GATES.has(c.type)
  );

  const deps = new Map();      // gateId -> Set of gateIds it depends on
  const dependents = new Map(); // gateId -> Set of gateIds depending on it
  for (const g of gates) {
    deps.set(g.id, new Set());
    dependents.set(g.id, new Set());
  }

  for (const g of gates) {
    for (const port of PORTS[g.type].in) {
      const src = driverOf.get(`${g.id}:${port}`);
      if (!src) continue; // unconnected input — treated as 0 later
      const srcComp = byId.get(src.comp);
      if (srcComp && COMBINATIONAL_GATES.has(srcComp.type)) {
        deps.get(g.id).add(srcComp.id);
        dependents.get(srcComp.id).add(g.id);
      }
    }
  }

  // Kahn's algorithm for topological order + cycle detection.
  const indegree = new Map();
  for (const g of gates) indegree.set(g.id, deps.get(g.id).size);

  const queue = [];
  for (const g of gates) if (indegree.get(g.id) === 0) queue.push(g.id);

  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    for (const d of dependents.get(id)) {
      indegree.set(d, indegree.get(d) - 1);
      if (indegree.get(d) === 0) queue.push(d);
    }
  }

  // If not every gate was ordered, there is a combinational feedback loop.
  if (order.length !== gates.length) {
    return { error: "combinational cycle" };
  }

  // Resolve the bit feeding a given (comp, inputPort). Returns 0 if the port
  // is unconnected or its driver has no resolved value.
  function readPort(compId, port) {
    const src = driverOf.get(`${compId}:${port}`);
    if (!src) return 0;
    return bit(outValue.get(src.comp));
  }

  // Evaluate gates in topological order.
  for (const id of order) {
    const g = byId.get(id);
    const inBits = PORTS[g.type].in.map((p) => readPort(id, p));
    outValue.set(id, computeGate(g.type, inBits));
  }

  // Collect OUTPUT component values keyed by their label.
  const outputs = {};
  for (const c of circuit.components || []) {
    if (c.type === "OUTPUT") {
      outputs[c.label] = readPort(c.id, "in0");
    }
  }

  // Per-wire signal values: a wire carries the value of its SOURCE port.
  const signals = {};
  for (const w of circuit.wires || []) {
    signals[w.id] = bit(outValue.get(w.from.comp));
  }
  // Touch wireToDest to keep the indexer meaningful (lint-friendly no-op).
  void wireToDest;

  return { outputs, signals };
}

// ---------------------------------------------------------------------------
// truthTable(circuit)
//   -> { inputs:[labels sorted], outputs:[labels sorted], rows:[{in:[],out:[]}] }
//
// Enumerate ALL input combinations.
//   Guard: if inputs.length > 8, only enumerate the first 8 inputs (the rest
//   are held at 0) and cap rows at 256. Combinational only.
// Input/output ordering follows the sorted label order so the table is
// deterministic and comparable to a level's target.
// ---------------------------------------------------------------------------
export function truthTable(circuit) {
  // Gather unique INPUT and OUTPUT labels, sorted for determinism.
  const inputLabels = [];
  const outputLabels = [];
  const seenIn = new Set();
  const seenOut = new Set();
  for (const c of circuit.components || []) {
    if (c.type === "INPUT" && !seenIn.has(c.label)) {
      seenIn.add(c.label);
      inputLabels.push(c.label);
    } else if (c.type === "OUTPUT" && !seenOut.has(c.label)) {
      seenOut.add(c.label);
      outputLabels.push(c.label);
    }
  }
  inputLabels.sort();
  outputLabels.sort();

  // Apply the enumeration guard: at most 8 inputs are toggled.
  const enumCount = Math.min(inputLabels.length, 8);
  const totalRows = Math.min(1 << enumCount, 256);

  const rows = [];
  for (let mask = 0; mask < totalRows; mask++) {
    // Build the input-value map for this combination. The bit ordering
    // assigns the MOST significant bit to the FIRST sorted input so the
    // rows read like a conventional truth table (000, 001, 010, ...).
    const inVals = {};
    const inArr = [];
    for (let i = 0; i < enumCount; i++) {
      const b = (mask >> (enumCount - 1 - i)) & 1;
      inVals[inputLabels[i]] = b;
      inArr.push(b);
    }
    // Any inputs beyond the 8th are held at 0 (and not shown in `in`).
    for (let i = enumCount; i < inputLabels.length; i++) {
      inVals[inputLabels[i]] = 0;
    }

    const res = evaluate(circuit, inVals);
    // If the circuit has a combinational cycle, surface empty outputs for the
    // row rather than throwing — keeps the table shape stable.
    const outArr = outputLabels.map((label) =>
      res.error ? 0 : bit(res.outputs[label])
    );

    rows.push({ in: inArr, out: outArr });
  }

  return {
    inputs: inputLabels.slice(0, enumCount),
    outputs: outputLabels,
    rows,
  };
}

// ---------------------------------------------------------------------------
// stepClock(circuit, state, inputValues)
//   -> { state, outputs }
//
// Sequential step. On a rising clock edge, every DFF latches Q <= D.
//   - `state` maps DFF id -> current stored Q (0|1). Missing entries are 0.
//   - We evaluate the combinational network with the CURRENT register values
//     to determine each DFF's D input, then produce the NEW state (Q <= D).
//   - We then re-evaluate with the NEW register values so the returned
//     `outputs` reflect the circuit AFTER the edge (what a viewer sees post-tick).
// ---------------------------------------------------------------------------
export function stepClock(circuit, state = {}, inputValues = {}) {
  const byId = indexComponents(circuit);
  const { driverOf } = indexWires(circuit);

  // Current register values (default 0 for any DFF not present in `state`).
  const current = {};
  for (const c of circuit.components || []) {
    if (c.type === "DFF") current[c.id] = bit(state[c.id]);
  }

  // Evaluate combinational logic with the CURRENT register outputs driving
  // the network. CLOCK is held during this combinational pass; the edge is
  // modeled by the latch step below.
  const before = evaluate(circuit, inputValues, { dffState: current });

  // If the combinational part has a cycle, we cannot determine D values.
  if (before.error) {
    return { state: { ...current }, outputs: {}, error: before.error };
  }

  // Helper to read the bit currently arriving at a component's input port,
  // using the just-computed signal values.
  function readPort(compId, port) {
    const src = driverOf.get(`${compId}:${port}`);
    if (!src) return 0;
    // The source's output value equals the value carried on any wire from it;
    // recompute via a fresh evaluate-derived lookup using signals where possible.
    // Simpler: find a wire from this source and read its signal, else fall back.
    return readSourceBit(src);
  }

  // Resolve the output bit of a source endpoint from the `before` evaluation.
  // We reconstruct source output values from the wire signals (each wire
  // carries its source's output) and from input/register seeds.
  function readSourceBit(src) {
    const comp = byId.get(src.comp);
    if (!comp) return 0;
    if (comp.type === "INPUT") return bit(inputValues[comp.label]);
    if (comp.type === "DFF") return bit(current[comp.id]);
    if (comp.type === "CLOCK") return 0; // held during combinational pass
    // Gate/output: find any wire originating from this source and read it.
    for (const w of circuit.wires || []) {
      if (w.from.comp === src.comp && w.from.port === src.port) {
        return bit(before.signals[w.id]);
      }
    }
    return 0;
  }

  // Compute next state: each DFF latches its D input on the rising edge.
  const next = {};
  for (const c of circuit.components || []) {
    if (c.type === "DFF") {
      next[c.id] = readPort(c.id, "in0"); // in0 == D
    }
  }

  // Re-evaluate with the NEW register values so outputs reflect post-edge.
  const after = evaluate(circuit, inputValues, { dffState: next });

  return { state: next, outputs: after.error ? {} : after.outputs };
}
