// Settings and session persistence on local disk (./data).
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_CONFIG = {
  provider: 'gemini', // 'gemini' | 'openai' (any OpenAI-compatible API)
  geminiKey: '',
  geminiModel: 'gemini-flash-latest',
  geminiDetectModel: 'gemini-flash-lite-latest',
  openaiKey: '',
  openaiBaseUrl: 'https://api.groq.com/openai/v1',
  openaiModel: 'llama-3.3-70b-versatile',
  openaiDetectModel: 'llama-3.1-8b-instant',
  sttProvider: 'deepgram', // 'deepgram' | 'browser'
  deepgramKey: '',
  deepgramModel: 'nova-3',
  language: 'en',
  keyterms: '',
  persona: '',
  allowGeneral: true,
  answerStyle: 'concise',
  minConfidence: 0.6,
};

const SECRET = ['geminiKey', 'openaiKey', 'deepgramKey'];
const ENV = { geminiKey: 'GEMINI_API_KEY', openaiKey: 'OPENAI_API_KEY', deepgramKey: 'DEEPGRAM_API_KEY', openaiBaseUrl: 'OPENAI_BASE_URL' };

export class ConfigStore {
  constructor(file) {
    this.file = file;
    this.data = { ...DEFAULT_CONFIG };
  }
  async load() {
    try {
      Object.assign(this.data, JSON.parse(await fs.readFile(this.file, 'utf8')));
    } catch {
      /* first run */
    }
    for (const [k, env] of Object.entries(ENV)) if (process.env[env] && !this.data[k]) this.data[k] = process.env[env];
  }
  get() {
    return this.data;
  }
  /** Safe view for the browser: keys are masked. */
  public() {
    const out = { ...this.data };
    for (const k of SECRET) out[k] = this.data[k] ? `••••${this.data[k].slice(-4)}` : '';
    return out;
  }
  async update(patch) {
    for (const [k, v] of Object.entries(patch || {})) {
      if (!(k in DEFAULT_CONFIG)) continue;
      if (SECRET.includes(k) && typeof v === 'string' && v.startsWith('••••')) continue; // unchanged masked value
      const d = DEFAULT_CONFIG[k];
      this.data[k] = typeof d === 'number' ? Number(v) : typeof d === 'boolean' ? Boolean(v) : String(v ?? '').trim();
    }
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    return this.public();
  }
}

export class SessionStore {
  constructor(dir) {
    this.dir = dir;
    this.sessions = new Map();
    this.timers = new Map();
  }
  async load() {
    await fs.mkdir(this.dir, { recursive: true });
    for (const f of await fs.readdir(this.dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const s = JSON.parse(await fs.readFile(path.join(this.dir, f), 'utf8'));
        this.sessions.set(s.id, s);
      } catch {
        /* skip */
      }
    }
  }
  list() {
    return [...this.sessions.values()]
      .map(({ id, name, createdAt, transcript, qa }) => ({ id, name, createdAt, lines: transcript.length, questions: qa.length }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  get(id) {
    return this.sessions.get(id);
  }
  create({ name, docIds }) {
    const s = {
      id: crypto.randomUUID(),
      name: name || `Session ${new Date().toLocaleString()}`,
      createdAt: new Date().toISOString(),
      docIds: docIds || [],
      transcript: [],
      qa: [],
    };
    this.sessions.set(s.id, s);
    this.save(s.id);
    return s;
  }
  save(id) {
    // Debounced write so a busy conversation doesn't hammer the disk.
    clearTimeout(this.timers.get(id));
    this.timers.set(
      id,
      setTimeout(() => {
        const s = this.sessions.get(id);
        if (s) fs.writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(s)).catch(console.error);
      }, 500),
    );
  }
  flush() {
    for (const [id, t] of this.timers) {
      clearTimeout(t);
      const s = this.sessions.get(id);
      if (s) fsSync.writeFileSync(path.join(this.dir, `${id}.json`), JSON.stringify(s));
    }
    this.timers.clear();
  }
  async remove(id) {
    clearTimeout(this.timers.get(id));
    this.sessions.delete(id);
    await fs.rm(path.join(this.dir, `${id}.json`), { force: true });
  }
}
