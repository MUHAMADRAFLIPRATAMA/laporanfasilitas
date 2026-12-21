// Serverless function Vercel: POST /api/upload
// 1. Validasi format JPEG, ukuran maks 3 MB, dan magic bytes FF D8 FF.
// 2. Periksa isi foto memakai AI Vision (relevansi fasilitas, wajah, konten sensitif).
// 3. Simpan ke Supabase Storage (bucket "bukti").
//
// Variabel lingkungan:
//   SUPABASE_URL, SUPABASE_SECRET_KEY
//   GEMINI_API_KEY / ANTHROPIC_API_KEY (mengikuti AI_PROVIDER di chat.js)
//   PHOTO_CHECK_STRICT (opsional: "true" untuk menolak foto bila pemeriksaan AI gagal)
//   DEBUG_ERRORS       (opsional: "true" untuk menampilkan detail error saat debugging)

const crypto = require('crypto');

const MAX_BYTES = 3 * 1024 * 1024; // 3 MB setelah dikompres di browser
const MAX_B64_CHARS = Math.ceil((MAX_BYTES * 4) / 3) + 64;

const VISION_PROMPT = `Periksa foto yang diunggah mahasiswa untuk laporan kerusakan fasilitas kampus.
Kembalikan HANYA JSON valid tanpa blok kode dan tanpa teks lain:
{"relevan":true/false,"mengandung_wajah":true/false,"terlihat_sensitif":true/false,"alasan":"singkat maks 12 kata"}

Aturan penilaian:
- relevan = true jika foto wajar menampilkan fasilitas, ruangan, infrastruktur, atau kerusakan kampus (AC, proyektor, kabel/listrik/lampu/stop kontak, router/Wi-Fi, toilet/keran/wastafel/air/bocor, kursi/meja/pintu/jendela/dinding/plafon/lantai/koridor, papan tulis, atau barang habis pakai di area kampus).
- relevan = false jika foto jelas tidak berkaitan (meme, screenshot chat/game/medsos, makanan/minuman, hewan peliharaan, selfie, pemandangan tanpa konteks fasilitas, layar hitam/putih kosong, atau gambar sangat buram sehingga tidak bisa dikenali).
- mengandung_wajah = true jika ada wajah manusia yang terlihat jelas dan dapat dikenali (selfie, potret, close-up orang, atau foto berkelompok). Jika hanya bagian tubuh jauh/punggung tanpa wajah jelas, isi false.
- terlihat_sensitif = true jika memuat konten tidak pantas/vulgar/kekerasan, atau dokumen pribadi yang terbaca jelas (KTP, KTM, SIM, paspor, kata sandi/PIN, informasi rekening).`;

let autoModel = null;
let autoUntil = 0;

function storageHeaders(key, extra = {}) {
  const h = { apikey: key, ...extra };
  if (key.startsWith('eyJ')) h.authorization = 'Bearer ' + key; // dukungan kunci service_role lama (JWT)
  return h;
}

function parseCheck(text) {
  const raw = String(text || '');
  const match = raw.match(/\{[\s\S]*\}/);
  const j = JSON.parse(match ? match[0] : raw);
  if (typeof j.relevan !== 'boolean') {
    throw new Error('Format JSON hasil pemeriksaan foto tidak valid');
  }
  return {
    relevan: j.relevan,
    mengandung_wajah: Boolean(j.mengandung_wajah),
    terlihat_sensitif: Boolean(j.terlihat_sensitif),
    alasan: String(j.alasan || '').trim().slice(0, 120),
  };
}

async function listGeminiModels(signal) {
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

function rankGeminiModels(names) {
  const ok = names.filter(
    (n) => /^gemini/.test(n) && /flash/.test(n) && !/tts|image|live|embed|audio|native|robotics|computer|thinking|learnlm/i.test(n)
  );
  const stable = ok.filter((n) => !/preview|exp/i.test(n));
  const pre = ok.filter((n) => /preview|exp/i.test(n));
  const lite = (arr) => arr.filter((n) => /flash-lite/.test(n));
  const plain = (arr) => arr.filter((n) => !/flash-lite/.test(n));
  return [...lite(stable), ...plain(stable), ...lite(pre), ...plain(pre)];
}

async function checkWithGemini(base64) {
  const now = Date.now();
  let model;
  if (autoModel && now < autoUntil) {
    model = autoModel;
  } else if (process.env.GEMINI_MODEL) {
    model = process.env.GEMINI_MODEL;
  } else {
    const avail = await listGeminiModels(AbortSignal.timeout(7000)).catch(() => null);
    const best = avail && rankGeminiModels(avail)[0];
    model = best || 'gemini-flash-latest';
    if (best) {
      autoModel = best;
      autoUntil = now + 3600000;
    }
  }

  const baseCfg = { maxOutputTokens: 400, responseMimeType: 'application/json', temperature: 0 };
  const variants = [];
  const tb = process.env.GEMINI_THINKING_BUDGET;
  if (tb !== undefined && tb !== '') variants.push({ ...baseCfg, thinkingConfig: { thinkingBudget: Number(tb) } });
  variants.push({ ...baseCfg, thinkingConfig: { thinkingLevel: process.env.GEMINI_THINKING_LEVEL || 'minimal' } });
  variants.push({ ...baseCfg, thinkingConfig: { thinkingBudget: 0 } });
  variants.push(baseCfg);
  variants.push({ maxOutputTokens: 400 });

  const makeBody = (cfg) => JSON.stringify({
    contents: [
      {
        role: 'user',
        parts: [
          { text: VISION_PROMPT },
          { inlineData: { mimeType: 'image/jpeg', data: base64 } },
        ],
      },
    ],
    generationConfig: cfg,
  });

  async function tryModel(m) {
    const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(m) + ':generateContent';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      let lastStatus = 0;
      let lastText = '';
      for (const cfg of variants) {
        const r = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
          signal: ctrl.signal,
          body: makeBody(cfg),
        });
        if (r.ok) {
          const d = await r.json();
          const parts = (d.candidates && d.candidates[0] && d.candidates[0].content && d.candidates[0].content.parts) || [];
          return { ok: true, text: parts.map((p) => p.text || '').join('') };
        }
        lastStatus = r.status;
        lastText = await r.text();
        if (r.status !== 400) break;
      }
      return { ok: false, status: lastStatus, text: lastText };
    } finally {
      clearTimeout(timer);
    }
  }

  let out = await tryModel(model);
  if (!out.ok && [400, 404, 429, 500, 502, 503, 504].includes(out.status)) {
    const names = await listGeminiModels(AbortSignal.timeout(7000)).catch(() => null);
    const alt = rankGeminiModels(names || []).find((n) => n !== model);
    if (alt) {
      const o2 = await tryModel(alt);
      if (o2.ok) {
        autoModel = alt;
        autoUntil = now + (out.status === 400 || out.status === 404 ? 86400000 : 300000);
        out = o2;
      }
    }
  }
  if (!out.ok) throw new Error('Gemini Vision ' + out.status + ': ' + String(out.text).slice(0, 200));
  return parseCheck(out.text);
}

async function checkWithAnthropic(base64) {
  const model = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        max_tokens: 300,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: base64 } },
              { type: 'text', text: VISION_PROMPT },
            ],
          },
        ],
      }),
    });
    if (!r.ok) throw new Error('Anthropic Vision ' + r.status + ': ' + (await r.text()).slice(0, 200));
    const d = await r.json();
    const text = (d.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    return parseCheck(text);
  } finally {
    clearTimeout(timer);
  }
}

async function inspectPhoto(base64) {
  const provider = (process.env.AI_PROVIDER || 'gemini').toLowerCase();
  if (provider === 'anthropic' && process.env.ANTHROPIC_API_KEY) {
    return { checked: true, result: await checkWithAnthropic(base64) };
  }
  if (process.env.GEMINI_API_KEY) {
    return { checked: true, result: await checkWithGemini(base64) };
  }
  if (process.env.ANTHROPIC_API_KEY) {
    return { checked: true, result: await checkWithAnthropic(base64) };
  }
  return { checked: false, result: null };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Gunakan metode POST' });
  }
  try {
    const url = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    const key = process.env.SUPABASE_SECRET_KEY;
    if (!url || !key) {
      throw new Error('SUPABASE_URL atau SUPABASE_SECRET_KEY belum terbaca di server');
    }

    const b = req.body || {};
    if (b.type !== 'image/jpeg' || typeof b.data !== 'string' || b.data.length > MAX_B64_CHARS) {
      return res.status(400).json({ error: 'Hanya foto JPEG maksimal 3 MB yang diterima' });
    }
    const buf = Buffer.from(b.data, 'base64');
    if (buf.length < 100 || buf.length > MAX_BYTES) {
      return res.status(400).json({ error: 'Ukuran foto tidak valid (maksimal 3 MB)' });
    }
    // Cek tanda file JPEG (FF D8 FF)
    if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) {
      return res.status(400).json({ error: 'File bukan JPEG yang valid' });
    }

    // Pemeriksaan isi foto memakai AI Vision sebelum masuk Storage
    const strict = process.env.PHOTO_CHECK_STRICT === 'true';
    let diperiksaAi = false;
    try {
      const check = await inspectPhoto(b.data);
      if (check.checked && check.result) {
        diperiksaAi = true;
        const c = check.result;
        if (c.terlihat_sensitif) {
          return res.status(422).json({
            error: 'Foto ditolak karena terdeteksi memuat konten atau dokumen pribadi yang sensitif. Silakan foto bagian fasilitasnya saja.',
            code: 'PHOTO_SENSITIVE',
          });
        }
        if (c.mengandung_wajah) {
          return res.status(422).json({
            error: 'Foto terlihat memuat wajah orang. Demi privasi, ambil ulang foto pada bagian fasilitas yang rusak saja tanpa wajah.',
            code: 'PHOTO_FACE',
          });
        }
        if (!c.relevan) {
          return res.status(422).json({
            error: 'Foto terdeteksi kurang relevan dengan fasilitas kampus' + (c.alasan ? ' (' + c.alasan + ')' : '') + '. Gunakan foto lain atau kirim laporan tanpa foto.',
            code: 'PHOTO_IRRELEVANT',
          });
        }
      } else if (strict) {
        return res.status(503).json({
          error: 'Pemeriksaan otomatis foto belum tersedia. Silakan kirim laporan tanpa foto terlebih dahulu.',
          code: 'PHOTO_CHECK_UNAVAILABLE',
        });
      }
    } catch (aiErr) {
      console.error('Pemeriksaan AI foto gagal:', aiErr);
      if (strict) {
        return res.status(503).json({
          error: 'Pemeriksaan foto sedang tidak tersedia. Coba ulangi sebentar atau kirim laporan tanpa foto.',
          code: 'PHOTO_CHECK_UNAVAILABLE',
        });
      }
    }

    // Simpan ke Supabase Storage (bucket "bukti")
    const d = new Date();
    const path = d.getUTCFullYear() + '/' + String(d.getUTCMonth() + 1).padStart(2, '0') + '/' + crypto.randomUUID() + '.jpg';
    const baseHeaders = storageHeaders(key, {
      'content-type': 'image/jpeg',
      'cache-control': 'max-age=31536000',
    });

    const target = url + '/storage/v1/object/bukti/' + path;
    let r = await fetch(target, { method: 'POST', headers: baseHeaders, body: buf });
    if ((r.status === 401 || r.status === 403) && !baseHeaders.authorization) {
      r = await fetch(target, {
        method: 'POST',
        headers: { ...baseHeaders, authorization: 'Bearer ' + key },
        body: buf,
      });
    }
    if (!r.ok) throw new Error('Storage ' + r.status + ': ' + (await r.text()));

    // Gunakan path kanonis /authenticated/bukti/ agar jelas tidak dibuka langsung secara publik
    return res.status(201).json({
      url: url + '/storage/v1/object/authenticated/bukti/' + path,
      path,
      diperiksa_ai: diperiksaAi,
    });
  } catch (e) {
    console.error(e);
    const body = { error: 'Foto tidak dapat diunggah' };
    if (process.env.DEBUG_ERRORS === 'true') body.detail = String((e && e.message) || e).slice(0, 300);
    return res.status(502).json(body);
  }
};
