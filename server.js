// server.js — ChipTutor backend bridge (Node http, zero deps).
//
// Responsibilities:
//   (a) Serve the ./public folder statically with correct MIME types.
//   (b) POST /tutor : build a Socratic prompt, spawn the local `claude` CLI,
//       parse its JSON envelope (.result) then the tutor JSON inside it,
//       with one retry and a graceful offline fallback.
//
// Exports the pure helpers buildPrompt(req) and parseClaudeOutput(stdout)
// for unit tests. The http listener only starts when this module is run
// directly (not when imported by tests).

import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadMergedCurriculum } from "./curriculum-loader.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 5179;
const PUBLIC_DIR = path.join(__dirname, "public");
const CLAUDE_TIMEOUT_MS = 30000;

// ── The Socratic system prompt (embedded verbatim from the contract) ──────────
export const SOCRATIC_SYSTEM_PROMPT = [
  "You are a warm, Socratic tutor for a digital-logic / chip-design learning game.",
  "Teaching rules:",
  "- One idea per turn.",
  "- End with exactly ONE question or instruction.",
  "- Keep replies to at most ~5 lines.",
  "- Never dump code unless the learner explicitly asks for it.",
  "- The MACHINE already graded correctness via 'solvedByMachine', so do NOT re-derive the logic yourself.",
  "  * If solvedByMachine is true: confirm warmly, set solved:true and advanceTo to the next level id.",
  "  * If solvedByMachine is false: give ONE Socratic hint, set solved:false and advanceTo:null.",
  "North star: lead the learner toward understanding Verilog/HDL and chip design.",
  "",
  'Respond with ONLY a JSON object of this exact shape (no prose around it):',
  '{ "message": string, "kind": "challenge"|"hint"|"verdict"|"explanation", "solved": boolean, "advanceTo": string|null }',
].join("\n");

const FALLBACK_RESPONSE = {
  message: "(tutor is offline — keep building, I'll catch up)",
  kind: "hint",
  solved: false,
  advanceTo: null,
};

// ── MIME types ────────────────────────────────────────────────────────────────
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function mimeFor(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

// ── Pure helper: build the prompt sent to claude over stdin ──────────────────
export function buildPrompt(req) {
  const r = req || {};
  const level = r.level || {};
  const board = r.board || { components: [], wires: [] };
  const truthTable = r.truthTable || null;
  const solvedByMachine = r.solvedByMachine === true;
  const userMessage = r.userMessage == null ? null : String(r.userMessage);
  const history = Array.isArray(r.history) ? r.history : [];

  const lines = [];
  lines.push(SOCRATIC_SYSTEM_PROMPT);
  lines.push("");
  lines.push("=== CURRENT LEVEL ===");
  lines.push(`id: ${level.id ?? ""}`);
  lines.push(`title: ${level.title ?? ""}`);
  lines.push(`goal: ${level.goal ?? ""}`);
  lines.push(`target: ${level.target == null ? "null" : JSON.stringify(level.target)}`);
  lines.push("");
  lines.push("=== SOLVED-BY-MACHINE (source of truth for correctness) ===");
  lines.push(String(solvedByMachine));
  lines.push("");
  lines.push("=== LEARNER'S BOARD (circuit JSON) ===");
  lines.push(JSON.stringify(board));
  lines.push("");
  lines.push("=== CURRENT TRUTH TABLE OF THE BOARD ===");
  lines.push(truthTable == null ? "null" : JSON.stringify(truthTable));
  lines.push("");

  if (history.length) {
    lines.push("=== CONVERSATION SO FAR ===");
    for (const turn of history) {
      const role = turn && turn.role ? String(turn.role) : "user";
      const content = turn && turn.content != null ? String(turn.content) : "";
      lines.push(`${role}: ${content}`);
    }
    lines.push("");
  }

  lines.push("=== LEARNER MESSAGE ===");
  lines.push(userMessage == null || userMessage === ""
    ? "(no message — the learner pressed Check / Ask tutor)"
    : userMessage);
  lines.push("");
  lines.push("Reply now with ONLY the tutor JSON object described above.");

  return lines.join("\n");
}

// ── Pure helper: parse claude's stdout into the tutor response object ─────────
// claude --output-format json prints an envelope object whose .result field is
// a STRING containing the model's reply. That reply may be fenced in ``` ```;
// strip fences and JSON.parse to recover the tutor object.
//
// Returns the normalized tutor object on success, or null on any failure
// (empty/garbage stdout, no JSON object in the reply, or malformed JSON). The
// helper NEVER throws so the caller can cleanly retry / fall back, and so the
// bridge unit tests can assert the failure contract.
export function parseClaudeOutput(stdoutString) {
  if (stdoutString == null) return null;
  const raw = String(stdoutString).trim();
  if (!raw) return null;

  // 1) Parse the CLI envelope and pull out .result (the model's reply string).
  let replyText;
  try {
    const envelope = JSON.parse(raw);
    if (envelope && typeof envelope === "object" && "result" in envelope) {
      replyText = envelope.result;
    } else {
      // Some shapes may already BE the tutor object — fall through to coercion.
      replyText = envelope;
    }
  } catch {
    // Envelope itself wasn't valid JSON; treat the whole stdout as the reply.
    replyText = raw;
  }

  // If .result was itself already an object, accept it directly.
  if (replyText && typeof replyText === "object") {
    return coerceTutor(replyText);
  }

  const replyStr = stripFences(String(replyText)).trim();

  // 2) Try to parse the reply directly.
  try {
    return coerceTutor(JSON.parse(replyStr));
  } catch {
    // 3) Fall back to extracting the first balanced {...} JSON object.
    const extracted = extractFirstJsonObject(replyStr);
    if (extracted == null) return null;
    try {
      return coerceTutor(JSON.parse(extracted));
    } catch {
      return null;
    }
  }
}

// Strip a leading/trailing markdown code fence (```json ... ``` or ``` ... ```).
function stripFences(s) {
  let str = String(s).trim();
  if (str.startsWith("```")) {
    str = str.replace(/^```[^\n]*\n?/, "");
    str = str.replace(/\n?```\s*$/, "");
  }
  return str.trim();
}

// Scan for the first balanced top-level {...} object, respecting strings/escapes.
function extractFirstJsonObject(s) {
  const str = String(s);
  const start = str.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return str.slice(start, i + 1);
    }
  }
  return null;
}

// Normalize an arbitrary parsed object into the strict tutor response shape.
// Returns null (never throws) when the parsed value isn't an object so that
// parseClaudeOutput can uniformly signal failure with a falsy return.
function coerceTutor(obj) {
  if (!obj || typeof obj !== "object") return null;
  const validKinds = ["challenge", "hint", "verdict", "explanation"];
  const kind = validKinds.includes(obj.kind) ? obj.kind : "hint";
  return {
    message: typeof obj.message === "string" ? obj.message : String(obj.message ?? ""),
    kind,
    solved: obj.solved === true,
    advanceTo:
      obj.advanceTo === null || obj.advanceTo === undefined
        ? null
        : String(obj.advanceTo),
  };
}

// ── Spawn the local claude CLI and feed the prompt over stdin ─────────────────
function runClaude(prompt) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // shell:true is required on Windows so the 'claude' .cmd shim resolves.
      child = spawn("claude", ["-p", "--output-format", "json"], { shell: true });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      reject(new Error("claude timed out"));
    }, CLAUDE_TIMEOUT_MS);

    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(`claude exited ${code}: ${stderr.trim()}`));
        return;
      }
      resolve(stdout);
    });

    try {
      child.stdin.write(prompt);
      child.stdin.end();
    } catch (err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      reject(err);
    }
  });
}

// Ask claude, parse, and on a parse failure retry ONCE with a corrective nudge.
// parseClaudeOutput now returns null (rather than throwing) on a parse failure,
// so treat a null result the same as a thrown error: retry once, then fall back.
async function askTutor(reqBody) {
  const basePrompt = buildPrompt(reqBody);

  try {
    const out = await runClaude(basePrompt);
    const parsed = parseClaudeOutput(out);
    if (parsed) return parsed;
  } catch {
    /* fall through to the retry */
  }

  // One retry: same prompt plus a strict instruction to return valid JSON.
  try {
    const retryPrompt = basePrompt + "\n\nReturn ONLY a valid JSON object.";
    const out = await runClaude(retryPrompt);
    const parsed = parseClaudeOutput(out);
    if (parsed) return parsed;
  } catch {
    /* fall through to the fallback */
  }

  return { ...FALLBACK_RESPONSE };
}

// ── Static file serving ───────────────────────────────────────────────────────
async function serveStatic(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad request");
    return;
  }

  if (urlPath === "/" || urlPath === "") urlPath = "/index.html";

  // The curriculum is split into per-tier files under curriculum/. We merge them
  // in tier order and serve the combined array as /curriculum.json (the frontend
  // is unchanged — it still fetches a single ordered array).
  if (urlPath === "/curriculum.json") {
    try {
      const { levels } = loadMergedCurriculum(__dirname);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(levels));
    } catch (err) {
      console.error("curriculum merge failed:", err.message);
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Curriculum load error");
    }
    return;
  }

  // Resolve safely inside PUBLIC_DIR (block path traversal).
  const resolved = path.join(PUBLIC_DIR, path.normalize(urlPath).replace(/^(\.\.[/\\])+/, ""));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  try {
    const stat = await fs.stat(resolved);
    const filePath = stat.isDirectory() ? path.join(resolved, "index.html") : resolved;
    const data = await fs.readFile(filePath);
    res.writeHead(200, { "Content-Type": mimeFor(filePath) });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }
}

// ── Read and JSON-parse a request body ────────────────────────────────────────
function readJsonBody(req, limitBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      body += chunk.toString();
    });
    req.on("end", () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

// ── Request router ────────────────────────────────────────────────────────────
export async function handleRequest(req, res) {
  const { pathname } = new URL(req.url, "http://localhost");

  if (req.method === "POST" && pathname === "/tutor") {
    let reqBody;
    try {
      reqBody = await readJsonBody(req);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ...FALLBACK_RESPONSE, message: "(bad request body)" }));
      return;
    }

    let reply;
    try {
      reply = await askTutor(reqBody);
    } catch {
      reply = { ...FALLBACK_RESPONSE };
    }

    // Always HTTP 200 with the fixed tutor-response shape.
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(reply));
    return;
  }

  if (req.method === "GET" || req.method === "HEAD") {
    await serveStatic(req, res);
    return;
  }

  res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Method not allowed");
}

export function createServer() {
  return http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      try { res.end("Internal server error"); } catch { /* ignore */ }
    });
  });
}

// Only start listening when this module is executed directly (never on import).
const isMain = (() => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1] || "").href;
  } catch {
    return false;
  }
})();

if (isMain) {
  const server = createServer();
  server.listen(PORT, () => {
    console.log(`ChipTutor server listening on http://localhost:${PORT}`);
  });
}
