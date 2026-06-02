// curriculum-loader.js — merges the per-tier curriculum files into one ordered
// array. Source of truth is the curriculum/ folder; files are ordered by the
// integer prefix in their name (1-gates.json, 2-composition.json, ...).
//
// Shared by server.js (the /curriculum.json route) and verify_targets.mjs so
// there is exactly one merge implementation.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const leadingInt = (name) => {
  const m = /^(\d+)/.exec(name);
  return m ? parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
};

// Returns { levels, files } — levels is the merged ordered array.
export function loadMergedCurriculum(baseDir) {
  const dir = path.join(baseDir, "curriculum");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort((a, b) => leadingInt(a) - leadingInt(b) || a.localeCompare(b));

  const levels = [];
  for (const f of files) {
    const raw = readFileSync(path.join(dir, f), "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(`curriculum/${f} is not valid JSON: ${e.message}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`curriculum/${f} must be a JSON array of levels`);
    }
    levels.push(...parsed);
  }
  return { levels, files };
}
