# ChipTutor — Build Contract

This contract is binding. Every developer working on this project MUST follow it verbatim.

PROJECT: a LOCAL, zero-runtime-dependency web app that teaches digital logic / chip design.
Project root (absolute, use forward slashes in the Write tool): c:/Users/Omar/Desktop/turkey/chiptutor
Target OS: Windows. Node and npm are installed. Icarus Verilog is at C:/iverilog/bin (iverilog.exe, vvp.exe).
The 'claude' CLI (Claude Code v2.1.77) is installed and on PATH; it authenticates via the user's subscription.

MODULE SYSTEM: ES Modules everywhere. package.json must contain { "type": "module" }. NO npm dependencies — use only Node built-ins (http, fs, path, child_process, url) and the browser. Tests use the built-in node:test + node:assert/strict run via "node --test".

CENTRAL DATA STRUCTURE — a "circuit" is a plain JSON object:
{
  components: [
    { id:"c1", type:"INPUT"|"OUTPUT"|"AND"|"OR"|"NOT"|"XOR"|"CLOCK"|"DFF", label:"a", x:120, y:80 }
  ],
  wires: [
    { id:"w1", from:{ comp:"c1", port:"out" }, to:{ comp:"c3", port:"in0" } }
  ]
}
PORTS per type:
  INPUT  -> outputs: ["out"]; no inputs. 'label' is the signal name (e.g. "a").
  OUTPUT -> inputs: ["in0"]; no outputs. 'label' is the signal name (e.g. "y").
  NOT    -> inputs: ["in0"]; outputs: ["out"].
  AND/OR/XOR -> inputs: ["in0","in1"]; outputs: ["out"].
  CLOCK  -> outputs: ["out"]; no inputs.
  DFF    -> inputs: ["in0"(=D),"clk"]; outputs: ["out"(=Q)].

simulator.js (ESM) MUST export:
  - evaluate(circuit, inputValues) -> { outputs:{label:0|1}, signals:{wireId:0|1}, error?:string }
      inputValues: map of INPUT label -> 0|1. Combinational evaluation in topological order.
      If a combinational cycle exists (ignoring DFF/CLOCK feedback), return { error:"combinational cycle" }.
  - truthTable(circuit) -> { inputs:[labels sorted], outputs:[labels sorted], rows:[{ in:[0|1...], out:[0|1...] }] }
      Enumerate ALL input combinations (guard: if inputs.length > 8, only enumerate first 8 / cap rows at 256).
      Combinational only. (Levels with DFF/CLOCK won't be graded by truthTable.)
  - stepClock(circuit, state, inputValues) -> { state, outputs }   // sequential: on rising clock, Q<=D. 'state' maps DFF id -> 0|1.

hdl.js (ESM) MUST export:
  - toVerilog(circuit, moduleName="user_circuit") -> string  // MUST compile under iverilog.
      INPUT labels -> module inputs; OUTPUT labels -> module outputs; gates -> 'assign' with fresh wire names;
      DFF -> 'reg' + always @(posedge clk) q <= d;  CLOCK -> the 'clk' input. Deterministic, stable naming.

THE BACKEND BRIDGE — server.js (Node http, port from env PORT or 5179):
  - Serves the ./public folder statically (index.html at "/").
  - POST /tutor : request body JSON =
      { level:{id,title,goal,target}, board:circuit, truthTable:{...}, solvedByMachine:boolean, userMessage:string|null, history:[{role,content}] }
    It builds a prompt = SOCRATIC SYSTEM PROMPT + level + serialized board + truth table + user message,
    then spawns the claude CLI:  spawn('claude', ['-p','--output-format','json'], { shell:true })  and writes the prompt to the child's stdin (avoids arg-length limits). 'shell:true' is required on Windows so the 'claude' .cmd shim resolves.
    'claude --output-format json' prints an envelope object whose ".result" field is a STRING containing the model's reply. Parse stdout as JSON, take .result, then extract the tutor JSON object from it (it may be fenced in code ticks — strip fences, JSON.parse).
  - TUTOR RESPONSE returned to the browser (always this shape):
      { message:string, kind:"challenge"|"hint"|"verdict"|"explanation", solved:boolean, advanceTo:string|null }
  - Robustness: if claude errors/times out (>30s) OR its output won't parse after ONE retry (retry nudge: "Return ONLY a valid JSON object.") return a graceful fallback: { message:"(tutor is offline — keep building, I'll catch up)", kind:"hint", solved:false, advanceTo:null } with HTTP 200.
  - SOCRATIC SYSTEM PROMPT (embed verbatim, the app's teaching personality): one idea per turn; end with exactly ONE question or instruction; max ~5 lines; never dump code unless asked; the MACHINE already graded correctness via 'solvedByMachine' so do NOT re-derive logic — if solvedByMachine is true, confirm warmly and set solved:true and advanceTo:<next level id>; if false, give ONE Socratic hint, solved:false. North star: lead the learner toward understanding Verilog/HDL and chip design.

RELIABILITY DECISION: the SIMULATOR (client) is the source of truth for correctness. The browser compares the circuit's truthTable to the level's target table; that boolean is 'solvedByMachine'. Claude only teaches; it never grades logic itself.

CURRICULUM — curriculum.json: an ordered array of levels. Each level:
  { id, title, goal, palette:[component types unlocked], target: { inputs:[labels], outputs:[labels], rows:[{in:[],out:[]}] } | null }
  v1 levels (chips-first):
   1 single-gate ("light the bulb when the switch is on": INPUT->OUTPUT)
   2 AND   3 XOR   4 half-adder (inputs a,b; outputs sum,carry)   5 OR/NOT mix
   6 clock+register intro (target:null, sequential)   7 counter idea (target:null)   8 "read the Verilog" (target:null)
  target rows for 1-5 are combinational truth tables.

FRONTEND public/:
  index.html  -> loads style.css and <script type="module" src="...">; layout: left palette, center board (SVG for wires + absolutely-positioned divs for components), right side split into TUTOR chat (top) and VERILOG panel (bottom, live).
  board.js    -> drag from palette to board, drag to reposition, click-port-to-port to draw wires, flip INPUT switches, render bulbs lit/unlit using simulator.evaluate. Maintains the 'circuit' object. On change: recompute truthTable, compare to level.target -> solvedByMachine, refresh Verilog via hdl.toVerilog, and expose a "Check / Ask tutor" button that POSTs /tutor and renders the reply in the chat. Imports simulator.js and hdl.js.
  tutor.js    -> chat panel rendering + fetch('/tutor',...) helper + level progression (loads curriculum.json).
  style.css   -> clean, game-like, readable.

TEST FILES (test/, node:test):
  simulator.test.js -> AND/OR/NOT/XOR truth tables, half-adder, combinational-cycle detection.
  hdl.test.js       -> assert toVerilog output for a known circuit contains expected lines.
  bridge.test.js    -> import the prompt-building + claude-output-parsing helpers from server.js (server.js MUST export these pure helpers, e.g. buildPrompt(req) and parseClaudeOutput(stdout)) and test them with MOCK strings (do NOT spawn real claude in tests). Cover the fenced-JSON and malformed cases.
NOTE for server.js: export buildPrompt(req) and parseClaudeOutput(stdoutString) as named exports so bridge.test.js can unit-test them without network/subprocess. Guard the http server startup behind 'if (import.meta.url === ...main...)' style check so importing the module in tests does NOT start a listening server.
