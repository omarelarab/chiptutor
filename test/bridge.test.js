import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt, parseClaudeOutput } from '../server.js';

// ---------------------------------------------------------------------------
// A representative /tutor request body per the shared contract.
// ---------------------------------------------------------------------------

function sampleReq(overrides = {}) {
  const base = {
    level: {
      id: 'l2',
      title: 'AND gate',
      goal: 'Light the bulb only when both switches are on.',
      target: {
        inputs: ['a', 'b'],
        outputs: ['y'],
        rows: [
          { in: [0, 0], out: [0] },
          { in: [0, 1], out: [0] },
          { in: [1, 0], out: [0] },
          { in: [1, 1], out: [1] },
        ],
      },
    },
    board: {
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
    },
    truthTable: {
      inputs: ['a', 'b'],
      outputs: ['y'],
      rows: [
        { in: [0, 0], out: [0] },
        { in: [0, 1], out: [0] },
        { in: [1, 0], out: [0] },
        { in: [1, 1], out: [1] },
      ],
    },
    solvedByMachine: false,
    userMessage: 'Is this right?',
    history: [
      { role: 'assistant', content: 'Welcome! Try building an AND gate.' },
      { role: 'user', content: 'ok' },
    ],
  };
  return { ...base, ...overrides };
}

// ---------------------------------------------------------------------------
// buildPrompt(): assembles the Socratic system prompt + level + board + tt.
// ---------------------------------------------------------------------------

test('buildPrompt returns a non-empty string', () => {
  const p = buildPrompt(sampleReq());
  assert.equal(typeof p, 'string');
  assert.ok(p.length > 0);
});

test('buildPrompt embeds the Socratic teaching rules', () => {
  const p = buildPrompt(sampleReq());
  // One idea per turn + exactly one question/instruction are the core rules.
  assert.match(p, /one idea per turn/i);
  assert.match(p, /one question|one instruction/i);
});

test('buildPrompt includes the level title and goal', () => {
  const p = buildPrompt(sampleReq());
  assert.match(p, /AND gate/);
  assert.match(p, /Light the bulb only when both switches are on\./);
});

test('buildPrompt serializes the board and surfaces the user message', () => {
  const p = buildPrompt(sampleReq());
  // Board content should be present (component types / wires serialized in).
  assert.match(p, /AND/);
  assert.match(p, /Is this right\?/);
});

test('buildPrompt communicates the solvedByMachine verdict', () => {
  const solved = buildPrompt(sampleReq({ solvedByMachine: true }));
  const unsolved = buildPrompt(sampleReq({ solvedByMachine: false }));
  // The two prompts must differ based on the machine verdict so the model can
  // confirm vs. hint appropriately.
  assert.notEqual(solved, unsolved);
  assert.match(solved, /true/i);
  assert.match(unsolved, /false/i);
});

test('buildPrompt tolerates a null userMessage without throwing', () => {
  assert.doesNotThrow(() => buildPrompt(sampleReq({ userMessage: null })));
});

// ---------------------------------------------------------------------------
// parseClaudeOutput(): claude --output-format json envelope whose .result
// field is a STRING containing the tutor JSON (possibly fenced).
// ---------------------------------------------------------------------------

function tutorObj(overrides = {}) {
  return {
    message: 'Nice — both switches must be on. What does the bulb do now?',
    kind: 'hint',
    solved: false,
    advanceTo: null,
    ...overrides,
  };
}

test('parseClaudeOutput parses a plain-JSON result string', () => {
  const inner = JSON.stringify(tutorObj());
  const envelope = JSON.stringify({ result: inner });
  const parsed = parseClaudeOutput(envelope);
  assert.equal(parsed.message, tutorObj().message);
  assert.equal(parsed.kind, 'hint');
  assert.equal(parsed.solved, false);
  assert.equal(parsed.advanceTo, null);
});

test('parseClaudeOutput strips ``` fences around the result JSON', () => {
  const obj = tutorObj({ kind: 'verdict', solved: true, advanceTo: 'l3' });
  const fenced = '```json\n' + JSON.stringify(obj, null, 2) + '\n```';
  const envelope = JSON.stringify({ result: fenced });
  const parsed = parseClaudeOutput(envelope);
  assert.equal(parsed.kind, 'verdict');
  assert.equal(parsed.solved, true);
  assert.equal(parsed.advanceTo, 'l3');
});

test('parseClaudeOutput handles plain ``` fences without a language tag', () => {
  const obj = tutorObj({ kind: 'challenge' });
  const fenced = '```\n' + JSON.stringify(obj) + '\n```';
  const envelope = JSON.stringify({ result: fenced });
  const parsed = parseClaudeOutput(envelope);
  assert.equal(parsed.kind, 'challenge');
});

test('parseClaudeOutput extracts a JSON object embedded in prose', () => {
  const obj = tutorObj();
  const result = 'Sure, here you go: ' + JSON.stringify(obj) + ' Hope that helps!';
  const envelope = JSON.stringify({ result });
  const parsed = parseClaudeOutput(envelope);
  assert.equal(parsed.message, obj.message);
  assert.equal(parsed.kind, 'hint');
});

test('parseClaudeOutput returns null/false for a non-JSON envelope', () => {
  // Malformed: the outer stdout is not even JSON. Helper must signal failure
  // (null/undefined) rather than throw, so the caller can retry / fall back.
  let threw = false;
  let parsed;
  try {
    parsed = parseClaudeOutput('this is not json at all');
  } catch {
    threw = true;
  }
  assert.equal(threw, false, 'parseClaudeOutput must not throw on garbage input');
  assert.ok(parsed === null || parsed === undefined || parsed === false);
});

test('parseClaudeOutput returns null/false when result has no JSON object', () => {
  const envelope = JSON.stringify({ result: 'I cannot help with that, sorry.' });
  let parsed;
  assert.doesNotThrow(() => { parsed = parseClaudeOutput(envelope); });
  assert.ok(parsed === null || parsed === undefined || parsed === false);
});

test('parseClaudeOutput returns null/false on malformed JSON inside result', () => {
  // A fenced block that looks like JSON but is broken.
  const envelope = JSON.stringify({ result: '```json\n{ "message": "oops", kind: }\n```' });
  let parsed;
  assert.doesNotThrow(() => { parsed = parseClaudeOutput(envelope); });
  assert.ok(parsed === null || parsed === undefined || parsed === false);
});
