# Cue: live answers from your documents

Cue listens to a conversation (a meeting, sales call, interview or class), works out when someone asks a real question, and answers it on screen within a second or two using **your uploaded documents**.

1. Upload documents (PDF, DOCX, TXT, MD, CSV, HTML, or pasted text).
2. Start a session and press **Start listening**.
3. Every utterance is transcribed live. Questions are highlighted, and answers stream into the right-hand panel with the source document named.

## How it works

```
mic (+ meeting tab audio) ─► AudioWorklet (16 kHz PCM) ─► Cue server ─► Deepgram Nova-3 streaming STT
                                                              │
         finished utterance ◄─────────────────────────────────┘
                │
                ▼
  1. pre-filter  (drops "okay", "yeah", fillers: no AI call)
  2. DETECT      fast model, JSON out, thinking off. Is the newest utterance a real question?
                 Rewrites follow-ups ("and for enterprise?") into standalone questions.
  3. ANSWER      streamed from the documents (whole library if small, BM25 top chunks if large)
```

* **Speech-to-text**: Deepgram Nova-3 streaming, with interim results, smart formatting, speaker labels (diarization) and *key terms* to boost names and jargon. Your key stays on the server. If you have no key, a free **Browser** mode uses Chrome's built-in speech recognition (microphone only).
* **Meeting audio**: tick *Meeting audio* and share the Zoom/Meet/Teams **browser tab** with "Share tab audio" turned on. Cue then hears the other people as well as your mic.
* **AI**: Google Gemini Flash (default: `gemini-flash-latest` answers, `gemini-flash-lite-latest` detects), or any OpenAI-compatible API such as **Groq** (very fast), OpenAI, OpenRouter, Cerebras or Together. Model names are editable in Settings.
* **Question detection prompt** (`lib/prompts.js`): only real information-seeking questions count, including implicit ones ("I'd love to understand how pricing works"). It skips statements, rhetorical and tag questions ("…right?"), greetings, tech checks ("can you hear me?"), action requests ("send me the deck"), personal questions no document could answer, unfinished fragments, and repeats. A confidence threshold (*Question sensitivity* in Settings) controls how eager it is.
* **Answers**: lead with the direct answer, under ~70 words, cite the document, and say "Not in your documents" instead of inventing facts. Optionally a clearly labelled general-knowledge fallback. Add "About you" in Settings (e.g. *"I'm the sales engineer for Acme; answer as talking points"*).

Sessions (transcript plus Q&A) are saved and can be exported as Markdown. Hover any transcript line and click **Answer** to force an answer, or type a question in the box.

## Run it

Requires Node.js 20+ and Chrome or Edge.

```bash
cd cue
npm install
npm start            # http://localhost:3000
```

Open the page, click ⚙ **Settings**, and paste:

| Key | Where to get it |
|---|---|
| Deepgram | <https://console.deepgram.com> (free credit) |
| Gemini | <https://aistudio.google.com/apikey> (free tier) |
| or Groq / OpenAI-compatible | <https://console.groq.com/keys> |

Keys can also come from environment variables: `DEEPGRAM_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`. Everything (keys, documents, sessions) is stored locally in `cue/data/`, which git ignores.

Other options: `PORT`, `HOST` (default `127.0.0.1`; set `0.0.0.0` to use it from your phone on the same Wi-Fi, though microphones need HTTPS or localhost), `CUE_DATA_DIR`, and `CUE_FAKE_LLM=1`, a demo mode with no AI calls.

## Check question detection with your own key

`eval/cases.js` holds 40 labelled meeting lines: 20 real questions (including implicit ones and follow-ups) and 20 that must be ignored (tech checks, small talk, tag questions, requests, statements, repeats). Run them against the model you configured:

```bash
GEMINI_API_KEY=your-key npm run eval
DETECT_MODEL=gemini-flash-latest GEMINI_API_KEY=your-key npm run eval   # compare another model
```

It prints accuracy, median and p90 latency, and every case it got wrong with the model's reasoning. Add your own lines from real calls to `eval/cases.js`, then adjust `lib/prompts.js` until the score is where you want it.

## Tests

```bash
npm test
```

Covers chunking and retrieval, document parsing, the detection/answer pipeline (low confidence, repeats, no-key mode), the exact Gemini and OpenAI-compatible request formats (with mocked HTTP), settings masking, and an end-to-end HTTP run of the server.
