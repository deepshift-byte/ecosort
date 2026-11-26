import express from 'express';
import multer from 'multer';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { DocStore, extractText } from './lib/docs.js';
import { ConfigStore, SessionStore } from './lib/store.js';
import { createPipeline, fakeLlm } from './lib/pipeline.js';
import * as realLlm from './lib/llm.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.CUE_DATA_DIR || path.join(ROOT, 'data');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const DEMO = process.env.CUE_FAKE_LLM === '1';

const config = new ConfigStore(path.join(DATA, 'config.json'));
const docs = new DocStore(path.join(DATA, 'docs'));
const sessions = new SessionStore(path.join(DATA, 'sessions'));
await Promise.all([config.load(), docs.load(), sessions.load()]);
const pipeline = createPipeline({ config, docs, sessions, llm: DEMO ? fakeLlm : realLlm });

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(ROOT, 'public')));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 20 } });

const llmReady = () => {
  const c = config.get();
  return DEMO || (c.provider === 'openai' ? Boolean(c.openaiKey) : Boolean(c.geminiKey));
};

// ---- Settings
app.get('/api/config', (_req, res) => res.json({ ...config.public(), demo: DEMO, llmReady: llmReady() }));
app.put('/api/config', async (req, res) => res.json({ ...(await config.update(req.body)), demo: DEMO, llmReady: llmReady() }));

// ---- Documents
app.get('/api/docs', (_req, res) => res.json(docs.list()));
app.post('/api/docs', upload.array('files'), async (req, res) => {
  const added = [];
  const errors = [];
  for (const f of req.files || []) {
    const name = Buffer.from(f.originalname, 'latin1').toString('utf8');
    try {
      const text = (await extractText(name, f.buffer)).trim();
      if (!text) throw new Error('No readable text found (scanned PDFs need OCR first).');
      const d = await docs.add(name, text);
      added.push({ id: d.id, name: d.name, chars: d.chars });
    } catch (e) {
      errors.push({ name, error: e.message });
    }
  }
  if (req.body?.text?.trim()) {
    const d = await docs.add(req.body.title?.trim() || 'Pasted notes', req.body.text.trim());
    added.push({ id: d.id, name: d.name, chars: d.chars });
  }
  res.json({ added, errors });
});
app.delete('/api/docs/:id', async (req, res) => {
  await docs.remove(req.params.id);
  res.json({ ok: true });
});

// ---- Sessions
app.get('/api/sessions', (_req, res) => res.json(sessions.list()));
app.post('/api/sessions', (req, res) => res.json(sessions.create(req.body || {})));
app.get('/api/sessions/:id', (req, res) => {
  const s = sessions.get(req.params.id);
  s ? res.json(s) : res.status(404).json({ error: 'Session not found' });
});
app.patch('/api/sessions/:id', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  if (typeof req.body.name === 'string') s.name = req.body.name.trim() || s.name;
  if (Array.isArray(req.body.docIds)) s.docIds = req.body.docIds;
  sessions.save(s.id);
  res.json(s);
});
app.delete('/api/sessions/:id', async (req, res) => {
  await sessions.remove(req.params.id);
  res.json({ ok: true });
});
app.get('/api/sessions/:id/export', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).end();
  const md = [
    `# ${s.name}`,
    `_${new Date(s.createdAt).toLocaleString()}_`,
    '',
    '## Questions & answers',
    ...s.qa.flatMap((q) => [`### ${q.question}`, q.answer || q.error || '', '']),
    '## Transcript',
    ...s.transcript.map((l) => `**${l.speaker}** (${new Date(l.ts).toLocaleTimeString()}): ${l.text}`),
  ].join('\n');
  res.setHeader('content-type', 'text/markdown; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="${s.name.replace(/[^\w.-]+/g, '_')}.md"`);
  res.send(md);
});

// Streams newline-delimited JSON events back to the browser.
function ndjson(req, res, fn, { requireLlm = true } = {}) {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  if (requireLlm && !llmReady()) return res.status(400).json({ error: 'Add an AI API key in Settings first.' });
  res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('cache-control', 'no-cache');
  res.setHeader('x-accel-buffering', 'no');
  res.flushHeaders();
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const emit = (e) => !res.writableEnded && res.write(JSON.stringify(e) + '\n');
  fn(s, emit, ac.signal)
    .catch((e) => emit({ type: 'error', message: e.message }))
    .finally(() => res.end());
}
app.post('/api/sessions/:id/utterance', (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Empty utterance' });
  // The transcript is always saved; detection only runs once an AI key is set.
  ndjson(req, res, (s, emit, signal) => pipeline.onUtterance(s, { text, speaker: req.body.speaker }, emit, { signal, detect: llmReady() }), {
    requireLlm: false,
  });
});
app.post('/api/sessions/:id/ask', (req, res) => {
  const q = String(req.body?.question || '').trim();
  if (!q) return res.status(400).json({ error: 'Empty question' });
  ndjson(req, res, (s, emit, signal) => pipeline.answer(s, q, emit, { signal }));
});

// ---- Live speech-to-text: browser streams 16 kHz PCM here, we relay to Deepgram (the key stays on the server).
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws/stt' });
wss.on('connection', (client) => {
  const c = config.get();
  if (!c.deepgramKey) {
    client.send(JSON.stringify({ type: 'error', message: 'Add a Deepgram API key in Settings, or switch speech-to-text to "Browser".' }));
    return client.close();
  }
  const params = new URLSearchParams({
    model: c.deepgramModel || 'nova-3',
    language: c.language || 'en',
    encoding: 'linear16',
    sample_rate: '16000',
    channels: '1',
    interim_results: 'true',
    smart_format: 'true',
    punctuate: 'true',
    diarize: 'true',
    endpointing: '400',
    utterance_end_ms: '1200',
    vad_events: 'true',
  });
  for (const t of (c.keyterms || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 50)) params.append('keyterm', t);
  const dg = new WebSocket(`${process.env.CUE_DEEPGRAM_URL || 'wss://api.deepgram.com/v1/listen'}?${params}`, { headers: { Authorization: `Token ${c.deepgramKey}` } });
  const queue = [];
  let keepAlive;
  dg.on('open', () => {
    for (const b of queue.splice(0)) dg.send(b);
    client.send(JSON.stringify({ type: 'ready' }));
    keepAlive = setInterval(() => dg.readyState === WebSocket.OPEN && dg.send(JSON.stringify({ type: 'KeepAlive' })), 8000);
  });
  dg.on('message', (m) => client.readyState === WebSocket.OPEN && client.send(m.toString()));
  dg.on('unexpected-response', (_req, r) => {
    client.send(JSON.stringify({ type: 'error', message: `Deepgram refused the connection (${r.statusCode}). Check the API key and model.` }));
    client.close();
  });
  dg.on('error', (e) => client.readyState === WebSocket.OPEN && client.send(JSON.stringify({ type: 'error', message: `Deepgram: ${e.message}` })));
  dg.on('close', () => {
    clearInterval(keepAlive);
    client.readyState === WebSocket.OPEN && client.close();
  });
  client.on('message', (data, isBinary) => {
    if (!isBinary) return;
    if (dg.readyState === WebSocket.OPEN) dg.send(data);
    else if (dg.readyState === WebSocket.CONNECTING && queue.length < 100) queue.push(data);
  });
  client.on('close', () => {
    clearInterval(keepAlive);
    if (dg.readyState === WebSocket.OPEN) dg.send(JSON.stringify({ type: 'CloseStream' }));
    setTimeout(() => dg.terminate(), 1500);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Cue is running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}${DEMO ? '  (demo mode: no AI calls)' : ''}`);
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    sessions.flush();
    process.exit(0);
  });
}
