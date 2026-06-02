// board.js — drag-and-drop logic board for ChipTutor.
//
// Responsibilities (per CONTRACT.md):
//   - drag palette items onto the board (SVG wires + absolutely-positioned component divs)
//   - reposition components by dragging
//   - click-port-to-port to draw wires
//   - flip INPUT switches
//   - render bulbs (OUTPUT) lit/unlit using simulator.evaluate
//   - maintain the live `circuit` object
//   - on every change: recompute the truth table, compare to level.target -> solvedByMachine,
//     and refresh the live Verilog via hdl.toVerilog
//   - expose a shared API for tutor.js (getCircuit, onCircuitChange, setLevel, ...)
//
// Pure browser ES module, zero npm deps.

import { evaluate, truthTable } from './simulator.js';
import { toVerilog } from './hdl.js';

// ---------------------------------------------------------------------------
// Component port geometry / metadata
// ---------------------------------------------------------------------------

// Port lists per component type. Mirrors the SHARED CONTRACT exactly.
const PORTS = {
  INPUT:  { in: [],              out: ['out'] },
  OUTPUT: { in: ['in0'],         out: []      },
  NOT:    { in: ['in0'],         out: ['out'] },
  AND:    { in: ['in0', 'in1'],  out: ['out'] },
  OR:     { in: ['in0', 'in1'],  out: ['out'] },
  XOR:    { in: ['in0', 'in1'],  out: ['out'] },
  CLOCK:  { in: [],              out: ['out'] },
  DFF:    { in: ['in0', 'clk'],  out: ['out'] },
};

// Human-friendly glyph shown inside each component box.
const GLYPH = {
  INPUT: 'SW', OUTPUT: '\u{1F4A1}', NOT: '¬NOT', AND: '&AND',
  OR: '⊧OR', XOR: '⊕XOR', CLOCK: '⏱CLK', DFF: 'DFF',
};

// Box size (kept in sync with style.css). Ports are placed relative to these.
const BOX_W = 84;
const BOX_H = 56;

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

/** The single live circuit object. Shape per CONTRACT. */
let circuit = { components: [], wires: [] };

/** INPUT label -> 0|1 switch state. */
let inputValues = {};

/** The active curriculum level (set by tutor.js via setLevel). */
let currentLevel = null;

/** Sequence counters for deterministic, predictable ids. */
let compSeq = 0;
let wireSeq = 0;

/** Subscribers notified after each circuit change. */
const changeListeners = new Set();

/** Pending wire-draw state: the source endpoint clicked first, or null. */
let pendingWireFrom = null;

/** Cached DOM roots (resolved in mount()). */
let dom = {
  root: null,        // the board container (#board)
  svg: null,         // #wire-layer  (SVG for wires)
  comps: null,       // #component-layer (positioned divs)
  palette: null,     // #palette
  verilog: null,     // #verilog-code
  status: null,      // #board-status
};

let mounted = false;

// ---------------------------------------------------------------------------
// Id helpers (deterministic)
// ---------------------------------------------------------------------------

function nextCompId() {
  compSeq += 1;
  return `c${compSeq}`;
}

function nextWireId() {
  wireSeq += 1;
  return `w${wireSeq}`;
}

// Keep the sequence counters ahead of any ids already present (e.g. after a load).
function reseedSequences() {
  for (const c of circuit.components) {
    const m = /^c(\d+)$/.exec(c.id);
    if (m) compSeq = Math.max(compSeq, Number(m[1]));
  }
  for (const w of circuit.wires) {
    const m = /^w(\d+)$/.exec(w.id);
    if (m) wireSeq = Math.max(wireSeq, Number(m[1]));
  }
}

// ---------------------------------------------------------------------------
// Label helpers for INPUT / OUTPUT signal names
// ---------------------------------------------------------------------------

const IN_NAMES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const OUT_NAMES = ['y', 'z', 'w', 'v', 'u', 't', 's', 'r'];

function freshLabel(type) {
  const used = new Set(
    circuit.components.filter((c) => c.type === type).map((c) => c.label),
  );
  const pool = type === 'INPUT' ? IN_NAMES : OUT_NAMES;
  for (const n of pool) if (!used.has(n)) return n;
  // Fall back to a numbered name if the curated pool is exhausted.
  const prefix = type === 'INPUT' ? 'in' : 'out';
  let i = 0;
  while (used.has(`${prefix}${i}`)) i += 1;
  return `${prefix}${i}`;
}

// Auto-name INPUT/OUTPUT components from the active level's target labels, in
// placement order, so the player's labels match what the grader expects —
// e.g. Level 8's third switch becomes "s" (the selector named in the goal),
// not the generic "c". Without this, tablesEqual() can never match because it
// compares label sets exactly. Free-build levels (target === null) keep their
// freshLabel() names. inputValues is migrated so switch states survive renames.
function applyLevelLabels() {
  const tgt = currentLevel?.target;
  if (!tgt) return;
  const nextInputValues = {};
  let ii = 0;
  let oi = 0;
  for (const c of circuit.components) {
    if (c.type === 'INPUT') {
      const old = c.label;
      c.label = tgt.inputs[ii] ?? c.label; // extra inputs keep their fresh name
      ii += 1;
      nextInputValues[c.label] = inputValues[old] ?? 0;
    } else if (c.type === 'OUTPUT') {
      c.label = tgt.outputs[oi] ?? c.label;
      oi += 1;
    }
  }
  inputValues = nextInputValues;
}

// ---------------------------------------------------------------------------
// Public / shared API (consumed by tutor.js and index.html)
// ---------------------------------------------------------------------------

/** Return a deep copy of the live circuit (callers must not mutate internals). */
export function getCircuit() {
  return JSON.parse(JSON.stringify(circuit));
}

/** Replace the live circuit wholesale (e.g. load a saved design). Triggers a refresh. */
export function setCircuit(next) {
  circuit = {
    components: Array.isArray(next?.components) ? next.components.map((c) => ({ ...c })) : [],
    wires: Array.isArray(next?.wires) ? next.wires.map((w) => ({ ...w })) : [],
  };
  // Reset switch state, defaulting every INPUT to 0.
  inputValues = {};
  for (const c of circuit.components) {
    if (c.type === 'INPUT') inputValues[c.label] = inputValues[c.label] ?? 0;
  }
  applyLevelLabels();
  pendingWireFrom = null;
  reseedSequences();
  if (mounted) renderAll();
  notifyChange();
}

/** Clear the board completely. */
export function clearCircuit() {
  setCircuit({ components: [], wires: [] });
}

/**
 * Register a change listener. The callback receives a snapshot object:
 *   { circuit, inputValues, evaluation, truthTable, verilog, solvedByMachine, level }
 * Returns an unsubscribe function.
 */
export function onCircuitChange(cb) {
  if (typeof cb !== 'function') return () => {};
  changeListeners.add(cb);
  // Fire once immediately so late subscribers get current state.
  try { cb(snapshot()); } catch (_) { /* ignore listener errors */ }
  return () => changeListeners.delete(cb);
}

/** Set the active level (called by tutor.js when progressing). Re-grades the board. */
export function setLevel(level) {
  currentLevel = level || null;
  applyLevelLabels();
  if (mounted) {
    renderPalette();
    renderAll();
  }
  notifyChange();
}

/** Read the current level. */
export function getLevel() {
  return currentLevel;
}

/** Current INPUT switch map (copy). */
export function getInputValues() {
  return { ...inputValues };
}

/** Convenience: latest computed Verilog string. */
export function getVerilog() {
  return safeVerilog();
}

/** Convenience: latest truth table of the live circuit. */
export function getTruthTable() {
  return safeTruthTable();
}

/** Convenience: latest solved-by-machine boolean against the active level target. */
export function isSolvedByMachine() {
  return computeSolved();
}

/**
 * Build the POST /tutor request body exactly as the server expects.
 * tutor.js calls this so the request shape stays owned by board.js.
 */
export function buildTutorRequest(userMessage = null, history = []) {
  const level = currentLevel
    ? {
        id: currentLevel.id,
        title: currentLevel.title,
        goal: currentLevel.goal,
        target: currentLevel.target ?? null,
      }
    : { id: null, title: '', goal: '', target: null };
  return {
    level,
    board: getCircuit(),
    truthTable: safeTruthTable(),
    solvedByMachine: computeSolved(),
    userMessage,
    history: Array.isArray(history) ? history : [],
  };
}

// ---------------------------------------------------------------------------
// Safe wrappers around the sibling modules (never let a sim/HDL error break the UI)
// ---------------------------------------------------------------------------

function safeEvaluate() {
  try {
    const res = evaluate(circuit, { ...inputValues });
    return res && typeof res === 'object' ? res : { outputs: {}, signals: {} };
  } catch (err) {
    return { outputs: {}, signals: {}, error: String(err?.message || err) };
  }
}

function safeTruthTable() {
  try {
    const tt = truthTable(circuit);
    return tt && typeof tt === 'object' ? tt : { inputs: [], outputs: [], rows: [] };
  } catch (_) {
    return { inputs: [], outputs: [], rows: [] };
  }
}

function safeVerilog() {
  try {
    return toVerilog(circuit, 'user_circuit');
  } catch (err) {
    return `// (verilog unavailable: ${String(err?.message || err)})`;
  }
}

// ---------------------------------------------------------------------------
// solvedByMachine: compare live truth table to the level target
// ---------------------------------------------------------------------------

function tablesEqual(a, b) {
  if (!a || !b) return false;
  if (!arrEq(a.inputs, b.inputs)) return false;
  if (!arrEq(a.outputs, b.outputs)) return false;
  if (!Array.isArray(a.rows) || !Array.isArray(b.rows)) return false;
  if (a.rows.length !== b.rows.length) return false;
  // Order-independent comparison keyed on the input vector.
  const key = (row) => (row.in || []).join('');
  const mapB = new Map(b.rows.map((r) => [key(r), (r.out || []).join('')]));
  for (const r of a.rows) {
    const k = key(r);
    if (!mapB.has(k)) return false;
    if (mapB.get(k) !== (r.out || []).join('')) return false;
  }
  return true;
}

function arrEq(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function computeSolved() {
  const target = currentLevel?.target;
  if (!target) return false; // sequential / open levels are never auto-graded combinationally
  const tt = safeTruthTable();
  return tablesEqual(tt, target);
}

// ---------------------------------------------------------------------------
// Change propagation
// ---------------------------------------------------------------------------

function snapshot() {
  return {
    circuit: getCircuit(),
    inputValues: { ...inputValues },
    evaluation: safeEvaluate(),
    truthTable: safeTruthTable(),
    verilog: safeVerilog(),
    solvedByMachine: computeSolved(),
    level: currentLevel,
  };
}

function notifyChange() {
  const snap = snapshot();
  for (const cb of changeListeners) {
    try { cb(snap); } catch (_) { /* a broken listener must not break the board */ }
  }
}

// Call after any mutation: redraw the live evaluation, verilog, status, then notify.
function changed() {
  if (mounted) {
    paintEvaluation();
    paintVerilog();
    paintStatus();
  }
  notifyChange();
}

// ---------------------------------------------------------------------------
// Mounting / DOM resolution
// ---------------------------------------------------------------------------

/**
 * Mount the board into the DOM. Expects the elements created by index.html:
 *   #palette, #board, #wire-layer (svg), #component-layer, #verilog-code, #board-status
 * Safe to call once after DOMContentLoaded. Returns the shared API for convenience.
 */
export function mount(opts = {}) {
  dom.root = byId(opts.boardId || 'board');
  dom.svg = byId(opts.wireLayerId || 'wire-layer');
  dom.comps = byId(opts.componentLayerId || 'component-layer');
  dom.palette = byId(opts.paletteId || 'palette');
  dom.verilog = byId(opts.verilogId || 'verilog-code');
  dom.status = byId(opts.statusId || 'board-status');

  if (!dom.root || !dom.comps) {
    // Nothing to attach to; bail quietly so importing this module never throws.
    return api;
  }

  mounted = true;
  wireBoardDropTargets();
  renderPalette();
  renderAll();
  notifyChange();
  return api;
}

function byId(id) {
  return typeof document !== 'undefined' ? document.getElementById(id) : null;
}

// ---------------------------------------------------------------------------
// Palette rendering + drag source
// ---------------------------------------------------------------------------

// All possible types in display order.
const ALL_TYPES = ['INPUT', 'OUTPUT', 'AND', 'OR', 'NOT', 'XOR', 'CLOCK', 'DFF'];

function paletteTypes() {
  const allowed = currentLevel?.palette;
  if (Array.isArray(allowed) && allowed.length) {
    return ALL_TYPES.filter((t) => allowed.includes(t));
  }
  return ALL_TYPES;
}

function renderPalette() {
  if (!dom.palette) return;
  dom.palette.innerHTML = '';
  for (const type of paletteTypes()) {
    const item = document.createElement('div');
    item.className = 'palette-item';
    item.id = `palette-${type}`;
    item.dataset.type = type;
    item.draggable = true;
    item.textContent = labelFor(type);
    item.title = `Drag a ${type} onto the board`;
    item.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/chiptutor-type', type);
      e.dataTransfer.setData('text/plain', type);
      e.dataTransfer.effectAllowed = 'copy';
    });
    // Also support a plain click to drop into the board center (touch / no-DnD fallback).
    item.addEventListener('dblclick', () => {
      addComponent(type, BOX_W + 20, BOX_H + 20);
    });
    dom.palette.appendChild(item);
  }
}

function labelFor(type) {
  return GLYPH[type] ? `${type}` : type;
}

// ---------------------------------------------------------------------------
// Board drop target (palette -> board)
// ---------------------------------------------------------------------------

function wireBoardDropTargets() {
  if (!dom.root) return;
  dom.root.addEventListener('dragover', (e) => {
    // Only accept our palette payload.
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  dom.root.addEventListener('drop', (e) => {
    e.preventDefault();
    const type =
      e.dataTransfer.getData('text/chiptutor-type') ||
      e.dataTransfer.getData('text/plain');
    if (!type || !PORTS[type]) return;
    const { x, y } = boardPoint(e);
    addComponent(type, x - BOX_W / 2, y - BOX_H / 2);
  });
  // Clicking empty board space cancels a pending wire.
  dom.root.addEventListener('click', (e) => {
    if (e.target === dom.root || e.target === dom.svg) cancelPendingWire();
  });
}

// Convert a pointer event to board-local coordinates.
function boardPoint(e) {
  const rect = dom.root.getBoundingClientRect();
  return {
    x: clamp(e.clientX - rect.left, 0, rect.width),
    y: clamp(e.clientY - rect.top, 0, rect.height),
  };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

// ---------------------------------------------------------------------------
// Component lifecycle
// ---------------------------------------------------------------------------

function addComponent(type, x, y) {
  const comp = {
    id: nextCompId(),
    type,
    label: type === 'INPUT' || type === 'OUTPUT' ? freshLabel(type) : type.toLowerCase(),
    x: Math.round(x),
    y: Math.round(y),
  };
  circuit.components.push(comp);
  if (type === 'INPUT') inputValues[comp.label] = 0;
  applyLevelLabels();
  renderAll();
  changed();
  return comp;
}

function removeComponent(id) {
  const comp = circuit.components.find((c) => c.id === id);
  circuit.components = circuit.components.filter((c) => c.id !== id);
  // Drop any wire touching this component.
  circuit.wires = circuit.wires.filter((w) => w.from.comp !== id && w.to.comp !== id);
  if (comp?.type === 'INPUT') delete inputValues[comp.label];
  applyLevelLabels();
  // Re-render fully (wires changed).
  renderAll();
  changed();
}

// ---------------------------------------------------------------------------
// Full render
// ---------------------------------------------------------------------------

function renderAll() {
  if (!mounted) return;
  // Components
  dom.comps.innerHTML = '';
  for (const comp of circuit.components) renderComponent(comp);
  // Wires
  paintWires();
  // Live state
  paintEvaluation();
  paintVerilog();
  paintStatus();
}

function renderComponent(comp) {
  const el = document.createElement('div');
  el.className = `component component-${comp.type.toLowerCase()}`;
  el.id = `comp-${comp.id}`;
  el.dataset.compId = comp.id;
  el.style.left = `${comp.x}px`;
  el.style.top = `${comp.y}px`;
  el.style.width = `${BOX_W}px`;
  el.style.height = `${BOX_H}px`;

  // Title / body
  const body = document.createElement('div');
  body.className = 'component-body';
  body.textContent = bodyText(comp);
  el.appendChild(body);

  // INPUT switch toggle
  if (comp.type === 'INPUT') {
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'input-switch';
    sw.id = `switch-${comp.id}`;
    sw.textContent = inputValues[comp.label] ? '1' : '0';
    sw.dataset.on = inputValues[comp.label] ? '1' : '0';
    sw.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleInput(comp);
    });
    el.appendChild(sw);
  }

  // OUTPUT bulb
  if (comp.type === 'OUTPUT') {
    const bulb = document.createElement('div');
    bulb.className = 'bulb';
    bulb.id = `bulb-${comp.id}`;
    el.appendChild(bulb);
  }

  // Delete handle
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'component-delete';
  del.title = 'Remove';
  del.textContent = '×';
  del.addEventListener('click', (e) => {
    e.stopPropagation();
    removeComponent(comp.id);
  });
  el.appendChild(del);

  // Ports
  appendPorts(el, comp);

  // Drag-to-reposition
  enableDragMove(el, comp);

  dom.comps.appendChild(el);
}

function bodyText(comp) {
  if (comp.type === 'INPUT' || comp.type === 'OUTPUT') {
    return `${comp.label}`;
  }
  return GLYPH[comp.type] ? comp.type : comp.type;
}

// ---------------------------------------------------------------------------
// Ports: rendering + click-to-wire
// ---------------------------------------------------------------------------

// Returns {x,y} of a port relative to the board (for drawing wires).
function portPosition(comp, kind, name) {
  const ports = PORTS[comp.type];
  if (kind === 'out') {
    const list = ports.out;
    const idx = Math.max(0, list.indexOf(name));
    const n = list.length || 1;
    return {
      x: comp.x + BOX_W,
      y: comp.y + ((idx + 1) * BOX_H) / (n + 1),
    };
  }
  const list = ports.in;
  const idx = Math.max(0, list.indexOf(name));
  const n = list.length || 1;
  return {
    x: comp.x,
    y: comp.y + ((idx + 1) * BOX_H) / (n + 1),
  };
}

function appendPorts(el, comp) {
  const ports = PORTS[comp.type];
  ports.in.forEach((name, idx) => {
    el.appendChild(makePortDot(comp, 'in', name, idx, ports.in.length));
  });
  ports.out.forEach((name, idx) => {
    el.appendChild(makePortDot(comp, 'out', name, idx, ports.out.length));
  });
}

function makePortDot(comp, kind, name, idx, count) {
  const dot = document.createElement('div');
  dot.className = `port port-${kind}`;
  dot.id = `port-${comp.id}-${name}`;
  dot.dataset.compId = comp.id;
  dot.dataset.port = name;
  dot.dataset.kind = kind;
  dot.title = `${comp.type}.${name}`;
  // Position relative to the component box.
  const top = ((idx + 1) * BOX_H) / (count + 1);
  dot.style.top = `${top}px`;
  if (kind === 'out') dot.style.left = `${BOX_W}px`;
  else dot.style.left = '0px';
  dot.addEventListener('click', (e) => {
    e.stopPropagation();
    onPortClick(comp.id, kind, name);
  });
  return dot;
}

// Click-port-to-port wiring: first click selects an output (source),
// second click selects an input (sink). Order-tolerant.
function onPortClick(compId, kind, port) {
  if (!pendingWireFrom) {
    // Start from any port; we normalize direction on completion.
    pendingWireFrom = { comp: compId, port, kind };
    markPortPending(compId, port, true);
    return;
  }

  // Clicking the same port again cancels.
  if (pendingWireFrom.comp === compId && pendingWireFrom.port === port) {
    cancelPendingWire();
    return;
  }

  const a = pendingWireFrom;
  const b = { comp: compId, port, kind };

  // Determine source (out) and sink (in).
  let src;
  let sink;
  if (a.kind === 'out' && b.kind === 'in') { src = a; sink = b; }
  else if (a.kind === 'in' && b.kind === 'out') { src = b; sink = a; }
  else {
    // Two outputs or two inputs — invalid. Restart pending from the new port.
    cancelPendingWire();
    pendingWireFrom = { comp: compId, port, kind };
    markPortPending(compId, port, true);
    flashStatus('Connect an output port to an input port.');
    return;
  }

  addWire(src, sink);
  cancelPendingWire();
}

function addWire(src, sink) {
  // No self-loops on the same component port pair already wired identically.
  // Enforce single driver per input: remove an existing wire into this sink.
  circuit.wires = circuit.wires.filter(
    (w) => !(w.to.comp === sink.comp && w.to.port === sink.port),
  );
  const wire = {
    id: nextWireId(),
    from: { comp: src.comp, port: src.port },
    to: { comp: sink.comp, port: sink.port },
  };
  circuit.wires.push(wire);
  paintWires();
  changed();
  return wire;
}

function removeWire(id) {
  circuit.wires = circuit.wires.filter((w) => w.id !== id);
  paintWires();
  changed();
}

function markPortPending(compId, port, on) {
  const dot = byId(`port-${compId}-${port}`);
  if (dot) dot.classList.toggle('port-pending', !!on);
}

function cancelPendingWire() {
  if (pendingWireFrom) {
    markPortPending(pendingWireFrom.comp, pendingWireFrom.port, false);
  }
  pendingWireFrom = null;
}

// ---------------------------------------------------------------------------
// Wire painting (SVG)
// ---------------------------------------------------------------------------

const SVG_NS = 'http://www.w3.org/2000/svg';

function paintWires() {
  if (!dom.svg) return;
  dom.svg.innerHTML = '';
  const evalRes = safeEvaluate();
  const signals = evalRes.signals || {};
  for (const w of circuit.wires) {
    const fromComp = circuit.components.find((c) => c.id === w.from.comp);
    const toComp = circuit.components.find((c) => c.id === w.to.comp);
    if (!fromComp || !toComp) continue;
    const p1 = portPosition(fromComp, 'out', w.from.port);
    const p2 = portPosition(toComp, 'in', w.to.port);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', wirePath(p1, p2));
    const live = signals[w.id];
    path.setAttribute(
      'class',
      `wire ${live === 1 ? 'wire-hot' : live === 0 ? 'wire-cold' : 'wire-unknown'}`,
    );
    path.id = `wire-${w.id}`;
    path.dataset.wireId = w.id;
    // Right-click / double-click a wire to delete it.
    path.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      removeWire(w.id);
    });
    dom.svg.appendChild(path);
  }
}

// A smooth cubic Bezier from output to input.
function wirePath(p1, p2) {
  const dx = Math.max(30, Math.abs(p2.x - p1.x) / 2);
  return `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${p2.x - dx} ${p2.y}, ${p2.x} ${p2.y}`;
}

// ---------------------------------------------------------------------------
// Drag-to-reposition components
// ---------------------------------------------------------------------------

function enableDragMove(el, comp) {
  let startX = 0;
  let startY = 0;
  let origX = 0;
  let origY = 0;
  let dragging = false;

  const onPointerDown = (e) => {
    // Ignore drags that start on interactive children (ports, switch, delete).
    if (
      e.target.classList.contains('port') ||
      e.target.classList.contains('input-switch') ||
      e.target.classList.contains('component-delete')
    ) {
      return;
    }
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    origX = comp.x;
    origY = comp.y;
    el.classList.add('dragging');
    el.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  };

  const onPointerMove = (e) => {
    if (!dragging) return;
    const rect = dom.root.getBoundingClientRect();
    let nx = origX + (e.clientX - startX);
    let ny = origY + (e.clientY - startY);
    nx = clamp(nx, 0, rect.width - BOX_W);
    ny = clamp(ny, 0, rect.height - BOX_H);
    comp.x = Math.round(nx);
    comp.y = Math.round(ny);
    el.style.left = `${comp.x}px`;
    el.style.top = `${comp.y}px`;
    paintWires(); // wires follow the moving box
  };

  const onPointerUp = (e) => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    el.releasePointerCapture?.(e.pointerId);
    changed(); // persist new position into circuit + notify
  };

  el.addEventListener('pointerdown', onPointerDown);
  el.addEventListener('pointermove', onPointerMove);
  el.addEventListener('pointerup', onPointerUp);
  el.addEventListener('pointercancel', onPointerUp);
}

// ---------------------------------------------------------------------------
// INPUT switches
// ---------------------------------------------------------------------------

function toggleInput(comp) {
  inputValues[comp.label] = inputValues[comp.label] ? 0 : 1;
  const sw = byId(`switch-${comp.id}`);
  if (sw) {
    sw.textContent = inputValues[comp.label] ? '1' : '0';
    sw.dataset.on = inputValues[comp.label] ? '1' : '0';
  }
  changed();
}

/** Programmatic switch setter (handy for tests / tutor demos). */
export function setInput(label, value) {
  if (!(label in inputValues)) return;
  inputValues[label] = value ? 1 : 0;
  const comp = circuit.components.find((c) => c.type === 'INPUT' && c.label === label);
  if (comp) {
    const sw = byId(`switch-${comp.id}`);
    if (sw) {
      sw.textContent = inputValues[label] ? '1' : '0';
      sw.dataset.on = inputValues[label] ? '1' : '0';
    }
  }
  changed();
}

// ---------------------------------------------------------------------------
// Live evaluation paint: bulbs + wire colors
// ---------------------------------------------------------------------------

function paintEvaluation() {
  if (!mounted) return;
  const res = safeEvaluate();
  const outputs = res.outputs || {};

  // Bulbs
  for (const comp of circuit.components) {
    if (comp.type !== 'OUTPUT') continue;
    const bulb = byId(`bulb-${comp.id}`);
    if (!bulb) continue;
    const lit = outputs[comp.label] === 1;
    bulb.classList.toggle('lit', lit);
    bulb.classList.toggle('unlit', !lit);
  }

  // Wires reflect signal values.
  paintWires();
}

// ---------------------------------------------------------------------------
// Verilog + status paint
// ---------------------------------------------------------------------------

function paintVerilog() {
  if (!dom.verilog) return;
  dom.verilog.textContent = safeVerilog();
}

function paintStatus() {
  if (!dom.status) return;
  const res = safeEvaluate();
  if (res.error) {
    dom.status.textContent = `⚠ ${res.error}`;
    dom.status.dataset.state = 'error';
    return;
  }
  if (!currentLevel) {
    dom.status.textContent = 'Sandbox';
    dom.status.dataset.state = 'idle';
    return;
  }
  if (!currentLevel.target) {
    dom.status.textContent = `${currentLevel.title} — explore freely`;
    dom.status.dataset.state = 'open';
    return;
  }
  const solved = computeSolved();
  dom.status.textContent = solved ? '✓ Solved! Ask the tutor to advance.' : 'Not solved yet';
  dom.status.dataset.state = solved ? 'solved' : 'unsolved';
}

let statusFlashTimer = null;
function flashStatus(msg) {
  if (!dom.status) return;
  dom.status.textContent = msg;
  dom.status.dataset.state = 'warn';
  if (statusFlashTimer) clearTimeout(statusFlashTimer);
  statusFlashTimer = setTimeout(() => paintStatus(), 2500);
}

// ---------------------------------------------------------------------------
// Aggregated API object (so callers can `import * as Board` or destructure)
// ---------------------------------------------------------------------------

export const api = {
  mount,
  getCircuit,
  setCircuit,
  clearCircuit,
  onCircuitChange,
  setLevel,
  getLevel,
  getInputValues,
  setInput,
  getVerilog,
  getTruthTable,
  isSolvedByMachine,
  buildTutorRequest,
};

export default api;
