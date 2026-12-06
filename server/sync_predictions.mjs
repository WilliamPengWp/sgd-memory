import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_FILE = path.resolve(__dirname, '../public/predictions-latest.json');
const VENV_PYTHON = path.resolve(__dirname, '../.venv/bin/python');
const SGD_TTS_SCRIPT = path.resolve(__dirname, './sgd_tts.py');

const SOURCES = {
  wfd: 'https://ptenepal.com/pte-predictions/write-from-dictation/',
  rs: 'https://ptenepal.com/pte-predictions/repeat-sentence/',
  ra: 'https://ptenepal.com/pte-predictions/read-aloud/',
  swt: 'https://ptenepal.com/pte-predictions/summarize-written-text/',
  we: 'https://ptenepal.com/pte-predictions/write-essay/',
  sgd: 'https://ptenepal.com/pte-predictions/summarize-group-discussion/',
};

function decodeHtmlEntities(str) {
  return str
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\u2019/g, "'")
    .replace(/\u2018/g, "'")
    .replace(/\u201c|\u201d/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function stableSlug(title) {
  return (
    String(title || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'discussion'
  );
}

function stableSgdNumericId(slug) {
  let h = 2166136261;
  for (let i = 0; i < slug.length; i++) {
    h ^= slug.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return 70000 + (Math.abs(h) % 29000);
}

function parseQCards(html, preferJsonLd = false) {
  const weekMatch = html.match(/PTE Academic[^<"]+?predictions,?\s*([^<"]+)/i);
  const weekLabel = weekMatch ? decodeHtmlEntities(weekMatch[1]) : new Date().toISOString().slice(0, 10);

  const cards = [];
  if (!preferJsonLd) {
    const rawChunks = html.split(/<div\s+class="q-card"/i).slice(1);
    for (const chunk of rawChunks) {
      const idMatch = chunk.match(/id="q(\d+)"/i);
      const num = idMatch ? Number(idMatch[1]) : cards.length + 1;
      const bodyMatch = chunk.match(/<div[^>]*class="q-body"[^>]*>([\s\S]*?)<\/div>/i);
      if (!bodyMatch) continue;
      const isNew = /badge-new|New Prediction/i.test(chunk.slice(0, 400));
      const titleMatch = chunk.match(/<h3[^>]*class="q-title"[^>]*>([\s\S]*?)<\/h3>/i);
      const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ' ')) : '';
      const rawBodyHtml = bodyMatch[1];
      const body = decodeHtmlEntities(rawBodyHtml.replace(/<[^>]+>/g, ' '));
      if (body) {
        cards.push({ num, isNew, title, body, rawBodyHtml });
      }
    }
  }

  if (cards.length === 0) {
    const ldMatches = html.match(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi) || [];
    for (const block of ldMatches) {
      if (!block.includes('ItemList')) continue;
      try {
        const jsonStr = block.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '');
        const parsed = JSON.parse(jsonStr);
        const me = parsed.mainEntity || parsed;
        if (Array.isArray(me?.itemListElement)) {
          for (const el of me.itemListElement) {
            if (el?.name) {
              cards.push({
                num: Number(el.position || cards.length + 1),
                isNew: Number(el.position) <= 12,
                title: '',
                body: decodeHtmlEntities(String(el.name)),
                rawBodyHtml: '',
              });
            }
          }
        }
      } catch {
        // Ignore malformed JSON-LD
      }
    }
  }

  return { weekLabel, cards };
}

function parseSgdDiscussions(html) {
  const parsed = parseQCards(html, false);
  const items = [];
  const usedIds = new Set();
  const usedSlugs = new Set();

  const stopWords = new Set([
    'about', 'after', 'again', 'against', 'agree', 'because', 'before', 'being',
    'between', 'could', 'definitely', 'discuss', 'discussing', 'during', 'every',
    'first', 'going', 'great', 'having', 'maybe', 'other', 'people', 'really',
    'should', 'since', 'something', 'speaker', 'still', 'student', 'students',
    'that', 'their', 'there', 'these', 'think', 'those', 'three', 'through',
    'totally', 'under', 'using', 'where', 'which', 'while', 'would', 'years',
  ]);

  for (const card of parsed.cards) {
    if (!card.rawBodyHtml) continue;
    const pMatches = [...card.rawBodyHtml.matchAll(/<p([^>]*)>([\s\S]*?)<\/p>/gi)];
    let narration = '';
    const turns = [];
    const speakerRoleMap = new Map();

    for (const m of pMatches) {
      const attrs = m[1] || '';
      const inner = m[2] || '';
      const plain = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' '));
      if (!plain) continue;

      if (/sgd-narration/i.test(attrs) || /^Narration\s*:/i.test(plain)) {
        const cleanedNarr = plain.replace(/^Narration\s*:\s*/i, '').trim();
        narration = narration ? `${narration} ${cleanedNarr}` : cleanedNarr;
        continue;
      }

      const spMatch = plain.match(/^([A-Za-z][A-Za-z0-9\s.'-]{1,22})\s*:\s*(.*)$/);
      if (/sgd-speaker/i.test(attrs) && spMatch) {
        const speakerLabel = spMatch[1].trim();
        const spokenText = spMatch[2].trim();
        if (!speakerRoleMap.has(speakerLabel)) {
          speakerRoleMap.set(speakerLabel, speakerRoleMap.size % 3);
        }
        turns.push({
          speaker: speakerLabel,
          roleIdx: speakerRoleMap.get(speakerLabel),
          text: spokenText,
        });
      } else if (spMatch && /^(Speaker|Student|Teacher|Professor|Librarian|Doctor|Manager|Moderator|Host|Interviewer|Woman|Man)/i.test(spMatch[1])) {
        const speakerLabel = spMatch[1].trim();
        const spokenText = spMatch[2].trim();
        if (!speakerRoleMap.has(speakerLabel)) {
          speakerRoleMap.set(speakerLabel, speakerRoleMap.size % 3);
        }
        turns.push({
          speaker: speakerLabel,
          roleIdx: speakerRoleMap.get(speakerLabel),
          text: spokenText,
        });
      } else if (turns.length > 0) {
        // Continuation line wrapped across <p> tags
        const last = turns[turns.length - 1];
        // Clean broken PDF hyphen/bracket artifacts like "T [echnical]"
        const joined = `${last.text} ${plain}`
          .replace(/\b([A-Za-z])\s+\[([a-z]+)\]/g, '$1$2')
          .replace(/\s+/g, ' ')
          .trim();
        last.text = joined;
      } else if (narration) {
        narration = `${narration} ${plain}`.replace(/\s+/g, ' ').trim();
      }
    }

    if (turns.length < 3) {
      // Handle inline single-paragraph format: "Narrator: ... Student 1: ... Jason: ... Maya: ..."
      const fullBodyPlain = decodeHtmlEntities(card.rawBodyHtml.replace(/<[^>]+>/g, ' '))
        .replace(/\b([A-Za-z])\s+\[([a-z]+)\]/g, '$1$2');
      const inlineRe =
        /(?:^|\s)(Narrator|Narration|Speaker\s*\d+|Student\s*\d*|Professor|Teacher|Admin(?:\s+Staff)?|Librarian|Barista|[A-Z][a-z]{2,12})\s*:\s+/g;
      const hits = [...fullBodyPlain.matchAll(inlineRe)];
      if (hits.length >= 3) {
        narration = '';
        turns.length = 0;
        speakerRoleMap.clear();
        for (let k = 0; k < hits.length; k++) {
          const label = hits[k][1].trim();
          const startIdx = (hits[k].index ?? 0) + hits[k][0].length;
          const endIdx = k + 1 < hits.length ? hits[k + 1].index ?? fullBodyPlain.length : fullBodyPlain.length;
          const text = fullBodyPlain.slice(startIdx, endIdx).trim();
          if (!text) continue;
          if (/^(Narrator|Narration)$/i.test(label)) {
            narration = text;
          } else {
            if (!speakerRoleMap.has(label)) {
              speakerRoleMap.set(label, speakerRoleMap.size % 3);
            }
            turns.push({
              speaker: label,
              roleIdx: speakerRoleMap.get(label),
              text,
            });
          }
        }
      }
    }

    if (turns.length < 3) continue;

    let slug = stableSlug(card.title || `sgd-${card.num}`);
    if (usedSlugs.has(slug)) slug = `${slug}-${card.num}`;
    usedSlugs.add(slug);

    let id = stableSgdNumericId(slug);
    while (usedIds.has(id)) id++;
    usedIds.add(id);

    const fullText = turns.map((t) => t.text).join(' ');
    const wordList = (fullText.toLowerCase().match(/[a-z]{5,}/g) || []).filter((w) => !stopWords.has(w));
    const freq = new Map();
    for (const w of wordList) freq.set(w, (freq.get(w) || 0) + 1);
    const keywords = [...freq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 14)
      .map((e) => e[0]);

    const totalWords = fullText.split(/\s+/).filter(Boolean).length;
    const estDurationSec = Math.max(45, Math.round((totalWords / 145) * 60 + turns.length * 0.6));

    items.push({
      id,
      audioSlug: slug,
      title: card.title || `Group Discussion #${card.num}`,
      narration: narration || `Three speakers are discussing ${(card.title || 'an academic topic').toLowerCase()}.`,
      turns,
      keywords,
      wordCount: totalWords,
      estDurationSec,
      isNew: card.isNew || card.num <= 8,
    });
  }

  return items;
}

function splitRsChunks(sentence) {
  const words = sentence.trim().split(/\s+/);
  if (words.length <= 6) {
    return { chunkA: sentence.trim(), chunkB: '' };
  }
  const commaIdx = words.findIndex((w, i) => i >= 3 && i <= words.length - 3 && w.endsWith(','));
  const splitAt = commaIdx !== -1 ? commaIdx + 1 : Math.ceil(words.length * 0.55);
  return {
    chunkA: words.slice(0, splitAt).join(' '),
    chunkB: words.slice(splitAt).join(' '),
  };
}

function addSenseSlashes(passage) {
  return passage
    .replace(/([,;:])\s+/g, '$1 / ')
    .replace(/\.\s+/g, '. / ')
    .replace(/\s+(which|that|because|while|although|where|when|and\s+therefore)\s+/gi, ' / $1 ');
}

function pickDistractors(sentence) {
  const pool = ['were', 'has', 'their', 'these', 'affect', 'adapted', 'studying', 'policies'];
  const lower = new Set(sentence.toLowerCase().replace(/[^a-z\s]/g, '').split(/\s+/));
  const chosen = pool.filter((w) => !lower.has(w)).slice(0, 2);
  return chosen.length === 2 ? chosen : ['were', 'has'];
}

async function fetchHtml(url) {
  const resp = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/128.0 Safari/537.36',
    },
    signal: AbortSignal.timeout(18000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
  return await resp.text();
}

export async function syncWeeklyPredictions(pgPool = null, opts = {}) {
  const syncedAt = new Date().toISOString();
  let weekLabel = syncedAt.slice(0, 10);

  const wfdHtml = await fetchHtml(SOURCES.wfd);
  const wfdParsed = parseQCards(wfdHtml, true);
  if (wfdParsed.weekLabel) weekLabel = wfdParsed.weekLabel;

  const wfdItems = wfdParsed.cards
    .filter((c) => {
      const wc = c.body.split(/\s+/).length;
      return wc >= 5 && wc <= 22;
    })
    .slice(0, 160)
    .map((c, idx) => {
      const text = /[.?!]$/.test(c.body) ? c.body : `${c.body}.`;
      return {
        id: 2001 + idx,
        text: text.charAt(0).toUpperCase() + text.slice(1),
        isNew: c.isNew || idx < 12,
        distractors: pickDistractors(text),
      };
    });

  const rsHtml = await fetchHtml(SOURCES.rs);
  const rsParsed = parseQCards(rsHtml, true);
  const rsItems = rsParsed.cards
    .filter((c) => {
      const wc = c.body.split(/\s+/).length;
      return wc >= 5 && wc <= 20;
    })
    .slice(0, 120)
    .map((c, idx) => {
      const text = /[.?!]$/.test(c.body) ? c.body : `${c.body}.`;
      const { chunkA, chunkB } = splitRsChunks(text);
      return {
        id: 3001 + idx,
        chunkA,
        chunkB,
        isNew: c.isNew || idx < 10,
      };
    });

  const raHtml = await fetchHtml(SOURCES.ra);
  const raParsed = parseQCards(raHtml);
  const raItems = raParsed.cards
    .filter((c) => c.body.split(/\s+/).length >= 30)
    .slice(0, 30)
    .map((c, idx) => ({
      id: 4001 + idx,
      title: c.title || `Read Aloud #${c.num}`,
      plainText: c.body,
      markedText: addSenseSlashes(c.body),
      isNew: c.isNew || idx < 6,
    }));

  const swtHtml = await fetchHtml(SOURCES.swt);
  const swtParsed = parseQCards(swtHtml);
  const swtItems = swtParsed.cards
    .filter((c) => c.body.split(/\s+/).length >= 45)
    .slice(0, 20)
    .map((c, idx) => {
      const words = c.body.toLowerCase().match(/[a-z]{6,}/g) || [];
      const freq = new Map();
      for (const w of words) freq.set(w, (freq.get(w) || 0) + 1);
      const keywords = [...freq.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map((e) => e[0]);
      return {
        id: `swt-live-${idx + 1}`,
        type: 'SWT',
        title: c.title || `SWT 預測 #${c.num}`,
        sourceText: c.body,
        keywords,
        isNew: c.isNew || idx < 5,
      };
    });

  const weHtml = await fetchHtml(SOURCES.we);
  const weParsed = parseQCards(weHtml);
  const weItems = weParsed.cards
    .filter((c) => c.body.split(/\s+/).length >= 8)
    .slice(0, 20)
    .map((c, idx) => {
      const keywords = [...new Set(c.body.toLowerCase().match(/[a-z]{5,}/g) || [])].slice(0, 6);
      return {
        id: `we-live-${idx + 1}`,
        type: 'WE',
        title: c.title || `WE 大作文預測 #${c.num}`,
        sourceText: c.body,
        keywords,
        isNew: c.isNew || idx < 5,
      };
    });

  let sgdItems = [];
  try {
    const sgdHtml = await fetchHtml(SOURCES.sgd);
    sgdItems = parseSgdDiscussions(sgdHtml);
  } catch (err) {
    console.warn('[pte-prediction-sync] SGD fetch warning:', err.message);
  }

  const payload = {
    syncedAt,
    weekLabel,
    counts: {
      wfd: wfdItems.length,
      rs: rsItems.length,
      ra: raItems.length,
      swt: swtItems.length,
      we: weItems.length,
      sgd: sgdItems.length,
    },
    wfd: wfdItems,
    rs: rsItems,
    ra: raItems,
    swt: swtItems,
    we: weItems,
    sgd: sgdItems,
  };

  if (pgPool) {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS pte_prediction_bank (
        bank_id TEXT PRIMARY KEY,
        payload_json JSONB NOT NULL,
        synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await pgPool.query(
      `INSERT INTO pte_prediction_bank (bank_id, payload_json, synced_at)
       VALUES ('latest', $1::jsonb, NOW())
       ON CONFLICT (bank_id) DO UPDATE SET payload_json = EXCLUDED.payload_json, synced_at = NOW()`,
      [JSON.stringify(payload)]
    );
  }

  try {
    fs.mkdirSync(path.dirname(SNAPSHOT_FILE), { recursive: true });
    fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(payload, null, 2));
  } catch {
    // Read-only filesystem in systemd ProtectSystem=strict is expected when writing to DB instead
  }

  // Pre-synthesize any missing multi-speaker SGD MP3s if running on Oracle VM 2 with edge-tts venv
  if (opts.renderSgdAudio && sgdItems.length > 0 && fs.existsSync(VENV_PYTHON) && fs.existsSync(SGD_TTS_SCRIPT)) {
    const tmpJson = path.join(os.tmpdir(), `sgd_batch_${process.pid}.json`);
    try {
      fs.writeFileSync(tmpJson, JSON.stringify({ sgd: sgdItems }));
      spawnSync(VENV_PYTHON, [SGD_TTS_SCRIPT, '--batch-json', tmpJson], {
        stdio: 'inherit',
        timeout: 15 * 60 * 1000,
      });
    } finally {
      try {
        fs.unlinkSync(tmpJson);
      } catch {}
    }
  }

  return payload;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dbUrl = process.env.DATABASE_URL || '';
  const renderAudio = !process.argv.includes('--no-audio');
  let pool = null;
  if (dbUrl) {
    const pg = await import('pg');
    const useTls = dbUrl.includes('sslmode=');
    const cleanConn = dbUrl.replace(/[?&]sslmode=[^&]+/g, '').replace(/\?$/, '');
    pool = new pg.default.Pool({
      connectionString: cleanConn,
      max: 2,
      ssl: useTls ? { rejectUnauthorized: false } : false,
    });
  }
  try {
    const res = await syncWeeklyPredictions(pool, { renderSgdAudio: renderAudio });
    console.log('[pte-prediction-sync] OK:', res.weekLabel, res.counts);
  } finally {
    if (pool) await pool.end();
  }
}
