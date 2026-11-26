// Starts the real server in demo mode (no AI calls) and drives the HTTP API end to end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3911;
const base = `http://127.0.0.1:${PORT}`;
let proc;

before(async () => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'cue-srv-'));
  proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT, CUE_FAKE_LLM: '1', CUE_DATA_DIR: data }, stdio: 'pipe' });
  await new Promise((res, rej) => {
    proc.stdout.on('data', (d) => d.toString().includes('running') && res());
    proc.on('exit', (c) => rej(new Error(`server exited ${c}`)));
  });
});
after(() => proc?.kill());

const ndjson = async (res) => (await res.text()).trim().split('\n').map((l) => JSON.parse(l));

test('upload a document, open a session, ask by voice line, export', async () => {
  const fd = new FormData();
  fd.append('files', new Blob(['Our office opens at 9am. The refund window is 30 days.']), 'policy.txt');
  const up = await (await fetch(`${base}/api/docs`, { method: 'POST', body: fd })).json();
  assert.equal(up.added.length, 1);

  const s = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"Demo"}' })).json();
  const res = await fetch(`${base}/api/sessions/${s.id}/utterance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'What is the refund window?', speaker: 'Speaker 1' }),
  });
  assert.match(res.headers.get('content-type'), /ndjson/);
  const ev = await ndjson(res);
  assert.ok(ev.find((e) => e.type === 'detect').isQuestion);
  assert.match(ev.filter((e) => e.type === 'delta').map((e) => e.text).join(''), /30 days/);

  const md = await (await fetch(`${base}/api/sessions/${s.id}/export`)).text();
  assert.match(md, /# Demo/);
  assert.match(md, /What is the refund window\?/);

  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(cfg.demo, true);
});
