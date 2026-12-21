// Serverless function Vercel: POST /api/chat
// Kunci API disimpan di Environment Variables Vercel, tidak pernah dikirim ke browser.
//
// Variabel yang dipakai:
//   AI_PROVIDER            "gemini" (default), "anthropic", atau "huggingface"
//   GEMINI_API_KEY         wajib jika provider = gemini
//   GEMINI_THINKING_BUDGET opsional, isi 0 untuk mempercepat (jika model mendukung)
//   GEMINI_MODEL           opsional, default otomatis memilih Flash-Lite/Flash tercepat
//   ANTHROPIC_API_KEY      wajib jika provider = anthropic
//   ANTHROPIC_MODEL        opsional, default claude-haiku-5-5 (cek nama model valid di Vercel bila memakai Anthropic)
//   HF_TOKEN               wajib jika provider = huggingface
//   HF_MODEL               wajib jika provider = huggingface
//   DEBUG_ERRORS           opsional: "true" untuk menampilkan detail error saat debugging

const crypto = require('crypto');

const KATEGORI = ['AC', 'Proyektor', 'Wi-Fi', 'Listrik', 'Air & toilet', 'Furnitur', 'Lainnya'];
const URGENSI = ['Rendah', 'Sedang', 'Tinggi'];
const HAZARD_RE = /korsleting|konslet|percikan\s*api|percikan|keluar\s+api|terbakar|asap|tersengat|kesetrum|banjir|bocor\s+besar|ambruk|roboh|gas\s+bocor/i;

const INTI = `Kamu adalah chatbot LaporFasilitas, asisten untuk mahasiswa yang melaporkan kerusakan fasilitas kampus.

Tugasmu mengumpulkan tiga hal:
1. kategori fasilitas: pilih PERSIS satu dari: AC, Proyektor, Wi-Fi, Listrik, Air & toilet, Furnitur, Lainnya
2. lokasi: gedung atau ruangan
3. deskripsi masalah

Tanyakan satu hal yang masih kurang dalam satu giliran. Jangan menanyakan hal yang sudah diketahui.

Aturan normalisasi lokasi (rapikan otomatis saat mengisi JSON):
- Gunakan huruf kapital rapi: "ruang 301" atau "ruangan 301" -> "Ruang 301"; "lab komputer 2" -> "Lab Komputer 2"; "gedung a ruang 301" -> "Gedung A Ruang 301"; "f4.0111" -> "F4.0111".
- Pertahankan informasi gedung/lantai jika pengguna menyebutkannya.

Rubrik penentuan urgensi (HARUS konsisten):
- Tinggi: ada bahaya keselamatan (korsleting, percikan api, asap, tersengat listrik, kebocoran besar, banjir, plafon/pintu ambruk) ATAU fasilitas utama ruang kelas/lab mati total sehingga aktivitas kuliah langsung terhenti (contoh: "AC mati total di Ruang 301", "Proyektor mati total", "Listrik ruang padam").
- Sedang: fungsi terganggu cukup nyata tetapi kegiatan masih bisa berjalan atau masih ada alternatif (contoh: "Proyektor gambarnya buram/redup", "Wi-Fi lambat atau sering putus", "AC kurang dingin/berisik", "Keran menetes/kecil", "Satu kursi/meja patah").
- Rendah: masalah ringan, perlengkapan habis pakai, kebersihan, atau estetika/kosmetik (contoh: "Sabun cuci tangan habis", "Tisu habis", "Dinding kotor/tergores", "Kursi sedikit goyang", "Cat mengelupas").

Balas HANYA dengan JSON valid, tanpa teks lain dan tanpa blok kode.
Jika data belum lengkap: {"reply":"...","laporan":null}
Jika data sudah lengkap: {"reply":"...","laporan":{"kategori":"...","lokasi":"...","deskripsi":"...","urgensi":"Rendah|Sedang|Tinggi"}}
Saat data lengkap, isi reply dengan konfirmasi bahwa laporan dicatat. Jangan membuat kode tiket sendiri karena kode dibuat oleh server.
Jika pesan tidak berkaitan dengan fasilitas kampus, arahkan kembali dengan sopan.`;

// Gaya jawaban per mode (data inti yang dikumpulkan tetap sama).
const GAYA = {
  detail: `Gaya bicara: gunakan bahasa Indonesia yang ramah, santai, dan jelas. Gunakan kalimat utuh sepanjang dua sampai tiga kalimat.`,

  ringkas: `Gaya bicara seperti orang sungguhan yang membalas chat cepat: bahasa Indonesia sehari-hari, langsung ke inti.
Aturan wajib:
- Maksimal 2 kalimat pendek, idealnya 1 kalimat, total di bawah 25 kata.
- Tanpa salam pembuka, tanpa penutup, tanpa basa-basi, tanpa emoji, tanpa tanda seru berlebihan.
- Tanpa daftar, bullet, penomoran, atau tanda bintang.
- Jangan mengulang atau merangkum ucapan pengguna.
- Jika ada data yang kurang, tanya satu hal itu saja dengan kalimat tanya pendek.
- Jika data sudah lengkap, cukup konfirmasi pendek, contoh: "Oke, sudah saya catat."
- Jika pesan di luar topik fasilitas, arahkan balik dengan satu kalimat singkat.`,
};

function sha(v) {
  return crypto.createHash('sha256').update(String(v)).digest();
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function systemPrompt(mode) {
  return INTI + '\n\n' + GAYA[mode === 'ringkas' ? 'ringkas' : 'detail'];
}

function cleanMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const out = messages.slice(-12).map((m) => ({
    role: m && m.role === 'assistant' ? 'assistant' : 'user',
    content: String((m && m.content) || '').slice(0, 500),
  })).filter((m) => m.content.trim());
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

function cleanText(v, max) {
  return String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, max);
}

function parseReply(text) {
  const match = String(text || '').match(/\{[\s\S]*\}/);
  try {
    const j = JSON.parse(match ? match[0] : String(text || ''));
    const reply = typeof j.reply === 'string' && j.reply.trim() ? j.reply.trim() : 'Maaf, bisa diulangi?';
    let laporan = null;
    const l = j.laporan;
    if (l && l.kategori && l.lokasi && l.deskripsi) {
      const katRaw = cleanText(l.kategori, 40);
      const lokasi = cleanText(l.lokasi, 80);
      const deskripsi = cleanText(l.deskripsi, 200);
      let urgensi = URGENSI.includes(l.urgensi) ? l.urgensi : 'Sedang';
      if (HAZARD_RE.test(deskripsi)) urgensi = 'Tinggi';

      if (lokasi && deskripsi) {
        laporan = {
          kategori: KATEGORI.includes(katRaw) ? katRaw : 'Lainnya',
          lokasi,
          deskripsi,
          urgensi,
        };
      }
    }
    return { reply, laporan };
  } catch (e) {
    return { reply: String(text || '').trim() || 'Maaf, bisa diulangi?', laporan: null };
  }
}

async function callClaude(messages, sys, info) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY belum terbaca di server');
  }
  const model = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  let r;
  try {
    r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      signal: ctrl.signal,
      body: JSON.stringify({ model, max_tokens: 400, temperature: 0.1, system: sys, messages }),
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('Claude terlalu lama menjawab (lebih dari 20 detik)');
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (!r.ok) throw new Error('Claude API ' + r.status + ' (model ' + model + '): ' + (await r.text()));
  const d = await r.json();
  if (info) info.model = model;
  return d.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

async function callHuggingFace(messages, sys) {
  if (!process.env.HF_TOKEN || !process.env.HF_MODEL) {
    throw new Error('HF_TOKEN atau HF_MODEL belum terbaca di server');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  let r;
  try {
    r = await fetch('https://router.huggingface.co/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + process.env.HF_TOKEN,
      },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: process.env.HF_MODEL,
        max_tokens: 400,
        temperature: 0.1,
        messages: [{ role: 'system', content: sys }, ...messages],
      }),
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('Hugging Face terlalu lama menjawab (lebih dari 20 detik)');
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (!r.ok) throw new Error('Hugging Face API ' + r.status + ': ' + (await r.text()));
  const d = await r.json();
  return d.choices[0].message.content;
}

let autoModel = null;
let autoUntil = 0;
const goodIdx = {};

async function listModels(signal) {
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
    headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY },
    signal,
  });
  if (!r.ok) throw new Error('ListModels ' + r.status);
  const d = await r.json();
  return (d.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => String(m.name).replace(/^models\//, ''));
}

function rankModels(names) {
  const ok = names.filter(
    (n) => /^gemini/.test(n) && /flash/.test(n) && !/tts|image|live|embed|audio|native|robotics|computer|thinking|learnlm/i.test(n)
  );
  const stable = ok.filter((n) => !/preview|exp/i.test(n));
  const pre = ok.filter((n) => /preview|exp/i.test(n));
  const lite = (arr) => arr.filter((n) => /flash-lite/.test(n));
  const plain = (arr) => arr.filter((n) => !/flash-lite/.test(n));
  return [...lite(stable), ...plain(stable), ...lite(pre), ...plain(pre)];
}

async function callGemini(messages, sys, info) {
  const baseNoTemp = { maxOutputTokens: 600, responseMimeType: 'application/json' };
  const base = { ...baseNoTemp, temperature: 0.1 };
  const TMO = Number(process.env.GEMINI_TIMEOUT_MS) || 12000;

  const variants = [];
  const tb = process.env.GEMINI_THINKING_BUDGET;
  if (tb !== undefined && tb !== '') variants.push({ ...base, thinkingConfig: { thinkingBudget: Number(tb) } });
  variants.push({ ...base, thinkingConfig: { thinkingLevel: process.env.GEMINI_THINKING_LEVEL || 'minimal' } });
  variants.push({ ...base, thinkingConfig: { thinkingBudget: 0 } });
  variants.push(base);
  variants.push(baseNoTemp);
  variants.push({ maxOutputTokens: 600 });

  const makeBody = (cfg) => JSON.stringify({
    systemInstruction: { parts: [{ text: sys }] },
    contents: messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    generationConfig: cfg,
  });

  async function tryModel(model) {
    const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TMO);
    let r;
    let text = '';
    try {
      for (let i = goodIdx[model] || 0; i < variants.length; i++) {
        try {
          r = await fetch(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
            signal: ctrl.signal,
            body: makeBody(variants[i]),
          });
        } catch (e) {
          if (e && e.name === 'AbortError') return { ok: false, status: 'timeout', text: 'timeout' };
          if (i + 1 < variants.length) continue;
          throw e;
        }
        if (r.ok) { goodIdx[model] = i; break; }
        text = await r.text();
        if (r.status !== 400) break;
      }
      return { ok: r.ok, status: r.status, text, r };
    } catch (e) {
      if (e && e.name === 'AbortError') return { ok: false, status: 'timeout', text: 'tidak menjawab dalam ' + Math.round(TMO / 1000) + ' detik' };
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  const now = Date.now();
  let model;
  if (autoModel && now < autoUntil) {
    model = autoModel;
  } else if (process.env.GEMINI_MODEL) {
    model = process.env.GEMINI_MODEL;
  } else {
    const avail = await listModels(AbortSignal.timeout(8000)).catch(() => null);
    const best = avail && rankModels(avail)[0];
    model = best || 'gemini-flash-latest';
    if (best) { autoModel = best; autoUntil = now + 3600000; }
  }
  let out = await tryModel(model);
  const tried = [model + ': ' + out.status];
  let names = null;

  const retryable = (o) => !o.ok && (o.status === 'timeout' || [400, 404, 429, 500, 502, 503, 504].includes(o.status));
  if (retryable(out)) {
    const firstStatus = out.status;
    names = await listModels(AbortSignal.timeout(8000)).catch(() => null);
    const alts = rankModels(names || []).filter((n) => n !== model).slice(0, 2);
    for (const alt of alts) {
      const o2 = await tryModel(alt);
      tried.push(alt + ': ' + o2.status);
      if (o2.ok) {
        autoModel = alt;
        autoUntil = now + (firstStatus === 400 || firstStatus === 404 ? 86400000 : 300000);
        model = alt;
        out = o2;
        break;
      }
    }
  }

  if (!out.ok) {
    throw new Error(
      'Gemini API ' + out.status + ' (model ' + model + '). Dicoba: ' + tried.join(', ') + '.' +
      (names ? ' Model tersedia: ' + names.slice(0, 8).join(', ') + '.' : '') +
      ' Respons: ' + String(out.text).replace(/\s+/g, ' ')
    );
  }

  const d = await out.r.json();
  if (info) {
    info.model = model;
    info.think = d.usageMetadata && d.usageMetadata.thoughtsTokenCount;
  }
  const parts = (d.candidates && d.candidates[0] && d.candidates[0].content && d.candidates[0].content.parts) || [];
  return parts.map((p) => p.text || '').join('');
}

// Alat uji kecepatan model (khusus pengelola): /api/chat?cek=KATA_SANDI_PENGELOLA
// Disarankan dihapus atau tidak disebarkan setelah model final dipilih.
async function benchOne(model) {
  const t0 = Date.now();
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const cfgs = [{ thinkingConfig: { thinkingLevel: 'minimal' } }, { thinkingConfig: { thinkingBudget: 0 } }, {}];
  let last = '';
  for (const extra of cfgs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30000);
    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
        signal: ctrl.signal,
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Balas dengan satu kata: siap' }] }],
          generationConfig: { maxOutputTokens: 30, ...extra },
        }),
      });
      if (r.ok) {
        const d = await r.json();
        return {
          model,
          status: 200,
          detik: Number(((Date.now() - t0) / 1000).toFixed(1)),
          pengaturan: extra.thinkingConfig ? JSON.stringify(extra.thinkingConfig) : 'bawaan',
          pikir: (d.usageMetadata && d.usageMetadata.thoughtsTokenCount) || 0,
        };
      }
      last = r.status;
      if (r.status !== 400) break;
    } catch (e) {
      last = e && e.name === 'AbortError' ? 'timeout 30 detik' : String((e && e.message) || e);
      break;
    } finally {
      clearTimeout(timer);
    }
  }
  return { model, status: last, detik: Number(((Date.now() - t0) / 1000).toFixed(1)) };
}

async function benchAll() {
  const names = await listModels();
  const flash = names.filter((n) => /^gemini/.test(n) && /flash/.test(n) && !/tts|image|live|embed|audio|native|robotics|computer|thinking|learnlm/i.test(n));
  const score = (n) => (/flash-lite/.test(n) ? 0 : 2) + (/preview|exp/i.test(n) ? 1 : 0);
  const pick = flash.sort((a, b) => score(a) - score(b)).slice(0, 6);
  if (!pick.includes('gemini-flash-latest')) pick.push('gemini-flash-latest');
  const hasil = await Promise.all(pick.map(benchOne));
  hasil.sort((a, b) => (a.status === 200 ? 0 : 1) - (b.status === 200 ? 0 : 1) || a.detik - b.detik);
  return hasil;
}

module.exports = async (req, res) => {
  if (req.method === 'GET' && req.query && req.query.cek !== undefined) {
    const admin = process.env.ADMIN_PASSWORD;
    const supplied = String(req.query.cek || '');
    if (!admin) return res.status(403).json({ error: 'ADMIN_PASSWORD belum diatur di server' });
    if (!crypto.timingSafeEqual(sha(supplied), sha(admin))) {
      await delay(500);
      return res.status(401).json({ error: 'Kata sandi salah' });
    }
    try {
      const hasil = await benchAll();
      return res.status(200).json({
        catatan: 'Pilih model dengan status 200 dan detik terkecil, lalu isi variabel GEMINI_MODEL di Vercel.',
        hasil,
      });
    } catch (e) {
      const body = { error: 'Uji gagal' };
      if (process.env.DEBUG_ERRORS === 'true') body.detail = String((e && e.message) || e).slice(0, 300);
      return res.status(502).json(body);
    }
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Gunakan metode POST' });
  }

  const messages = cleanMessages(req.body && req.body.messages);
  if (!messages.length) {
    return res.status(400).json({ error: 'Pesan kosong' });
  }

  try {
    const provider = (process.env.AI_PROVIDER || 'gemini').toLowerCase();
    const mode = String((req.body && req.body.mode) || '').toLowerCase() === 'ringkas' ? 'ringkas' : 'detail';
    const sys = systemPrompt(mode);
    const t0 = Date.now();
    const info = {};
    let text;
    if (provider === 'gemini' && !process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY belum terbaca di server');
    if (provider === 'gemini') text = await callGemini(messages, sys, info);
    else if (provider === 'huggingface') text = await callHuggingFace(messages, sys);
    else text = await callClaude(messages, sys, info);

    const out = parseReply(text);
    out.ms = Date.now() - t0;
    out.model = info.model;
    out.think = info.think;
    out.mode = mode;
    return res.status(200).json(out);
  } catch (e) {
    console.error(e);
    const body = { error: 'AI tidak dapat dihubungi' };
    if (process.env.DEBUG_ERRORS === 'true') body.detail = String((e && e.message) || e).slice(0, 300);
    return res.status(502).json(body);
  }
};
