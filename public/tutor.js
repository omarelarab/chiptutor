// tutor.js — chat panel, curriculum/level progression, and the /tutor bridge.
//
// COORDINATION WITH board.js
// board.js is a pure ESM module exporting named functions + a default `api` object.
// It does NOT auto-mount and does NOT touch the global scope, so THIS module is the
// app entry point: it imports the board API, mounts it into the DOM, subscribes to
// board changes, and delegates ownership of board-side concerns to board.js:
//
//   board.mount()                         -> attach to #board/#palette/etc.
//   board.onCircuitChange(cb)             -> cb(snapshot) on every board change
//   board.setLevel(level)                 -> reconfigure palette + re-grade for a level
//   board.buildTutorRequest(msg, history) -> exact POST /tutor body (board owns the shape)
//   board.isSolvedByMachine()             -> boolean vs. level.target
//   board.getCircuit()/getTruthTable()/getVerilog()
//
// snapshot (from onCircuitChange) =
//   { circuit, inputValues, evaluation, truthTable, verilog, solvedByMachine, level }
//
// The simulator (via board.js) is the source of truth for correctness; the tutor only
// teaches. We pass solvedByMachine to the server so Claude confirms rather than re-derives.

import * as Board from './board.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let levels = [];          // loaded from curriculum.json
let currentIndex = 0;     // index into `levels`
let history = [];         // [{ role:"user"|"assistant", content:string }]
let asking = false;       // guard against concurrent /tutor calls
let lastSolved = false;   // last solvedByMachine seen from the board

// ---------------------------------------------------------------------------
// DOM handles
// ---------------------------------------------------------------------------
const el = {
  levelIndex: document.getElementById('level-index'),
  levelTitle: document.getElementById('level-title'),
  levelGoal: document.getElementById('level-goal'),
  solveBadge: document.getElementById('solve-badge'),
  solveLabel: document.querySelector('#solve-badge .solve-label'),
  prevBtn: document.getElementById('prev-level'),
  nextBtn: document.getElementById('next-level'),
  chatLog: document.getElementById('chat-log'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
  sendBtn: document.getElementById('send-btn'),
  checkBtn: document.getElementById('check-btn'),
  tutorStatus: document.getElementById('tutor-status'),
  boardEmpty: document.getElementById('board-empty'),
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function currentLevel() {
  return levels[currentIndex] || null;
}

function findIndexById(id) {
  return levels.findIndex((l) => String(l.id) === String(id));
}

function setStatus(text, state /* idle|thinking|error */) {
  if (!el.tutorStatus) return;
  el.tutorStatus.textContent = text;
  el.tutorStatus.dataset.state = state || 'idle';
}

// ---------------------------------------------------------------------------
// Chat rendering
// ---------------------------------------------------------------------------
// roles in the log: "user", "tutor" (assistant), "system"
function appendMessage(role, text, kind) {
  if (!el.chatLog) return null;
  const wrap = document.createElement('div');
  wrap.className = `msg msg-${role}`;
  if (kind) wrap.dataset.kind = kind;

  const who = document.createElement('div');
  who.className = 'msg-who';
  who.textContent = role === 'user' ? 'You' : role === 'tutor' ? 'Tutor' : '•';

  const body = document.createElement('div');
  body.className = 'msg-body';
  body.textContent = text; // textContent => no HTML injection

  if (kind && role === 'tutor') {
    body.appendChild(document.createElement('br'));
    const tag = document.createElement('span');
    tag.className = `kind-tag kind-${kind}`;
    tag.textContent = kind;
    body.appendChild(tag);
  }

  wrap.appendChild(who);
  wrap.appendChild(body);
  el.chatLog.appendChild(wrap);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
  return wrap;
}

function showTyping() {
  if (!el.chatLog) return { remove() {} };
  const wrap = document.createElement('div');
  wrap.className = 'msg msg-tutor msg-typing';

  const who = document.createElement('div');
  who.className = 'msg-who';
  who.textContent = 'Tutor';

  const body = document.createElement('div');
  body.className = 'msg-body';
  const typing = document.createElement('span');
  typing.className = 'typing';
  for (let i = 0; i < 3; i += 1) typing.appendChild(document.createElement('i'));
  body.appendChild(typing);

  wrap.appendChild(who);
  wrap.appendChild(body);
  el.chatLog.appendChild(wrap);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
  return wrap;
}

// ---------------------------------------------------------------------------
// Level rendering + progression
// ---------------------------------------------------------------------------
function renderLevel() {
  const lvl = currentLevel();
  if (!lvl) return;

  if (el.levelIndex) el.levelIndex.textContent = `Level ${lvl.id}`;
  if (el.levelTitle) el.levelTitle.textContent = lvl.title || `Level ${lvl.id}`;
  if (el.levelGoal) el.levelGoal.textContent = lvl.goal || '';

  if (el.prevBtn) el.prevBtn.disabled = currentIndex <= 0;
  if (el.nextBtn) el.nextBtn.disabled = currentIndex >= levels.length - 1;

  // Hand the level to the board so it reconfigures its palette + re-grades.
  try {
    Board.setLevel(lvl);
  } catch (e) {
    console.warn('Board.setLevel failed:', e);
  }

  refreshSolveBadge();
}

function refreshSolveBadge() {
  if (!el.solveBadge) return;
  const lvl = currentLevel();
  const hasTarget = !!(lvl && lvl.target);
  let solved = false;
  try {
    solved = hasTarget && Board.isSolvedByMachine();
  } catch {
    solved = false;
  }
  lastSolved = solved;

  if (!hasTarget) {
    el.solveBadge.dataset.solved = 'free';
    if (el.solveLabel) el.solveLabel.textContent = 'Free build';
  } else {
    el.solveBadge.dataset.solved = String(solved);
    if (el.solveLabel) el.solveLabel.textContent = solved ? 'Solved!' : 'Not solved yet';
  }
}

function goToIndex(idx) {
  const next = Math.max(0, Math.min(levels.length - 1, idx));
  if (next === currentIndex && el.chatLog && el.chatLog.children.length) return;
  currentIndex = next;
  history = []; // fresh conversation per level
  if (el.chatLog) el.chatLog.innerHTML = '';
  renderLevel();
  greetForLevel();
}

function goToLevel(id) {
  const idx = findIndexById(id);
  if (idx >= 0) goToIndex(idx);
}

function greetForLevel() {
  const lvl = currentLevel();
  if (!lvl) return;
  const intro = lvl.target
    ? `Level ${lvl.id}: ${lvl.title}. ${lvl.goal} Build it on the board, then hit "Check / Ask tutor".`
    : `Level ${lvl.id}: ${lvl.title}. ${lvl.goal} This is a free-build level — explore, then ask me anything.`;
  appendMessage('tutor', intro, 'challenge');
}

// ---------------------------------------------------------------------------
// The /tutor bridge
// ---------------------------------------------------------------------------
function buildRequest(userMessage) {
  // board.js owns the exact request shape; delegate to it. Fall back defensively.
  try {
    return Board.buildTutorRequest(userMessage ?? null, history.slice(-20));
  } catch (e) {
    console.warn('Board.buildTutorRequest failed, using local fallback:', e);
    const lvl = currentLevel() || {};
    return {
      level: { id: lvl.id ?? null, title: lvl.title ?? '', goal: lvl.goal ?? '', target: lvl.target ?? null },
      board: { components: [], wires: [] },
      truthTable: null,
      solvedByMachine: lastSolved,
      userMessage: userMessage ?? null,
      history: history.slice(-20),
    };
  }
}

async function askTutor(userMessage) {
  if (asking) return null;
  asking = true;
  if (el.checkBtn) el.checkBtn.disabled = true;
  if (el.sendBtn) el.sendBtn.disabled = true;
  setStatus('Thinking…', 'thinking');

  const msg = userMessage != null ? String(userMessage).trim() : null;
  if (msg) {
    appendMessage('user', msg);
    history.push({ role: 'user', content: msg });
  }

  const typing = showTyping();
  let reply;
  try {
    const res = await fetch('/tutor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildRequest(msg)),
    });
    // Server promises HTTP 200 + valid shape even on internal failure (graceful fallback).
    reply = await res.json();
  } catch (err) {
    console.warn('askTutor fetch failed:', err);
    reply = {
      message: "(tutor is offline — keep building, I'll catch up)",
      kind: 'hint',
      solved: false,
      advanceTo: null,
    };
  } finally {
    typing.remove();
  }

  reply = normalizeReply(reply);
  appendMessage('tutor', reply.message, reply.kind);
  history.push({ role: 'assistant', content: reply.message });

  setStatus('Ready', 'idle');
  asking = false;
  if (el.checkBtn) el.checkBtn.disabled = false;
  if (el.sendBtn) el.sendBtn.disabled = false;

  // Progression: only advance when the tutor confirms solved AND names a next level.
  if (reply.solved && reply.advanceTo != null) {
    handleAdvance(reply.advanceTo);
  }
  return reply;
}

function normalizeReply(r) {
  return {
    message:
      r && typeof r.message === 'string' && r.message.trim()
        ? r.message
        : "(tutor is offline — keep building, I'll catch up)",
    kind: ['challenge', 'hint', 'verdict', 'explanation'].includes(r && r.kind) ? r.kind : 'hint',
    solved: !!(r && r.solved),
    advanceTo: r && r.advanceTo != null ? r.advanceTo : null,
  };
}

function handleAdvance(advanceTo) {
  const idx = findIndexById(advanceTo);
  if (idx < 0) {
    appendMessage('tutor', "🎉 That's the whole curriculum for now. Nice work!", 'verdict');
    return;
  }
  // Let the learner read the verdict, then advance ONLY when they click.
  appendContinueButton(idx);
}

// A clickable "Continue →" call-to-action in the chat. The verdict message
// stays on screen until the learner chooses to move on (no auto-jump).
function appendContinueButton(idx) {
  if (!el.chatLog) return;
  // Don't stack duplicates if the learner re-checks an already-solved level.
  const existing = el.chatLog.querySelector('.continue-cta');
  if (existing) existing.remove();

  const nextTitle = levels[idx] && levels[idx].title ? levels[idx].title : 'next level';
  const wrap = document.createElement('div');
  wrap.className = 'msg msg-system continue-cta';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'continue-btn';
  btn.textContent = `Continue to: ${nextTitle} →`;
  btn.addEventListener('click', () => goToIndex(idx));
  wrap.appendChild(btn);
  el.chatLog.appendChild(wrap);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
}

// ---------------------------------------------------------------------------
// Wiring up UI events
// ---------------------------------------------------------------------------
function bindUI() {
  if (el.chatForm) {
    el.chatForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = el.chatInput ? el.chatInput.value.trim() : '';
      if (!text) return;
      if (el.chatInput) el.chatInput.value = '';
      askTutor(text);
    });
  }

  if (el.checkBtn) {
    // "Check / Ask tutor" with no typed message => the tutor evaluates the board.
    el.checkBtn.addEventListener('click', () => askTutor(null));
  }

  if (el.prevBtn) el.prevBtn.addEventListener('click', () => goToIndex(currentIndex - 1));
  if (el.nextBtn) el.nextBtn.addEventListener('click', () => goToIndex(currentIndex + 1));

  // Keep the solve badge in sync with the board (board is the source of truth).
  try {
    Board.onCircuitChange((snap) => {
      const lvl = currentLevel();
      const hasTarget = !!(lvl && lvl.target);
      const solved = hasTarget ? !!(snap && snap.solvedByMachine) : false;
      if (el.solveBadge) {
        if (!hasTarget) {
          el.solveBadge.dataset.solved = 'free';
          if (el.solveLabel) el.solveLabel.textContent = 'Free build';
        } else {
          el.solveBadge.dataset.solved = String(solved);
          if (el.solveLabel) el.solveLabel.textContent = solved ? 'Solved!' : 'Not solved yet';
        }
      }
      lastSolved = solved;

      // Toggle the board's empty-state hint based on component count.
      if (el.boardEmpty) {
        const count = snap && snap.circuit && Array.isArray(snap.circuit.components)
          ? snap.circuit.components.length
          : 0;
        el.boardEmpty.style.display = count > 0 ? 'none' : '';
      }
    });
  } catch (e) {
    console.warn('Board.onCircuitChange unavailable:', e);
  }
}

// ---------------------------------------------------------------------------
// Curriculum load + bootstrap
// ---------------------------------------------------------------------------
async function loadCurriculum() {
  try {
    const res = await fetch('./curriculum.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (Array.isArray(data) && data.length) {
      levels = data;
      return;
    }
    throw new Error('curriculum.json is empty or not an array');
  } catch (err) {
    console.warn('Failed to load curriculum.json, using minimal fallback:', err);
    // Minimal fallback so the UI is still usable if curriculum.json is not ready.
    levels = [
      {
        id: 1,
        title: 'Light the bulb',
        goal: 'Wire a switch straight to a bulb.',
        palette: ['INPUT', 'OUTPUT'],
        target: {
          inputs: ['a'],
          outputs: ['y'],
          rows: [
            { in: [0], out: [0] },
            { in: [1], out: [1] },
          ],
        },
      },
    ];
  }
}

async function init() {
  // Mount the board first so its DOM/listeners exist before we drive levels.
  try {
    Board.mount();
  } catch (e) {
    console.warn('Board.mount failed:', e);
  }

  bindUI();
  setStatus('Loading…', 'thinking');
  await loadCurriculum();
  currentIndex = 0;
  renderLevel();
  greetForLevel();
  setStatus('Ready', 'idle');
}

// Expose a tiny shared handle for debugging / optional cross-module calls.
window.ChipTutor = Object.assign(window.ChipTutor || {}, {
  tutor: {
    getLevel: currentLevel,
    getLevels: () => levels.slice(),
    askTutor,
    goToLevel,
    say: appendMessage,
  },
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
