// Runs the detection prompt against the configured real model and reports accuracy and latency.
// Usage: GEMINI_API_KEY=... node eval/run.js   (or provider settings from data/config.json)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from '../lib/store.js';
import { completeJson } from '../lib/llm.js';
import { DETECT_SYSTEM, buildDetectPrompt } from '../lib/prompts.js';
import { CASES } from './cases.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = new ConfigStore(path.join(process.env.CUE_DATA_DIR || path.join(root, 'data'), 'config.json'));
await config.load();
const cfg = config.get();
if (process.env.DETECT_MODEL) cfg[cfg.provider === 'openai' ? 'openaiDetectModel' : 'geminiDetectModel'] = process.env.DETECT_MODEL;

let right = 0;
const times = [];
const wrong = [];
await Promise.all(
  CASES.map(async (c, i) => {
    await new Promise((r) => setTimeout(r, i * 120)); // stay under rate limits
    const context = (c.ctx || []).map((l) => ({ speaker: l.split(':')[0], text: l.split(': ').slice(1).join(': ') }));
    const t0 = Date.now();
    try {
      const r = await completeJson(cfg, { system: DETECT_SYSTEM, user: buildDetectPrompt({ context, utterance: c.u, speaker: 'Speaker 1', answered: c.answered || [] }) });
      times.push(Date.now() - t0);
      const got = Boolean(r.is_question) && Number(r.confidence ?? 1) >= cfg.minConfidence && Boolean(r.question);
      if (got === c.q) right++;
      else wrong.push(`${c.q ? 'MISSED ' : 'FALSE+ '} "${c.u}" → ${JSON.stringify(r)}`);
    } catch (e) {
      wrong.push(`ERROR "${c.u}": ${e.message}`);
    }
  }),
);
times.sort((a, b) => a - b);
const model = cfg.provider === 'openai' ? cfg.openaiDetectModel : cfg.geminiDetectModel;
console.log(`Model: ${model}\nAccuracy: ${right}/${CASES.length} (${Math.round((100 * right) / CASES.length)}%)`);
if (times.length) console.log(`Latency: median ${times[times.length >> 1]} ms, p90 ${times[Math.floor(times.length * 0.9)]} ms`);
const errors = wrong.filter((w) => w.startsWith('ERROR')).length;
if (errors) console.log(`${errors} call(s) failed. Check the API key and model name.`);
for (const w of errors === CASES.length ? wrong.slice(0, 1) : wrong) console.log(w);
