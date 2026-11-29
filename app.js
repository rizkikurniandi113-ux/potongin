/* Potongin — Asisten & Editor Clipper AI
 * Versi 1: Editor (trim, crop 9:16, subtitle gaya clipper, hook, export MP4)
 * Versi 2: AI Clip Finder (transkrip Groq Whisper + pemilihan momen Groq/Claude) + ide hook
 * Versi 3: Pelacak kampanye + dashboard penghasilan
 * Versi 4: Lisensi & kuota (untuk dijual ke clipper lain) — dicek di Worker
 * Bonus  : Rekomendasi harian (podcast trending + ide konten)
 */
'use strict';

/* ======================= Utilitas ======================= */
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const todayStr = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const fmtT = s => { s = Math.max(0, s || 0); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = (s % 60).toFixed(1).padStart(4, '0'); return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + x; };
const fmtTs = s => { s = Math.round(s || 0); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
const rp = n => 'Rp' + Math.round(n || 0).toLocaleString('id-ID');
const num = n => Math.round(n || 0).toLocaleString('id-ID');
const fmtDate = d => d ? new Date(d + 'T00:00:00').toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '-';

function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
function openModal(html) { $('#sheet').innerHTML = html; $('#modal').classList.remove('hidden'); }
function closeModal() { $('#modal').classList.add('hidden'); $('#sheet').innerHTML = ''; }
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });

/* ======================= Penyimpanan (IndexedDB) ======================= */
const DB = (() => {
  let p;
  const open = () => p || (p = new Promise((res, rej) => {
    const r = indexedDB.open('potongin', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const get = async k => { const db = await open(); return new Promise((res, rej) => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); };
  const set = async (k, v) => { const db = await open(); return new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); };
  return { get, set };
})();

const DEFAULTS = {
  settings: {
    workerUrl: 'https://potongin-api.rizkikurniandi113.workers.dev', license: '', provider: 'groq', lang: 'id', niche: 'teknologi, bisnis, keuangan, mindset, keluarga',
    res: 720, dailyTarget: 3, usdRate: 16500, watermark: '@sekilmu.id', momentsPerBlock: 3, pabrikPin: '',
  },
  campaigns: [], posts: [], projects: [], svideos: [], ceritas: [], rec: null,
};
let D = JSON.parse(JSON.stringify(DEFAULTS));
const FILES = {}; // projectId -> File (hanya selama sesi)
let saveT;
function save() { clearTimeout(saveT); saveT = setTimeout(() => DB.set('data', D).catch(e => console.error(e)), 300); }

/* ======================= API Worker ======================= */
async function api(path, opts = {}) {
  const base = (D.settings.workerUrl || '').trim().replace(/\/$/, '');
  if (!base) throw new Error('Isi URL Worker dulu di menu ⚙️ Atur.');
  for (let attempt = 0; attempt < 5; attempt++) {
    let r;
    try {
      r = await fetch(base + path, { ...opts, headers: { 'X-License': D.settings.license || '', 'X-Pabrik-Pin': D.settings.pabrikPin || '', ...(opts.headers || {}) } });
    } catch (e) { throw new Error('Tidak bisa terhubung ke Worker. Cek URL & internet.'); }
    const j = await r.json().catch(() => ({ error: 'Respons tidak valid (' + r.status + ')' }));
    if (r.status === 429 && !/Kuota harian/.test(j.error || '')) {
      const wait = Number(r.headers.get('Retry-After')) || 15 * (attempt + 1);
      opts.onWait?.(wait);
      await sleep(Math.min(wait, 90) * 1000);
      continue;
    }
    if (!r.ok) throw new Error(j.error || 'Error ' + r.status);
    return j;
  }
  throw new Error('Batas pemakaian AI tercapai. Coba lagi beberapa menit lagi.');
}

/* ======================= Audio: ekstrak & kompres (hemat, tanpa memuat seluruh video) ======================= */
const AudioX = {
  async openMp4(file) {
    if (typeof MP4Box === 'undefined') return null;
    return new Promise(resolve => {
      const mp = MP4Box.createFile();
      mp.discardMdatData = true;
      let done = false;
      const fin = v => { if (!done) { done = true; resolve(v); } };
      mp.onError = () => fin(null);
      mp.onReady = info => {
        try {
          const at = info.audioTracks && info.audioTracks[0];
          if (!at || !/^mp4a/.test(at.codec)) return fin(null);
          const trak = mp.getTrackById(at.id);
          let asc = null;
          try {
            const d = trak.mdia.minf.stbl.stsd.entries[0].esds.esd.descs[0].descs[0].data;
            asc = { obj: d[0] >> 3, fi: ((d[0] & 7) << 1) | (d[1] >> 7), ch: (d[1] >> 3) & 15 };
          } catch (e) {
            const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];
            asc = { obj: 2, fi: Math.max(0, rates.indexOf(at.audio.sample_rate)), ch: at.audio.channel_count || 2 };
          }
          fin({ samples: trak.samples.map(s => ({ o: s.offset, z: s.size, t: s.cts / s.timescale })), asc });
        } catch (e) { fin(null); }
      };
      (async () => {
        let off = 0;
        while (!done && off < file.size) {
          const buf = await file.slice(off, off + (1 << 20)).arrayBuffer();
          buf.fileStart = off;
          const next = mp.appendBuffer(buf);
          off = (typeof next === 'number' && next > off) ? next : off + buf.byteLength;
        }
        if (!done) { try { mp.flush(); } catch (e) {} setTimeout(() => fin(null), 80); }
      })().catch(() => fin(null));
    });
  },
  adts(len, a) {
    const L = len + 7, h = new Uint8Array(7);
    let obj = a.obj; if (obj < 1 || obj > 4) obj = 2;
    h[0] = 0xFF; h[1] = 0xF1; h[2] = ((obj - 1) << 6) | (a.fi << 2) | (a.ch >> 2);
    h[3] = ((a.ch & 3) << 6) | (L >> 11); h[4] = (L >> 3) & 0xFF; h[5] = ((L & 7) << 5) | 0x1F; h[6] = 0xFC;
    return h;
  },
  async rangeAAC(mp, file, t0, t1) {
    const sel = mp.samples.filter(s => s.t >= t0 && s.t < t1);
    if (!sel.length) return null;
    const parts = []; let i = 0;
    while (i < sel.length) {
      let j = i, end = sel[i].o + sel[i].z;
      while (j + 1 < sel.length && sel[j + 1].o === end) { j++; end += sel[j].z; }
      const buf = new Uint8Array(await file.slice(sel[i].o, end).arrayBuffer());
      let p = 0;
      for (let k = i; k <= j; k++) { const z = sel[k].z; parts.push(this.adts(z, mp.asc), buf.subarray(p, p + z)); p += z; }
      i = j + 1;
    }
    return { blob: new Blob(parts, { type: 'audio/aac' }), t0: sel[0].t };
  },
  async decodeMono16k(arrayBuf) {
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new OAC(1, 16000, 16000);
    const ab = await new Promise((res, rej) => ctx.decodeAudioData(arrayBuf, res, rej));
    const n = ab.length, ch = ab.numberOfChannels, mono = new Float32Array(n);
    for (let c = 0; c < ch; c++) { const d = ab.getChannelData(c); for (let i = 0; i < n; i++) mono[i] += d[i] / ch; }
    if (ab.sampleRate === 16000) return mono;
    const ratio = ab.sampleRate / 16000, out = new Float32Array(Math.floor(n / ratio));
    for (let i = 0; i < out.length; i++) { const x = i * ratio, k = Math.floor(x), f = x - k; out[i] = mono[k] * (1 - f) + (mono[k + 1] || 0) * f; }
    return out;
  },
  wav(pcm, rate = 16000) {
    const b = new ArrayBuffer(44 + pcm.length * 2), v = new DataView(b);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, pcm.length * 2, true);
    for (let i = 0, o = 44; i < pcm.length; i++, o += 2) { const s = clamp(pcm[i], -1, 1); v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7FFF, true); }
    return new Blob([b], { type: 'audio/wav' });
  },
};

/** Transkrip rentang [t0,t1] dari file video. onP(teks, persen). */
async function transcribeRange(proj, file, t0, t1, onP = () => {}) {
  const CH = 600; // 10 menit per potong (WAV 16kHz mono ≈ 19MB, di bawah batas 25MB)
  onP('Membaca struktur video…', 0);
  const mp = await AudioX.openMp4(file);
  let full = null;
  if (!mp) {
    if (file.size > 350e6) throw new Error('Format video ini harus MP4/MOV agar bisa diproses di HP. Untuk file non-MP4, maksimal 350MB.');
    onP('Mendekode audio…', 2);
    full = await AudioX.decodeMono16k(await file.arrayBuffer());
  }
  const tr = proj.transcript || (proj.transcript = { words: [], segments: [], ranges: [] });
  const total = t1 - t0;
  for (let s = t0; s < t1; s += CH) {
    const e = Math.min(t1, s + CH);
    const pct = (s - t0) / total * 100;
    onP(`Menyiapkan audio ${fmtTs(s)}–${fmtTs(e)}…`, pct);
    let pcm, off = s;
    if (mp) {
      const r = await AudioX.rangeAAC(mp, file, s, e);
      if (!r) continue;
      off = r.t0;
      pcm = await AudioX.decodeMono16k(await r.blob.arrayBuffer());
    } else {
      pcm = full.subarray(Math.floor(s * 16000), Math.floor(e * 16000));
    }
    const fd = new FormData();
    fd.append('file', AudioX.wav(pcm), 'audio.wav');
    fd.append('language', D.settings.lang || 'id');
    onP(`Transkrip AI ${fmtTs(s)}–${fmtTs(e)}…`, pct + 3);
    const res = await api('/transcribe', { method: 'POST', body: fd, onWait: w => onP(`Batas Groq tercapai, menunggu ${w} detik…`, pct) });
    let words = (res.words || []).map(w => ({ w: String(w.word).trim(), s: w.start + off, e: w.end + off }));
    const segs = (res.segments || []).map(x => ({ s: x.start + off, e: x.end + off, t: String(x.text).trim() }));
    if (!words.length) { // cadangan: bagi rata kata dalam segmen
      for (const g of segs) { const ws = g.t.split(/\s+/).filter(Boolean); const d = (g.e - g.s) / Math.max(1, ws.length); ws.forEach((w, i) => words.push({ w, s: g.s + i * d, e: g.s + (i + 1) * d })); }
    }
    const lo = s, hi = e;
    tr.words = tr.words.filter(w => w.s < lo || w.s >= hi).concat(words.filter(w => w.w)).sort((a, b) => a.s - b.s);
    tr.segments = tr.segments.filter(g => g.s < lo || g.s >= hi).concat(segs).sort((a, b) => a.s - b.s);
    tr.ranges.push([lo, hi]);
    save();
  }
  tr.ranges = mergeRanges(tr.ranges);
  save();
  onP('Transkrip selesai', 100);
}
function mergeRanges(r) {
  r = r.slice().sort((a, b) => a[0] - b[0]); const out = [];
  for (const x of r) { const l = out[out.length - 1]; if (l && x[0] <= l[1] + 1) l[1] = Math.max(l[1], x[1]); else out.push([x[0], x[1]]); }
  return out;
}
const covers = (proj, s, e) => (proj.transcript?.ranges || []).some(r => r[0] <= s + 0.5 && r[1] >= e - 0.5);

/* ======================= AI Clip Finder ======================= */
async function findMoments(proj, onP) {
  const tr = proj.transcript;
  if (!tr || !tr.segments.length) throw new Error('Belum ada transkrip.');
  const BLOCK = 480;
  const first = tr.segments[0].s, last = tr.segments[tr.segments.length - 1].e;
  const all = [];
  const nBlocks = Math.ceil((last - first) / BLOCK) || 1;
  for (let b = 0; b < nBlocks; b++) {
    const bs = first + b * BLOCK, be = bs + BLOCK;
    const segs = tr.segments.filter(g => g.s >= bs && g.s < be);
    if (segs.reduce((n, g) => n + g.t.length, 0) < 200) continue;
    onP(`AI menganalisis bagian ${b + 1}/${nBlocks}…`, b / nBlocks * 100);
    const transcript = segs.map(g => `[${Math.round(g.s)}] ${g.t}`).join('\n');
    try {
      const r = await api('/analyze', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: D.settings.provider, transcript, blockStart: bs, blockEnd: be, count: D.settings.momentsPerBlock, niche: D.settings.niche }),
        onWait: w => onP(`Batas AI tercapai, menunggu ${w} detik…`, b / nBlocks * 100),
      });
      all.push(...(r.moments || []));
    } catch (e) { if (/lisensi|Kuota|ANTHROPIC|GROQ_API/.test(e.message)) throw e; console.warn(e); }
  }
  // rapikan: batas durasi, tempel ke batas kata, hapus yang tumpang tindih
  const words = tr.words;
  const fixed = all.map(m => {
    let s = m.start, e = m.end;
    if (e - s > 90) e = s + 75; if (e - s < 15) e = s + 25;
    const ws = words.find(w => w.s >= s - 0.4); if (ws) s = ws.s;
    const we = [...words].reverse().find(w => w.e <= e + 0.8); if (we && we.e > s + 10) e = we.e + 0.25;
    if (proj.duration) { e = Math.min(e, proj.duration - 0.05); s = Math.min(s, Math.max(0, e - 5)); }
    return { ...m, id: uid(), start: Math.max(0, s - 0.1), end: e };
  }).sort((a, b) => b.score - a.score);
  const keep = [];
  for (const m of fixed) {
    if (keep.some(k => Math.min(k.end, m.end) - Math.max(k.start, m.start) > 0.5 * (m.end - m.start))) continue;
    keep.push(m);
  }
  proj.moments = keep.slice(0, 15);
  save();
  onP('Selesai', 100);
}

/* ======================= Navigasi ======================= */
let TAB = 'home';
const VIEWS = {};
function go(tab, arg) {
  if (TAB === 'studio') { stopPreview(); svStop(); }
  TAB = tab;
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  VIEWS[tab](arg);
  window.scrollTo(0, 0);
}
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => go(b.dataset.tab)));
const ACT = {};
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (el && ACT[el.dataset.act]) { e.preventDefault(); ACT[el.dataset.act](el, e); }
});

/* ======================= Perhitungan cuan ======================= */
const campById = id => D.campaigns.find(c => c.id === id);
function postEarn(p) {
  const c = campById(p.campaignId); if (!c) return 0;
  let v = c.payType === 'flat' ? Number(c.rate || 0) : Math.min(Number(p.views || 0), Number(c.cap) || Infinity) / 1000 * Number(c.rate || 0);
  if (c.currency === 'USD') v *= Number(D.settings.usdRate || 16500);
  return v;
}
const campEarn = c => D.posts.filter(p => p.campaignId === c.id).reduce((n, p) => n + postEarn(p), 0);

/* ======================= BERANDA ======================= */
VIEWS.home = async () => {
  const t = todayStr();
  const postedToday = D.posts.filter(p => p.date === t).length;
  const target = Number(D.settings.dailyTarget || 3);
  const month = t.slice(0, 7);
  const monthEarn = D.posts.filter(p => (p.date || '').startsWith(month)).reduce((n, p) => n + postEarn(p), 0);
  const soon = D.campaigns.filter(c => c.status !== 'selesai' && c.deadline && c.deadline >= t && (new Date(c.deadline) - new Date(t)) / 864e5 <= 3);
  const hr = new Date().getHours();
  const salam = hr < 11 ? 'Selamat pagi' : hr < 15 ? 'Selamat siang' : hr < 19 ? 'Selamat sore' : 'Selamat malam';
  $('#view').innerHTML = `
    <h2>${salam} 👋</h2>
    <div class="card hl">
      <div class="row between"><div><div class="muted small">Target hari ini</div><b style="font-size:22px">${postedToday}/${target} klip</b></div>
      <div style="text-align:right"><div class="muted small">Estimasi cuan bulan ini</div><b style="font-size:18px">${rp(monthEarn)}</b></div></div>
      <div class="prog" style="margin-top:10px"><i style="width:${clamp(postedToday / target * 100, 0, 100)}%"></i></div>
      <div class="row" style="margin-top:12px;gap:8px"><button class="btn pri grow" data-act="newProject">🎬 Mulai klip baru</button><button class="btn grow" data-act="quickPost">➕ Catat posting</button></div>
    </div>
    ${soon.length ? `<div class="card"><h3>⏰ Deadline kampanye dekat</h3>${soon.map(c => `<div class="row between small" style="padding:4px 0"><span>${esc(c.name)}</span><span class="chip r">${fmtDate(c.deadline)}</span></div>`).join('')}</div>` : ''}
    <div class="card"><div class="row between"><h3>🔥 Rekomendasi hari ini</h3><button class="btn sm ghost" data-act="recRefresh">↻ Segarkan</button></div><div id="rec"><div class="muted small">Memuat…</div></div></div>`;
  renderRec();
};
async function renderRec(force) {
  const box = $('#rec'); if (!box) return;
  if (!D.settings.workerUrl) { box.innerHTML = `<div class="muted small">Hubungkan Worker di menu ⚙️ Atur untuk mendapat rekomendasi podcast trending & ide klip setiap hari.</div>`; return; }
  if (!force && D.rec && D.rec.date === todayStr()) return paintRec(D.rec);
  box.innerHTML = '<div class="muted small">AI sedang mencari bahan klip hari ini…</div>';
  try {
    const q = new URLSearchParams({ provider: D.settings.provider, niche: D.settings.niche || '' });
    if (force) q.set('refresh', '1');
    const r = await api('/recommend?' + q);
    D.rec = { ...r, date: todayStr() }; save(); paintRec(D.rec);
  } catch (e) { box.innerHTML = `<div class="muted small">⚠️ ${esc(e.message)}</div>`; }
}
function paintRec(r) {
  const box = $('#rec'); if (!box) return;
  box.innerHTML = `
    ${r.tip ? `<div class="note" style="margin:0 0 10px">💡 ${esc(r.tip)}</div>` : ''}
    ${(r.picks || []).length ? `<div class="list">${r.picks.map((p, i) => `
      <div class="item"><div class="row" style="align-items:flex-start">
        ${p.thumb ? `<img class="thumb" src="${esc(p.thumb)}" alt="">` : ''}
        <div class="grow"><b class="small">${esc(p.title)}</b><div class="tiny muted">${esc(p.channel)} · ${num(p.views)} views${p.published ? ' · ' + fmtDate(String(p.published).slice(0, 10)) : ''}</div></div></div>
        ${p.why ? `<div class="small" style="margin-top:6px">${esc(p.why)}</div>` : ''}
        <div>${(p.angles || []).map(a => `<span class="chip y">${esc(a)}</span>`).join('')}</div>
        <div class="row" style="gap:8px;margin-top:8px"><a class="btn sm grow" href="${esc(p.url)}" target="_blank" rel="noopener">▶ Tonton</a><button class="btn sm pri grow" data-act="pickClip" data-i="${i}">✂️ Klip otomatis</button></div>
      </div>`).join('')}</div>${r.source === 'rss' ? `<div class="tiny muted" style="margin-top:6px">📡 Diambil dari channel podcast Indonesia populer (episode terbaru, diurutkan views).${r.ytError ? ' ⚠️ ' + esc(r.ytError) : ''}</div>` : ''}` : `<div class="muted small">⚠️ Daftar podcast belum bisa dimuat hari ini.${r.ytError ? ' ' + esc(r.ytError) : ''} Tekan ↻ Segarkan beberapa saat lagi.</div>`}
    ${(r.videoIdeas || []).length ? `<h3 style="margin-top:14px">✍️ Ide video orisinal hari ini</h3><div class="tiny muted" style="margin-bottom:4px">Konten orisinal untuk akun sendiri (aman untuk monetisasi). Ketuk ⚡ untuk langsung dibuatkan drafnya.</div>${r.videoIdeas.map((v, i) => `<div class="row" style="padding:8px 0;border-bottom:1px solid var(--line);gap:10px;align-items:flex-start"><div class="grow small"><b>${esc(v.topic)}</b><div class="muted">🪝 “${esc(v.hook)}” ${PILAR_UI[v.pilar] ? `<span class="chip">${PILAR_UI[v.pilar]}</span> ` : ''}<span class="chip">${esc((TV_STYLES.find(x => x[0] === v.style) || [, 'Edukasi'])[1])}</span></div></div><button class="btn pri sm" data-act="ideaMake" data-i="${i}">⚡ Buat</button></div>`).join('')}` : ''}
    ${(r.ideas || []).length ? `<h3 style="margin-top:12px">💭 Ide tema klip</h3>${r.ideas.map(i => `<div class="item small" style="padding:6px 0;border-bottom:1px solid var(--line)"><b>${esc(i.theme)}</b><div class="muted">Hook: “${esc(i.hook)}”${i.source ? ' · ' + esc(i.source) : ''}</div></div>`).join('')}` : ''}
    <div class="note">⚖️ Klip konten orang lain hanya jika ada izin atau kampanye clipping resmi, supaya akun aman dari klaim hak cipta.</div>`;
}
ACT.recRefresh = () => renderRec(true);

/* ======================= STUDIO ======================= */
let CUR = null; // proyek aktif
const SEL = new Set(); // antrean export terpilih: "m:<id>" / "c:<id>"
VIEWS.studio = arg => {
  if (arg && arg.project) return projectView(arg.project);
  if (arg && arg.sv) return svView(arg.sv);
  if (arg && arg.cerita) return crView(arg.cerita);
  const ps = D.projects.slice().sort((a, b) => b.createdAt - a.createdAt);
  const svs = (D.svideos || []).slice().sort((a, b) => b.createdAt - a.createdAt);
  $('#view').innerHTML = `
    <h2>Studio</h2>
    <div class="grid2" style="margin-bottom:14px">
      <button class="bigbtn" data-act="newProject"><span>🎙️</span><b>Klip dari video</b><small>Podcast / footage kampanye</small></button>
      <button class="bigbtn" data-act="newTopic"><span>✍️</span><b>Video dari topik</b><small>Naskah + suara + visual AI</small></button>
    </div>
    <button class="bigbtn crhero" data-act="crNew"><span>🎨</span><b>Video Cerita AI <i class="chip y" style="font-style:normal">BARU</i></b><small>1 judul → naskah, gambar ilustrasi, suara & video panjang. YouTube + FB Pro bersambung + video pendek sekaligus.</small></button>
    ${typeof crListHtml === 'function' ? crListHtml() : ''}
    ${svs.length ? `<h3 style="margin:6px 2px 8px">✍️ Video dari topik</h3>` + svs.map(v => `
      <div class="card" data-act="openSV" data-id="${v.id}"><div class="row between"><b class="grow" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(v.title || v.topic || 'Tanpa judul')}</b><span class="chip ${v.exported ? 'g' : ''}">${v.exported ? '✅ jadi' : v.scenes.length ? 'draf' : 'baru'}</span></div>
      <div class="small muted" style="margin-top:4px">${v.scenes.length} adegan · ${v.duration} dtk · ${esc((TV_STYLES.find(x => x[0] === v.style) || [, ''])[1])}</div></div>`).join('') : ''}
    ${ps.length || svs.length ? `<h3 style="margin:14px 2px 8px">🎙️ Proyek klip</h3>` : ''}
    ${ps.length ? ps.map(p => `
      <div class="card" data-act="openProject" data-id="${p.id}">
        <div class="row between"><b class="grow" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.name)}</b><span class="chip">${fmtTs(p.duration)}</span></div>
        <div class="small muted" style="margin-top:4px">${p.moments?.length || 0} momen AI · ${p.clips?.length || 0} klip tersimpan · ${p.transcript?.ranges?.length ? 'ada transkrip' : 'belum transkrip'}</div>
      </div>`).join('') : `<div class="card empty">Belum ada proyek.<br>Mulai dengan memilih video podcast/footage kampanye dari galeri atau Files.</div>`}
    <div class="note">Tips iPhone: video panjang sebaiknya format MP4/MOV (bawaan kamera & hasil unduhan kampanye umumnya sudah MP4).</div>`;
};
ACT.newProject = () => { $('#filePick').value = ''; $('#filePick').dataset.for = ''; $('#filePick').click(); };
ACT.openProject = el => go('studio', { project: el.dataset.id });
$('#filePick').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  const forId = e.target.dataset.for;
  if (forId) {
    const p = D.projects.find(x => x.id === forId);
    if (p && (p.fileSize !== f.size)) { if (!confirm(`File berbeda dari proyek (${p.fileName}). Tetap pakai?`)) return; }
    FILES[forId] = f; return go('studio', { project: forId });
  }
  const dur = await videoDuration(f);
  const p = { id: uid(), name: f.name.replace(/\.[^.]+$/, ''), fileName: f.name, fileSize: f.size, duration: dur, createdAt: Date.now(), transcript: null, moments: [], clips: [], campaignId: '' };
  D.projects.push(p); FILES[p.id] = f; save();
  go('studio', { project: p.id });
  if (AUTO_AFTER_PICK) { AUTO_AFTER_PICK = false; setTimeout(() => ACT.autoOpen(), 300); }
});
function videoDuration(f) {
  return new Promise(res => { const v = document.createElement('video'); v.preload = 'metadata'; v.onloadedmetadata = () => { res(v.duration || 0); URL.revokeObjectURL(v.src); }; v.onerror = () => res(0); v.src = URL.createObjectURL(f); });
}
const campOptions = sel => `<option value="">— Tanpa kampanye —</option>` + D.campaigns.filter(c => c.status !== 'selesai' || c.id === sel).map(c => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}</option>`).join('');

function projectView(id) {
  const p = D.projects.find(x => x.id === id); if (!p) return go('studio');
  if (CUR !== p) SEL.clear();
  CUR = p;
  const f = FILES[p.id];
  const hasTr = p.transcript?.ranges?.length;
  $('#view').innerHTML = `
    <div class="row between"><button class="btn sm ghost" data-act="back">← Studio</button><button class="btn sm ghost" data-act="delProject">🗑️</button></div>
    <h2 style="margin-top:4px">${esc(p.name)}</h2>
    <div class="small muted">${fmtTs(p.duration)} · ${(p.fileSize / 1e6).toFixed(0)} MB</div>
    ${!f ? `<div class="card hl" style="margin-top:10px"><div class="small">File video belum dimuat di sesi ini. Pilih ulang file <b>${esc(p.fileName)}</b> untuk mengedit.</div><button class="btn pri block" style="margin-top:8px" data-act="relink">📂 Pilih file video</button></div>` : ''}
    <div class="card" style="margin-top:12px">
      <label style="margin-top:0">Kampanye proyek ini (preset gaya klip otomatis dipakai)</label>
      <select id="projCamp">${campOptions(p.campaignId)}</select>
    </div>
    <div class="card">
      <h3>🔍 AI Clip Finder</h3>
      <div class="small muted">AI mendengarkan audio, membuat transkrip, lalu memilih momen paling berpotensi viral.</div>
      <div class="grid2"><div><label>Dari menit</label><input id="fromMin" type="number" inputmode="decimal" value="0" min="0"></div><div><label>Sampai menit</label><input id="toMin" type="number" inputmode="decimal" value="${Math.ceil(p.duration / 60)}"></div></div>
      <div class="row" style="margin-top:10px;gap:8px">
        <button class="btn pri grow" data-act="runAI" ${f ? '' : 'disabled'}>✨ ${hasTr ? 'Analisis ulang' : 'Cari momen'}</button>
        <button class="btn grow" data-act="manualClip" ${f ? '' : 'disabled'}>✂️ Klip manual</button>
      </div>
      <button class="btn block" style="margin-top:8px;background:linear-gradient(90deg,#ffd400,#ffb000);color:#111;border:0" data-act="autoOpen" ${f ? '' : 'disabled'}>⚡ Mode Otomatis: langsung jadi beberapa klip</button>
      <div id="aiProg" class="hidden" style="margin-top:12px"><div class="small" id="aiTxt"></div><div class="prog" style="margin-top:6px"><i id="aiBar"></i></div><div class="tiny muted" style="margin-top:6px">Jangan tutup aplikasi selama proses. Groq gratis: ±2 jam audio per jam.</div></div>
    </div>
    <div id="moments"></div>
    <div id="clips"></div>
    <div id="qbar" class="qbar hidden"><span id="qtxt"></span><button class="btn sm ghost" data-act="qClear">Batal</button><button class="btn pri sm" data-act="qOpen">🚀 Export antrean</button></div>`;
  $('#projCamp').addEventListener('change', e => { p.campaignId = e.target.value; save(); toast(p.campaignId ? 'Preset kampanye dipakai untuk klip baru' : 'Tanpa kampanye'); });
  paintMoments(p); paintClips(p); paintQbar();
}
const qBox = key => `<label class="qchk" onclick="event.stopPropagation()"><input type="checkbox" data-q="${key}" ${SEL.has(key) ? 'checked' : ''} ${FILES[CUR.id] ? '' : 'disabled'}> Antre</label>`;
function bindQ(el) { el.querySelectorAll('[data-q]').forEach(i => i.addEventListener('change', () => { i.checked ? SEL.add(i.dataset.q) : SEL.delete(i.dataset.q); paintQbar(); })); }
function paintQbar() { const b = $('#qbar'); if (!b) return; b.classList.toggle('hidden', !SEL.size); $('#qtxt').textContent = `${SEL.size} klip dipilih`; }
ACT.qClear = () => { SEL.clear(); projectView(CUR.id); };
function paintMoments(p) {
  const el = $('#moments'); if (!el) return;
  if (!p.moments?.length) { el.innerHTML = ''; return; }
  el.innerHTML = `<div class="row between" style="margin:16px 2px 8px"><h3 style="margin:0">⭐ Momen terbaik (${p.moments.length})</h3><button class="btn sm ghost" data-act="qAll">Pilih 5 teratas</button></div>` + p.moments.map(m => `
    <div class="card"><div class="row" style="align-items:flex-start">
      <div class="score">${Math.round(m.score)}</div>
      <div class="grow"><b>${esc(m.title)}</b><div class="tiny muted">${fmtTs(m.start)}–${fmtTs(m.end)} · ${Math.round(m.end - m.start)} dtk</div>
      ${m.hook ? `<div class="small" style="margin-top:4px">🪝 “${esc(m.hook)}”</div>` : ''}
      <div class="small muted" style="margin-top:4px">${esc(m.reason)}</div></div></div>
      <div class="row" style="margin-top:10px;gap:8px">${qBox('m:' + m.id)}<button class="btn pri grow" data-act="editMoment" data-id="${m.id}" ${FILES[p.id] ? '' : 'disabled'}>Edit jadi klip →</button></div></div>`).join('');
  bindQ(el);
}
ACT.qAll = () => { CUR.moments.slice(0, 5).forEach(m => SEL.add('m:' + m.id)); paintMoments(CUR); paintQbar(); };
function paintClips(p) {
  const el = $('#clips'); if (!el) return;
  if (!p.clips?.length) { el.innerHTML = ''; return; }
  el.innerHTML = `<h3 style="margin:16px 2px 8px">💾 Klip tersimpan</h3>` + p.clips.map(c => `
    <div class="card"><div class="row between"><div class="grow"><b class="small">${esc(c.title || 'Klip')}</b><div class="tiny muted">${fmtTs(c.start)}–${fmtTs(c.end)}${c.campaignId && campById(c.campaignId) ? ' · ' + esc(campById(c.campaignId).name) : ''}${c.exported ? ' · ✅ sudah diexport' : ''}</div></div>
    <button class="btn sm" data-act="editClip" data-id="${c.id}" ${FILES[p.id] ? '' : 'disabled'}>Buka</button></div>
    <div style="margin-top:8px">${qBox('c:' + c.id)}</div></div>`).join('');
  bindQ(el);
}
ACT.back = () => go('studio');
ACT.relink = () => { $('#filePick').value = ''; $('#filePick').dataset.for = CUR.id; $('#filePick').click(); };
ACT.delProject = () => { if (!confirm('Hapus proyek ini? (file video di HP tidak terhapus)')) return; D.projects = D.projects.filter(x => x !== CUR); save(); go('studio'); };
ACT.runAI = async el => {
  const p = CUR, f = FILES[p.id];
  const a = clamp(Number($('#fromMin').value) * 60 || 0, 0, p.duration), b = clamp(Number($('#toMin').value) * 60 || p.duration, a + 10, p.duration || Infinity);
  const box = $('#aiProg'), txt = $('#aiTxt'), bar = $('#aiBar');
  box.classList.remove('hidden'); el.disabled = true;
  const onP = (t, pct) => { if (txt) txt.textContent = t; if (bar) bar.style.width = clamp(pct, 0, 100) + '%'; };
  try {
    if (!covers(p, a, b)) await transcribeRange(p, f, a, b, (t, pct) => onP(t, pct * 0.75));
    await findMoments(p, (t, pct) => onP(t, 75 + pct * 0.25));
    toast(`✅ Ketemu ${p.moments.length} momen`);
    projectView(p.id);
  } catch (e) { onP('⚠️ ' + e.message, 0); el.disabled = false; }
};
ACT.manualClip = () => openEditor(CUR, newClip(CUR, { start: 0, end: Math.min(30, CUR.duration || 30), title: 'Klip manual' }));
ACT.editMoment = el => { const m = CUR.moments.find(x => x.id === el.dataset.id); openEditor(CUR, newClip(CUR, { ...m, mId: m.id })); };
ACT.editClip = el => openEditor(CUR, JSON.parse(JSON.stringify(CUR.clips.find(x => x.id === el.dataset.id))));

/* ---------- Preset kampanye (Upgrade 3) ---------- */
const PRESET_KEYS = ['watermark', 'capStyle', 'capSize', 'capPos', 'upper', 'progress', 'mode', 'autoFrame', 'lively'];
const BASE_STYLE = { capStyle: 'kuning', capSize: 'M', capPos: 'tengah', upper: true, progress: true, mode: 'crop', autoFrame: true, lively: true };
function joinCaption(caption, hashtags, tags) {
  let txt = [caption || '', (hashtags || []).join(' ')].filter(Boolean).join('\n\n');
  const missing = String(tags || '').split(/\s+/).filter(t => t && !txt.toLowerCase().includes(t.toLowerCase()));
  if (missing.length) txt += (txt ? '\n' : '') + missing.join(' ');
  return txt;
}
function applyPreset(clip, campId) {
  const c = campById(campId);
  clip.campaignId = campId || '';
  const pr = { ...BASE_STYLE, watermark: D.settings.watermark || '', ...(c?.preset || {}) };
  for (const k of PRESET_KEYS) if (pr[k] !== undefined) clip[k] = pr[k];
  clip.captionText = joinCaption(clip.caption, clip.hashtags, c?.preset?.tags);
}
function newClip(p, m, campId = p.campaignId) {
  const clip = {
    id: uid(), mId: m.mId || null, start: m.start, end: m.end, title: m.title || 'Klip', hook: m.hook || '',
    caption: m.caption || '', hashtags: m.hashtags || [], cropX: 0.5, zoom: 1, showHook: !!m.hook,
    caps: null, track: null,
  };
  applyPreset(clip, campId);
  return clip;
}

/* ======================= Video & audio ======================= */
const V = document.createElement('video');
V.playsInline = true; V.setAttribute('playsinline', ''); V.setAttribute('webkit-playsinline', ''); V.preload = 'auto';
V.style.cssText = 'position:fixed;width:4px;height:4px;opacity:0.01;pointer-events:none;left:0;bottom:0;z-index:-1';
document.body.appendChild(V);
let VFILE = null, AC = null, SRC = null, SPK = null, DEST = null, ED = null, RAF = 0;
function loadVideo(proj) {
  const f = FILES[proj.id]; if (!f) throw new Error('Pilih ulang file video dulu');
  if (VFILE !== f) { if (V.src) URL.revokeObjectURL(V.src); V.src = URL.createObjectURL(f); VFILE = f; }
  return new Promise(r => V.readyState >= 1 ? r() : V.addEventListener('loadedmetadata', r, { once: true }));
}
function ensureAudio() {
  if (!AC) {
    AC = new (window.AudioContext || window.webkitAudioContext)();
    SRC = AC.createMediaElementSource(V); SPK = AC.createGain(); DEST = AC.createMediaStreamDestination();
    SRC.connect(SPK); SPK.connect(AC.destination); SRC.connect(DEST);
  }
  if (AC.state === 'suspended') AC.resume();
}
/** Dipanggil langsung di dalam ketukan: "membuka kunci" video iOS agar bisa diputar otomatis setelahnya. */
let UNLOCK = Promise.resolve();
function unlockMedia() { ensureAudio(); SPK.gain.value = 0; const pp = V.play(); UNLOCK = (pp ? pp.then(() => V.pause()) : Promise.resolve()).catch(() => {}); }
function seek(t) {
  if (Math.abs(V.currentTime - t) < 0.02 && !V.seeking) return Promise.resolve();
  return new Promise(r => { let ok = false; const done = () => { if (ok) return; ok = true; V.removeEventListener('seeked', done); r(); }; V.addEventListener('seeked', done); V.currentTime = t; setTimeout(done, 4000); });
}

/* ---------- Auto-reframe wajah (Upgrade 1) ---------- */
function loadScript(src) { return new Promise((res, rej) => { if (document.querySelector(`script[src="${src}"]`)) return res(); const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Gagal memuat ' + src)); document.head.appendChild(s); }); }
const Face = {
  fd: null, res: null, cv: document.createElement('canvas'),
  async load() {
    if (this.fd) return;
    await loadScript('vendor/face/face_detection.js');
    const fd = new FaceDetection({ locateFile: f => 'vendor/face/' + f });
    fd.setOptions({ model: 'full', minDetectionConfidence: 0.5 });
    fd.onResults(r => { this.res = r; });
    await fd.initialize();
    this.fd = fd;
  },
  async detectVideo() {
    const vw = V.videoWidth, vh = V.videoHeight; if (!vw) return [];
    const w = 640, h = Math.round(w * vh / vw); this.cv.width = w; this.cv.height = h;
    this.cv.getContext('2d').drawImage(V, 0, 0, w, h);
    this.res = null; await this.fd.send({ image: this.cv });
    return (this.res?.detections || []).map(d => ({ x: d.boundingBox.xCenter, y: d.boundingBox.yCenter, w: d.boundingBox.width }));
  },
};
async function analyzeFaces(clip, onP = () => {}) {
  onP('Memuat AI pendeteksi wajah…', 0);
  await Face.load();
  const step = 0.4, raw = [];
  for (let t = clip.start; t <= clip.end + 0.01; t += step) {
    await seek(t);
    raw.push({ t, faces: await Face.detectVideo() });
    onP(`Melacak wajah ${Math.round((t - clip.start) / (clip.end - clip.start) * 100)}%`, (t - clip.start) / (clip.end - clip.start) * 100);
  }
  let cur = null, pend = null, pendT = 0, pendN = 0; let keys = []; let found = 0;
  for (const r of raw) {
    let best = null;
    if (r.faces.length) {
      found++;
      const largest = r.faces.reduce((a, b) => b.w > a.w ? b : a);
      if (cur != null) { const near = r.faces.reduce((a, b) => Math.abs(b.x - cur) < Math.abs(a.x - cur) ? b : a); best = (Math.abs(near.x - cur) < 0.1 && near.w > largest.w * 0.7) ? near : largest; }
      else best = largest;
    }
    if (!best) { keys.push({ t: r.t, x: cur ?? 0.5 }); continue; }
    if (cur == null) cur = best.x;
    else if (Math.abs(best.x - cur) > 0.12) { // kemungkinan ganti pembicara → potong (cut), bukan geser
      if (pend != null && Math.abs(best.x - pend) < 0.1) pendN++; else { pend = best.x; pendT = r.t; pendN = 1; }
      if (pendN >= 2) { keys = keys.filter(k => k.t < pendT); keys.push({ t: pendT - 0.001, x: cur }); cur = best.x; keys.push({ t: pendT, x: cur }); pend = null; pendN = 0; }
      keys.push({ t: r.t, x: cur }); continue;
    } else { cur = cur * 0.6 + best.x * 0.4; pend = null; pendN = 0; }
    keys.push({ t: r.t, x: cur });
  }
  if (!found) { clip.track = null; throw new Error('Wajah tidak terdeteksi di klip ini. Atur posisi manual.'); }
  // isi bagian awal tanpa wajah dengan posisi wajah pertama
  const firstX = keys.find(k => k.x !== 0.5)?.x ?? 0.5;
  for (const k of keys) { if (k.x === 0.5) k.x = firstX; else break; }
  clip.track = keys; clip.autoFrame = true;
  onP(`✅ Wajah terlacak (${found}/${raw.length} titik)`, 100);
}
function trackX(c, t) {
  const k = c.track; if (!k?.length) return null;
  if (t <= k[0].t) return k[0].x;
  for (let i = 0; i < k.length - 1; i++) if (k[i + 1].t >= t) { const a = k[i], b = k[i + 1]; return a.x + (b.x - a.x) * ((t - a.t) / Math.max(1e-3, b.t - a.t)); }
  return k[k.length - 1].x;
}
const trackOk = c => c.track?.length && c.track[0].t <= c.start + 0.5 && c.track[c.track.length - 1].t >= c.end - 0.5;

/* ---------- Subtitle hidup (Upgrade 4) ---------- */
async function livenCaps(clip) {
  if (!clip.caps?.length) throw new Error('Buat subtitle dulu');
  const r = await api('/emphasis', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: D.settings.provider, lines: clip.caps.map((c, i) => ({ i, text: c.text })) }) });
  for (const x of r.lines || []) {
    const cap = clip.caps[Number(x.i)]; if (!cap) continue;
    cap.kw = (x.kw || []).map(w => norm(w)).filter(Boolean);
    cap.emoji = x.emoji || '';
    cap.zoom = !!x.zoom;
  }
  clip.lively = true; clip.livened = true;
}
const norm = w => String(w).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/* ======================= Render frame ======================= */
const STYLES = {
  kuning: { act: '#FFD400', box: false, kw: '#4DFF88' }, hijau: { act: '#39FF14', box: false, kw: '#FFD400' },
  merah: { act: '#FFFFFF', box: '#FF2D55', kw: '#FFD400' }, putih: { act: null, box: false, kw: '#FFD400' },
};
const SIZES = { S: 0.062, M: 0.076, L: 0.092 };
const tiny = document.createElement('canvas'); tiny.width = 27; tiny.height = 48;
const easeOut = x => 1 - Math.pow(1 - clamp(x, 0, 1), 3);

function buildCaps(proj, s, e) {
  const ws = (proj.transcript?.words || []).filter(w => w.e > s && w.s < e);
  const caps = []; let cur = null;
  for (const w of ws) {
    const txt = w.w.trim(); if (!txt) continue;
    if (!cur || cur.n >= 3 || w.s - cur.e > 0.6 || w.e - cur.s > 1.6) { cur = { s: Math.max(w.s, s), e: w.e, text: txt, n: 1, ws: [w.s] }; caps.push(cur); }
    else { cur.text += ' ' + txt; cur.e = w.e; cur.n++; cur.ws.push(w.s); }
    if (/[.,!?;:]$/.test(txt)) cur.n = 99;
  }
  for (let i = 0; i < caps.length - 1; i++) if (caps[i + 1].s - caps[i].e < 0.5) caps[i].e = caps[i + 1].s;
  return caps.map(c => ({ s: c.s, e: Math.min(c.e, e), text: c.text.replace(/\s+([.,!?])/g, '$1'), ws: c.ws }));
}
function wrapWords(ctx, words, maxW, sizeOf = () => 1) {
  const lines = [[]]; let w = 0; const sp = ctx.measureText(' ').width;
  words.forEach((wd, i) => {
    const ww = ctx.measureText(wd).width * sizeOf(i);
    if (lines[lines.length - 1].length && w + sp + ww > maxW) { lines.push([]); w = 0; }
    lines[lines.length - 1].push({ wd, i, ww }); w += (lines[lines.length - 1].length > 1 ? sp : 0) + ww;
  });
  return lines;
}
function roundRect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
function punchZoom(c, t) {
  if (!c.lively || !c.caps) return 1;
  let z = 0;
  for (const x of c.caps) if (x.zoom) { const inn = easeOut((t - x.s) / 0.25), out = 1 - easeOut((t - x.e) / 0.35); z = Math.max(z, Math.min(inn, out)); }
  return 1 + 0.12 * z;
}

function drawFrame(ctx, W, H, c, t) {
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  const vw = V.videoWidth, vh = V.videoHeight;
  const pz = punchZoom(c, t);
  if (vw) {
    const zoom = (c.zoom || 1) * pz;
    const sc = c.mode === 'crop' ? Math.max(W / vw, H / vh) * zoom : (W / vw) * zoom, dw = vw * sc, dh = vh * sc;
    let cx = c.cropX;
    if (c.autoFrame && c.track) { const fx = trackX(c, t); if (fx != null && dw > W) cx = clamp((fx * dw - W / 2) / (dw - W), 0, 1); }
    if (c.mode !== 'crop') {
      const tc = tiny.getContext('2d'); const sb = Math.max(27 / vw, 48 / vh);
      tc.drawImage(V, (27 - vw * sb) / 2, (48 - vh * sb) / 2, vw * sb, vh * sb);
      ctx.imageSmoothingEnabled = true; ctx.drawImage(tiny, 0, 0, W, H);
      ctx.fillStyle = 'rgba(0,0,0,.35)'; ctx.fillRect(0, 0, W, H);
    }
    ctx.drawImage(V, (W - dw) * cx, (H - dh) / 2, dw, dh);
  }
  drawOverlays(ctx, W, H, c, t);
}
/** Progress bar, hook, subtitle & watermark (dipakai klip video & video dari topik). */
function drawOverlays(ctx, W, H, c, t) {
  const font = 'system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif';
  const st = STYLES[c.capStyle] || STYLES.kuning;
  if (c.progress) { ctx.fillStyle = 'rgba(255,255,255,.25)'; ctx.fillRect(0, 0, W, H * 0.006); ctx.fillStyle = st.box || st.act || '#FFD400'; ctx.fillRect(0, 0, W * clamp((t - c.start) / (c.end - c.start), 0, 1), H * 0.006); }
  if (c.showHook && c.hook) {
    const fs = W * 0.056; ctx.font = `800 ${fs}px ${font}`; ctx.textBaseline = 'middle';
    const lines = wrapWords(ctx, c.hook.split(/\s+/), W * 0.8).slice(0, 3);
    const lh = fs * 1.25, padX = fs * 0.6, padY = fs * 0.45;
    const bw = Math.max(...lines.map(l => l.reduce((n, x) => n + x.ww, 0) + (l.length - 1) * ctx.measureText(' ').width)) + padX * 2;
    const bh = lines.length * lh + padY * 2, bx = (W - bw) / 2, by = H * 0.095;
    ctx.fillStyle = '#fff'; roundRect(ctx, bx, by, bw, bh, fs * 0.35); ctx.fill();
    ctx.fillStyle = '#111'; ctx.textAlign = 'center';
    lines.forEach((l, i) => ctx.fillText(l.map(x => x.wd).join(' '), W / 2, by + padY + lh * (i + 0.5)));
  }
  if (c.capOn && c.caps?.length) {
    const cap = c.caps.find(x => t >= x.s && t < x.e);
    if (cap) {
      const fs = W * (SIZES[c.capSize] || SIZES.M);
      ctx.font = `900 ${fs}px ${font}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left'; ctx.lineJoin = 'round';
      const raw = cap.text.split(/\s+/).filter(Boolean);
      const words = c.upper ? raw.map(w => w.toUpperCase()) : raw;
      const isKw = i => c.lively && cap.kw?.length && cap.kw.includes(norm(raw[i]));
      let ai = 0;
      if (cap.ws && cap.ws.length === words.length) { for (let i = 0; i < cap.ws.length; i++) if (t >= cap.ws[i]) ai = i; }
      else ai = clamp(Math.floor((t - cap.s) / (cap.e - cap.s) * words.length), 0, words.length - 1);
      const kwScale = 1.15;
      const lines = wrapWords(ctx, words, W * 0.86, i => isKw(i) ? kwScale : 1), lh = fs * 1.22, sp = ctx.measureText(' ').width;
      const cy = H * (c.capPos === 'bawah' ? 0.78 : 0.64);
      const y0 = cy - (lines.length - 1) * lh / 2;
      ctx.save();
      if (c.lively) { const pop = 0.82 + 0.18 * easeOut((t - cap.s) / 0.14); ctx.translate(W / 2, cy); ctx.scale(pop, pop); ctx.translate(-W / 2, -cy); }
      lines.forEach((l, li) => {
        const lw = l.reduce((n, x) => n + x.ww, 0) + (l.length - 1) * sp; let x = (W - lw) / 2; const y = y0 + li * lh;
        for (const it of l) {
          const kw = isKw(it.i), f = kw ? fs * kwScale : fs;
          ctx.font = `900 ${f}px ${font}`;
          const active = it.i === ai && st.act;
          if (active && st.box) { ctx.fillStyle = st.box; roundRect(ctx, x - fs * 0.15, y - f * 0.62, it.ww + fs * 0.3, f * 1.2, fs * 0.22); ctx.fill(); }
          ctx.lineWidth = f * 0.16; ctx.strokeStyle = '#000'; ctx.strokeText(it.wd, x, y);
          ctx.fillStyle = active ? st.act : kw ? st.kw : '#fff'; ctx.fillText(it.wd, x, y);
          x += it.ww + sp;
        }
      });
      ctx.restore();
      if (c.lively && cap.emoji) {
        const k = easeOut((t - cap.s) / 0.2), bounce = 1 + 0.25 * Math.sin(Math.min(1, (t - cap.s) / 0.35) * Math.PI);
        const es = fs * 1.35 * k * bounce;
        ctx.font = `${es}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(cap.emoji, W / 2, y0 - lh * 1.05);
      }
    }
  }
  if (c.watermark) { ctx.font = `700 ${W * 0.032}px ${font}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = 'rgba(255,255,255,.75)'; ctx.fillText(c.watermark, W / 2, H * 0.945); }
}

/* ======================= Render & export (dipakai editor + antrean) ======================= */
function pickMime() {
  const list = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  return list.find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}
async function renderClip(c, onP = () => {}, preview) {
  if (!window.MediaRecorder) throw new Error('Browser ini belum mendukung export. Perbarui iOS/Safari.');
  ensureAudio(); SPK.gain.value = 0;
  const W = Number(D.settings.res) === 1080 ? 1080 : 720, H = Math.round(W * 16 / 9);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const ctx = cv.getContext('2d');
  cv.style.cssText = 'position:fixed;left:-9999px;top:0;width:10px;height:18px;opacity:0'; document.body.appendChild(cv);
  await UNLOCK;
  await seek(c.start);
  const playP = V.play();
  const stream = cv.captureStream(30);
  const at = DEST.stream.getAudioTracks()[0]; if (at) stream.addTrack(at);
  const mime = pickMime();
  const rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: W === 1080 ? 8e6 : 5e6, audioBitsPerSecond: 128000 });
  const parts = []; rec.ondataavailable = e => e.data.size && parts.push(e.data);
  const stopped = new Promise(r => rec.onstop = r);
  try { await playP; } catch (e) { cv.remove(); throw new Error('Video tidak bisa diputar otomatis. Ketuk tombol export sekali lagi.'); }
  drawFrame(ctx, W, H, c, V.currentTime);
  rec.start(500);
  const t0 = performance.now(); let stalled = false;
  await new Promise(resolve => {
    const loop = () => {
      const t = V.currentTime;
      drawFrame(ctx, W, H, c, t); preview?.();
      onP(clamp((t - c.start) / (c.end - c.start) * 100, 0, 100));
      if (t >= c.end || V.ended) return resolve();
      if (V.paused && performance.now() - t0 > 2000) { stalled = true; return resolve(); }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
  V.pause(); rec.stop(); await stopped; SPK.gain.value = 1; cv.remove();
  if (stalled) throw new Error('Video berhenti di tengah export. Jangan pindah aplikasi, lalu coba lagi.');
  const type = (rec.mimeType || mime || 'video/mp4').split(';')[0];
  const ext = type.includes('mp4') ? 'mp4' : 'webm';
  const name = (c.title || 'klip').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 40) + '.' + ext;
  return { blob: new Blob(parts, { type }), name, type };
}
function upsertClip(p, clip) {
  const c = JSON.parse(JSON.stringify(clip));
  const i = p.clips.findIndex(x => x.id === c.id); if (i >= 0) p.clips[i] = c; else p.clips.push(c);
  save();
}
/** Siapkan klip sebelum export: subtitle, subtitle hidup, auto-reframe (sesuai pengaturan klip). */
async function prepareClip(p, c, onStep = () => {}, opts = {}) {
  const wantCaps = opts.caps ?? c.capOn;
  if (wantCaps && !c.caps?.length) {
    if (!covers(p, c.start, c.end)) { onStep('Membuat subtitle…'); await transcribeRange(p, FILES[p.id], Math.max(0, c.start - 1), Math.min(p.duration || c.end + 1, c.end + 1), t => onStep(t)); }
    c.caps = buildCaps(p, c.start, c.end); c.capOn = true;
  }
  if (c.lively && c.caps?.length && !c.livened) { onStep('AI menghidupkan subtitle…'); try { await livenCaps(c); } catch (e) { console.warn(e); } }
  if (c.autoFrame && !trackOk(c)) { try { await analyzeFaces(c, t => onStep(t)); } catch (e) { c.autoFrame = false; onStep('⚠️ ' + e.message); } }
}

/* ======================= EDITOR ======================= */
async function openEditor(proj, clip) {
  stopPreview();
  try { await loadVideo(proj); } catch (e) { return toast(e.message); }
  if (!clip.caps && covers(proj, clip.start, clip.end)) clip.caps = buildCaps(proj, clip.start, clip.end);
  if (clip.capOn === undefined) clip.capOn = true;
  ED = { proj, clip };
  renderEditor();
  await seek(clip.start + 0.05); drawPreview();
}
function renderEditor() {
  const c = ED.clip, p = ED.proj;
  const seg = (name, opts, val) => `<div class="seg">${opts.map(([v, l]) => `<button data-act="setOpt" data-k="${name}" data-v="${v}" class="${String(val) === String(v) ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const chk = (k, label) => `<label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" data-chk="${k}" ${c[k] ? 'checked' : ''}> ${label}</label>`;
  $('#view').innerHTML = `
    <div class="row between"><button class="btn sm ghost" data-act="edBack">← Proyek</button><b class="small">Editor Klip</b><button class="btn sm pri" data-act="edSave">Simpan</button></div>
    <div class="stage" id="stage" style="margin-top:8px"><canvas id="pv" width="360" height="640"></canvas><div class="ov" id="ov">▶</div></div>
    <div class="timeline" id="tl"><div class="sel" id="tlSel"></div><div class="ph" id="tlPh"></div></div>
    <div class="row between tiny muted"><span id="tlA"></span><span id="tNow">0:00.0</span><span id="tlB"></span></div>
    <div class="row" style="gap:8px;margin-top:8px"><button class="btn grow" data-act="edPlay" id="playBtn">▶ Putar klip</button></div>

    <div class="card" style="margin-top:12px"><h3>📋 Kampanye & preset</h3>
      <select id="edCamp">${campOptions(c.campaignId)}</select>
      <div class="row" style="gap:8px;margin-top:8px"><button class="btn sm grow" data-act="applyPreset">↺ Terapkan preset</button><button class="btn sm grow" data-act="savePreset">💾 Jadikan preset</button></div>
      <div class="tiny muted" style="margin-top:6px">Preset menyimpan gaya subtitle, watermark, format, auto-reframe, subtitle hidup & tag wajib kampanye.</div>
    </div>

    <div class="card"><h3>⏱️ Potong</h3>
      <div class="grid2">
        <div><label>Awal</label><div class="row"><button class="btn sm" data-act="nudge" data-k="start" data-d="-0.5">−</button><input id="inS" value="${c.start.toFixed(1)}" inputmode="decimal" style="text-align:center"><button class="btn sm" data-act="nudge" data-k="start" data-d="0.5">+</button></div><button class="btn sm block" style="margin-top:6px" data-act="setHere" data-k="start">⟦ dari posisi putar</button></div>
        <div><label>Akhir</label><div class="row"><button class="btn sm" data-act="nudge" data-k="end" data-d="-0.5">−</button><input id="inE" value="${c.end.toFixed(1)}" inputmode="decimal" style="text-align:center"><button class="btn sm" data-act="nudge" data-k="end" data-d="0.5">+</button></div><button class="btn sm block" style="margin-top:6px" data-act="setHere" data-k="end">dari posisi putar ⟧</button></div>
      </div>
      <div class="small muted" style="margin-top:8px" id="durTxt"></div>
    </div>

    <div class="card"><h3>📐 Format 9:16</h3>
      ${seg('mode', [['crop', 'Penuh (crop)'], ['fit', 'Utuh + blur']], c.mode)}
      <div style="margin-top:12px">${chk('autoFrame', '🤖 Auto-reframe: ikuti wajah pembicara')}</div>
      <button class="btn sm block" style="margin-top:8px" data-act="faceRun">🎯 ${trackOk(c) ? 'Lacak ulang wajah' : 'Lacak wajah sekarang'}</button>
      <div class="tiny muted" id="faceMsg" style="margin-top:6px">${trackOk(c) ? '✅ Wajah sudah terlacak' : c.autoFrame ? 'Wajah akan dilacak otomatis saat export.' : ''}</div>
      <div id="manualPos" class="${c.autoFrame && trackOk(c) ? 'hidden' : ''}"><label>Posisi horizontal manual</label><input type="range" min="0" max="1" step="0.01" value="${c.cropX}" data-in="cropX"></div>
      <label>Zoom</label><input type="range" min="1" max="2" step="0.01" value="${c.zoom}" data-in="zoom">
    </div>

    <div class="card"><h3>🪝 Hook (teks atas)</h3>
      <div class="row"><input id="inHook" value="${esc(c.hook)}" placeholder="Contoh: Ternyata ini rahasia orang kaya…"><label class="row" style="margin:0;gap:4px;color:var(--txt)"><input type="checkbox" data-chk="showHook" ${c.showHook ? 'checked' : ''}>Tampil</label></div>
      <button class="btn sm block" style="margin-top:8px" data-act="aiHook">✨ Ide hook & caption dari AI</button>
      <div id="hookOpts"></div>
    </div>

    <div class="card"><h3>💬 Subtitle</h3>
      ${chk('capOn', 'Tampilkan subtitle')}
      <label>Gaya</label>${seg('capStyle', [['kuning', 'Kuning'], ['hijau', 'Hijau'], ['merah', 'Kotak merah'], ['putih', 'Putih']], c.capStyle)}
      <label>Ukuran</label>${seg('capSize', [['S', 'Kecil'], ['M', 'Sedang'], ['L', 'Besar']], c.capSize)}
      <label>Posisi</label>${seg('capPos', [['tengah', 'Tengah'], ['bawah', 'Bawah']], c.capPos)}
      <div class="row wrap" style="margin-top:10px;gap:12px">${chk('upper', 'HURUF BESAR')}${chk('progress', 'Progress bar')}</div>
      <button class="btn sm block" style="margin-top:10px" data-act="capGen">🎙️ ${c.caps?.length ? 'Buat ulang subtitle (AI)' : 'Buat subtitle klip ini (AI)'}</button>
      <div class="tiny muted" id="capMsg" style="margin-top:6px"></div>
      <div class="sub2" style="margin-top:12px">
        ${chk('lively', '🔥 Subtitle hidup: kata kunci berwarna, emoji, zoom di punchline, animasi pop')}
        <button class="btn sm block" style="margin-top:8px" data-act="liven">✨ ${c.livened ? 'Ulangi analisis AI' : 'Hidupkan dengan AI'}</button>
        <div class="tiny muted" id="livenMsg" style="margin-top:6px">${c.livened ? `✅ ${(c.caps || []).filter(x => x.kw?.length).length} kata kunci · ${(c.caps || []).filter(x => x.emoji).length} emoji · ${(c.caps || []).filter(x => x.zoom).length} zoom` : ''}</div>
      </div>
      <details style="margin-top:8px"><summary class="small">Edit teks subtitle (${c.caps?.length || 0} baris)</summary><div id="capList" style="margin-top:8px"></div></details>
    </div>

    <div class="card"><h3>🏷️ Watermark & caption</h3>
      <label>Watermark (mis. @akunanda / tag kampanye)</label><input id="inWm" value="${esc(c.watermark)}">
      <label>Judul klip</label><input id="inTitle" value="${esc(c.title)}">
      <label>Caption dasar + hashtag</label><textarea id="inCap">${esc(c.captionText ?? joinCaption(c.caption, c.hashtags))}</textarea>
      <div class="sub2" style="margin-top:14px">
        <h3>📱 Caption per platform</h3>
        <button class="btn sm pri block" data-act="aiPlat">✨ Buat caption 5 platform (AI)</button>
        <div class="seg" style="margin-top:10px">${PLATS.map(x => `<button data-act="platTab" data-k="${x.k}" class="${(ED.plat || 'tiktok') === x.k ? 'on' : ''}">${x.icon} ${x.n}</button>`).join('')}</div>
        <textarea id="platCap" style="margin-top:8px;min-height:110px"></textarea>
        <div class="tiny muted" id="platTip" style="margin-top:4px"></div>
        <div class="row" style="gap:6px;margin-top:8px"><button class="btn sm grow" data-act="copyPlat">📋 Salin</button><button class="btn sm grow" data-act="resetPlat">↺ Dari caption dasar</button></div>
        <div class="tiny muted" id="platMsg" style="margin-top:6px"></div>
      </div>
    </div>

    <div class="card"><h3>📤 Export</h3>
      <div class="small muted">Resolusi ${D.settings.res}p (ubah di ⚙️ Atur). Export berjalan real-time: klip 60 detik ≈ 60 detik. Biarkan layar menyala & jangan pindah aplikasi.</div>
      <div id="exProg" class="hidden" style="margin-top:10px"><div class="prog"><i id="exBar"></i></div><div class="tiny muted" id="exTxt" style="margin-top:4px"></div></div>
      <button class="btn pri block" style="margin-top:10px" data-act="export" id="exBtn">🚀 Export video</button>
    </div>`;
  bindEditorInputs(); paintCapList(); updateTimeline();
}
function bindEditorInputs() {
  const c = ED.clip;
  $('#view').querySelectorAll('[data-in]').forEach(i => i.addEventListener('input', () => { c[i.dataset.in] = Number(i.value); drawPreview(); }));
  $('#view').querySelectorAll('[data-chk]').forEach(i => i.addEventListener('change', () => {
    c[i.dataset.chk] = i.checked;
    if (i.dataset.chk === 'autoFrame') $('#manualPos').classList.toggle('hidden', i.checked && trackOk(c));
    drawPreview();
  }));
  $('#edCamp').addEventListener('change', e => { applyPreset(c, e.target.value); renderEditor(); drawPreview(); toast(e.target.value ? 'Preset kampanye diterapkan' : 'Kampanye dilepas'); });
  $('#inHook').addEventListener('input', e => { c.hook = e.target.value; if (c.hook && !c.showHook) { c.showHook = true; $('[data-chk=showHook]').checked = true; } drawPreview(); });
  $('#inWm').addEventListener('input', e => { c.watermark = e.target.value; drawPreview(); });
  $('#inTitle').addEventListener('input', e => { c.title = e.target.value; });
  $('#inCap').addEventListener('input', e => { c.captionText = e.target.value; if (!c.pcaps) paintPlat(); });
  $('#platCap').addEventListener('input', e => { c.pcaps = { ...platCaps(c), [ED.plat]: e.target.value }; });
  paintPlat();
  const setTime = (k, v) => { v = Number(String(v).replace(',', '.')); if (!isFinite(v)) return; c[k] = clamp(v, 0, ED.proj.duration || 1e9); if (c.end <= c.start + 1) { if (k === 'start') c.end = c.start + 1; else c.start = Math.max(0, c.end - 1); } refreshTimes(); };
  $('#inS').addEventListener('change', e => setTime('start', e.target.value));
  $('#inE').addEventListener('change', e => setTime('end', e.target.value));
  ED.setTime = setTime;
  const tl = $('#tl');
  const tlSeek = ev => { const r = tl.getBoundingClientRect(), x = ev.clientX - r.left; const [a, b] = tlWin(); V.currentTime = a + clamp(x / r.width, 0, 1) * (b - a); };
  tl.addEventListener('pointerdown', ev => { tlSeek(ev); tl.setPointerCapture(ev.pointerId); });
  tl.addEventListener('pointermove', ev => { if (ev.buttons) tlSeek(ev); });
  V.onseeked = () => { if (ED && $('#pv')) { drawPreview(); updateTimeline(); } };
  V.ontimeupdate = updateTimeline;
}
function refreshTimes() {
  const c = ED.clip;
  $('#inS').value = c.start.toFixed(1); $('#inE').value = c.end.toFixed(1);
  if (covers(ED.proj, c.start, c.end) && (!c.caps || !c.capsEdited)) { c.caps = buildCaps(ED.proj, c.start, c.end); c.livened = false; }
  if (c.track && !trackOk(c)) { $('#faceMsg').textContent = 'Durasi berubah — wajah akan dilacak ulang saat export.'; $('#manualPos').classList.remove('hidden'); }
  paintCapList(); updateTimeline(); drawPreview();
}
function tlWin() { const c = ED.clip, pad = Math.max(10, (c.end - c.start) * 0.4); return [Math.max(0, c.start - pad), Math.min(ED.proj.duration || c.end + pad, c.end + pad)]; }
function updateTimeline() {
  if (!ED || !$('#tl')) return;
  const c = ED.clip, [a, b] = tlWin(), pct = t => clamp((t - a) / (b - a) * 100, 0, 100);
  $('#tlSel').style.left = pct(c.start) + '%'; $('#tlSel').style.width = (pct(c.end) - pct(c.start)) + '%';
  $('#tlPh').style.left = pct(V.currentTime) + '%';
  $('#tlA').textContent = fmtTs(a); $('#tlB').textContent = fmtTs(b); $('#tNow').textContent = fmtT(V.currentTime);
  $('#durTxt').textContent = `Durasi klip: ${(c.end - c.start).toFixed(1)} detik (ideal 20–60 detik)`;
}
function paintCapList() {
  const el = $('#capList'); if (!el) return; const c = ED.clip;
  if (!c.caps?.length) { el.innerHTML = '<div class="tiny muted">Belum ada subtitle. Tekan tombol 🎙️ di atas.</div>'; return; }
  el.innerHTML = c.caps.map((x, i) => `<div class="capline"><span class="t">${fmtTs(x.s)}</span><input data-cap="${i}" value="${esc(x.text)}"><span class="tiny" style="width:22px">${x.emoji || ''}</span></div>`).join('');
  el.querySelectorAll('[data-cap]').forEach(inp => inp.addEventListener('input', () => { const x = c.caps[Number(inp.dataset.cap)]; x.text = inp.value; x.ws = null; c.capsEdited = true; drawPreview(); }));
}
function drawPreview() { const cv = $('#pv'); if (!cv || !ED) return; drawFrame(cv.getContext('2d'), cv.width, cv.height, ED.clip, V.currentTime); }
function stopPreview() { cancelAnimationFrame(RAF); RAF = 0; if (!V.paused) V.pause(); if ($('#playBtn')) $('#playBtn').textContent = '▶ Putar klip'; if ($('#ov')) $('#ov').style.display = ''; }
ACT.edPlay = async () => {
  if (RAF) return stopPreview();
  ensureAudio(); SPK.gain.value = 1;
  const c = ED.clip;
  if (V.currentTime < c.start || V.currentTime >= c.end - 0.2) V.currentTime = c.start;
  await V.play().catch(() => {});
  $('#playBtn').textContent = '⏸ Jeda'; $('#ov').style.display = 'none';
  const loop = () => { drawPreview(); updateTimeline(); if (V.currentTime >= c.end || V.ended) { stopPreview(); return; } RAF = requestAnimationFrame(loop); };
  RAF = requestAnimationFrame(loop);
};
ACT.setOpt = el => { ED.clip[el.dataset.k] = el.dataset.v; el.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === el)); drawPreview(); };
ACT.nudge = el => ED.setTime(el.dataset.k, ED.clip[el.dataset.k] + Number(el.dataset.d));
ACT.setHere = el => ED.setTime(el.dataset.k, V.currentTime);
ACT.edBack = () => { stopPreview(); projectView(ED.proj.id); };
ACT.edSave = () => { upsertClip(ED.proj, ED.clip); toast('💾 Klip disimpan'); };
ACT.applyPreset = () => { applyPreset(ED.clip, $('#edCamp').value); renderEditor(); drawPreview(); toast('Preset diterapkan'); };
ACT.savePreset = () => {
  const c = ED.clip, camp = campById($('#edCamp').value);
  if (!camp) return toast('Pilih kampanye dulu');
  camp.preset = { ...(camp.preset || {}) }; for (const k of PRESET_KEYS) camp.preset[k] = c[k];
  save(); toast(`💾 Gaya ini jadi preset "${camp.name}"`);
};
ACT.faceRun = async el => {
  stopPreview(); const c = ED.clip, msg = $('#faceMsg'); el.disabled = true;
  try { await analyzeFaces(c, t => msg.textContent = t); c.autoFrame = true; $('[data-chk=autoFrame]').checked = true; $('#manualPos').classList.add('hidden'); }
  catch (e) { msg.textContent = '⚠️ ' + e.message; }
  el.disabled = false; await seek(c.start); drawPreview();
};
ACT.capGen = async el => {
  const c = ED.clip, p = ED.proj, msg = $('#capMsg');
  el.disabled = true;
  try {
    await transcribeRange(p, FILES[p.id], Math.max(0, c.start - 1), Math.min(p.duration || c.end + 1, c.end + 1), t => { msg.textContent = t; });
    c.caps = buildCaps(p, c.start, c.end); c.capsEdited = false; c.capOn = true; c.livened = false;
    if (c.lively) { msg.textContent = 'AI menghidupkan subtitle…'; try { await livenCaps(c); } catch (e) {} }
    renderEditor(); drawPreview(); $('#capMsg').textContent = `✅ ${c.caps.length} baris subtitle dibuat`;
  } catch (e) { msg.textContent = '⚠️ ' + e.message; el.disabled = false; }
};
ACT.liven = async el => {
  const c = ED.clip, msg = $('#livenMsg');
  if (!c.caps?.length) return toast('Buat subtitle dulu');
  el.disabled = true; msg.textContent = 'AI memilih kata kunci, emoji & momen zoom…';
  try { await livenCaps(c); $('[data-chk=lively]').checked = true; renderEditor(); drawPreview(); }
  catch (e) { msg.textContent = '⚠️ ' + e.message; el.disabled = false; }
};
ACT.aiHook = async el => {
  const c = ED.clip, p = ED.proj, box = $('#hookOpts');
  let text = (p.transcript?.words || []).filter(w => w.s >= c.start && w.s < c.end).map(w => w.w).join(' ');
  if (!text) text = (c.caps || []).map(x => x.text).join(' ');
  if (!text) return toast('Buat subtitle dulu agar AI tahu isi klipnya');
  el.disabled = true; box.innerHTML = '<div class="tiny muted" style="margin-top:6px">AI menulis…</div>';
  try {
    const r = await api('/caption', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: D.settings.provider, text }) });
    box.innerHTML = `<div style="margin-top:8px">${(r.hooks || []).map(h => `<button class="btn sm block" style="margin-bottom:6px;text-align:left" data-act="pickHook" data-h="${esc(h)}">🪝 ${esc(h)}</button>`).join('')}</div>`;
    if (r.caption) { c.caption = r.caption; c.hashtags = r.hashtags || []; c.captionText = joinCaption(c.caption, c.hashtags, campById(c.campaignId)?.preset?.tags); $('#inCap').value = c.captionText; }
  } catch (e) { box.innerHTML = `<div class="tiny muted">⚠️ ${esc(e.message)}</div>`; }
  el.disabled = false;
};
ACT.pickHook = el => { ED.clip.hook = el.dataset.h; ED.clip.showHook = true; $('#inHook').value = el.dataset.h; $('[data-chk=showHook]').checked = true; drawPreview(); };
/* ---------- Caption per platform ---------- */
const PLATS = [
  { k: 'tiktok', n: 'TikTok', icon: '🎵', post: 'TikTok', tip: 'Singkat + ajakan komentar, 3–5 hashtag.' },
  { k: 'reels', n: 'IG', icon: '📸', post: 'Reels', tip: 'Instagram Reels: ajakan simpan/bagikan, MAKSIMAL 5 hashtag (aturan Instagram). Upload file asli (tanpa watermark TikTok).' },
  { k: 'shorts', n: 'Shorts', icon: '▶️', post: 'Shorts', tip: 'Baris pertama = judul (maks ±70 karakter). Sertakan #Shorts.' },
  { k: 'facebook', n: 'FB', icon: '📘', post: 'Facebook', tip: 'Gaya bercerita + pertanyaan di akhir, maks 3 hashtag. Cocok untuk FB Pro.' },
  { k: 'threads', n: 'Threads', icon: '🧵', post: 'Threads', tip: 'Gaya ngobrol, maks 500 huruf, tanpa hashtag: pilih 1 topik di tombol Tag saat posting. Video maks 5 menit.' },
];
const platByK = k => PLATS.find(x => x.k === k);
const campTags = c => campById(c.campaignId)?.preset?.tags || '';
function withTags(txt, tags) {
  const missing = String(tags || '').split(/\s+/).filter(t => t && !txt.toLowerCase().includes(t.toLowerCase()));
  return missing.length ? txt + (txt ? '\n' : '') + missing.join(' ') : txt;
}
function defaultPcaps(c) {
  const base = c.captionText ?? joinCaption(c.caption, c.hashtags, campTags(c));
  const tags = base.match(/#[\p{L}\p{N}_]+/gu) || [];
  const plain = base.replace(/#[\p{L}\p{N}_]+/gu, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return {
    tiktok: base,
    reels: base,
    shorts: `${(c.hook || c.title || 'Klip').slice(0, 70)} #Shorts\n\n${plain}${tags.length ? '\n' + tags.slice(0, 3).join(' ') : ''}`.trim(),
    facebook: `${plain}${tags.length ? '\n\n' + tags.slice(0, 3).join(' ') : ''}`.trim(),
    threads: plain.slice(0, 450),
  };
}
const platCaps = c => ({ ...defaultPcaps(c), ...(c.pcaps || {}) });
const platText = (c, k) => withTags(platCaps(c)[k] || '', campTags(c));
function paintPlat() {
  if (!ED || !$('#platCap')) return;
  ED.plat = ED.plat || 'tiktok';
  $('#platCap').value = platCaps(ED.clip)[ED.plat] || '';
  $('#platTip').textContent = '💡 ' + platByK(ED.plat).tip;
}
ACT.platTab = el => { ED.plat = el.dataset.k; el.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === el)); paintPlat(); };
ACT.resetPlat = () => { const c = ED.clip; if (c.pcaps) delete c.pcaps[ED.plat]; paintPlat(); };
ACT.copyPlat = async () => { try { await navigator.clipboard.writeText(platText(ED.clip, ED.plat)); toast(`Caption ${platByK(ED.plat).n} disalin`); } catch (e) { toast('Gagal menyalin, salin manual ya'); } };
async function genPlatCaps(c, proj) {
  let text = (proj?.transcript?.words || []).filter(w => w.s >= c.start && w.s < c.end).map(w => w.w).join(' ');
  if (!text) text = (c.caps || []).map(x => x.text).join(' ');
  if (!text) throw new Error('Buat subtitle dulu agar AI tahu isi klipnya');
  const r = await api('/platform-captions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: D.settings.provider, text, title: c.title, hook: c.hook, niche: D.settings.niche }) });
  c.pcaps = { tiktok: r.tiktok, reels: r.instagram || r.reels, shorts: [r.shorts_title, r.shorts_desc].filter(Boolean).join('\n\n'), facebook: r.facebook, ...(r.threads ? { threads: r.threads + (r.threads_topik ? `\n\n(topik: ${r.threads_topik})` : '') } : {}) };
}
ACT.aiPlat = async el => {
  const msg = $('#platMsg'); el.disabled = true; msg.textContent = 'AI menulis caption untuk 5 platform…';
  try { await genPlatCaps(ED.clip, ED.proj); paintPlat(); msg.textContent = '✅ Caption TikTok, Reels, Shorts & FB siap. Tag wajib kampanye otomatis ditambahkan saat disalin.'; }
  catch (e) { msg.textContent = '⚠️ ' + e.message; }
  el.disabled = false;
};
ACT.copyCap = async () => { try { await navigator.clipboard.writeText($('#inCap').value); toast('Caption disalin'); } catch (e) { toast('Gagal menyalin, salin manual ya'); } };

let EXPORTS = []; // hasil export terakhir
ACT.export = async el => {
  stopPreview(); unlockMedia();
  const c = ED.clip, p = ED.proj;
  el.disabled = true; $('#exProg').classList.remove('hidden');
  const bar = $('#exBar'), txt = $('#exTxt');
  let wake = null; navigator.wakeLock?.request('screen').then(w => wake = w).catch(() => {});
  try {
    await prepareClip(p, c, t => txt.textContent = t);
    const r = await renderClip(c, pct => { bar.style.width = pct + '%'; txt.textContent = `Merekam… ${Math.round(pct)}%`; }, drawPreview);
    c.exported = true; upsertClip(p, c);
    txt.textContent = '✅ Selesai';
    EXPORTS = [{ ...r, clip: c, url: URL.createObjectURL(r.blob) }];
    showExports();
  } catch (e) { txt.textContent = '⚠️ ' + e.message; }
  try { wake?.release(); } catch (e) {}
  el.disabled = false;
};
function showExports() {
  const one = EXPORTS.length === 1;
  openModal(`<h3>✅ ${one ? 'Klip siap!' : EXPORTS.length + ' klip siap!'}</h3>
    ${EXPORTS.map((x, i) => `<div class="card" style="padding:10px">
      ${one ? `<video class="result" src="${x.url}" controls playsinline></video>` : `<b class="small">${esc(x.clip.title)}</b>`}
      <div class="tiny muted" style="margin:6px 0">${(x.blob.size / 1e6).toFixed(1)} MB · ${x.name.split('.').pop().toUpperCase()}${x.clip.campaignId && campById(x.clip.campaignId) ? ' · ' + esc(campById(x.clip.campaignId).name) : ''}</div>
      <div class="tiny muted" style="margin:2px 0 6px">Salin caption platform + buka menu bagikan:</div>
      <div class="row" style="gap:6px">${PLATS.map(pl => `<button class="btn sm grow" style="padding:8px 4px" data-act="platShare" data-i="${i}" data-k="${pl.k}">${pl.icon} ${pl.n}</button>`).join('')}</div>
      <div class="row" style="gap:6px;margin-top:6px"><button class="btn sm grow" data-act="shareOne" data-i="${i}">📤 Simpan/Bagikan</button><a class="btn sm grow" style="text-align:center;text-decoration:none" href="${x.url}" download="${esc(x.name)}">⬇️ Unduh</a><button class="btn sm pri grow" data-act="postOne" data-i="${i}">➕ Catat posting</button></div>
    </div>`).join('')}
    ${!one ? `<button class="btn pri block" data-act="shareAll">📤 Bagikan / Simpan semua ke Foto</button>` : ''}
    <button class="btn ghost block" style="margin-top:4px" data-act="closeModal">Tutup</button>`);
}
async function shareFiles(list) {
  const files = list.map(x => new File([x.blob], x.name, { type: x.blob.type }));
  if (navigator.canShare && navigator.canShare({ files })) { try { await navigator.share({ files }); } catch (e) {} }
  else toast('Pakai tombol Unduh');
}
ACT.shareOne = el => shareFiles([EXPORTS[Number(el.dataset.i)]]);
ACT.shareAll = () => shareFiles(EXPORTS);
ACT.platShare = el => {
  const x = EXPORTS[Number(el.dataset.i)], pl = platByK(el.dataset.k);
  const txt = platText(x.clip, pl.k);
  try { navigator.clipboard.writeText(txt).then(() => toast(`📋 Caption ${pl.n} disalin. Tempel saat upload`), () => {}); } catch (e) {}
  shareFiles([x]); // dipanggil di ketukan yang sama (aturan iOS)
};
ACT.copyOne = async el => { const c = EXPORTS[Number(el.dataset.i)].clip; try { await navigator.clipboard.writeText(c.captionText ?? joinCaption(c.caption, c.hashtags)); toast('Caption disalin'); } catch (e) { toast('Gagal menyalin'); } };
ACT.postOne = el => { const c = EXPORTS[Number(el.dataset.i)].clip; postForm(null, { title: c.title, campaignId: c.campaignId ?? '', clipId: c.id }); };
ACT.closeModal = closeModal;

/* ======================= Antrean export (Upgrade 2) ======================= */
ACT.qOpen = () => {
  const p = CUR;
  openModal(`<h3>🚀 Export antrean (${SEL.size} klip)</h3>
    <label>Kampanye / preset</label><select id="qCamp">${campOptions(p.campaignId)}</select>
    <div class="tiny muted" style="margin-top:4px">Klip baru dari momen AI memakai preset kampanye ini. Klip tersimpan tetap memakai gayanya sendiri.</div>
    <div style="margin-top:12px;display:grid;gap:10px">
      <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" id="qCaps" checked> Subtitle otomatis</label>
      <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" id="qLive" checked> 🔥 Subtitle hidup (AI)</label>
      <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" id="qFace" checked> 🤖 Auto-reframe wajah</label>
      <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" id="qPlat" checked> 📱 Caption 5 platform (AI)</label>
    </div>
    <div class="note">Proses berjalan satu per satu. Colokkan charger, biarkan layar menyala, dan jangan pindah aplikasi. Perkiraan: ±(durasi klip + 20 detik) per klip.</div>
    <button class="btn pri block" style="margin-top:12px" data-act="qStart">Mulai export</button>`);
};
ACT.qStart = async () => {
  const p = CUR;
  try { loadVideo(p); } catch (e) { return toast(e.message); }
  unlockMedia(); // wajib di dalam ketukan (iOS)
  const opt = { camp: $('#qCamp').value, caps: $('#qCaps').checked, live: $('#qLive').checked, face: $('#qFace').checked, plat: $('#qPlat').checked };
  const items = [...SEL].map(k => {
    const [type, id] = k.split(':');
    if (type === 'm') { const m = p.moments.find(x => x.id === id); return m && newClip(p, { ...m, mId: m.id }, opt.camp); }
    const c = p.clips.find(x => x.id === id); return c && JSON.parse(JSON.stringify(c));
  }).filter(Boolean);
  for (const c of items) { c.capOn = opt.caps; c.lively = opt.caps && opt.live; c.autoFrame = opt.face; if (!opt.face) c.track = null; }
  await runQueue(p, items, opt);
};
async function runQueue(p, items, opt) {
  const row = (c, i, st) => `<div class="row between small" style="padding:7px 0;border-bottom:1px solid var(--line)"><span class="grow">${i + 1}. ${esc(c.title)}</span><span id="qs${i}">${st}</span></div>`;
  openModal(`<h3>⏳ Mengexport ${items.length} klip…</h3><div class="prog"><i id="qBar"></i></div><div class="tiny muted" id="qTxt" style="margin:6px 0 10px"></div>
    ${items.map((c, i) => row(c, i, '⏸')).join('')}<div id="qDone"></div>`);
  await loadVideo(p);
  let wake = null; navigator.wakeLock?.request('screen').then(w => wake = w).catch(() => {});
  EXPORTS = [];
  for (let i = 0; i < items.length; i++) {
    const c = items[i], st = $('#qs' + i), txt = $('#qTxt'), bar = $('#qBar');
    const setP = pct => { if (bar) bar.style.width = ((i + pct / 100) / items.length * 100) + '%'; };
    try {
      if (st) st.textContent = '⚙️';
      await prepareClip(p, c, t => { if (txt) txt.textContent = `${i + 1}/${items.length} · ${t}`; });
      if (opt.plat && !c.pcaps) { if (txt) txt.textContent = `${i + 1}/${items.length} · AI menulis caption 5 platform…`; try { await genPlatCaps(c, p); } catch (e) { console.warn(e); } }
      if (st) st.textContent = '🎬';
      const r = await renderClip(c, pct => { setP(pct); if (txt) txt.textContent = `${i + 1}/${items.length} · Merekam ${Math.round(pct)}%`; });
      c.exported = true; upsertClip(p, c);
      EXPORTS.push({ ...r, clip: c, url: URL.createObjectURL(r.blob) });
      if (st) st.textContent = '✅';
    } catch (e) { if (st) st.textContent = '⚠️'; if (txt) txt.textContent = e.message; console.warn(e); }
  }
  try { wake?.release(); } catch (e) {}
  SEL.clear();
  if (EXPORTS.length) showExports(); else $('#qDone').innerHTML = '<div class="note">Tidak ada klip yang berhasil. Cek pesan di atas.</div><button class="btn block" data-act="closeModal">Tutup</button>';
  if ($('#qbar')) projectView(p.id);
}


/* ======================= ⚡ MODE OTOMATIS (klip dari video) ======================= */
ACT.autoOpen = () => {
  const p = CUR;
  openModal(`<h3>⚡ Mode Otomatis</h3>
    <div class="small muted">AI mendengarkan video, memilih momen terbaik, lalu mengedit & mengexport klipnya sekaligus. Anda tinggal cek hasil & upload.</div>
    <div class="grid2"><div><label>Dari menit</label><input id="aFrom" type="number" inputmode="decimal" value="0"></div><div><label>Sampai menit</label><input id="aTo" type="number" inputmode="decimal" value="${Math.ceil(p.duration / 60)}"></div></div>
    <label>Jumlah klip</label><div class="seg" id="aN">${[3, 5, 8].map(n => `<button data-act="segPick" data-v="${n}" class="${n === 5 ? 'on' : ''}">${n} klip</button>`).join('')}</div>
    <label>Kampanye / preset</label><select id="qCamp">${campOptions(p.campaignId)}</select>
    <div style="margin-top:12px;display:grid;gap:10px">
      <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" id="qCaps" checked> Subtitle otomatis</label>
      <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" id="qLive" checked> 🔥 Subtitle hidup (AI)</label>
      <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" id="qFace" checked> 🤖 Auto-reframe wajah</label>
      <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" id="qPlat" checked> 📱 Caption 5 platform (AI)</label>
    </div>
    <div class="note">Colokkan charger & biarkan layar menyala. Perkiraan: transkrip beberapa menit + ±(durasi klip + 20 detik) per klip.</div>
    <button class="btn pri block" style="margin-top:12px" data-act="autoStart">⚡ Mulai otomatis</button>`);
};
ACT.segPick = el => el.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === el));
ACT.autoStart = async () => {
  const p = CUR;
  try { loadVideo(p); } catch (e) { return toast(e.message); }
  unlockMedia(); // wajib di dalam ketukan (iOS)
  const n = Number($('#aN .on')?.dataset.v || 5);
  const opt = { camp: $('#qCamp').value, caps: $('#qCaps').checked, live: $('#qLive').checked, face: $('#qFace').checked, plat: $('#qPlat').checked };
  const a = clamp(Number($('#aFrom').value) * 60 || 0, 0, p.duration), b = clamp(Number($('#aTo').value) * 60 || p.duration, a + 10, p.duration || Infinity);
  openModal(`<h3>⚡ Mode Otomatis berjalan…</h3><div class="small" id="auTxt">Menyiapkan…</div><div class="prog" style="margin-top:8px"><i id="auBar"></i></div>
    <div class="note">Jangan pindah aplikasi. Setelah momen ditemukan, export klip dimulai otomatis.</div><div id="auDone"></div>`);
  const onP = (t, pct) => { const x = $('#auTxt'), y = $('#auBar'); if (x) x.textContent = t; if (y) y.style.width = clamp(pct, 0, 100) + '%'; };
  try {
    if (!covers(p, a, b)) await transcribeRange(p, FILES[p.id], a, b, (t, pct) => onP('Langkah 1/3 · ' + t, pct * 0.7));
    await findMoments(p, (t, pct) => onP('Langkah 2/3 · ' + t, 70 + pct * 0.3));
    const ms = p.moments.filter(m => m.start >= a - 1 && m.end <= b + 1).slice(0, n);
    if (!ms.length) throw new Error('AI tidak menemukan momen yang cocok. Coba rentang menit lain.');
    const items = ms.map(m => newClip(p, { ...m, mId: m.id }, opt.camp));
    for (const c of items) { c.capOn = opt.caps; c.lively = opt.caps && opt.live; c.autoFrame = opt.face; }
    await runQueue(p, items, opt);
  } catch (e) {
    onP('⚠️ ' + e.message, 0);
    const d = $('#auDone'); if (d) d.innerHTML = '<button class="btn block" style="margin-top:10px" data-act="closeModal">Tutup</button>';
  }
};

/* ======================= ✍️ VIDEO DARI TOPIK ======================= */
const TV_STYLES = [['edukasi', 'Edukasi'], ['list', 'Daftar'], ['cerita', 'Cerita'], ['fakta', 'Fakta'], ['keluarga', 'Cerita keluarga']];
const PILAR_UI = { bisnis: '💼 Bisnis', teknologi: '🤖 Teknologi', keuangan: '💰 Keuangan', mindset: '🧠 Mindset', keluarga: '👨‍👩‍👧 Keluarga' };
let SVCUR = null, SVRUN = null;
const MEDIA = {}; // url -> elemen video/gambar yang sudah dimuat
function newSV(topic = '', style = 'edukasi') {
  return {
    id: uid(), topic, style, duration: 45, voice: 'wanita', title: '', hook: '', scenes: [], caption: '', hashtags: [],
    capOn: true, capStyle: 'kuning', capSize: 'M', capPos: 'bawah', upper: true, progress: true, lively: true, showHook: true,
    watermark: D.settings.watermark || '', campaignId: '', createdAt: Date.now(),
  };
}
const svById = id => (D.svideos || []).find(x => x.id === id);
function mediaURL(u) {
  const base = (D.settings.workerUrl || '').trim().replace(/\/$/, '');
  return `${base}/media?url=${encodeURIComponent(u)}&k=${encodeURIComponent(D.settings.license || '')}`;
}
function b64ToBuf(b) { const s = atob(b), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u.buffer; }

async function svScript(sv, onP = () => {}) {
  if (!sv.topic.trim()) throw new Error('Isi topik videonya dulu');
  onP('AI menulis naskah…', 5);
  const r = await api('/script', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: D.settings.provider, topic: sv.topic, duration: sv.duration, style: sv.style, niche: D.settings.niche }) });
  Object.assign(sv, { title: r.title, hook: r.hook, caption: r.caption, hashtags: r.hashtags || [], scenes: r.scenes.map(x => ({ text: x.text, kw: x.keywords, onscreen: x.onscreen, audio: null, media: null, pick: 0 })) });
  sv.caps = null; sv.capsKey = ''; sv.livened = false; sv.pcaps = null; sv.captionText = joinCaption(sv.caption, sv.hashtags);
  save();
}
async function pickStock(q, idx = 0) {
  try {
    let r = await api('/stock?' + new URLSearchParams({ q, type: 'video' })); let items = r.items || [];
    if (!items.length) { r = await api('/stock?' + new URLSearchParams({ q, type: 'photo' })); items = r.items || []; }
    if (!items.length) return { type: 'none' };
    return items[idx % items.length];
  } catch (e) { console.warn(e); return { type: 'none' }; }
}
async function svAssets(sv, onP = () => {}) {
  const n = sv.scenes.length;
  for (let i = 0; i < n; i++) {
    const sc = sv.scenes[i];
    if (sv.voice !== 'none' && !sc.audio) {
      onP(`Suara narasi ${i + 1}/${n}…`, 10 + i / n * 60);
      const r = await api('/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: sc.text, voice: sv.voice }) });
      sc.audio = r.audio; save();
    }
    if (!sc.media) { onP(`Mencari visual ${i + 1}/${n}…`, 10 + (i + 0.5) / n * 60); sc.media = await pickStock(sc.kw || sv.topic, sc.pick || 0); save(); }
  }
}
function decodeAudio(buf) { return new Promise((res, rej) => AC.decodeAudioData(buf, res, rej)); }
/** Hitung durasi adegan, gabungkan suara, dan buat subtitle. */
async function svPrepare(sv) {
  ensureAudio();
  const bufs = [];
  for (const sc of sv.scenes) bufs.push(sv.voice !== 'none' && sc.audio ? await decodeAudio(b64ToBuf(sc.audio)).catch(() => null) : null);
  let t = 0;
  sv.scenes.forEach((sc, i) => {
    const words = sc.text.split(/\s+/).filter(Boolean).length;
    const speak = bufs[i] ? bufs[i].duration : Math.max(2.5, words * 0.42);
    sc.s = t; sc.speak = speak; sc.e = t + speak + 0.3; t = sc.e;
  });
  const total = t;
  let buffer = null;
  if (bufs.some(Boolean)) {
    const rate = AC.sampleRate, ch = Math.max(...bufs.filter(Boolean).map(b => b.numberOfChannels));
    buffer = AC.createBuffer(ch, Math.ceil(total * rate), rate);
    bufs.forEach((b, i) => { if (!b) return; const off = Math.floor(sv.scenes[i].s * rate); for (let c = 0; c < ch; c++) buffer.getChannelData(c).set(b.getChannelData(Math.min(c, b.numberOfChannels - 1)).subarray(0, Math.max(0, buffer.length - off)), off); });
  }
  const key = sv.scenes.map(x => x.text + '@' + x.s.toFixed(2)).join('|');
  if (sv.capsKey !== key || !sv.caps) {
    const caps = [];
    for (const sc of sv.scenes) {
      const ws = sc.text.split(/\s+/).filter(Boolean), chunks = []; let cur = [];
      ws.forEach(w => { cur.push(w); if (cur.length >= 3 || /[.,!?;:]$/.test(w)) { chunks.push(cur); cur = []; } });
      if (cur.length) chunks.push(cur);
      const totalChars = ws.join('').length || 1; let tt = sc.s;
      for (const c of chunks) { const d = sc.speak * c.join('').length / totalChars; caps.push({ s: tt, e: tt + d, text: c.join(' ') }); tt += d; }
    }
    sv.caps = caps; sv.capsKey = key; sv.livened = false;
  }
  sv.start = 0; sv.end = total;
  return { total, buffer };
}
function loadMediaEl(m) {
  if (!m || m.type === 'none' || !m.url) return Promise.resolve(null);
  if (MEDIA[m.url]?.ok) return Promise.resolve(MEDIA[m.url].el);
  return new Promise(res => {
    let el; const done = ok => { MEDIA[m.url] = { el, ok }; res(ok ? el : null); };
    if (m.type === 'video') {
      el = document.createElement('video'); el.muted = true; el.playsInline = true; el.setAttribute('playsinline', ''); el.loop = true; el.crossOrigin = 'anonymous'; el.preload = 'auto';
      el.style.cssText = 'position:fixed;width:2px;height:2px;opacity:0.01;left:0;bottom:0;pointer-events:none;z-index:-1'; document.body.appendChild(el);
      el.addEventListener('loadeddata', () => done(true), { once: true }); el.addEventListener('error', () => done(false), { once: true });
    } else {
      el = new Image(); el.crossOrigin = 'anonymous'; el.onload = () => done(true); el.onerror = () => done(false);
    }
    el.src = mediaURL(m.url);
    setTimeout(() => { if (!MEDIA[m.url]) done(el.readyState >= 2 || el.complete); }, 20000);
  });
}
const GRADS = [['#1d3557', '#e63946'], ['#264653', '#2a9d8f'], ['#3a0ca3', '#f72585'], ['#14213d', '#fca311'], ['#0b525b', '#99e2b4'], ['#5f0f40', '#fb8b24']];
function svDraw(ctx, W, H, sv, t, els) {
  const sc = sv.scenes; let i = sc.findIndex(x => t >= x.s && t < x.e); if (i < 0) i = t <= 0 ? 0 : sc.length - 1;
  const s = sc[i] || { s: 0, e: 1 }, el = els[i], prog = clamp((t - s.s) / (s.e - s.s), 0, 1);
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  const pz = punchZoom(sv, t);
  const ew = el ? (el.videoWidth || el.naturalWidth) : 0, eh = el ? (el.videoHeight || el.naturalHeight) : 0;
  if (ew) {
    const sc0 = Math.max(W / ew, H / eh) * (1.04 + 0.08 * prog) * pz, dw = ew * sc0, dh = eh * sc0;
    ctx.drawImage(el, (W - dw) / 2, (H - dh) / 2, dw, dh);
  } else {
    const [a, b] = GRADS[i % GRADS.length], g = ctx.createLinearGradient(0, 0, W, H); g.addColorStop(0, a); g.addColorStop(1, b);
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(255,255,255,.06)'; for (let k = 0; k < 5; k++) { ctx.beginPath(); ctx.arc(W * (0.2 + 0.18 * k), H * (0.3 + 0.1 * Math.sin(t + k)), W * (0.12 + 0.03 * k), 0, 7); ctx.fill(); }
  }
  const g1 = ctx.createLinearGradient(0, 0, 0, H); g1.addColorStop(0, 'rgba(0,0,0,.45)'); g1.addColorStop(0.35, 'rgba(0,0,0,.05)'); g1.addColorStop(0.6, 'rgba(0,0,0,.1)'); g1.addColorStop(1, 'rgba(0,0,0,.6)');
  ctx.fillStyle = g1; ctx.fillRect(0, 0, W, H);
  // teks layar (onscreen) per adegan
  if (s.onscreen && !(i === 0 && sv.showHook && sv.hook)) {
    const font = 'system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif', fs = W * 0.07;
    ctx.save(); const pop = 0.85 + 0.15 * easeOut((t - s.s) / 0.2); ctx.translate(W / 2, H * 0.2); ctx.scale(pop, pop); ctx.translate(-W / 2, -H * 0.2);
    ctx.font = `900 ${fs}px ${font}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const lines = wrapWords(ctx, (sv.upper ? s.onscreen.toUpperCase() : s.onscreen).split(/\s+/), W * 0.82).slice(0, 2);
    const lh = fs * 1.2, bw = Math.max(...lines.map(l => l.reduce((n, x) => n + x.ww, 0) + (l.length - 1) * ctx.measureText(' ').width)) + fs * 1.1, bh = lines.length * lh + fs * 0.6;
    ctx.fillStyle = (STYLES[sv.capStyle] || STYLES.kuning).box || '#FFD400'; roundRect(ctx, (W - bw) / 2, H * 0.2 - bh / 2, bw, bh, fs * 0.3); ctx.fill();
    ctx.fillStyle = (STYLES[sv.capStyle] || {}).box ? '#fff' : '#111';
    lines.forEach((l, k) => ctx.fillText(l.map(x => x.wd).join(' '), W / 2, H * 0.2 - bh / 2 + fs * 0.3 + lh * (k + 0.5)));
    ctx.restore();
  }
  drawOverlays(ctx, W, H, { ...sv, showHook: sv.showHook && i === 0 }, t);
  return i;
}
function svStop() { if (SVRUN) SVRUN.stop = true; }
/** Putar (pratinjau) atau rekam (export) video dari topik. */
async function svRun(sv, { record = false, onP = () => {} } = {}) {
  svStop(); ensureAudio();
  const T = await svPrepare(sv);
  onP('Memuat visual…', 0);
  const els = await Promise.all(sv.scenes.map(s => loadMediaEl(s.media)));
  const res = Number(D.settings.res) === 1080 ? 1080 : 720;
  const pv = $('#svPv');
  const cv = record ? document.createElement('canvas') : pv;
  if (!cv) return null;
  if (record) { cv.width = res; cv.height = Math.round(res * 16 / 9); cv.style.cssText = 'position:fixed;left:-9999px;top:0;width:10px;height:18px;opacity:0'; document.body.appendChild(cv); }
  const ctx = cv.getContext('2d');
  const run = SVRUN = { stop: false };
  let src = null; const gain = AC.createGain();
  if (T.buffer) { src = AC.createBufferSource(); src.buffer = T.buffer; src.connect(gain); gain.connect(record ? DEST : AC.destination); }
  let rec = null, parts = [], stopped = null;
  if (record) {
    if (!window.MediaRecorder) throw new Error('Browser ini belum mendukung export.');
    const stream = cv.captureStream(30);
    if (T.buffer) { const at = DEST.stream.getAudioTracks()[0]; if (at) stream.addTrack(at); }
    const mime = pickMime();
    rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: res === 1080 ? 8e6 : 5e6, audioBitsPerSecond: 128000 });
    rec.ondataavailable = e => e.data.size && parts.push(e.data); stopped = new Promise(r => rec.onstop = r);
  }
  if (AC.state === 'suspended') await AC.resume().catch(() => {});
  const t0 = AC.currentTime + 0.2; src?.start(t0); rec?.start(500);
  let cur = -1;
  await new Promise(resolve => {
    const loop = () => {
      const t = Math.max(0, AC.currentTime - t0);
      const idx = sv.scenes.findIndex(x => t >= x.s && t < x.e);
      if (idx !== cur && idx >= 0) {
        const prev = els[cur]; if (prev && prev.pause) prev.pause();
        const el = els[idx]; if (el && el.play) { try { el.currentTime = 0; } catch (e) {} el.play().catch(() => {}); }
        cur = idx;
      }
      svDraw(ctx, cv.width, cv.height, sv, t, els);
      if (record && pv) svDraw(pv.getContext('2d'), pv.width, pv.height, sv, t, els);
      onP(record ? `Merekam… ${Math.round(t / T.total * 100)}%` : '', t / T.total * 100);
      if (t >= T.total || run.stop) return resolve();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
  try { src?.stop(); } catch (e) {} gain.disconnect();
  els.forEach(el => el && el.pause && el.pause());
  if (!record) return null;
  rec.stop(); await stopped; cv.remove();
  if (run.stop) throw new Error('Export dibatalkan');
  const type = (rec.mimeType || pickMime() || 'video/mp4').split(';')[0], ext = type.includes('mp4') ? 'mp4' : 'webm';
  const name = (sv.title || 'video').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 40) + '.' + ext;
  return { blob: new Blob(parts, { type }), name, type };
}

/* ---------- Tampilan ---------- */
function svView(id) {
  const sv = svById(id); if (!sv) return go('studio');
  SVCUR = sv;
  const seg = (k, opts) => `<div class="seg">${opts.map(([v, l]) => `<button data-act="svOpt" data-k="${k}" data-v="${v}" class="${String(sv[k]) === String(v) ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const has = sv.scenes.length > 0;
  $('#view').innerHTML = `
    <div class="row between"><button class="btn sm ghost" data-act="back">← Studio</button><button class="btn sm ghost" data-act="svDel">🗑️</button></div>
    <h2 style="margin-top:4px">✍️ Video dari Topik</h2>
    <div class="card">
      <label style="margin-top:0">Topik video</label><textarea id="svTopic" placeholder="Contoh: 3 kesalahan keuangan anak muda yang bikin gaji cepat habis">${esc(sv.topic)}</textarea>
      <label>Gaya</label>${seg('style', TV_STYLES)}
      <label>Durasi</label>${seg('duration', [[30, '30 dtk'], [45, '45 dtk'], [60, '60 dtk']])}
      <label>Suara narasi (AI)</label>${seg('voice', [['wanita', '👩 Wanita'], ['pria', '👨 Pria'], ['none', '🔇 Tanpa suara']])}
      <div class="row" style="gap:8px;margin-top:12px"><button class="btn grow" data-act="svGen">📝 Buat naskah</button><button class="btn pri grow" data-act="svAuto">⚡ Otomatis sampai jadi</button></div>
      <button class="btn block" style="margin-top:8px" data-act="svPabrik">🎬 Kirim ke Pabrik (suara Kilo + infografis, hasil ke Telegram)</button>
      <div id="svProg" class="hidden" style="margin-top:10px"><div class="small" id="svTxt"></div><div class="prog" style="margin-top:6px"><i id="svBar"></i></div></div>
    </div>
    ${has ? `
    <div class="card"><h3>🎬 Pratinjau</h3>
      <div class="stage"><canvas id="svPv" width="360" height="640"></canvas></div>
      <div class="row" style="gap:8px;margin-top:8px"><button class="btn grow" data-act="svPlay" id="svPlayBtn">▶ Putar</button><button class="btn grow" data-act="svAssetsBtn">🎙️ Buat suara & visual</button></div>
      <div class="tiny muted" style="margin-top:6px">${sv.scenes.filter(s => s.audio).length}/${sv.scenes.length} suara · ${sv.scenes.filter(s => s.media && s.media.type !== 'none').length}/${sv.scenes.length} visual siap</div>
    </div>
    <div class="card"><h3>📝 ${esc(sv.title || 'Naskah')}</h3>
      <label style="margin-top:0">Hook (teks atas di adegan pertama)</label><input id="svHook" value="${esc(sv.hook)}">
      ${sv.scenes.map((s, i) => `<div class="scene">
        <div class="row" style="align-items:flex-start;gap:10px">
          <div class="sthumb" style="${s.media?.thumb ? `background-image:url('${esc(s.media.thumb)}')` : ''}">${s.media ? (s.media.type === 'none' ? '🎨' : s.media.type === 'photo' ? '' : '') : '…'}</div>
          <div class="grow"><div class="tiny muted">Adegan ${i + 1} ${s.audio ? '· 🔊' : ''}</div>
            <textarea data-sc="text" data-i="${i}" style="min-height:64px">${esc(s.text)}</textarea></div>
        </div>
        <div class="grid2" style="margin-top:6px"><input data-sc="onscreen" data-i="${i}" value="${esc(s.onscreen)}" placeholder="Teks layar"><input data-sc="kw" data-i="${i}" value="${esc(s.kw)}" placeholder="Kata kunci visual (EN)"></div>
        <button class="btn sm block" style="margin-top:6px" data-act="svSwap" data-i="${i}">🔄 Ganti visual</button>
      </div>`).join('')}
    </div>
    <div class="card"><h3>💬 Gaya</h3>
      <label style="margin-top:0">Subtitle</label>${seg('capStyle', [['kuning', 'Kuning'], ['hijau', 'Hijau'], ['merah', 'Kotak merah'], ['putih', 'Putih']])}
      <label>Posisi subtitle</label>${seg('capPos', [['tengah', 'Tengah'], ['bawah', 'Bawah']])}
      <div class="row wrap" style="gap:12px;margin-top:10px">
        <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" data-svchk="lively" ${sv.lively ? 'checked' : ''}> 🔥 Subtitle hidup</label>
        <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" data-svchk="showHook" ${sv.showHook ? 'checked' : ''}> Hook</label>
      </div>
      <label>Watermark</label><input id="svWm" value="${esc(sv.watermark)}">
    </div>
    <div class="card"><h3>📤 Export</h3>
      <div class="small muted">Berjalan real-time (video 45 detik ≈ 45 detik). Biarkan layar menyala. Caption 5 platform dibuat otomatis.</div>
      <button class="btn pri block" style="margin-top:10px" data-act="svExport">🚀 Export video</button>
    </div>` : `<div class="note">Isi topik lalu tekan <b>⚡ Otomatis sampai jadi</b> untuk langsung mendapat video, atau <b>📝 Buat naskah</b> untuk mengecek naskah dulu. Butuh ide? Lihat <b>Ide video hari ini</b> di Beranda.</div>`}`;
  $('#svTopic').addEventListener('input', e => { sv.topic = e.target.value; save(); });
  if (has) {
    $('#svHook').addEventListener('input', e => { sv.hook = e.target.value; save(); svPreviewStill(); });
    $('#svWm').addEventListener('input', e => { sv.watermark = e.target.value; save(); svPreviewStill(); });
    document.querySelectorAll('[data-sc]').forEach(inp => inp.addEventListener('change', () => {
      const s = sv.scenes[Number(inp.dataset.i)], k = inp.dataset.sc;
      s[k] = inp.value;
      if (k === 'text') s.audio = null; // narasi berubah → suara dibuat ulang
      if (k === 'kw') { s.media = null; s.pick = 0; }
      save(); toast(k === 'text' ? 'Narasi diubah: tekan 🎙️ Buat suara & visual' : k === 'kw' ? 'Kata kunci diubah: tekan 🎙️ untuk cari visual baru' : 'Disimpan');
    }));
    document.querySelectorAll('[data-svchk]').forEach(i => i.addEventListener('change', () => { sv[i.dataset.svchk] = i.checked; save(); svPreviewStill(); }));
    svPreviewStill();
  }
}
async function svPreviewStill() {
  const sv = SVCUR, pv = $('#svPv'); if (!sv || !pv || !sv.scenes.length) return;
  try { await svPrepare(sv); const el = await loadMediaEl(sv.scenes[0].media); svDraw(pv.getContext('2d'), pv.width, pv.height, sv, Math.min(1.2, sv.scenes[0].e - 0.1), [el]); } catch (e) { console.warn(e); }
}
function svProg(t, pct) { const b = $('#svProg'); if (b) b.classList.remove('hidden'); const x = $('#svTxt'), y = $('#svBar'); if (x) x.textContent = t; if (y) y.style.width = clamp(pct, 0, 100) + '%'; }
ACT.svOpt = el => { const sv = SVCUR; const v = el.dataset.v; sv[el.dataset.k] = isNaN(Number(v)) ? v : Number(v); el.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === el)); if (el.dataset.k === 'voice') sv.scenes.forEach(s => s.audio = null); save(); svPreviewStill(); };
ACT.newTopic = () => { const sv = newSV(); (D.svideos = D.svideos || []).push(sv); save(); go('studio', { sv: sv.id }); };
ACT.openSV = el => go('studio', { sv: el.dataset.id });
ACT.svDel = () => { if (!confirm('Hapus video ini?')) return; D.svideos = D.svideos.filter(x => x !== SVCUR); save(); go('studio'); };
ACT.svGen = async el => {
  const sv = SVCUR; el.disabled = true;
  try { await svScript(sv, svProg); svView(sv.id); toast('📝 Naskah siap. Cek lalu tekan 🎙️ Buat suara & visual'); }
  catch (e) { svProg('⚠️ ' + e.message, 0); el.disabled = false; }
};
ACT.svAssetsBtn = async el => {
  const sv = SVCUR; el.disabled = true; ensureAudio();
  try { await svAssets(sv, svProg); svView(sv.id); toast('✅ Suara & visual siap'); }
  catch (e) { svProg('⚠️ ' + e.message, 0); el.disabled = false; }
};
ACT.svSwap = async el => {
  const sv = SVCUR, s = sv.scenes[Number(el.dataset.i)]; el.disabled = true; el.textContent = 'Mencari…';
  s.pick = (s.pick || 0) + 1; s.media = await pickStock(s.kw || sv.topic, s.pick); save(); svView(sv.id);
};
ACT.svPlay = async () => {
  const sv = SVCUR;
  if (SVRUN && !SVRUN.stop) { svStop(); $('#svPlayBtn').textContent = '▶ Putar'; return; }
  ensureAudio(); $('#svPlayBtn').textContent = '⏹ Stop';
  try { await svRun(sv, { record: false }); } catch (e) { toast(e.message); }
  const b = $('#svPlayBtn'); if (b) b.textContent = '▶ Putar';
};
async function svFinish(sv, onP) {
  if (!sv.scenes.length) await svScript(sv, onP);
  await svAssets(sv, onP);
  await svPrepare(sv);
  if (sv.lively && !sv.livened) { onP('AI menghidupkan subtitle…', 72); try { await livenCaps(sv); } catch (e) { console.warn(e); } }
  if (!sv.pcaps) { onP('AI menulis caption 5 platform…', 76); try { await genPlatCaps(sv, null); } catch (e) { console.warn(e); } }
  sv.captionText = sv.captionText ?? joinCaption(sv.caption, sv.hashtags);
  save();
  let wake = null; navigator.wakeLock?.request('screen').then(w => wake = w).catch(() => {});
  try {
    const r = await svRun(sv, { record: true, onP: (t, pct) => onP(t || 'Merekam…', 80 + pct * 0.2) });
    sv.exported = true; save();
    EXPORTS = [{ ...r, clip: sv, url: URL.createObjectURL(r.blob) }];
    onP('✅ Selesai', 100); showExports();
  } finally { try { wake?.release(); } catch (e) {} }
}
ACT.svExport = async el => {
  const sv = SVCUR; ensureAudio(); el.disabled = true;
  try { await svFinish(sv, svProg); } catch (e) { svProg('⚠️ ' + e.message, 0); }
  el.disabled = false;
};
ACT.svAuto = async el => {
  const sv = SVCUR; ensureAudio(); el.disabled = true;
  try {
    await svScript(sv, svProg);
    svView(sv.id); svProg('Naskah siap, membuat suara & visual…', 10);
    await svFinish(sv, svProg);
    svView(sv.id);
  } catch (e) { svProg('⚠️ ' + e.message, 0); const b = $('[data-act=svAuto]'); if (b) b.disabled = false; }
};
/* Ide video harian dari Beranda */
ACT.ideaMake = el => {
  const i = Number(el.dataset.i), idea = (D.rec?.videoIdeas || [])[i]; if (!idea) return;
  openModal(`<h3>⚡ Buat video</h3><div class="small"><b>${esc(idea.topic)}</b></div>
    <div class="card hl" style="margin-top:12px"><b>🎬 Lewat Pabrik Konten (disarankan)</b>
      <div class="small muted" style="margin-top:4px">Suara Kilo, maskot, animasi & infografis, subtitle, musik. Hasil dikirim ke Telegram.</div>
      <label>Durasi</label><div class="seg" id="pkDur">${[[60, '±1 menit'], [120, '±2 menit'], [170, '±3 menit']].map(([v, t], k) => `<button data-act="segPick" data-v="${v}" class="${k === 0 ? 'on' : ''}">${t}</button>`).join('')}</div>
      ${idea.pilar === 'keluarga' ? `<label>Gaya</label><div class="seg" id="pkGaya">${[['keluarga', '👨‍👩‍👧 Cerita keluarga'], ['edukasi', '🤖 Dijelaskan Kilo']].map(([v, t]) => `<button data-act="segPick" data-v="${v}" class="${(idea.style === 'keluarga') === (v === 'keluarga') ? 'on' : ''}">${t}</button>`).join('')}</div><div class="tiny muted" style="margin-top:4px">Cerita keluarga: Ayah, Ibu, Kakak & Adik ngobrol di ruang keluarga, Kilo merangkum tipsnya.</div>` : ''}
      <button class="btn pri block" style="margin-top:10px" data-act="ideaPabrik" data-i="${i}">🎬 Kirim ke Pabrik</button></div>
    <div class="card" style="margin-top:8px"><b>📱 Buat langsung di HP</b>
      <div class="small muted" style="margin-top:4px">Cepat dan bisa diedit di sini. Suara & video stok hanya muncul jika kunci TTS/Pexels sudah diisi di Worker.</div>
      <button class="btn block" style="margin-top:10px" data-act="ideaLocal" data-i="${i}">📱 Buat di HP</button></div>`);
};
async function kirimPabrik(body, btn) {
  if (!D.settings.pabrikPin) { closeModal(); go('settings'); return toast('Isi PIN Pabrik dulu di ⚙️ Atur', 4000); }
  if (btn) { btn.disabled = true; btn.textContent = 'Mengirim…'; }
  try { const r = await api('/pabrik', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); closeModal(); toast(r.pesan || '✅ Terkirim ke pabrik', 6000); }
  catch (e) { if (btn) { btn.disabled = false; btn.textContent = '🎬 Coba lagi'; } toast('⚠️ ' + e.message, 6000); }
}
ACT.ideaPabrik = el => {
  const idea = (D.rec?.videoIdeas || [])[Number(el.dataset.i)]; if (!idea) return;
  const gaya = idea.pilar === 'keluarga' ? ($('#pkGaya .on')?.dataset.v || idea.style) : idea.style;
  const tag = idea.pilar ? `[${idea.pilar}${gaya ? ':' + gaya : ''}] ` : '';
  kirimPabrik({ jenis: 'topik', topik: tag + idea.topic, durasi: Number($('#pkDur .on')?.dataset.v || 60) }, el);
};
ACT.svPabrik = el => {
  const t = ($('#svTopic')?.value || '').trim(); if (!t) return toast('Isi topik dulu');
  kirimPabrik({ jenis: 'topik', topik: t, durasi: Number(SVCUR?.duration || 60) }, el);
};
ACT.ideaLocal = async el => {
  const idea = (D.rec?.videoIdeas || [])[Number(el.dataset.i)]; if (!idea) return;
  closeModal();
  ensureAudio();
  const sv = newSV(idea.topic, idea.style || 'edukasi'); (D.svideos = D.svideos || []).push(sv); save();
  go('studio', { sv: sv.id });
  try { await svScript(sv, svProg); svView(sv.id); svProg('Membuat suara & visual…', 10); await svAssets(sv, svProg); svView(sv.id); toast('✅ Draf video siap: cek, lalu tekan 🚀 Export'); }
  catch (e) { svProg('⚠️ ' + e.message, 0); }
};

/* Klip otomatis dari rekomendasi */
let AUTO_AFTER_PICK = false;
ACT.pickClip = el => {
  const p = (D.rec?.picks || [])[Number(el.dataset.i)]; if (!p) return;
  openModal(`<h3>✂️ Klip otomatis</h3><div class="small"><b>${esc(p.title)}</b><div class="muted">${esc(p.channel || '')}</div></div>
    <div class="note">⚖️ Hanya untuk video yang Anda punya izin: kampanye clipping resmi, izin tertulis dari kreator, atau video milik sendiri. Potongin tidak mengunduh dari YouTube; pakai file/footage resmi yang diberikan.</div>
    ${(p.angles || []).length ? `<div class="small" style="margin-top:8px">Ide sudut klip: ${(p.angles || []).map(a => `<span class="chip y">${esc(a)}</span>`).join('')}</div>` : ''}
    <div class="card" style="margin-top:12px"><b>📱 Punya file videonya di HP</b>
      <div class="small muted" style="margin-top:4px">Pilih file, lalu Mode Otomatis langsung terbuka: transkrip → momen terbaik → edit → export.</div>
      <button class="btn pri block" style="margin-top:10px" data-act="pickClipFile">📂 Pilih file & mulai</button></div>
    <div class="card" style="margin-top:8px"><b>🔗 Punya link footage resmi</b>
      <div class="small muted" style="margin-top:4px">Link Google Drive/Dropbox/.mp4 dari brief kampanye. Diproses Pabrik Konten, klip dikirim ke Telegram.</div>
      <label>Link footage</label><input id="pkUrl" placeholder="https://drive.google.com/…" autocapitalize="off" autocorrect="off">
      <label>Tag wajib kampanye (opsional)</label><input id="pkTags" placeholder="#namakampanye @akunbrand">
      <label>Jumlah klip</label><div class="seg" id="pkN">${[3, 5, 8].map(n => `<button data-act="segPick" data-v="${n}" class="${n === 5 ? 'on' : ''}">${n} klip</button>`).join('')}</div>
      <button class="btn block" style="margin-top:10px" data-act="pickClipLink" data-i="${el.dataset.i}">🎬 Kirim ke Pabrik</button></div>`);
};
ACT.pickClipFile = () => { closeModal(); AUTO_AFTER_PICK = true; ACT.newProject(); };
ACT.pickClipLink = el => {
  const p = (D.rec?.picks || [])[Number(el.dataset.i)] || {};
  const url = ($('#pkUrl')?.value || '').trim(); if (!url) return toast('Tempel link footage dulu');
  kirimPabrik({ jenis: 'klip', url, tags: ($('#pkTags')?.value || '').trim(), jumlah: Number($('#pkN .on')?.dataset.v || 5), label: p.title || url }, el);
};

/* ======================= KAMPANYE (Versi 3) ======================= */
VIEWS.campaigns = () => {
  const cs = D.campaigns.slice().sort((a, b) => (a.status === 'selesai') - (b.status === 'selesai') || (a.deadline || '9').localeCompare(b.deadline || '9'));
  $('#view').innerHTML = `
    <div class="row between"><h2>Kampanye</h2><button class="btn pri sm" data-act="campForm">+ Kampanye</button></div>
    ${cs.length ? cs.map(c => {
      const ps = D.posts.filter(p => p.campaignId === c.id), views = ps.reduce((n, p) => n + Number(p.views || 0), 0);
      return `<div class="card" data-act="campDetail" data-id="${c.id}">
        <div class="row between"><b>${esc(c.name)}</b><span class="chip ${c.status === 'aktif' ? 'g' : c.status === 'selesai' ? '' : 'y'}">${esc(c.status || 'aktif')}</span></div>
        <div class="small muted" style="margin-top:3px">${esc(c.platform || '')} · ${c.payType === 'flat' ? `${c.currency === 'USD' ? '$' + c.rate : rp(c.rate)}/video` : `${c.currency === 'USD' ? '$' + c.rate : rp(c.rate)} per 1.000 views`}${c.cap ? ` · maks ${num(c.cap)} views/klip` : ''}</div>
        <div class="grid2" style="margin-top:10px"><div class="stat small">Klip · Views<b>${ps.length} · ${num(views)}</b></div><div class="stat small">Estimasi<b>${rp(campEarn(c))}</b></div></div>
        ${c.deadline ? `<div class="tiny muted" style="margin-top:8px">Deadline: ${fmtDate(c.deadline)}</div>` : ''}</div>`;
    }).join('') : `<div class="card empty">Belum ada kampanye.<br>Catat kampanye clipping yang kamu ikuti (AyoKlip, Clipo, brand, dll) atau klien jasa klip per video.</div>`}
    ${D.posts.some(p => !p.campaignId) ? (() => { const ps = D.posts.filter(p => !p.campaignId); return `<div class="card" data-act="campDetail" data-id=""><div class="row between"><b>📁 Konten sendiri</b><span class="chip">${ps.length} posting</span></div><div class="small muted" style="margin-top:3px">Video Anda sendiri (FB Pro, YouTube, afiliasi) · ${num(ps.reduce((n, p) => n + Number(p.views || 0), 0))} views</div></div>`; })() : ''}`;
};
ACT.campForm = el => campForm(el.dataset.id);
function campForm(id) {
  const c = id ? campById(id) : { currency: 'IDR', payType: 'cpm', status: 'aktif', platform: 'TikTok' };
  const pr = c.preset || {};
  openModal(`<h3>${id ? 'Edit' : 'Tambah'} kampanye</h3>
    <label>Nama kampanye / klien</label><input id="cName" value="${esc(c.name || '')}" placeholder="mis. Podcast XYZ — AyoKlip">
    <label>Platform</label><input id="cPlat" value="${esc(c.platform || '')}" placeholder="TikTok, Reels, Shorts">
    <label>Model bayaran</label><select id="cType"><option value="cpm" ${c.payType !== 'flat' ? 'selected' : ''}>Per 1.000 views</option><option value="flat" ${c.payType === 'flat' ? 'selected' : ''}>Per video (jasa)</option></select>
    <div class="grid2"><div><label>Tarif</label><input id="cRate" type="number" inputmode="decimal" value="${c.rate ?? ''}"></div><div><label>Mata uang</label><select id="cCur"><option ${c.currency !== 'USD' ? 'selected' : ''}>IDR</option><option ${c.currency === 'USD' ? 'selected' : ''}>USD</option></select></div></div>
    <div class="grid2"><div><label>Maks views dibayar/klip</label><input id="cCap" type="number" inputmode="numeric" value="${c.cap ?? ''}" placeholder="kosong = tanpa batas"></div><div><label>Deadline</label><input id="cDl" type="date" value="${c.deadline || ''}"></div></div>
    <label>Status</label><select id="cSt">${['aktif', 'menunggu', 'selesai'].map(s => `<option ${c.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
    <label>Link brief / aturan</label><input id="cLink" value="${esc(c.link || '')}">
    <label>Catatan (aturan, dll)</label><textarea id="cNote">${esc(c.note || '')}</textarea>
    <h3 style="margin-top:16px">🎨 Preset klip kampanye ini</h3>
    <label>Tag/hashtag wajib (otomatis ditambahkan ke caption)</label><input id="cTags" value="${esc(pr.tags || '')}" placeholder="#podcastxyz @akunbrand">
    <label>Watermark</label><input id="cWm" value="${esc(pr.watermark ?? D.settings.watermark ?? '')}" placeholder="@akunanda">
    <div class="grid2">
      <div><label>Gaya subtitle</label><select id="cCs">${[['kuning', 'Kuning'], ['hijau', 'Hijau'], ['merah', 'Kotak merah'], ['putih', 'Putih']].map(([v, l]) => `<option value="${v}" ${(pr.capStyle || 'kuning') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div><label>Format</label><select id="cMode"><option value="crop" ${pr.mode !== 'fit' ? 'selected' : ''}>Penuh (crop)</option><option value="fit" ${pr.mode === 'fit' ? 'selected' : ''}>Utuh + blur</option></select></div>
    </div>
    <div style="display:grid;gap:8px;margin-top:10px">
      <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" id="cAf" ${pr.autoFrame !== false ? 'checked' : ''}> 🤖 Auto-reframe wajah</label>
      <label class="row" style="gap:6px;margin:0;color:var(--txt)"><input type="checkbox" id="cLv" ${pr.lively !== false ? 'checked' : ''}> 🔥 Subtitle hidup</label>
    </div>
    <div class="tiny muted" style="margin-top:6px">Ukuran/posisi subtitle dll bisa disimpan dari editor lewat tombol “💾 Jadikan preset”.</div>
    <button class="btn pri block" style="margin-top:12px" data-act="campSave" data-id="${id || ''}">Simpan</button>
    ${id ? `<button class="btn red block" style="margin-top:8px" data-act="campDel" data-id="${id}">Hapus kampanye</button>` : ''}`);
}
ACT.campSave = el => {
  const v = id => $('#' + id).value.trim();
  if (!v('cName')) return toast('Nama wajib diisi');
  const data = { name: v('cName'), platform: v('cPlat'), payType: v('cType'), rate: Number(v('cRate')) || 0, currency: v('cCur'), cap: Number(v('cCap')) || 0, deadline: v('cDl'), status: v('cSt'), link: v('cLink'), note: v('cNote') };
  const old = el.dataset.id ? campById(el.dataset.id) : null;
  data.preset = { ...(old?.preset || {}), tags: v('cTags'), watermark: v('cWm'), capStyle: v('cCs'), mode: v('cMode'), autoFrame: $('#cAf').checked, lively: $('#cLv').checked };
  if (old) Object.assign(old, data); else D.campaigns.push({ id: uid(), createdAt: Date.now(), ...data });
  save(); closeModal(); VIEWS[TAB]();
};
ACT.campDel = el => { if (!confirm('Hapus kampanye beserta catatan postingnya?')) return; D.campaigns = D.campaigns.filter(c => c.id !== el.dataset.id); D.posts = D.posts.filter(p => p.campaignId !== el.dataset.id); save(); closeModal(); VIEWS[TAB](); };
ACT.campDetail = el => campDetail(el.dataset.id);
function campDetail(id) {
  const c = id ? campById(id) : { id: '', name: '📁 Konten sendiri' }, ps = D.posts.filter(p => (p.campaignId || '') === id).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  openModal(`<div class="row between"><h3 style="margin:0">${esc(c.name)}</h3>${id ? `<button class="btn sm" data-act="campForm" data-id="${id}">Edit</button>` : ''}</div>
    ${c.link ? `<a class="small" href="${esc(c.link)}" target="_blank" rel="noopener">Buka brief ↗</a>` : ''}
    ${c.note ? `<div class="note">${esc(c.note)}</div>` : ''}
    <div class="grid2" style="margin:12px 0"><div class="stat small">Estimasi total<b>${rp(campEarn(c))}</b></div><div class="stat small">Sudah dibayar<b>${rp(ps.filter(p => p.paid).reduce((n, p) => n + postEarn(p), 0))}</b></div></div>
    <button class="btn pri block" data-act="postForm" data-c="${id}">➕ Catat klip yang diposting</button>
    <div class="list" style="margin-top:8px">${ps.map(p => `<div class="item">
      <div class="row between"><b class="small grow">${esc(p.title || 'Klip')}</b><span class="chip ${p.paid ? 'g' : 'y'}">${p.paid ? 'dibayar' : 'pending'}</span></div>
      <div class="tiny muted">${esc(p.platform || '')} · ${fmtDate(p.date)} · ${rp(postEarn(p))}${p.url ? ` · <a href="${esc(p.url)}" target="_blank" rel="noopener">link</a>` : ''}</div>
      <div class="row" style="margin-top:6px;gap:6px"><input type="number" inputmode="numeric" value="${p.views || 0}" data-views="${p.id}" style="padding:7px 9px"><button class="btn sm" data-act="postForm" data-id="${p.id}">Edit</button></div>
    </div>`).join('') || '<div class="empty small">Belum ada posting.</div>'}</div>`);
  document.querySelectorAll('[data-views]').forEach(i => i.addEventListener('change', () => { const p = D.posts.find(x => x.id === i.dataset.views); p.views = Number(i.value) || 0; p.viewsAt = todayStr(); save(); toast('Views diperbarui'); }));
}
ACT.postForm = el => postForm(el.dataset.id, { campaignId: el.dataset.c });
ACT.quickPost = () => postForm(null, {});
const POST_PLATS = ['TikTok', 'Reels', 'Shorts', 'Facebook', 'Threads', 'YouTube', 'X', 'Lainnya'];
const PLAT_ICON = { TikTok: '🎵', Reels: '📸', Shorts: '▶️', Facebook: '📘', Threads: '🧵', YouTube: '📺', X: '✖️', Lainnya: '🌐' };
function postForm(id, pre = {}) {
  const p = id ? D.posts.find(x => x.id === id) : { date: todayStr(), views: 0, campaignId: D.campaigns.find(c => c.status === 'aktif')?.id || '', ...pre };
  const campSel = `<option value="">— Konten sendiri (tanpa kampanye) —</option>` + D.campaigns.map(c => `<option value="${c.id}" ${c.id === p.campaignId ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  const common = `<label>Kampanye</label><select id="pC">${campSel}</select>
    <label>Judul klip</label><input id="pT" value="${esc(p.title || '')}">
    <label>Tanggal posting</label><input id="pD" type="date" value="${p.date || todayStr()}">`;
  if (id) {
    openModal(`<h3>Edit posting</h3>${common}
      <label>Platform</label><select id="pP">${POST_PLATS.map(x => `<option ${p.platform === x ? 'selected' : ''}>${x}</option>`).join('')}</select>
      <label>Link postingan</label><input id="pU" value="${esc(p.url || '')}" placeholder="https://">
      <label>Views saat ini</label><input id="pV" type="number" inputmode="numeric" value="${p.views || 0}">
      <label class="row" style="gap:6px;color:var(--txt);margin-top:12px"><input type="checkbox" id="pPaid" ${p.paid ? 'checked' : ''}> Sudah dibayar</label>
      <button class="btn pri block" style="margin-top:12px" data-act="postSave" data-id="${id}">Simpan</button>
      <button class="btn red block" style="margin-top:8px" data-act="postDel" data-id="${id}">Hapus</button>`);
    return;
  }
  const defOn = ['TikTok', 'Reels', 'Shorts'];
  openModal(`<h3>Catat posting (multi-platform)</h3>${common}
    <label>Diupload ke mana saja? (centang semua)</label>
    <div style="display:grid;gap:8px">${POST_PLATS.map(x => `<div class="pp-row"><label class="qchk" style="min-width:118px"><input type="checkbox" data-pp="${x}" ${defOn.includes(x) ? 'checked' : ''}> ${PLAT_ICON[x]} ${x}</label><input data-pu="${x}" placeholder="link (opsional)" style="padding:8px 10px;font-size:14px"></div>`).join('')}</div>
    <div class="tiny muted" style="margin-top:6px">Setiap platform dicatat sebagai posting terpisah, jadi views & cuan per platform bisa dibandingkan di tab Cuan.</div>
    <button class="btn pri block" style="margin-top:12px" data-act="postSave" data-group="${esc(pre.clipId || '')}">Simpan</button>`);
}
ACT.postSave = el => {
  const base = { campaignId: $('#pC').value, title: $('#pT').value.trim(), date: $('#pD').value, viewsAt: todayStr() };
  if (el.dataset.id) {
    Object.assign(D.posts.find(x => x.id === el.dataset.id), base, { platform: $('#pP').value, url: $('#pU').value.trim(), views: Number($('#pV').value) || 0, paid: $('#pPaid').checked });
  } else {
    const plats = [...document.querySelectorAll('[data-pp]')].filter(i => i.checked).map(i => i.dataset.pp);
    if (!plats.length) return toast('Centang minimal satu platform');
    const group = el.dataset.group || uid();
    for (const pl of plats) D.posts.push({ id: uid(), ...base, platform: pl, url: (document.querySelector(`[data-pu="${pl}"]`)?.value || '').trim(), views: 0, paid: false, group });
    toast(`✅ ${plats.length} posting dicatat`);
  }
  save(); closeModal(); if (!el.dataset.id) {} else toast('✅ Tersimpan'); if (TAB !== 'studio') VIEWS[TAB]();
};
ACT.postDel = el => { if (!confirm('Hapus posting ini?')) return; D.posts = D.posts.filter(p => p.id !== el.dataset.id); save(); closeModal(); VIEWS[TAB](); };

/* ======================= DASHBOARD CUAN (Versi 3) ======================= */
VIEWS.dashboard = () => {
  const t = todayStr(), month = t.slice(0, 7);
  const sum = arr => arr.reduce((n, p) => n + postEarn(p), 0);
  const mPosts = D.posts.filter(p => (p.date || '').startsWith(month));
  const months = [];
  for (let i = 5; i >= 0; i--) { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - i); const k = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); months.push({ k, l: d.toLocaleDateString('id-ID', { month: 'short' }), v: sum(D.posts.filter(p => (p.date || '').startsWith(k))) }); }
  const max = Math.max(1, ...months.map(m => m.v));
  const byPlat = {}; D.posts.forEach(p => { const k = p.platform || 'Lainnya'; const o = byPlat[k] || (byPlat[k] = { v: 0, n: 0, e: 0 }); o.v += Number(p.views || 0); o.n++; o.e += postEarn(p); });
  const camps = D.campaigns.map(c => ({ c, v: campEarn(c) })).sort((a, b) => b.v - a.v).slice(0, 6);
  const avgPerClip = D.posts.length ? sum(D.posts) / D.posts.length : 0;
  $('#view').innerHTML = `
    <h2>Dashboard Cuan</h2>
    <div class="grid2">
      <div class="stat">Bulan ini<b>${rp(sum(mPosts))}</b><span class="tiny muted">${mPosts.length} klip</span></div>
      <div class="stat">Total semua<b>${rp(sum(D.posts))}</b><span class="tiny muted">${D.posts.length} klip</span></div>
      <div class="stat">Sudah dibayar<b style="color:var(--ok)">${rp(sum(D.posts.filter(p => p.paid)))}</b></div>
      <div class="stat">Belum dibayar<b style="color:var(--warn)">${rp(sum(D.posts.filter(p => !p.paid)))}</b></div>
      <div class="stat">Total views<b>${num(D.posts.reduce((n, p) => n + Number(p.views || 0), 0))}</b></div>
      <div class="stat">Rata-rata/klip<b>${rp(avgPerClip)}</b></div>
    </div>
    <div class="card" style="margin-top:12px"><h3>📈 6 bulan terakhir</h3>
      <div class="bars">${months.map(m => `<div class="b"><span>${m.v >= 1e6 ? (m.v / 1e6).toFixed(1) + 'jt' : m.v >= 1e3 ? Math.round(m.v / 1e3) + 'rb' : ''}</span><i style="height:${m.v / max * 85}%"></i><span>${m.l}</span></div>`).join('')}</div></div>
    <div class="card"><h3>🏆 Kampanye terbaik</h3>${camps.length ? camps.map(x => `<div class="row between small" style="padding:5px 0"><span class="grow">${esc(x.c.name)}</span><b>${rp(x.v)}</b></div>`).join('') : '<div class="muted small">Belum ada data.</div>'}</div>
    <div class="card"><h3>📱 Perbandingan platform</h3>${Object.keys(byPlat).length ? `<div class="row small muted" style="padding:2px 0"><span class="grow">Platform</span><span style="width:70px;text-align:right">Rata² views</span><span style="width:90px;text-align:right">Cuan</span></div>` + Object.entries(byPlat).sort((a, b) => b[1].v / b[1].n - a[1].v / a[1].n).map(([k, o], i) => `<div class="row small" style="padding:6px 0;border-top:1px solid var(--line)"><span class="grow">${i === 0 ? '🏆 ' : ''}${PLAT_ICON[k] || ''} ${esc(k)} <span class="tiny muted">· ${o.n} klip · ${num(o.v)} views</span></span><b style="width:70px;text-align:right">${num(o.v / o.n)}</b><b style="width:90px;text-align:right">${rp(o.e)}</b></div>`).join('') + `<div class="tiny muted" style="margin-top:6px">Platform 🏆 = rata-rata views per klip tertinggi. Prioritaskan upload di sana.</div>` : '<div class="muted small">Belum ada data.</div>'}</div>
    <div class="note">Estimasi dihitung dari views × tarif (dibatasi maksimal views per klip). Kurs USD: ${rp(D.settings.usdRate)} — ubah di ⚙️ Atur.</div>`;
};

/* ======================= PENGATURAN (+ Versi 4 lisensi) ======================= */
VIEWS.settings = () => {
  const s = D.settings;
  $('#view').innerHTML = `
    <h2>Pengaturan</h2>
    <div class="card"><h3>🔌 Koneksi AI</h3>
      <label>URL Worker</label><input id="sUrl" value="${esc(s.workerUrl)}" placeholder="https://potongin-api.namaanda.workers.dev" autocapitalize="off" autocorrect="off">
      <label>Kode lisensi (kosongkan bila Worker tanpa lisensi)</label><input id="sLic" value="${esc(s.license)}" autocapitalize="off" autocorrect="off">
      <label>AI untuk analisis & hook</label>
      <div class="seg"><button data-act="setProv" data-v="groq" class="${s.provider === 'groq' ? 'on' : ''}">Groq (gratis)</button><button data-act="setProv" data-v="claude" class="${s.provider === 'claude' ? 'on' : ''}">Claude</button></div>
      <div class="tiny muted" style="margin-top:6px">Transkrip suara selalu memakai Groq Whisper. Claude dipakai untuk memilih momen, hook, dan rekomendasi bila dipilih.</div>
      <label>PIN Pabrik Konten (sama dengan secret PABRIK_PIN di Worker)</label><input id="sPin" type="password" value="${esc(s.pabrikPin || '')}" autocapitalize="off" autocorrect="off" placeholder="kosongkan bila tidak memakai pabrik">
      <button class="btn block" style="margin-top:10px" data-act="testConn">🔎 Tes koneksi</button><div id="connInfo" class="small" style="margin-top:8px"></div>
    </div>
    <div class="card"><h3>🎯 Preferensi</h3>
      <label>Niche konten (untuk rekomendasi & analisis)</label><input id="sNiche" value="${esc(s.niche)}">
      <div class="grid2">
        <div><label>Bahasa video</label><select id="sLang"><option value="id" ${s.lang === 'id' ? 'selected' : ''}>Indonesia</option><option value="en" ${s.lang === 'en' ? 'selected' : ''}>Inggris</option><option value="auto" ${s.lang === 'auto' ? 'selected' : ''}>Otomatis</option></select></div>
        <div><label>Resolusi export</label><select id="sRes"><option value="720" ${s.res == 720 ? 'selected' : ''}>720p (cepat)</option><option value="1080" ${s.res == 1080 ? 'selected' : ''}>1080p</option></select></div>
        <div><label>Target klip/hari</label><input id="sTarget" type="number" inputmode="numeric" value="${s.dailyTarget}"></div>
        <div><label>Momen per 8 menit</label><input id="sMpb" type="number" inputmode="numeric" value="${s.momentsPerBlock}" min="1" max="6"></div>
        <div><label>Kurs 1 USD (Rp)</label><input id="sUsd" type="number" inputmode="numeric" value="${s.usdRate}"></div>
        <div><label>Watermark default</label><input id="sWm" value="${esc(s.watermark)}" placeholder="@akunanda"></div>
      </div>
    </div>
    <button class="btn pri block" data-act="saveSettings">Simpan pengaturan</button>
    <div class="card" style="margin-top:12px"><h3>💾 Backup data</h3>
      <div class="small muted">Kampanye, posting, proyek & transkrip disimpan di HP ini. Backup rutin supaya aman.</div>
      <div class="row" style="gap:8px;margin-top:10px"><button class="btn grow" data-act="backup">⬇️ Backup</button><button class="btn grow" data-act="restore">⬆️ Pulihkan</button></div>
    </div>
    <div class="tiny muted" style="text-align:center;margin:14px 0">Potongin v1.0 · dibuat untuk clipper Indonesia</div>`;
};
ACT.setProv = el => { D.settings.provider = el.dataset.v; el.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === el)); save(); };
ACT.saveSettings = () => {
  const s = D.settings, v = id => $('#' + id).value.trim();
  Object.assign(s, { workerUrl: v('sUrl'), license: v('sLic'), niche: v('sNiche'), lang: v('sLang'), res: Number(v('sRes')), dailyTarget: Number(v('sTarget')) || 3, momentsPerBlock: clamp(Number(v('sMpb')) || 3, 1, 6), usdRate: Number(v('sUsd')) || 16500, watermark: v('sWm'), pabrikPin: v('sPin') });
  if (D.rec) D.rec.date = ''; // muat ulang rekomendasi dengan niche baru
  save(); toast('✅ Pengaturan disimpan');
};
ACT.testConn = async () => {
  ACT.saveSettings();
  const box = $('#connInfo'); box.textContent = 'Menghubungi…';
  try {
    const r = await api('/me'), l = r.license || {};
    box.innerHTML = `✅ Terhubung<br>Groq: ${r.providers?.groq ? '✅' : '❌'} · Claude: ${r.providers?.claude ? '✅' : '❌'} · YouTube: ${r.youtube ? '✅' : '❌'}<br>Suara AI: ${r.tts?.google ? 'Google ✅' : r.tts?.openai ? 'OpenAI ✅' : '❌ (mode tanpa suara saja)'} · Visual Pexels: ${r.pexels ? '✅' : '❌'}<br>Pabrik Konten: ${r.pabrik ? '✅ siap' : '❌ (tambahkan PABRIK_PIN di Worker)'}<br>Lisensi: <b>${esc(l.name || '')}</b> (${esc(l.plan || '')})${l.daily ? ` · kuota ${l.used}/${l.daily} hari ini` : ' · tanpa batas'}${l.exp ? ` · s/d ${fmtDate(l.exp)}` : ''}`;
  } catch (e) { box.textContent = '⚠️ ' + e.message; }
};
ACT.backup = () => {
  const blob = new Blob([JSON.stringify(D)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `potongin-backup-${todayStr()}.json`; a.click();
};
ACT.restore = () => $('#backupPick').click();
$('#backupPick').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  try { const j = JSON.parse(await f.text()); if (!j.settings) throw 0; if (!confirm('Timpa data di HP ini dengan backup?')) return; D = { ...JSON.parse(JSON.stringify(DEFAULTS)), ...j }; save(); toast('✅ Data dipulihkan'); go('home'); }
  catch (err) { toast('File backup tidak valid'); }
});

/* ======================= Mulai ======================= */
(async () => {
  try { const saved = await DB.get('data'); if (saved) D = { ...JSON.parse(JSON.stringify(DEFAULTS)), ...saved, settings: { ...DEFAULTS.settings, ...(saved.settings || {}) } }; if (D.settings.niche === 'teknologi, bisnis, keuangan, mindset') D.settings.niche = DEFAULTS.settings.niche; } catch (e) { console.error(e); }
  try { navigator.storage?.persist?.(); } catch (e) {}
  $('#topInfo').textContent = new Date().toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'short' });
  go('home');
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
