// Thin clients for Gemini and any OpenAI-compatible API (Groq, OpenAI, OpenRouter, Together, Cerebras, ...).
// Both support a fast JSON call (question detection) and a streamed text call (answers).

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models';

function thinkingFor(model) {
  // Thinking adds latency; turn it off or to the minimum for speed.
  if (/gemini-3/i.test(model)) return { thinkingLevel: /pro/i.test(model) ? 'low' : 'minimal' };
  return { thinkingBudget: 0 };
}

async function geminiFetch(cfg, model, body, stream, signal) {
  const url = `${GEMINI}/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
  const send = (b) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.geminiKey },
      body: JSON.stringify(b),
      signal,
    });
  let res = await send(body);
  if (res.status === 400 && body.generationConfig?.thinkingConfig) {
    // Some models reject this thinking setting; retry without it.
    const { thinkingConfig, ...gc } = body.generationConfig;
    res = await send({ ...body, generationConfig: gc });
  }
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 400)}`);
  return res;
}

async function* sseLines(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  if (buf.trim().startsWith('data:')) yield buf.trim().slice(5).trim();
}

function openaiFetch(cfg, body, signal) {
  const base = (cfg.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  return fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.openaiKey}` },
    body: JSON.stringify(body),
    signal,
  }).then(async (res) => {
    if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 400)}`);
    return res;
  });
}

export function parseJsonLoose(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try {
    return JSON.parse(t);
  } catch {
    const m = t.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error(`Model did not return JSON: ${t.slice(0, 200)}`);
  }
}

/** Fast, non-streamed JSON call used for question detection. */
export async function completeJson(cfg, { system, user, model, signal }) {
  if (cfg.provider === 'openai') {
    const res = await openaiFetch(
      cfg,
      {
        model: model || cfg.openaiDetectModel || cfg.openaiModel,
        temperature: 0,
        max_tokens: 200,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      },
      signal,
    );
    const j = await res.json();
    return parseJsonLoose(j.choices?.[0]?.message?.content);
  }
  const m = model || cfg.geminiDetectModel;
  const res = await geminiFetch(
    cfg,
    m,
    {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 200,
        responseMimeType: 'application/json',
        thinkingConfig: thinkingFor(m),
      },
    },
    false,
    signal,
  );
  const j = await res.json();
  const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('');
  return parseJsonLoose(text);
}

/** Streamed answer. Yields text deltas. */
export async function* streamText(cfg, { system, user, model, signal }) {
  if (cfg.provider === 'openai') {
    const res = await openaiFetch(
      cfg,
      {
        model: model || cfg.openaiModel,
        temperature: 0.2,
        max_tokens: 500,
        stream: true,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      },
      signal,
    );
    for await (const data of sseLines(res)) {
      if (data === '[DONE]') return;
      try {
        const d = JSON.parse(data).choices?.[0]?.delta?.content;
        if (d) yield d;
      } catch {
        /* ignore keep-alive lines */
      }
    }
    return;
  }
  const m = model || cfg.geminiModel;
  const res = await geminiFetch(
    cfg,
    m,
    {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 600, thinkingConfig: thinkingFor(m) },
    },
    true,
    signal,
  );
  for await (const data of sseLines(res)) {
    try {
      const parts = JSON.parse(data).candidates?.[0]?.content?.parts || [];
      for (const p of parts) if (p.text && !p.thought) yield p.text;
    } catch {
      /* ignore partial lines */
    }
  }
}
