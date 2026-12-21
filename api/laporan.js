// Serverless function Vercel: /api/laporan
//   GET                -> daftar laporan (publik: ringkas tanpa foto_url | admin: lengkap + signed URL)
//   GET ?kode=LF-XXXX  -> lacak 1 tiket tertentu
//   POST               -> simpan laporan baru (kode tiket dibuat server)
//   PATCH              -> ubah status / urgensi / kategori / lokasi (khusus admin)
//   DELETE             -> hapus laporan beserta file foto di Storage (khusus admin)
//
// Variabel lingkungan (Vercel -> Settings -> Environment Variables):
//   SUPABASE_URL
//   SUPABASE_SECRET_KEY
//   ADMIN_PASSWORD
//   DEBUG_ERRORS (opsional: "true" untuk menampilkan detail error saat debugging)

const crypto = require('crypto');

const URGENSI = ['Rendah', 'Sedang', 'Tinggi'];
const STATUS = ['Baru', 'Diproses', 'Selesai'];
const KATEGORI = ['AC', 'Proyektor', 'Wi-Fi', 'Listrik', 'Air & toilet', 'Furnitur', 'Lainnya'];
const HAZARD_RE = /korsleting|konslet|percikan\s*api|percikan|keluar\s+api|terbakar|asap|tersengat|kesetrum|banjir|bocor\s+besar|ambruk|roboh|gas\s+bocor/i;
const SIGNED_EXPIRES_SEC = 600; // URL foto admin berlaku 10 menit

function sha(v) {
  return crypto.createHash('sha256').update(String(v)).digest();
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function checkPassword(supplied) {
  const admin = process.env.ADMIN_PASSWORD;
  if (!admin) return { ok: false, status: 403, error: 'ADMIN_PASSWORD belum diatur di server' };
  const s = String(supplied || '');
  if (!crypto.timingSafeEqual(sha(s), sha(admin))) {
    return { ok: false, status: 401, error: 'Kata sandi salah' };
  }
  return { ok: true };
}

function config() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) {
    throw new Error('SUPABASE_URL atau SUPABASE_SECRET_KEY belum terbaca di server');
  }
  return {
    url,
    key,
    base: url + '/rest/v1/laporan',
    headers: { apikey: key, 'content-type': 'application/json' },
  };
}

function storageHeaders(key, extra = {}) {
  const h = { apikey: key, ...extra };
  if (key.startsWith('eyJ')) h.authorization = 'Bearer ' + key;
  return h;
}

function text(v, max) {
  return String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, max);
}

function newCode() {
  return 'LF-' + (1000 + Math.floor(Math.random() * 9000));
}

function extractBucketPath(val, supabaseUrl, strictWrite = false) {
  if (typeof val !== 'string' || !val || val.length > 400) return null;
  const prefixes = [
    supabaseUrl + '/storage/v1/object/public/bukti/',
    supabaseUrl + '/storage/v1/object/authenticated/bukti/',
  ];
  for (const p of prefixes) {
    if (val.startsWith(p)) {
      const path = val.slice(p.length);
      if (path.includes('..') || path.startsWith('/')) return null;
      if (strictWrite) {
        return /^\d{4}\/\d{2}\/[0-9a-f-]{36}\.jpg$/i.test(path) ? path : null;
      }
      return /^[a-zA-Z0-9._/-]+$/.test(path) ? path : null;
    }
  }
  return null;
}

function publicView(r) {
  return {
    kode_tiket: r.kode_tiket,
    kategori: r.kategori,
    lokasi: r.lokasi,
    deskripsi: r.deskripsi,
    status: r.status,
    dibuat_pada: r.dibuat_pada,
    punya_foto: Boolean(r.foto_url),
  };
}

async function signFotos(url, key, rows) {
  const pathByRow = rows.map((r) => extractBucketPath(r.foto_url, url, false));
  const uniquePaths = [...new Set(pathByRow.filter(Boolean))];
  if (!uniquePaths.length) {
    return rows.map((r) => ({ ...r, foto_url: null, punya_foto: false }));
  }

  const endpoint = url + '/storage/v1/object/sign/bukti';
  const hdrs = storageHeaders(key, { 'content-type': 'application/json' });
  const body = JSON.stringify({ expiresIn: SIGNED_EXPIRES_SEC, paths: uniquePaths });

  let r = await fetch(endpoint, { method: 'POST', headers: hdrs, body });
  if ((r.status === 401 || r.status === 403) && !hdrs.authorization) {
    r = await fetch(endpoint, {
      method: 'POST',
      headers: { ...hdrs, authorization: 'Bearer ' + key },
      body,
    });
  }

  const map = {};
  if (r.ok) {
    const signedList = await r.json();
    if (Array.isArray(signedList)) {
      for (const item of signedList) {
        if (item && item.path && item.signedURL) {
          const s = item.signedURL;
          map[item.path] = /^https?:\/\//.test(s)
            ? s
            : url + '/storage/v1' + (s.startsWith('/') ? '' : '/') + s;
        }
      }
    }
  } else {
    console.error('Gagal membuat signed URL:', r.status, (await r.text()).slice(0, 200));
  }

  return rows.map((row, idx) => {
    const p = pathByRow[idx];
    if (!p) return { ...row, foto_url: null, punya_foto: false };
    return {
      ...row,
      foto_url: map[p] || null,
      punya_foto: true,
    };
  });
}

async function deleteStorageFile(url, key, path) {
  if (!path) return;
  const endpoint = url + '/storage/v1/object/bukti/' + path;
  const hdrs = storageHeaders(key);
  let r = await fetch(endpoint, { method: 'DELETE', headers: hdrs });
  if ((r.status === 401 || r.status === 403) && !hdrs.authorization) {
    r = await fetch(endpoint, {
      method: 'DELETE',
      headers: { ...hdrs, authorization: 'Bearer ' + key },
    });
  }
  if (!r.ok && r.status !== 404) {
    console.error('Gagal menghapus file foto di Storage:', r.status, path);
  }
}

module.exports = async (req, res) => {
  try {
    const { url, key, base, headers } = config();

    // ---------- GET: daftar laporan atau lacak 1 tiket ----------
    if (req.method === 'GET') {
      const suppliedPw = req.headers['x-admin-password'];
      let isAdmin = false;
      if (suppliedPw !== undefined && String(suppliedPw) !== '') {
        const auth = checkPassword(suppliedPw);
        if (!auth.ok) {
          if (auth.status === 401) await delay(500);
          return res.status(auth.status).json({ error: auth.error });
        }
        isAdmin = true;
      }

      const selectCols = isAdmin
        ? 'id,kode_tiket,kategori,lokasi,deskripsi,urgensi,status,dibuat_pada,foto_url'
        : 'kode_tiket,kategori,lokasi,deskripsi,status,dibuat_pada,foto_url';

      const kodeQuery = req.query && req.query.kode !== undefined ? String(req.query.kode).trim().toUpperCase() : '';
      if (kodeQuery) {
        if (!/^LF-\d{4}$/.test(kodeQuery)) {
          return res.status(400).json({ error: 'Format kode tiket harus LF-XXXX' });
        }
        const r = await fetch(
          base + '?kode_tiket=eq.' + encodeURIComponent(kodeQuery) + '&select=' + selectCols + '&limit=1',
          { headers }
        );
        if (!r.ok) throw new Error('Supabase ' + r.status + ': ' + (await r.text()));
        const rows = await r.json();
        if (!rows.length) return res.status(404).json({ error: 'Tiket tidak ditemukan' });
        if (isAdmin) {
          const [signed] = await signFotos(url, key, rows);
          return res.status(200).json(signed);
        }
        return res.status(200).json(publicView(rows[0]));
      }

      const r = await fetch(base + '?select=' + selectCols + '&order=dibuat_pada.desc&limit=200', { headers });
      if (!r.ok) throw new Error('Supabase ' + r.status + ': ' + (await r.text()));
      const rows = await r.json();
      res.setHeader('Cache-Control', 'no-store');
      if (isAdmin) {
        const signedRows = await signFotos(url, key, rows);
        return res.status(200).json(signedRows);
      }
      return res.status(200).json(rows.map(publicView));
    }

    // ---------- POST: simpan laporan baru ----------
    if (req.method === 'POST') {
      const b = req.body || {};
      const katRaw = text(b.kategori, 40);
      const deskripsi = text(b.deskripsi, 200);
      const lokasi = text(b.lokasi, 80);
      let urgensi = URGENSI.includes(b.urgensi) ? b.urgensi : 'Sedang';

      // Guardrail keselamatan: bahaya tegas selalu dipaksa Tinggi
      if (HAZARD_RE.test(deskripsi)) urgensi = 'Tinggi';

      const row = {
        kategori: KATEGORI.includes(katRaw) ? katRaw : 'Lainnya',
        lokasi,
        deskripsi,
        urgensi,
      };

      const fotoPath = extractBucketPath(b.foto_url, url, true);
      if (fotoPath) {
        row.foto_url = url + '/storage/v1/object/authenticated/bukti/' + fotoPath;
      }

      if (!row.kategori || !row.lokasi || !row.deskripsi) {
        return res.status(400).json({ error: 'Kategori, lokasi, dan deskripsi wajib diisi' });
      }

      for (let i = 0; i < 6; i++) {
        const r = await fetch(base, {
          method: 'POST',
          headers: { ...headers, Prefer: 'return=representation' },
          body: JSON.stringify({ ...row, kode_tiket: newCode() }),
        });
        if (r.status === 409) continue; // kode tiket bentrok, coba kode lain
        if (!r.ok) throw new Error('Supabase ' + r.status + ': ' + (await r.text()));
        const rows = await r.json();
        return res.status(201).json(publicView(rows[0]));
      }
      throw new Error('Gagal membuat kode tiket unik');
    }

    // ---------- DELETE: hapus laporan & file foto (khusus pengelola) ----------
    if (req.method === 'DELETE') {
      const auth = checkPassword(req.headers['x-admin-password']);
      if (!auth.ok) {
        if (auth.status === 401) await delay(500);
        return res.status(auth.status).json({ error: auth.error });
      }
      const kode = String((req.body && req.body.kode_tiket) || '').trim().toUpperCase();
      if (!/^LF-\d{4}$/.test(kode)) return res.status(400).json({ error: 'Kode tiket tidak valid' });

      const r = await fetch(base + '?kode_tiket=eq.' + encodeURIComponent(kode), {
        method: 'DELETE',
        headers: { ...headers, Prefer: 'return=representation' },
      });
      if (!r.ok) throw new Error('Supabase ' + r.status + ': ' + (await r.text()));
      const rows = await r.json();
      if (!rows.length) return res.status(404).json({ error: 'Tiket tidak ditemukan' });

      const fotoPath = extractBucketPath(rows[0].foto_url, url, false);
      if (fotoPath) await deleteStorageFile(url, key, fotoPath);

      return res.status(200).json({ ok: true, kode_tiket: kode });
    }

    // ---------- PATCH: ubah status / urgensi / kategori / lokasi (khusus pengelola) ----------
    if (req.method === 'PATCH') {
      const auth = checkPassword(req.headers['x-admin-password']);
      if (!auth.ok) {
        if (auth.status === 401) await delay(500);
        return res.status(auth.status).json({ error: auth.error });
      }
      const b = req.body || {};
      const kode = String(b.kode_tiket || '').trim().toUpperCase();
      if (!/^LF-\d{4}$/.test(kode)) {
        return res.status(400).json({ error: 'Kode tiket tidak valid' });
      }

      const patch = {};
      if (b.status !== undefined) {
        if (!STATUS.includes(b.status)) return res.status(400).json({ error: 'Status tidak valid' });
        patch.status = b.status;
      }
      if (b.urgensi !== undefined) {
        if (!URGENSI.includes(b.urgensi)) return res.status(400).json({ error: 'Urgensi tidak valid' });
        patch.urgensi = b.urgensi;
      }
      if (b.kategori !== undefined) {
        if (!KATEGORI.includes(b.kategori)) return res.status(400).json({ error: 'Kategori tidak valid' });
        patch.kategori = b.kategori;
      }
      if (b.lokasi !== undefined) {
        const loc = text(b.lokasi, 80);
        if (!loc) return res.status(400).json({ error: 'Lokasi tidak boleh kosong' });
        patch.lokasi = loc;
      }
      if (!Object.keys(patch).length) {
        return res.status(400).json({ error: 'Tidak ada data yang diubah' });
      }

      const r = await fetch(base + '?kode_tiket=eq.' + encodeURIComponent(kode), {
        method: 'PATCH',
        headers: { ...headers, Prefer: 'return=representation' },
        body: JSON.stringify(patch),
      });
      if (!r.ok) throw new Error('Supabase ' + r.status + ': ' + (await r.text()));
      const rows = await r.json();
      if (!rows.length) return res.status(404).json({ error: 'Tiket tidak ditemukan' });

      const [signed] = await signFotos(url, key, rows);
      return res.status(200).json(signed);
    }

    return res.status(405).json({ error: 'Metode tidak didukung' });
  } catch (e) {
    console.error(e);
    const body = { error: 'Database tidak dapat dihubungi' };
    if (process.env.DEBUG_ERRORS === 'true') body.detail = String((e && e.message) || e).slice(0, 300);
    return res.status(502).json(body);
  }
};
