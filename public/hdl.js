// hdl.js — Verilog generation for ChipTutor.
// Pure, dependency-free ESM. Browser- and Node-safe.
//
// toVerilog(circuit, moduleName="user_circuit") -> string
//   Produces Verilog that Icarus Verilog (iverilog) compiles.
//   - INPUT  labels  -> module input ports
//   - OUTPUT labels  -> module output ports
//   - CLOCK          -> a single 'clk' input
//   - AND/OR/XOR/NOT -> intermediate wires + 'assign'
//   - DFF            -> 'reg' + always @(posedge clk) q <= d
//   Deterministic, stable naming. Unconnected inputs default to 1'b0 so
//   the emitted module always elaborates.

// Gate types and their Verilog operators (binary) / unary form (NOT).
const BINARY_OP = { AND: "&", OR: "|", XOR: "^" };

// A legal-ish Verilog identifier from an arbitrary label. We sanitise so a
// stray label can never break compilation; collisions are extremely unlikely
// for the curated curriculum, and would still compile (just shadowed names).
function sanitizeId(raw, fallback) {
  let s = String(raw == null ? "" : raw).trim();
  s = s.replace(/[^A-Za-z0-9_]/g, "_");
  if (s === "" || /^[0-9]/.test(s)) s = "n_" + s;
  return s || fallback;
}

// Build quick lookup maps and a deterministic component ordering.
function indexCircuit(circuit) {
  const components = Array.isArray(circuit && circuit.components)
    ? circuit.components.slice()
    : [];
  const wires = Array.isArray(circuit && circuit.wires)
    ? circuit.wires.slice()
    : [];

  const byId = new Map();
  for (const c of components) {
    if (c && c.id != null) byId.set(c.id, c);
  }

  // For each (comp,port) input, find the wire feeding it (last one wins —
  // deterministic given input order). Key: `${comp}::${port}`.
  const driverOf = new Map();
  // Sort wires by id for stable iteration.
  const sortedWires = wires
    .filter((w) => w && w.from && w.to)
    .slice()
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  for (const w of sortedWires) {
    const key = w.to.comp + "::" + w.to.port;
    driverOf.set(key, w.from);
  }

  return { components, byId, driverOf };
}

// Deterministic net name for the OUTPUT of a given component+port.
// INPUT.out  -> sanitized label
// CLOCK.out  -> 'clk'
// gate.out   -> 'g_<id>'
// DFF.out    -> 'q_<id>'
function netNameForSource(comp) {
  if (!comp) return null;
  switch (comp.type) {
    case "INPUT":
      return sanitizeId(comp.label, "in_" + comp.id);
    case "CLOCK":
      return "clk";
    case "DFF":
      return "q_" + sanitizeId(comp.id, "dff");
    case "AND":
    case "OR":
    case "XOR":
    case "NOT":
      return "g_" + sanitizeId(comp.id, "gate");
    default:
      return null;
  }
}

// Resolve the net name that drives a given component input port, or a constant
// default (1'b0) when nothing is connected so the module still elaborates.
function resolveInput(comp, port, ctx) {
  const key = comp.id + "::" + port;
  const from = ctx.driverOf.get(key);
  if (!from) return "1'b0";
  const src = ctx.byId.get(from.comp);
  const name = netNameForSource(src);
  return name || "1'b0";
}

export function toVerilog(circuit, moduleName = "user_circuit") {
  const ctx = indexCircuit(circuit);
  const modName = sanitizeId(moduleName, "user_circuit");

  // Classify components in a stable order (sorted by id for determinism).
  const sorted = ctx.components
    .filter((c) => c && c.id != null && c.type)
    .slice()
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));

  const inputs = []; // { name }
  const outputs = []; // { comp, name }
  const gates = []; // gate components
  const dffs = []; // DFF components
  let hasClock = false;

  for (const c of sorted) {
    switch (c.type) {
      case "INPUT":
        inputs.push({ name: sanitizeId(c.label, "in_" + c.id) });
        break;
      case "OUTPUT":
        outputs.push({ comp: c, name: sanitizeId(c.label, "out_" + c.id) });
        break;
      case "CLOCK":
        hasClock = true;
        break;
      case "DFF":
        dffs.push(c);
        break;
      case "AND":
      case "OR":
      case "XOR":
      case "NOT":
        gates.push(c);
        break;
      default:
        break;
    }
  }

  // Any DFF implies we need a clock net even if no explicit CLOCK component.
  if (dffs.length > 0) hasClock = true;

  // De-duplicate input port names while preserving order (a stray duplicate
  // label would otherwise be an illegal repeated port declaration).
  const seenIn = new Set();
  const inputNames = [];
  if (hasClock) {
    inputNames.push("clk");
    seenIn.add("clk");
  }
  for (const i of inputs) {
    if (seenIn.has(i.name)) continue;
    seenIn.add(i.name);
    inputNames.push(i.name);
  }

  // De-duplicate output port names while preserving order.
  const seenOut = new Set();
  const outPorts = [];
  for (const o of outputs) {
    if (seenOut.has(o.name)) continue;
    seenOut.add(o.name);
    outPorts.push(o);
  }

  const portList = inputNames.concat(outPorts.map((o) => o.name));

  const lines = [];
  lines.push("// Generated by ChipTutor — do not edit by hand.");
  lines.push(`module ${modName}(${portList.join(", ")});`);

  // Port direction declarations.
  for (const name of inputNames) {
    lines.push(`  input ${name};`);
  }
  for (const o of outPorts) {
    // OUTPUT driven by a DFF must be a reg-backed value; we keep OUTPUT ports
    // as wires and continuously assign them, so 'output' (wire) is correct.
    lines.push(`  output ${o.name};`);
  }

  // Intermediate wire declarations for gate outputs.
  if (gates.length > 0) lines.push("");
  for (const g of gates) {
    lines.push(`  wire g_${sanitizeId(g.id, "gate")};`);
  }

  // reg declarations for DFF outputs (Q).
  if (dffs.length > 0) lines.push("");
  for (const d of dffs) {
    lines.push(`  reg q_${sanitizeId(d.id, "dff")};`);
  }

  // Combinational gate assigns.
  if (gates.length > 0) lines.push("");
  for (const g of gates) {
    const out = "g_" + sanitizeId(g.id, "gate");
    if (g.type === "NOT") {
      const a = resolveInput(g, "in0", ctx);
      lines.push(`  assign ${out} = ~${a};`);
    } else {
      const op = BINARY_OP[g.type];
      const a = resolveInput(g, "in0", ctx);
      const b = resolveInput(g, "in1", ctx);
      lines.push(`  assign ${out} = ${a} ${op} ${b};`);
    }
  }

  // OUTPUT port assigns (drive each output port from its source net).
  if (outPorts.length > 0) lines.push("");
  for (const o of outPorts) {
    const src = resolveInput(o.comp, "in0", ctx);
    lines.push(`  assign ${o.name} = ${src};`);
  }

  // Sequential logic: one always block per DFF on posedge clk.
  if (dffs.length > 0) lines.push("");
  for (const d of dffs) {
    const q = "q_" + sanitizeId(d.id, "dff");
    const dIn = resolveInput(d, "in0", ctx); // D
    lines.push(`  always @(posedge clk) begin`);
    lines.push(`    ${q} <= ${dIn};`);
    lines.push(`  end`);
  }

  lines.push("endmodule");
  lines.push("");

  return lines.join("\n");
}

export default { toVerilog };
