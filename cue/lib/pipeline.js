// The live pipeline: transcript line -> question detection -> streamed answer from documents.
import crypto from 'node:crypto';
import { DETECT_SYSTEM, buildDetectPrompt, buildAnswerSystem, buildAnswerUser } from './prompts.js';
import * as realLlm from './llm.js';

const FILLER = /^(um+|uh+|hmm+|yeah|yes|no|ok(ay)?|right|sure|thanks?( you)?|cool|great|nice|got it|mm+-?hmm+|alright|so|and|but)[.!?,\s]*$/i;

export const norm = (q) => q.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();

/** Cheap pre-check that skips the model for obvious non-questions (saves time and tokens). */
export function worthChecking(text) {
  const t = text.trim();
  if (!t || FILLER.test(t)) return false;
  const words = t.split(/\s+/).length;
  return words >= 3 || t.includes('?');
}

export function createPipeline({ config, docs, sessions, llm = realLlm }) {
  async function detect(session, line) {
    const cfg = config.get();
    const idx = session.transcript.indexOf(line);
    const context = session.transcript.slice(Math.max(0, idx - 8), idx);
    const t0 = Date.now();
    const r = await llm.completeJson(cfg, {
      system: DETECT_SYSTEM,
      user: buildDetectPrompt({
        context,
        utterance: line.text,
        speaker: line.speaker,
        answered: session.qa.slice(-12).map((q) => q.question),
      }),
    });
    return {
      isQuestion: Boolean(r.is_question) && Number(r.confidence ?? 1) >= cfg.minConfidence && Boolean(r.question),
      incomplete: Boolean(r.incomplete),
      question: String(r.question || '').trim(),
      confidence: Number(r.confidence ?? 0),
      reason: String(r.reason || ''),
      ms: Date.now() - t0,
    };
  }

  async function answer(session, question, emit, { signal } = {}) {
    const cfg = config.get();
    const key = norm(question);
    if (session.qa.some((q) => norm(q.question) === key && Date.now() - Date.parse(q.ts) < 5 * 60e3)) {
      emit({ type: 'duplicate', question });
      return;
    }
    const context = session.transcript.slice(-6);
    const ctxQuery = `${question} ${context.map((l) => l.text).join(' ')}`;
    const { block, sources, mode } = docs.context(session.docIds, `${question} ${question} ${ctxQuery}`);
    const qa = { id: crypto.randomUUID(), question, answer: '', sources, ts: new Date().toISOString() };
    session.qa.push(qa); // register immediately so parallel detections don't answer it twice
    emit({ type: 'qa_start', id: qa.id, question, sources, mode, ts: qa.ts });
    const t0 = Date.now();
    let first = 0;
    try {
      for await (const d of llm.streamText(cfg, {
        system: buildAnswerSystem({ persona: cfg.persona, allowGeneral: cfg.allowGeneral, style: cfg.answerStyle, docsBlock: block }),
        user: buildAnswerUser({ question, context }),
        signal,
      })) {
        if (!first) first = Date.now() - t0;
        qa.answer += d;
        emit({ type: 'delta', id: qa.id, text: d });
      }
      qa.msFirst = first;
      qa.msTotal = Date.now() - t0;
      emit({ type: 'qa_done', id: qa.id, msFirst: first, msTotal: qa.msTotal });
    } catch (e) {
      qa.error = e.message;
      emit({ type: 'qa_error', id: qa.id, message: e.message });
    } finally {
      sessions.save(session.id);
    }
  }

  /** Handle one finished utterance from speech-to-text. */
  async function onUtterance(session, { text, speaker }, emit, opts = {}) {
    const line = { id: crypto.randomUUID(), speaker: speaker || 'Speaker', text: text.trim(), ts: new Date().toISOString() };
    session.transcript.push(line);
    sessions.save(session.id);
    emit({ type: 'line', line });
    if (opts.detect === false) {
      emit({ type: 'detect', lineId: line.id, isQuestion: false, skipped: true });
      emit({ type: 'error', message: 'Transcript saved, but questions are not answered until you add an AI API key in Settings.' });
      return;
    }
    if (!worthChecking(line.text)) {
      emit({ type: 'detect', lineId: line.id, isQuestion: false, skipped: true });
      return;
    }
    const det = await detect(session, line);
    line.question = det.isQuestion ? det.question : undefined;
    emit({ type: 'detect', lineId: line.id, ...det });
    if (det.isQuestion) await answer(session, det.question, emit, opts);
  }

  return { detect, answer, onUtterance };
}

/** Offline stand-in used for demos and tests (CUE_FAKE_LLM=1). No network calls. */
export const fakeLlm = {
  async completeJson(_cfg, { user }) {
    const u = user.split('NEWEST UTTERANCE (classify this one):\n')[1] || '';
    const text = u.replace(/^[^:]*:\s*/, '').trim();
    const q = /\?\s*$/.test(text) || /^(what|how|why|when|where|who|which|can|does|do|is|are|tell me)\b/i.test(text);
    const logistics = /(hear me|see my screen|how are you|right\?$)/i.test(text);
    return { is_question: q && !logistics, incomplete: false, question: q && !logistics ? text : '', confidence: 0.9, reason: 'demo' };
  },
  async *streamText(_cfg, { system, user }) {
    const q = user.split('Question to answer now: ')[1] || '';
    const docs = system.split('DOCUMENTS:\n')[1] || '';
    const words = new Set(q.toLowerCase().match(/[a-z]{4,}/g) || []);
    const sentence = docs
      .replace(/<[^>]+>/g, ' ')
      .split(/(?<=[.!?])\s+/)
      .map((s) => ({ s, n: (s.toLowerCase().match(/[a-z]{4,}/g) || []).filter((w) => words.has(w)).length }))
      .sort((a, b) => b.n - a.n)[0];
    const text = sentence?.n ? `${sentence.s.trim()} [Source: demo mode]` : 'Not covered in your documents. (demo mode: add an API key in Settings)';
    for (const w of text.split(/(?<= )/)) {
      await new Promise((r) => setTimeout(r, 15));
      yield w;
    }
  },
};
