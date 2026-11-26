// Cue front end: capture audio, stream it to speech-to-text, send each finished utterance
// to the server for question detection, and render streamed answers.
const $ = (s) => document.querySelector(s);
const api = async (url, opts = {}) => {
  const res = await fetch(url, {
    ...opts,
    headers: opts.body && !(opts.body instanceof FormData) ? { 'content-type': 'application/json' } : undefined,
    body: opts.body && !(opts.body instanceof FormData) ? JSON.stringify(opts.body) : opts.body,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

const state = { config: null, docs: [], sessions: [], session: null, listening: false };

// ---------- toast & banner
let toastTimer;
const shown = new Map();
function toast(msg, ms = 4000) {
  // Don't repeat the same message every few seconds while listening.
  if (Date.now() - (shown.get(msg) || 0) < 30000) return;
  shown.set(msg, Date.now());
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function updateBanner() {
  const c = state.config;
  const b = $('#banner');
  const missing = [];
  if (!c.llmReady) missing.push(c.provider === 'openai' ? 'an AI API key' : 'a Gemini API key');
  if (c.sttProvider === 'deepgram' && !c.deepgramKey) missing.push('a Deepgram key (or switch to Browser speech)');
  b.hidden = !missing.length && !c.demo;
  b.innerHTML = c.demo
    ? 'Demo mode: answers are simulated without AI. Restart without <code>CUE_FAKE_LLM=1</code> for real answers.'
    : `To get started, add ${missing.join(' and ')}. <button class="btn small" data-open-settings>Open settings</button>`;
  $('#sttLabel').textContent = c.sttProvider === 'deepgram' ? `Deepgram ${c.deepgramModel || 'nova-3'}` : 'Browser speech';
  $('#answerMeta').textContent =
    c.provider === 'openai' ? c.openaiModel : c.geminiModel;
}
document.addEventListener('click', (e) => e.target.closest('[data-open-settings]') && openSettings());

// ---------- markdown-ish rendering for answers (escaped first, so it's safe)
function render(md) {
  const lines = esc(md.trim()).split('\n');
  let html = '';
  let inList = false;
  for (let l of lines) {
    l = l
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
      .replace(/\[Sources?:\s*([^\]]+)\]/gi, (_m, s) => s.split(/[,;]\s*/).map((x) => `<span class="src">${x}</span>`).join(' '));
    const li = l.match(/^\s*(?:[-*•]|\d+\.)\s+(.*)/);
    if (li) {
      if (!inList) (html += '<ul>'), (inList = true);
      html += `<li>${li[1]}</li>`;
    } else {
      if (inList) (html += '</ul>'), (inList = false);
      if (l.trim()) html += `<p>${l}</p>`;
    }
  }
  return html + (inList ? '</ul>' : '');
}

// ---------- documents
async function loadDocs() {
  state.docs = await api('/api/docs');
  renderDocs();
}
function renderDocs() {
  const sel = new Set(state.session?.docIds?.length ? state.session.docIds : state.docs.map((d) => d.id));
  $('#docCount').textContent = state.docs.length ? `${state.docs.length}` : '';
  $('#docList').innerHTML = state.docs
    .map(
      (d) => `<li title="${esc(d.name)} · ${Math.round(d.chars / 1000)}k characters">
        <input type="checkbox" data-doc="${d.id}" ${sel.has(d.id) ? 'checked' : ''} aria-label="Use ${esc(d.name)}" />
        <span class="name">${esc(d.name)}</span><span class="muted">${Math.max(1, Math.round(d.chars / 1000))}k</span>
        <button class="x" data-del-doc="${d.id}" title="Delete">×</button></li>`,
    )
    .join('') || '<li class="muted">No documents yet.</li>';
}
async function uploadFiles(files) {
  if (!files.length) return;
  const fd = new FormData();
  for (const f of files) fd.append('files', f);
  $('#drop').classList.add('busy');
  try {
    const r = await api('/api/docs', { method: 'POST', body: fd });
    r.errors.forEach((e) => toast(`${e.name}: ${e.error}`, 6000));
    if (r.added.length) toast(`Added ${r.added.map((a) => a.name).join(', ')}`);
    await loadDocs();
    await syncDocSelection();
  } catch (e) {
    toast(e.message);
  } finally {
    $('#drop').classList.remove('busy');
  }
}
async function syncDocSelection() {
  if (!state.session) return;
  const ids = [...document.querySelectorAll('[data-doc]')].filter((c) => c.checked).map((c) => c.dataset.doc);
  // An empty list means "all documents", so newly uploaded files are included automatically.
  const docIds = ids.length === state.docs.length ? [] : ids;
  state.session = { ...state.session, ...(await api(`/api/sessions/${state.session.id}`, { method: 'PATCH', body: { docIds } })) };
}
$('#fileInput').addEventListener('change', (e) => uploadFiles([...e.target.files]).then(() => (e.target.value = '')));
const drop = $('#drop');
['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => (e.preventDefault(), drop.classList.add('over'))));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove('over')));
drop.addEventListener('drop', (e) => (e.preventDefault(), uploadFiles([...e.dataTransfer.files])));
$('#pasteBtn').addEventListener('click', async () => {
  const text = $('#pasteText').value.trim();
  if (!text) return;
  const fd = new FormData();
  fd.append('title', $('#pasteTitle').value);
  fd.append('text', text);
  await api('/api/docs', { method: 'POST', body: fd });
  $('#pasteText').value = $('#pasteTitle').value = '';
  await loadDocs();
  await syncDocSelection();
});
$('#docList').addEventListener('change', (e) => e.target.matches('[data-doc]') && syncDocSelection());
$('#docList').addEventListener('click', async (e) => {
  const id = e.target.dataset.delDoc;
  if (!id || !confirm('Delete this document?')) return;
  await api(`/api/docs/${id}`, { method: 'DELETE' });
  await loadDocs();
});

// ---------- sessions
async function loadSessions() {
  state.sessions = await api('/api/sessions');
  $('#sessionList').innerHTML = state.sessions
    .map(
      (s) => `<li class="session ${s.id === state.session?.id ? 'active' : ''}" data-session="${s.id}">
        <span class="name">${esc(s.name)}</span>
        <a class="x" href="/api/sessions/${s.id}/export" title="Export as Markdown" download>⤓</a>
        <button class="x" data-del-session="${s.id}" title="Delete">×</button>
        <span class="meta muted">${new Date(s.createdAt).toLocaleDateString()} · ${s.questions} answered</span></li>`,
    )
    .join('') || '<li class="muted">No sessions yet.</li>';
}
async function openSession(id) {
  state.session = await api(`/api/sessions/${id}`);
  $('#sessionName').value = state.session.name;
  $('#transcript').innerHTML = '';
  $('#answers').innerHTML = '';
  state.session.transcript.forEach((l) => addLine(l, { question: l.question }));
  state.session.qa.forEach((q) => {
    const c = addCard(q.id, q.question, q.ts);
    c.querySelector('.a').innerHTML = q.error ? esc(q.error) : render(q.answer);
    c.querySelector('.a').classList.remove('typing');
    c.classList.remove('fresh');
    if (q.msFirst) c.querySelector('.lat').textContent = `${(q.msFirst / 1000).toFixed(1)}s`;
  });
  if (!state.session.transcript.length) $('#transcript').innerHTML = '<div class="empty">Press <b>Start listening</b>. Everything said appears here, and questions are highlighted.</div>';
  if (!state.session.qa.length) $('#answers').innerHTML = '<div class="empty">When someone asks a question, the answer from your documents appears here in a second or two.</div>';
  localStorage.setItem('cue.session', id);
  renderDocs();
  loadSessions();
}
async function newSession() {
  const s = await api('/api/sessions', { method: 'POST', body: {} });
  await openSession(s.id);
  return s;
}
$('#newSession').addEventListener('click', () => (state.listening ? toast('Stop listening first.') : newSession()));
$('#sessionList').addEventListener('click', async (e) => {
  const del = e.target.dataset.delSession;
  if (del) {
    if (!confirm('Delete this session and its transcript?')) return;
    await api(`/api/sessions/${del}`, { method: 'DELETE' });
    if (state.session?.id === del) {
      state.session = null;
      localStorage.removeItem('cue.session');
      const next = (await api('/api/sessions'))[0];
      next ? await openSession(next.id) : await newSession();
    } else loadSessions();
    return;
  }
  if (e.target.closest('a')) return;
  const li = e.target.closest('[data-session]');
  if (li && li.dataset.session !== state.session?.id) state.listening ? toast('Stop listening first.') : openSession(li.dataset.session);
});
$('#sessionName').addEventListener('change', async (e) => {
  if (!state.session) return;
  await api(`/api/sessions/${state.session.id}`, { method: 'PATCH', body: { name: e.target.value } });
  loadSessions();
});

// ---------- transcript and answer cards
const lineEls = new Map();
function addLine(line, { question } = {}) {
  const box = $('#transcript');
  box.querySelector('.empty')?.remove();
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const el = document.createElement('div');
  el.className = `line${question ? ' question' : ''}`;
  el.innerHTML = `<div class="who">${esc(line.speaker)}<time>${time(line.ts)}</time></div><div class="txt">${esc(line.text)}</div>
    <button class="btn small force" title="Answer this line now">Answer</button>`;
  if (question) el.title = `Detected question: ${question}`;
  el.querySelector('.force').onclick = () => ask(line.text);
  box.appendChild(el);
  lineEls.set(line.id, el);
  if (stick) box.scrollTop = box.scrollHeight;
  return el;
}
function addCard(id, question, ts) {
  const box = $('#answers');
  box.querySelector('.empty')?.remove();
  const el = document.createElement('article');
  el.className = 'card fresh';
  el.dataset.id = id;
  el.innerHTML = `<div class="q">${esc(question)}</div><div class="a typing"></div>
    <div class="foot"><span>${time(ts || Date.now())}</span><span class="lat"></span><span class="srcs"></span><span class="spacer"></span>
    <button data-copy>Copy</button><button data-dismiss>Dismiss</button></div>`;
  el.querySelector('[data-copy]').onclick = () => navigator.clipboard.writeText(el._raw || el.querySelector('.a').innerText).then(() => toast('Copied'));
  el.querySelector('[data-dismiss]').onclick = () => el.remove();
  box.prepend(el);
  box.scrollTop = 0;
  setTimeout(() => el.classList.remove('fresh'), 6000);
  return el;
}

// One request per utterance; the server streams back detection and the answer as NDJSON events.
async function stream(url, body) {
  if (!state.session) await newSession();
  let res;
  try {
    res = await fetch(url.replace(':id', state.session.id), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) {
    return toast(`Server unreachable: ${e.message}`);
  }
  if (!res.ok) return toast((await res.json().catch(() => ({}))).error || res.statusText);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const cards = new Map();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) handleEvent(JSON.parse(line), cards);
    }
  }
}
function handleEvent(e, cards) {
  if (e.type === 'line') addLine(e.line).classList.add('checking');
  else if (e.type === 'detect') {
    const el = lineEls.get(e.lineId);
    if (!el) return;
    el.classList.remove('checking');
    if (e.isQuestion) {
      el.classList.add('question');
      el.title = `Detected question (${Math.round(e.confidence * 100)}%, ${e.ms} ms): ${e.question}`;
    } else if (!e.skipped) el.title = `Not a question: ${e.reason || ''}`;
  } else if (e.type === 'qa_start') {
    const c = addCard(e.id, e.question, e.ts);
    c._raw = '';
    c.querySelector('.srcs').textContent = e.mode === 'none' ? 'no documents' : e.mode === 'retrieval' ? `searched ${e.sources.length} doc(s)` : '';
    cards.set(e.id, c);
  } else if (e.type === 'delta') {
    const c = cards.get(e.id);
    c._raw += e.text;
    const a = c.querySelector('.a');
    a.classList.remove('typing');
    a.innerHTML = render(c._raw);
  } else if (e.type === 'qa_done') {
    cards.get(e.id).querySelector('.lat').textContent = `answered in ${(e.msFirst / 1000).toFixed(1)}s`;
  } else if (e.type === 'qa_error') {
    const c = cards.get(e.id);
    c.classList.add('err');
    c.querySelector('.a').classList.remove('typing');
    c.querySelector('.a').textContent = e.message;
  } else if (e.type === 'duplicate') {
    toast(`Already answered: ${e.question}`);
  } else if (e.type === 'error') {
    toast(e.message, 7000);
    document.querySelectorAll('.line.checking').forEach((l) => l.classList.remove('checking'));
  }
}
const sendUtterance = (text, speaker) => text.trim() && stream('/api/sessions/:id/utterance', { text, speaker });
const ask = (question) => stream('/api/sessions/:id/ask', { question });
$('#askForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#askInput').value.trim();
  if (!q) return;
  $('#askInput').value = '';
  ask(q);
});

// ---------- audio capture & speech-to-text
const audio = { ctx: null, streams: [], node: null, ws: null, rec: null };

function setStatus(kind, text) {
  $('#status').className = `status ${kind}`;
  $('#status span').textContent = text;
  const b = $('#listenBtn');
  b.classList.toggle('stop', kind !== 'idle');
  b.querySelector('.label').textContent = kind === 'idle' ? 'Start listening' : 'Stop';
}

async function captureAudio() {
  const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  audio.streams = [mic];
  if ($('#tabAudio').checked) {
    try {
      const tab = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { suppressLocalAudioPlayback: false }, systemAudio: 'include' });
      tab.getVideoTracks().forEach((t) => t.stop());
      if (tab.getAudioTracks().length) audio.streams.push(tab);
      else toast('No meeting audio shared. Tick "Share tab audio" in the picker next time.', 6000);
    } catch {
      toast('Meeting audio not shared; listening to the microphone only.');
    }
  }
  return audio.streams;
}

async function startDeepgram() {
  const ctx = (audio.ctx = new AudioContext());
  await ctx.audioWorklet.addModule('pcm-worklet.js');
  const node = (audio.node = new AudioWorkletNode(ctx, 'pcm-worklet'));
  for (const s of audio.streams) ctx.createMediaStreamSource(s).connect(node);
  const ws = (audio.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/stt`));
  ws.binaryType = 'arraybuffer';
  let ready = false;
  const micDot = $('#listenBtn .mic');
  node.port.onmessage = ({ data }) => {
    micDot.style.boxShadow = `0 0 0 ${Math.min(8, data.level * 30)}px rgba(255,255,255,.45)`;
    if (ready && ws.readyState === 1) ws.send(data.pcm);
  };

  // Deepgram sends interim and final pieces. Finals collect into one utterance, flushed at end of speech.
  let parts = [];
  let speaker = null;
  const flush = () => {
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    parts = [];
    if (text) sendUtterance(text, speaker == null ? 'Speaker' : `Speaker ${speaker + 1}`);
    $('#interim').textContent = '';
  };
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.type === 'ready') {
      ready = true;
      setStatus('live', 'Listening');
    } else if (m.type === 'error') {
      toast(m.message, 8000);
      stopListening();
    } else if (m.type === 'Results') {
      const alt = m.channel?.alternatives?.[0];
      const text = alt?.transcript || '';
      const spk = mostCommon((alt?.words || []).map((w) => w.speaker).filter((x) => x != null));
      if (text && m.is_final) {
        if (parts.length && spk != null && speaker != null && spk !== speaker) flush();
        if (spk != null) speaker = spk;
        parts.push(text);
      }
      $('#interim').textContent = [...parts, m.is_final ? '' : text].join(' ').trim();
      if (m.speech_final) flush();
    } else if (m.type === 'UtteranceEnd') flush();
  };
  ws.onclose = () => {
    flush();
    if (state.listening) {
      toast('Speech connection closed.');
      stopListening();
    }
  };
}
const mostCommon = (a) => {
  if (!a.length) return null;
  const c = {};
  a.forEach((x) => (c[x] = (c[x] || 0) + 1));
  return Number(Object.entries(c).sort((x, y) => y[1] - x[1])[0][0]);
};

function startBrowserStt() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) throw new Error('This browser has no built-in speech recognition. Use Chrome or Edge, or add a Deepgram key.');
  const rec = (audio.rec = new SR());
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = state.config.language && state.config.language !== 'multi' ? state.config.language : navigator.language;
  rec.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) sendUtterance(r[0].transcript, 'Speaker');
      else interim += r[0].transcript;
    }
    $('#interim').textContent = interim;
  };
  rec.onerror = (e) => e.error !== 'no-speech' && e.error !== 'aborted' && toast(`Speech error: ${e.error}`);
  rec.onend = () => state.listening && rec.start(); // Chrome stops after silences; keep it going
  rec.start();
  setStatus('live', 'Listening');
}

async function startListening() {
  if (!state.session) await newSession();
  state.listening = true;
  setStatus('connecting', 'Connecting…');
  try {
    if (state.config.sttProvider === 'browser') {
      startBrowserStt();
    } else {
      await captureAudio();
      await startDeepgram();
    }
    navigator.wakeLock?.request('screen').then((l) => (audio.wake = l)).catch(() => {});
  } catch (e) {
    toast(e.name === 'NotAllowedError' ? 'Microphone permission was denied.' : e.message, 7000);
    stopListening();
  }
}
function stopListening() {
  state.listening = false;
  audio.rec?.stop();
  audio.rec = null;
  if (audio.ws) {
    audio.ws.onclose = null;
    audio.ws.close();
  }
  audio.ws = null;
  audio.node?.disconnect();
  audio.ctx?.close();
  audio.ctx = audio.node = null;
  audio.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
  audio.streams = [];
  audio.wake?.release?.();
  $('#listenBtn .mic').style.boxShadow = '';
  $('#interim').textContent = '';
  setStatus('idle', 'Idle');
}
$('#listenBtn').addEventListener('click', () => (state.listening ? stopListening() : startListening()));

// ---------- settings
const form = $('#settingsForm');
function openSettings() {
  const c = state.config;
  for (const el of form.elements) {
    if (!el.name || !(el.name in c)) continue;
    if (el.type === 'radio') el.checked = c[el.name] === el.value;
    else if (el.type === 'checkbox') el.checked = Boolean(c[el.name]);
    else el.value = c[el.name] ?? '';
  }
  showProvider();
  $('#settings').showModal();
}
function showProvider() {
  const p = form.elements.provider.value;
  form.querySelectorAll('[data-for]').forEach((d) => (d.hidden = d.dataset.for !== p));
}
form.addEventListener('change', (e) => e.target.name === 'provider' && showProvider());
$('#settingsBtn').addEventListener('click', openSettings);
$('#saveSettings').addEventListener('click', async (e) => {
  e.preventDefault();
  const body = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'radio') {
      if (el.checked) body[el.name] = el.value;
    } else if (el.type === 'checkbox') body[el.name] = el.checked;
    else body[el.name] = el.value;
  }
  try {
    state.config = await api('/api/config', { method: 'PUT', body });
    $('#settings').close();
    updateBanner();
    toast('Settings saved');
  } catch (err) {
    toast(err.message);
  }
});

// ---------- boot
(async () => {
  state.config = await api('/api/config');
  updateBanner();
  await loadDocs();
  const sessions = await api('/api/sessions');
  const saved = localStorage.getItem('cue.session');
  const pick = sessions.find((s) => s.id === saved) || sessions[0];
  pick ? await openSession(pick.id) : await newSession();
})();
