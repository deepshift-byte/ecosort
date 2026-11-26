// Document parsing, chunking and BM25 retrieval. Everything is in memory and on local disk.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const STOP = new Set(
  'a an and are as at be but by can could did do does for from had has have how i if in into is it its me my of on or our so that the their them then there these they this to us was we were what when where which who why will with would you your about any also just like get got than too very more most some such only own same should shall may might must am been being here out up down over under again further once both each few other nor not no yes ok okay um uh yeah'.split(
    ' ',
  ),
);

export function tokenize(text) {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map(stem);
}

function stem(t) {
  if (t.length > 5 && t.endsWith('ing')) return t.slice(0, -3);
  if (t.length > 4 && t.endsWith('ies')) return t.slice(0, -3) + 'y';
  if (t.length > 4 && t.endsWith('ed')) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('es')) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
  return t;
}

export function chunkText(text, size = 900, overlap = 150) {
  const clean = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (!clean) return [];
  const paras = clean.split(/\n\n+/);
  const chunks = [];
  let cur = '';
  const push = () => {
    if (cur.trim()) chunks.push(cur.trim());
  };
  for (const p of paras) {
    if (p.length > size) {
      // Long paragraph: split on sentence boundaries, falling back to hard cuts.
      const sentences = p.match(/[^.!?\n]+[.!?]*\s*/g) || [p];
      for (const s of sentences) {
        if ((cur + s).length > size && cur) {
          push();
          cur = cur.slice(-overlap);
        }
        cur += s;
        while (cur.length > size * 1.5) {
          chunks.push(cur.slice(0, size).trim());
          cur = cur.slice(size - overlap);
        }
      }
    } else {
      if ((cur + '\n\n' + p).length > size && cur) {
        push();
        cur = cur.slice(-overlap);
      }
      cur += (cur ? '\n\n' : '') + p;
    }
  }
  push();
  return chunks;
}

export async function extractText(filename, buffer) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.pdf') {
    const { PDFParse } = await import('pdf-parse');
    const parser = new PDFParse({ data: new Uint8Array(buffer) });
    try {
      const res = await parser.getText();
      return (res.text || '').replace(/\n*-- \d+ of \d+ --\n*/g, '\n\n');
    } finally {
      await parser.destroy?.();
    }
  }
  if (ext === '.docx') {
    const mammoth = (await import('mammoth')).default;
    const res = await mammoth.extractRawText({ buffer });
    return res.value || '';
  }
  if (['.html', '.htm'].includes(ext)) {
    return buffer
      .toString('utf8')
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
  }
  if (['.txt', '.md', '.markdown', '.csv', '.json', '.tsv', '.log', '.rtf', '.xml', '.yaml', '.yml'].includes(ext) || !ext) {
    return buffer.toString('utf8');
  }
  throw new Error(`Unsupported file type: ${ext}. Use PDF, DOCX, TXT, MD, CSV or HTML.`);
}

export class DocStore {
  constructor(dir) {
    this.dir = dir;
    this.docs = new Map(); // id -> {id,name,size,chars,createdAt,text,chunks:[{text,tokens,len}]}
  }

  async load() {
    await fs.mkdir(this.dir, { recursive: true });
    for (const f of await fs.readdir(this.dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const d = JSON.parse(await fs.readFile(path.join(this.dir, f), 'utf8'));
        this.#index(d);
      } catch (e) {
        console.warn('Skipping unreadable doc', f, e.message);
      }
    }
  }

  #index(d) {
    d.chunks = chunkText(d.text).map((text) => {
      const tokens = tokenize(text);
      const tf = new Map();
      for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
      return { text, tf, len: tokens.length };
    });
    this.docs.set(d.id, d);
    return d;
  }

  async add(name, text) {
    const id = crypto.randomUUID();
    const d = { id, name, chars: text.length, createdAt: new Date().toISOString(), text };
    await fs.writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(d));
    return this.#index(d);
  }

  async remove(id) {
    this.docs.delete(id);
    await fs.rm(path.join(this.dir, `${id}.json`), { force: true });
  }

  list() {
    return [...this.docs.values()]
      .map(({ id, name, chars, createdAt, chunks }) => ({ id, name, chars, createdAt, chunks: chunks.length }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Build the documents block for the answer prompt.
   * Small libraries are sent whole (best quality, and the stable prefix is cached by the model provider).
   * Large libraries are narrowed to the top BM25 chunks for the query.
   */
  context(docIds, query, { fullContextChars = 150000, topK = 8 } = {}) {
    const docs = (docIds?.length ? docIds.map((id) => this.docs.get(id)) : [...this.docs.values()]).filter(Boolean);
    if (!docs.length) return { block: '', sources: [], mode: 'none' };
    const total = docs.reduce((n, d) => n + d.text.length, 0);
    if (total <= fullContextChars) {
      return {
        block: docs.map((d) => `<document name="${d.name}">\n${d.text.trim()}\n</document>`).join('\n\n'),
        sources: docs.map((d) => d.name),
        mode: 'full',
      };
    }
    const hits = this.search(docs, query, topK);
    return {
      block: hits.map((h) => `<excerpt document="${h.doc}">\n${h.text}\n</excerpt>`).join('\n\n'),
      sources: [...new Set(hits.map((h) => h.doc))],
      mode: 'retrieval',
    };
  }

  search(docs, query, topK = 8) {
    const q = [...new Set(tokenize(query))];
    const all = docs.flatMap((d) => d.chunks.map((c) => ({ ...c, doc: d.name })));
    if (!all.length) return [];
    const N = all.length;
    const avg = all.reduce((n, c) => n + c.len, 0) / N || 1;
    const df = new Map(q.map((t) => [t, all.filter((c) => c.tf.has(t)).length]));
    const k1 = 1.4;
    const b = 0.75;
    const scored = all.map((c) => {
      let s = 0;
      for (const t of q) {
        const f = c.tf.get(t);
        if (!f) continue;
        const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
        s += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * c.len) / avg));
      }
      return { doc: c.doc, text: c.text, score: s };
    });
    scored.sort((a, b2) => b2.score - a.score);
    const top = scored.filter((s) => s.score > 0).slice(0, topK);
    return top.length ? top : scored.slice(0, Math.min(3, scored.length));
  }
}
