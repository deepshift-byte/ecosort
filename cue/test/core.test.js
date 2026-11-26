import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DocStore, chunkText, tokenize, extractText } from '../lib/docs.js';
import { createPipeline, worthChecking, fakeLlm } from '../lib/pipeline.js';
import { ConfigStore, SessionStore } from '../lib/store.js';
import { completeJson, streamText, parseJsonLoose } from '../lib/llm.js';
import { buildDetectPrompt, buildAnswerSystem } from '../lib/prompts.js';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'cue-'));

test('chunking keeps all text and respects size', () => {
  const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i}. ` + 'word '.repeat(60)).join('\n\n');
  const chunks = chunkText(text, 900, 150);
  assert.ok(chunks.length > 5);
  assert.ok(chunks.every((c) => c.length <= 1400));
  for (let i = 0; i < 40; i++) assert.ok(chunks.some((c) => c.includes(`Paragraph ${i}.`)));
});

test('tokenize drops stopwords and stems plurals', () => {
  assert.deepEqual(tokenize('What are the refund policies?'), ['refund', 'policy']);
});

test('retrieval finds the right chunk in a large library', async () => {
  const store = new DocStore(await tmp());
  await store.load();
  const filler = Array.from({ length: 400 }, (_, i) => `Section ${i}: general company history and team culture notes.`).join('\n\n');
  await store.add('handbook.txt', `${filler}\n\nThe refund window is 30 days from purchase for annual plans.\n\n${filler}`);
  const { block, mode } = store.context([], 'how long is the refund window', { fullContextChars: 10000 });
  assert.equal(mode, 'retrieval');
  assert.match(block, /refund window is 30 days/);
});

test('small libraries are sent in full', async () => {
  const store = new DocStore(await tmp());
  await store.load();
  await store.add('faq.md', 'Pricing: Team plan is $12 per user per month.');
  const { block, mode, sources } = store.context([], 'price');
  assert.equal(mode, 'full');
  assert.deepEqual(sources, ['faq.md']);
  assert.match(block, /\$12 per user/);
});

test('docs survive a restart', async () => {
  const dir = await tmp();
  const a = new DocStore(dir);
  await a.load();
  await a.add('x.txt', 'Hello persistent world');
  const b = new DocStore(dir);
  await b.load();
  assert.equal(b.list().length, 1);
  assert.equal(b.list()[0].name, 'x.txt');
});

test('extracts text from txt and html, rejects unknown types', async () => {
  assert.equal(await extractText('a.txt', Buffer.from('hi there')), 'hi there');
  assert.match(await extractText('a.html', Buffer.from('<p>Hello <b>world</b></p><script>x()</script>')), /Hello\s+world/);
  await assert.rejects(extractText('a.exe', Buffer.from('x')), /Unsupported/);
});

test('pre-filter skips filler but keeps short questions', () => {
  assert.equal(worthChecking('okay'), false);
  assert.equal(worthChecking('Yeah.'), false);
  assert.equal(worthChecking('Pricing?'), true);
  assert.equal(worthChecking('how does billing work'), true);
});

test('parseJsonLoose handles fenced and wrapped JSON', () => {
  assert.deepEqual(parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonLoose('Sure! {"a":2} done'), { a: 2 });
});

test('detect prompt includes context, answered list and newest utterance', () => {
  const p = buildDetectPrompt({
    context: [{ speaker: 'Speaker 1', text: 'Team plan is twelve dollars.' }],
    utterance: 'and for enterprise',
    speaker: 'Speaker 2',
    answered: ['What does the team plan cost?'],
  });
  assert.match(p, /Speaker 1: Team plan is twelve dollars/);
  assert.match(p, /- What does the team plan cost\?/);
  assert.match(p, /NEWEST UTTERANCE \(classify this one\):\nSpeaker 2: and for enterprise$/);
  assert.match(buildAnswerSystem({ allowGeneral: false, docsBlock: 'X' }), /Not covered in your documents/);
});

async function setup(llm) {
  const dir = await tmp();
  const config = new ConfigStore(path.join(dir, 'config.json'));
  await config.load();
  const docs = new DocStore(path.join(dir, 'docs'));
  await docs.load();
  await docs.add('faq.md', 'The free trial lasts 14 days. Support is available 24/7 by chat.');
  const sessions = new SessionStore(path.join(dir, 'sessions'));
  await sessions.load();
  const session = sessions.create({});
  return { pipeline: createPipeline({ config, docs, sessions, llm }), session, sessions };
}

test('pipeline: question is detected and answered from the docs', async () => {
  const { pipeline, session } = await setup(fakeLlm);
  const events = [];
  await pipeline.onUtterance(session, { text: 'How long does the free trial last?', speaker: 'Speaker 1' }, (e) => events.push(e));
  const types = events.map((e) => e.type);
  assert.deepEqual([types[0], types[1], types[2]], ['line', 'detect', 'qa_start']);
  assert.equal(types.at(-1), 'qa_done');
  const answer = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.match(answer, /14 days/);
  assert.equal(session.qa.length, 1);
});

test('pipeline: statements and logistics are not answered', async () => {
  const { pipeline, session } = await setup(fakeLlm);
  for (const text of ['We shipped the new version last week.', 'Can everyone hear me?', 'okay']) {
    const events = [];
    await pipeline.onUtterance(session, { text }, (e) => events.push(e));
    assert.ok(!events.some((e) => e.type === 'qa_start'), text);
  }
  assert.equal(session.transcript.length, 3);
});

test('pipeline: low-confidence detections are ignored and repeats are not re-answered', async () => {
  let confidence = 0.3;
  const llm = {
    completeJson: async () => ({ is_question: true, question: 'How long is the trial?', confidence }),
    streamText: fakeLlm.streamText,
  };
  const { pipeline, session } = await setup(llm);
  const ev = [];
  await pipeline.onUtterance(session, { text: 'trial length maybe' }, (e) => ev.push(e));
  assert.ok(!ev.some((e) => e.type === 'qa_start'));
  confidence = 0.9;
  await pipeline.onUtterance(session, { text: 'how long is the trial' }, (e) => ev.push(e));
  await pipeline.onUtterance(session, { text: 'how long is the trial again' }, (e) => ev.push(e));
  assert.equal(ev.filter((e) => e.type === 'qa_start').length, 1);
  assert.equal(ev.filter((e) => e.type === 'duplicate').length, 1);
});

test('pipeline: without an AI key the transcript is still saved', async () => {
  const { pipeline, session } = await setup(fakeLlm);
  const ev = [];
  await pipeline.onUtterance(session, { text: 'What is the price?' }, (e) => ev.push(e), { detect: false });
  assert.equal(session.transcript.length, 1);
  assert.ok(ev.some((e) => e.type === 'error'));
});

// ---- Provider request shapes (fetch is mocked; no network)
function mockFetch(handler) {
  const orig = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return handler(calls.at(-1), calls.length);
  };
  return { calls, restore: () => (globalThis.fetch = orig) };
}
const sse = (chunks) =>
  new Response(new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(new TextEncoder().encode(x)); c.close(); } }), { status: 200 });

test('gemini: JSON detection call shape, and retry without thinking config on 400', async () => {
  const m = mockFetch((_c, n) =>
    n === 1
      ? new Response('bad thinking', { status: 400 })
      : Response.json({ candidates: [{ content: { parts: [{ text: '{"is_question":true,"question":"Q?","confidence":0.9}' }] } }] }),
  );
  try {
    const r = await completeJson({ provider: 'gemini', geminiKey: 'k', geminiDetectModel: 'gemini-flash-lite-latest' }, { system: 'S', user: 'U' });
    assert.equal(r.question, 'Q?');
    assert.match(m.calls[0].url, /models\/gemini-flash-lite-latest:generateContent$/);
    assert.equal(m.calls[0].init.headers['x-goog-api-key'], 'k');
    assert.equal(m.calls[0].body.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(m.calls[0].body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    assert.equal(m.calls[1].body.generationConfig.thinkingConfig, undefined);
  } finally {
    m.restore();
  }
});

test('gemini: streamed answer parses SSE across chunk boundaries', async () => {
  const ev = (t) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] })}\n\n`;
  const all = ev('Hello ') + ev('world');
  const m = mockFetch(() => sse([all.slice(0, 30), all.slice(30)]));
  try {
    let out = '';
    for await (const d of streamText({ provider: 'gemini', geminiKey: 'k', geminiModel: 'gemini-3-flash' }, { system: 'S', user: 'U' })) out += d;
    assert.equal(out, 'Hello world');
    assert.match(m.calls[0].url, /:streamGenerateContent\?alt=sse$/);
    assert.deepEqual(m.calls[0].body.generationConfig.thinkingConfig, { thinkingLevel: 'minimal' });
  } finally {
    m.restore();
  }
});

test('openai-compatible: streaming chat completions', async () => {
  const d = (t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`;
  const m = mockFetch(() => sse([d('Fast '), d('answer'), 'data: [DONE]\n\n']));
  try {
    let out = '';
    const cfg = { provider: 'openai', openaiKey: 'k', openaiBaseUrl: 'https://api.groq.com/openai/v1/', openaiModel: 'm' };
    for await (const x of streamText(cfg, { system: 'S', user: 'U' })) out += x;
    assert.equal(out, 'Fast answer');
    assert.equal(m.calls[0].url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(m.calls[0].init.headers.authorization, 'Bearer k');
    assert.equal(m.calls[0].body.stream, true);
  } finally {
    m.restore();
  }
});

test('config masks keys and ignores masked values on save', async () => {
  const c = new ConfigStore(path.join(await tmp(), 'config.json'));
  await c.load();
  await c.update({ geminiKey: 'AIzaSECRET1234', minConfidence: '0.75', allowGeneral: false, bogus: 1 });
  assert.equal(c.public().geminiKey, '••••1234');
  await c.update({ geminiKey: '••••1234' });
  assert.equal(c.get().geminiKey, 'AIzaSECRET1234');
  assert.equal(c.get().minConfidence, 0.75);
  assert.equal(c.get().allowGeneral, false);
  assert.equal(c.get().bogus, undefined);
});
