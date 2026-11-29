/* Potongin — 🎨 VIDEO CERITA AI
 * 1 judul → pilih durasi → AI tulis naskah per babak (bisa diedit) → pilih 20 gaya gambar → storyboard (buat/ulang gambar per adegan)
 * → suara AI (10 pilihan) atau rekam suara sendiri → 1 klik: Pabrik merender YouTube 16:9 + FB Pro bersambung + video pendek 9:16.
 */
'use strict';

const CR_MENIT = [1, 3, 5, 8, 10];
const CR_SUARA = [['G', 'Narator cowok seru', 'Gemini'], ['H', 'Narator cowok heboh', 'Gemini'], ['I', 'Narator cewek ceria', 'Gemini'], ['J', 'Narator cewek hangat', 'Gemini'], ['C', 'Natural ramah (cewek)', 'Edge'], ['A', 'Imut lembut (cewek)', 'Edge'], ['B', 'Ceria semangat (cewek)', 'Edge'], ['E', 'Anak cowok imut', 'Edge'], ['D', 'Kartun imut', 'Edge'], ['F', 'Robot kecil', 'Edge'], ['K', 'Suara natural / suara clone Anda', 'ElevenLabs']];
const CR_GAYA_DEF = [['vintage', 'Ilustrasi Jadul (Sejarah)', '📜'], ['animasi3d', 'Animasi 3D', '🧸'], ['anime', 'Anime', '🌸'], ['animelukis', 'Anime Lukis Klasik', '🍃'], ['sinematik', 'Realis Sinematik', '🎬'], ['catair', 'Cat Air', '🎨'], ['dongeng', 'Buku Dongeng', '📖'], ['komik', 'Komik', '💥'], ['webtoon', 'Webtoon', '📱'], ['clay', 'Clay / Plastisin', '🟠'], ['diorama', 'Diorama Isometrik', '🏝️'], ['flat', 'Flat Vector', '🔷'], ['minyak', 'Lukisan Minyak', '🖼️'], ['horor', 'Misteri Gelap', '🕯️'], ['jadul', 'Foto Jadul', '📷'], ['pixel', 'Pixel Art', '👾'], ['nusantara', 'Nusantara (Wayang & Batik)', '🪔'], ['chibi', 'Chibi Lucu', '🐣'], ['kertas', 'Paper Cut', '✂️'], ['sketsa', 'Sketsa Pensil', '✏️'], ['neon', 'Neon Cyberpunk', '🌃']].map(([id, nama, emoji]) => ({ id, nama, emoji }));
const CR_JENIS_DEF = [['sejarahlengkap', '📜 Sejarah LENGKAP'], ['inspiratif', 'Kisah Inspiratif'], ['sejarah', 'Sejarah'], ['misteri', 'Misteri & Horor'], ['dongeng', 'Dongeng Anak'], ['islami', 'Kisah Islami'], ['fakta', 'Fakta & Edukasi'], ['bisnis', 'Kisah Bisnis & Uang'], ['drama', 'Drama Keluarga'], ['motivasi', 'Motivasi & Mindset']].map(([id, nama]) => ({ id, nama }));
const CR = { cur: null, urls: new Map(), busy: false, rec: null, stopGen: false };
const crList = () => (D.ceritas = D.ceritas || []);
const crById = id => crList().find(x => x.id === id);
const crSeed = (c, i) => c.adegan[i].seed || (c.seed + i * 101);
const crKiloImg = c => ['gambar', 'keduanya'].includes(c.kilo);
const crKey = (c, i) => `${c.gaya}|${crKiloImg(c) ? 'k|' : ''}${crSeed(c, i)}|${c.adegan[i].gambar}|${(c.rencana?.tokoh || []).map(t => t.nama + ':' + t.ciri).join(';')}|${c.rencana?.latar || ''}`;

/* ---------- gambar: ambil dari Worker, simpan di Cache Storage HP ---------- */
async function crHash(s) { const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s)); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function crCache() { try { return await caches.open('potongin-cerita-img'); } catch (e) { return null; } }
async function crImgGet(key) {
  if (CR.urls.has(key)) return CR.urls.get(key);
  const c = await crCache(); if (!c) return null;
  const hit = await c.match('https://img.potongin/' + await crHash(key)).catch(() => null);
  if (!hit) return null;
  const u = URL.createObjectURL(await hit.blob()); CR.urls.set(key, u); return u;
}
async function crImgFetch(key, req) {
  const base = (D.settings.workerUrl || '').trim().replace(/\/$/, '');
  for (let k = 0; k < 4; k++) {
    let r;
    try { r = await fetch(base + req.path, { method: req.body ? 'POST' : 'GET', headers: { 'X-License': D.settings.license || '', 'X-Pabrik-Pin': D.settings.pabrikPin || '', ...(req.body ? { 'Content-Type': 'application/json' } : {}) }, body: req.body ? JSON.stringify(req.body) : undefined }); }
    catch (e) { await sleep(2500); continue; }
    if (r.ok && /image/.test(r.headers.get('content-type') || '')) {
      const blob = await r.blob(); const c = await crCache();
      if (c) await c.put('https://img.potongin/' + await crHash(key), new Response(blob, { headers: { 'Content-Type': blob.type || 'image/jpeg' } })).catch(() => {});
      const u = URL.createObjectURL(blob); CR.urls.set(key, u); return u;
    }
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 || r.status === 403) throw new Error(j.error || 'PIN Pabrik salah.');
    if (k === 3) throw new Error(j.error || 'Gambar gagal dibuat (' + r.status + ')');
    await sleep((Number(r.headers.get('Retry-After')) || 6) * 1000);
  }
  throw new Error('Gambar gagal dibuat. Cek internet.');
}
const crSceneReq = (c, i) => ({ path: '/image', body: { g: c.gaya, gambar: c.adegan[i].gambar, tokoh: c.rencana?.tokoh || [], latar: c.rencana?.latar || '', seed: crSeed(c, i), kilo: crKiloImg(c) } });

/* ---------- daftar & draf ---------- */
function crNew() {
  return { id: uid(), createdAt: Date.now(), judul: '', jenis: 'inspiratif', menit: 3, catatan: '', gaya: 'animasi3d', seed: Math.floor(Math.random() * 900000) + 1000,
    rencana: null, adegan: [], suara: { tipe: 'ai', preset: 'G', file_id: '', nama: '' }, format: { yt: true, fb: true, short: true }, fbMenit: 3, fbRasio: '9:16', sampul: 0, step: 1, status: 'draf', kilo: 'mati' };
}
ACT.crNew = () => { const c = crNew(); crList().unshift(c); save(); go('studio', { cerita: c.id }); };
ACT.crOpen = el => go('studio', { cerita: el.dataset.id });
ACT.crDel = () => { if (!confirm('Hapus draf cerita ini?')) return; D.ceritas = crList().filter(x => x !== CR.cur); save(); go('studio'); };
function crListHtml() {
  const cs = crList(); if (!cs.length) return '';
  return `<h3 style="margin:6px 2px 8px">🎨 Video Cerita AI</h3>` + cs.slice(0, 12).map(c => `
    <div class="card" data-act="crOpen" data-id="${c.id}"><div class="row between"><b class="grow" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(c.rencana?.judul || c.judul || 'Cerita baru')}</b><span class="chip ${c.status === 'dikirim' ? 'g' : ''}">${c.status === 'dikirim' ? '🚀 dikirim' : 'draf'}</span></div>
    <div class="small muted" style="margin-top:4px">${c.menit} menit · ${c.adegan.length} adegan · ${esc((CR_GAYA_DEF.find(g => g.id === c.gaya) || {}).nama || '')}</div></div>`).join('');
}

/* ---------- tampilan wizard ---------- */
function crView(id) {
  const c = crById(id); if (!c) return go('studio');
  CR.cur = c;
  const st = n => `<div class="crstep ${c.step >= n ? 'on' : ''}" data-act="crStep" data-n="${n}">${n}</div>`;
  $('#view').innerHTML = `
    <div class="row between"><button class="btn sm ghost" data-act="back">← Studio</button><b class="small">🎨 Video Cerita AI</b><button class="btn sm ghost" data-act="crDel">🗑️</button></div>
    <div class="crsteps">${st(1)}<i></i>${st(2)}<i></i>${st(3)}<i></i>${st(4)}<i></i>${st(5)}<i></i>${st(6)}</div>
    <div id="crBody"></div>`;
  crPaint();
}
ACT.crStep = el => { const n = Number(el.dataset.n); if (n > 1 && !CR.cur.adegan.length) return toast('Tulis naskah dulu (langkah 1)'); CR.cur.step = n; save(); crView(CR.cur.id); };
const crNext = n => { CR.cur.step = n; save(); crView(CR.cur.id); window.scrollTo(0, 0); };
function crPaint() {
  const c = CR.cur, box = $('#crBody'); if (!box) return;
  const pinOk = !!D.settings.pabrikPin;
  if (c.step === 1) {
    box.innerHTML = `
      <div class="card hl"><h3>1 · Ide cerita</h3>
        <label>Judul / ide (cukup 1 kalimat)</label><textarea id="crJudul" placeholder="mis. Asal-usul Danau Toba, Kisah tukang becak jadi pengusaha, Misteri rumah kosong di ujung gang">${esc(c.judul)}</textarea>
        <label>Jenis cerita</label><div class="crchips">${CR_JENIS_DEF.map(j => `<button class="chip ${c.jenis === j.id ? 'y' : ''}" data-act="crSet" data-k="jenis" data-v="${j.id}">${esc(j.nama)}</button>`).join('')}</div>
        <label>Durasi video</label><div class="seg">${CR_MENIT.map(m => `<button data-act="crSet" data-k="menit" data-v="${m}" class="${c.menit === m ? 'on' : ''}">${m} mnt</button>`).join('')}</div>
        <div class="tiny muted" style="margin-top:6px">±${Math.round(c.menit * 60 / 8.5)} gambar · ±${Math.round(c.menit * 140)} kata narasi${c.menit >= 8 ? ' · cocok untuk YouTube (iklan mid-roll mulai 8 menit)' : ''}</div>
        ${c.jenis === 'sejarahlengkap' ? `<div class="note" style="margin-top:8px">📜 Format <b>"Sejarah LENGKAP X dalam N Menit"</b>: cukup tulis namanya (mis. <i>Indomie</i>, <i>Rupiah</i>, <i>Emas</i>, <i>Bitcoin</i>). Urut tahun, cap tahun, garis waktu, infografis, Kilo jadi pembawa cerita, dan cek fakta otomatis.</div>` : ''}
        <label>Kilo ikut tampil</label><div class="seg">${[['stiker', '🤖 Stiker'], ['gambar', '🎨 Gambar'], ['keduanya', 'Dua-duanya'], ['mati', 'Tidak']].map(([v, l]) => `<button data-act="crSet" data-k="kilo" data-v="${v}" class="${(c.kilo || 'mati') === v ? 'on' : ''}">${l}</button>`).join('')}</div>
        <label>Catatan untuk AI (opsional)</label><input id="crCat" value="${esc(c.catatan)}" placeholder="mis. tokoh utama perempuan, akhir bahagia, latar Jawa tahun 90-an">
        <button class="btn pri block" style="margin-top:12px" data-act="crTulis">✨ Tulis naskah & storyboard</button>
        <button class="btn block" style="margin-top:8px" data-act="crKilat" ${pinOk ? '' : 'disabled'}>⚡ Langsung jadi (semua otomatis, tanpa edit)</button>
        ${pinOk ? '' : '<div class="tiny muted" style="margin-top:6px">Isi PIN Pabrik di ⚙️ Atur untuk membuat gambar & video.</div>'}
        <div id="crProg" class="small muted" style="margin-top:8px"></div>
      </div>
      <div class="note">💡 Satu judul → naskah per babak, gambar ilustrasi tiap adegan dengan tokoh yang konsisten, narasi, subtitle, musik, dan 3 jenis video sekaligus: YouTube 16:9, FB Pro bersambung (Part 1, 2, 3…), dan video pendek 9:16.</div>`;
    return;
  }
  if (c.step === 2) {
    const R = c.rencana || {}; const bab = R.babak || [];
    box.innerHTML = `
      <div class="card"><h3>2 · Naskah</h3>
        <label>Judul video</label><input id="crRJ" value="${esc(R.judul || c.judul)}">
        ${R.sinopsis ? `<div class="small muted" style="margin-top:8px">${esc(R.sinopsis)}</div>` : ''}
        ${(R.tokoh || []).length ? `<label>Tokoh (ciri dipakai di semua gambar agar konsisten)</label>${R.tokoh.map((t, k) => `<div class="row" style="gap:6px;margin-bottom:6px"><input style="flex:0 0 32%" data-tk="${k}" data-f="nama" value="${esc(t.nama)}"><input class="grow" data-tk="${k}" data-f="ciri" value="${esc(t.ciri)}"></div>`).join('')}` : ''}
        <div class="tiny muted">${c.adegan.length} adegan · ±${Math.round(c.adegan.reduce((a, x) => a + x.narasi.split(/\s+/).length, 0) / 140 * 10) / 10} menit narasi</div>
      </div>
      ${c.cek?.length ? `<div class="note">🔎 Cek fakta otomatis memperbaiki ${c.cek.length} hal: ${c.cek.slice(0, 4).map(esc).join('; ')}${c.cek.length > 4 ? '…' : ''}</div>` : ''}
      ${bab.map((b, bi) => `<div class="card"><h3>Babak ${bi + 1} · ${esc(b.judul)}${b.tahun ? ` <span class="chip y">${esc(b.tahun)}</span>` : ''}</h3>${c.adegan.map((a, i) => a.babak !== bi ? '' : `
        <div class="crsc"><div class="row between"><b class="tiny muted">Adegan ${i + 1}${a.tahun ? ` · 📅 ${esc(a.tahun)}` : ''}${a.reaksi ? ` · Kilo ${({ kaget: '😲', senang: '😄', bingung: '🤔', sedih: '😢', bangga: '😎' })[a.reaksi] || ''}` : ''}${a.info ? ` · 📊 ${esc(a.info.tipe)}` : ''}</b><button class="btn sm ghost" data-act="crHapusAdegan" data-i="${i}">✕</button></div>
          <textarea data-nar="${i}" rows="2">${esc(a.narasi)}</textarea>
          <details><summary class="tiny muted">🖼️ deskripsi gambar</summary><textarea data-gam="${i}" rows="2" style="margin-top:6px">${esc(a.gambar)}</textarea></details></div>`).join('')}</div>`).join('')}
      <div class="row" style="gap:8px"><button class="btn grow" data-act="crStep" data-n="1">↺ Ulang dari ide</button><button class="btn pri grow" data-act="crSimpanNaskah">Lanjut: gaya gambar →</button></div>`;
    return;
  }
  if (c.step === 3) {
    box.innerHTML = `
      <div class="card"><h3>3 · Gaya gambar</h3><div class="tiny muted" style="margin-bottom:10px">Ketuk untuk memilih. Contoh gambar dibuat sekali lalu disimpan di HP.</div>
        <div class="crgal">${CR_GAYA_DEF.map(g => `<button class="crg ${c.gaya === g.id ? 'on' : ''}" data-act="crGaya" data-v="${g.id}"><div class="crgi" data-gi="${g.id}">${g.emoji}</div><span>${esc(g.nama)}</span></button>`).join('')}</div>
      </div>
      <button class="btn pri block" data-act="crStep" data-n="4">Lanjut: storyboard →</button>`;
    crGalleryLoad();
    return;
  }
  if (c.step === 4) {
    const g = CR_GAYA_DEF.find(x => x.id === c.gaya) || {};
    box.innerHTML = `
      <div class="card"><div class="row between"><h3 style="margin:0">4 · Storyboard</h3><span class="chip y">${g.emoji || ''} ${esc(g.nama || '')}</span></div>
        <div class="tiny muted" style="margin:6px 0 10px">Buat gambar untuk dicek dulu (opsional). Gambar yang belum dibuat akan dibuat otomatis oleh Pabrik dengan hasil yang sama. Ketuk gambar untuk ubah deskripsi atau 🔄 ganti.</div>
        <div class="row" style="gap:8px"><button class="btn pri grow" data-act="crGenAll" ${pinOk ? '' : 'disabled'}>🎨 Buat semua gambar</button><button class="btn sm" data-act="crGenStop">⏸</button></div>
        <div id="crProg" class="small muted" style="margin-top:8px"></div>
        <div class="crsb">${c.adegan.map((a, i) => `<div class="crcell" data-act="crCell" data-i="${i}"><div class="crimg" id="crImg${i}"><span>${i + 1}</span></div>${c.sampul === i ? '<b class="crcov">SAMPUL</b>' : ''}<div class="tiny crcap">${esc(a.narasi.slice(0, 70))}${a.narasi.length > 70 ? '…' : ''}</div></div>`).join('')}</div>
      </div>
      <button class="btn pri block" data-act="crStep" data-n="5">Lanjut: suara →</button>`;
    crSbLoad();
    return;
  }
  if (c.step === 5) {
    const s = c.suara;
    box.innerHTML = `
      <div class="card"><h3>5 · Suara narasi</h3>
        <div class="seg"><button data-act="crSuaraTipe" data-v="ai" class="${s.tipe === 'ai' ? 'on' : ''}">🤖 Suara AI (gratis)</button><button data-act="crSuaraTipe" data-v="rekam" class="${s.tipe === 'rekam' ? 'on' : ''}">🎙️ Suara saya</button></div>
        ${s.tipe === 'ai' ? `<div style="margin-top:10px">${CR_SUARA.map(([k, l, e]) => `<button class="crvo ${s.preset === k ? 'on' : ''}" data-act="crPreset" data-v="${k}"><b>${k}</b> ${esc(l)} <span class="tiny muted">${e}</span></button>`).join('')}</div>
          <div class="tiny muted" style="margin-top:6px">Gemini (G–J) natural & gratis; K = ElevenLabs (paling natural, perlu kunci API). Bila kuota habis otomatis memakai suara Edge. Dengar contohnya lewat bot: /suara</div>`
        : `<div class="note" style="margin-top:10px">Bacakan naskah di bawah dengan santai (boleh berhenti sejenak antar kalimat). Pabrik menyamakan gambar & subtitle dengan suara Anda secara otomatis.</div>
          <div class="crprompt" id="crPrompt">${c.adegan.map((a, i) => `<p data-p="${i}">${esc(a.narasi)}</p>`).join('')}</div>
          <div class="row" style="gap:8px;margin-top:10px"><button class="btn red grow" id="crRecBtn" data-act="crRec">${CR.rec ? '⏹ Selesai merekam' : '⏺ Mulai rekam'}</button><button class="btn" data-act="crUpAudio">📂 File</button></div>
          <div id="crRecInfo" class="small muted" style="margin-top:8px">${s.file_id ? `✅ Rekaman tersimpan${s.nama ? ' (' + esc(s.nama) + ')' : ''}. Rekam ulang bila perlu.` : 'Belum ada rekaman.'}</div>
          <audio id="crAud" controls class="${CR.lastAudio ? '' : 'hidden'}" style="width:100%;margin-top:8px" ${CR.lastAudio ? `src="${CR.lastAudio}"` : ''}></audio>`}
      </div>
      <button class="btn pri block" data-act="crStep" data-n="6">Lanjut: hasil video →</button>`;
    return;
  }
  // step 6
  const f = c.format, est = Math.round(c.adegan.reduce((a, x) => a + x.narasi.split(/\s+/).length, 0) / 140 * 60);
  box.innerHTML = `
    <div class="card"><h3>6 · Hasil video</h3>
      <label class="crck"><input type="checkbox" data-fmt="yt" ${f.yt ? 'checked' : ''}><span>▶️ <b>YouTube</b> 16:9 Full HD lengkap + thumbnail, judul, deskripsi & bab otomatis</span></label>
      <label class="crck"><input type="checkbox" data-fmt="fb" ${f.fb ? 'checked' : ''}><span>📘 <b>FB Pro bersambung</b> — Part 1, 2, 3… + kartu "Bersambung"</span></label>
      <div style="padding-left:28px"><div class="tiny muted">Panjang tiap part</div><div class="seg" style="margin-top:4px">${[1, 2, 3, 5].map(m => `<button data-act="crSet" data-k="fbMenit" data-v="${m}" class="${c.fbMenit === m ? 'on' : ''}">${m} mnt</button>`).join('')}</div>
        <div class="seg" style="margin-top:6px">${[['9:16', '📱 9:16 (Reels)'], ['16:9', '🖥️ 16:9']].map(([v, l]) => `<button data-act="crSet" data-k="fbRasio" data-v="${v}" class="${c.fbRasio === v ? 'on' : ''}">${l}</button>`).join('')}</div>
        <div class="tiny muted" style="margin-top:4px">±${Math.max(1, Math.round(est / (c.fbMenit * 60)))} part</div></div>
      <label class="crck"><input type="checkbox" data-fmt="short" ${f.short ? 'checked' : ''}><span>🎵 <b>Video pendek 9:16</b> (≤1 menit) untuk TikTok/Reels/Shorts/affiliate + ajakan nonton versi lengkap</span></label>
    </div>
    <div class="card hl"><div class="small">📋 <b>${esc(c.rencana?.judul || c.judul)}</b><br>${c.adegan.length} adegan · ±${Math.round(est / 6) / 10} menit · ${esc((CR_GAYA_DEF.find(x => x.id === c.gaya) || {}).nama || '')} · ${c.suara.tipe === 'rekam' ? '🎙️ suara Anda' : '🤖 suara ' + c.suara.preset}</div>
      <button class="btn pri block" style="margin-top:10px" data-act="crKirim" ${pinOk ? '' : 'disabled'}>🚀 Buat video sekarang</button>
      <div id="crProg" class="small muted" style="margin-top:8px">${c.status === 'dikirim' ? '✅ Sudah dikirim ke Pabrik ' + new Date(c.sentAt).toLocaleString('id-ID') + '. Bisa dikirim ulang bila perlu.' : 'Video masuk ke Telegram setelah selesai dirender (±' + Math.round(6 + est / 60 * 4) + ' menit).'}</div></div>`;
}
/* ---------- aksi langkah 1–2 ---------- */
ACT.crSet = el => { const c = CR.cur, k = el.dataset.k; let v = el.dataset.v; if (['menit', 'fbMenit'].includes(k)) v = Number(v); crGrab(); c[k] = v;
  if (k === 'jenis' && v === 'sejarahlengkap') { c.gaya = 'vintage'; c.kilo = 'stiker'; if (c.menit < 8) c.menit = 10; }
  save(); crPaint(); };
function crGrab() {
  const c = CR.cur; if (!c) return;
  const j = $('#crJudul'); if (j) c.judul = j.value.trim();
  const ct = $('#crCat'); if (ct) c.catatan = ct.value.trim();
  const rj = $('#crRJ'); if (rj && c.rencana) c.rencana.judul = rj.value.trim();
  document.querySelectorAll('[data-tk]').forEach(i => { const t = c.rencana?.tokoh?.[Number(i.dataset.tk)]; if (t) t[i.dataset.f] = i.value.trim(); });
  document.querySelectorAll('[data-nar]').forEach(i => { const a = c.adegan[Number(i.dataset.nar)]; if (a) a.narasi = i.value.trim(); });
  document.querySelectorAll('[data-gam]').forEach(i => { const a = c.adegan[Number(i.dataset.gam)]; if (a) a.gambar = i.value.trim(); });
  document.querySelectorAll('[data-fmt]').forEach(i => { c.format[i.dataset.fmt] = i.checked; });
}
document.addEventListener('change', e => { if (e.target.closest('#crBody')) { crGrab(); save(); } });
const crProg = t => { const p = $('#crProg'); if (p) p.innerHTML = t; };
ACT.crTulis = async el => {
  const c = CR.cur; crGrab();
  if (!c.judul) return toast('Tulis judul/ide dulu');
  if (CR.busy) return; CR.busy = true; el.disabled = true;
  try {
    c.cek = [];
    crProg('✍️ Menyusun kerangka cerita…');
    const jd = c.jenis === 'sejarahlengkap' && !/sejarah\s+lengkap/i.test(c.judul) ? `Sejarah LENGKAP ${c.judul.replace(/^sejarah\s+/i, '')} dalam ${c.menit} Menit` : c.judul;
    const R = await api('/cerita/naskah', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: D.settings.provider, judul: jd, menit: c.menit, jenis: c.jenis, catatan: c.catatan }), onWait: w => crProg(`⏳ AI sibuk, menunggu ${w} dtk…`) });
    const A = []; let prev = '';
    for (let i = 0; i < R.babak.length; i++) {
      crProg(`✍️ Menulis babak ${i + 1}/${R.babak.length}: <b>${esc(R.babak[i].judul)}</b>…`);
      const b = await api('/cerita/naskah', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: D.settings.provider, fase: 'babak', rencana: R, i, menit: c.menit, jenis: c.jenis, sebelumnya: prev }), onWait: w => crProg(`⏳ AI sibuk, menunggu ${w} dtk…`) });
      b.adegan.forEach(a => A.push({ ...a, babak: i, seed: 0 })); prev = b.adegan.map(a => a.narasi).join(' ');
      if (b.cek?.length) c.cek = [...(c.cek || []), ...b.cek];
    }
    c.rencana = R; c.adegan = A; if (!A.some(a => a.tahun || a.info)) c.cek = c.cek || []; c.adegan.forEach((a, i) => { a.seed = c.seed + i * 101; }); c.sampul = 0; c.step = 2; save();
    toast(`✅ Naskah jadi: ${A.length} adegan`); crView(c.id);
  } catch (e) { crProg('⚠️ ' + esc(e.message)); }
  finally { CR.busy = false; el.disabled = false; }
};
ACT.crKilat = async el => {
  const c = CR.cur; crGrab(); if (!c.judul) return toast('Tulis judul/ide dulu');
  if (!confirm(`Buat video ±${c.menit} menit "${c.judul}" sepenuhnya otomatis (gaya ${(CR_GAYA_DEF.find(x => x.id === c.gaya) || {}).nama}, suara AI ${c.suara.preset})?`)) return;
  el.disabled = true;
  try { const r = await api('/cerita/kirim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ judul: c.jenis === 'sejarahlengkap' && !/sejarah\s+lengkap/i.test(c.judul) ? `Sejarah LENGKAP ${c.judul.replace(/^sejarah\s+/i, '')} dalam ${c.menit} Menit` : c.judul, jenis: c.jenis, menit: c.menit, gaya: c.gaya, seed: c.seed, kilo: c.kilo || 'mati', suara: { tipe: 'ai', preset: c.suara.preset }, format: c.format, fbMenit: c.fbMenit, fbRasio: c.fbRasio }) });
    c.status = 'dikirim'; c.sentAt = Date.now(); save(); crProg('✅ ' + esc(r.pesan)); toast('🚀 Dikirim ke Pabrik'); }
  catch (e) { crProg('⚠️ ' + esc(e.message)); } finally { el.disabled = false; }
};
ACT.crHapusAdegan = el => { crGrab(); const i = Number(el.dataset.i); if (CR.cur.adegan.length <= 2) return toast('Minimal 2 adegan'); CR.cur.adegan.splice(i, 1); if (CR.cur.sampul >= CR.cur.adegan.length) CR.cur.sampul = 0; save(); crPaint(); };
ACT.crSimpanNaskah = () => { crGrab(); if (CR.cur.adegan.some(a => !a.narasi)) return toast('Ada narasi yang kosong'); crNext(3); };
/* ---------- langkah 3: galeri gaya ---------- */
ACT.crGaya = el => { CR.cur.gaya = el.dataset.v; save(); document.querySelectorAll('.crg').forEach(b => b.classList.toggle('on', b === el)); };
async function crGalleryLoad() {
  if (!D.settings.pabrikPin) return;
  for (const g of CR_GAYA_DEF) {
    const key = 'contoh|' + g.id, el = () => document.querySelector(`[data-gi="${g.id}"]`);
    let u = await crImgGet(key);
    if (!u && CR.cur?.step === 3) { try { u = await crImgFetch(key, { path: `/image?g=${g.id}&contoh=1` }); } catch (e) { if (/PIN/.test(e.message)) { toast(e.message); return; } } }
    if (u && el()) { el().style.backgroundImage = `url(${u})`; el().textContent = ''; }
    if (CR.cur?.step !== 3) return;
  }
}
/* ---------- langkah 4: storyboard ---------- */
async function crSbLoad() { const c = CR.cur; for (let i = 0; i < c.adegan.length; i++) { const u = await crImgGet(crKey(c, i)); if (u) crSetCell(i, u); } }
function crSetCell(i, u) { const el = $('#crImg' + i); if (el) { el.style.backgroundImage = `url(${u})`; el.classList.add('ok'); } }
async function crGenOne(c, i) { const el = $('#crImg' + i); if (el) el.classList.add('load'); try { const u = await crImgFetch(crKey(c, i), crSceneReq(c, i)); crSetCell(i, u); return true; } finally { if (el) el.classList.remove('load'); } }
ACT.crGenStop = () => { CR.stopGen = true; };
ACT.crGenAll = async el => {
  const c = CR.cur; if (CR.busy) return; CR.busy = true; CR.stopGen = false; el.disabled = true;
  let done = 0, fail = 0; const todo = [];
  for (let i = 0; i < c.adegan.length; i++) if (!(await crImgGet(crKey(c, i)))) todo.push(i);
  if (!todo.length) { crProg('✅ Semua gambar sudah ada.'); CR.busy = false; el.disabled = false; return; }
  let next = 0;
  const worker = async () => { while (next < todo.length && !CR.stopGen && CR.cur === c && c.step === 4) { const i = todo[next++]; try { await crGenOne(c, i); done++; } catch (e) { fail++; if (/PIN|kuota|habis/i.test(e.message)) { CR.stopGen = true; crProg('⚠️ ' + esc(e.message)); } } crProg(`🎨 ${done}/${todo.length} gambar${fail ? ` · ${fail} gagal` : ''}…`); } };
  await Promise.all([worker(), worker()]);
  if (!CR.stopGen) crProg(`✅ ${done} gambar dibuat${fail ? ` · ${fail} gagal (akan dicoba lagi oleh Pabrik)` : ''}.`);
  CR.busy = false; el.disabled = false;
};
ACT.crCell = async el => {
  const c = CR.cur, i = Number(el.dataset.i), a = c.adegan[i], u = await crImgGet(crKey(c, i));
  openModal(`<div class="row between"><b>Adegan ${i + 1}</b><button class="btn sm ghost" onclick="closeModal()">✕</button></div>
    <div class="crbig" style="${u ? `background-image:url(${u})` : ''}">${u ? '' : '🖼️'}</div>
    <div class="small" style="margin-top:8px">${esc(a.narasi)}</div>
    <label>Deskripsi gambar (bahasa Inggris lebih akurat)</label><textarea id="crGamEd" rows="3">${esc(a.gambar)}</textarea>
    <div class="row" style="gap:8px;margin-top:10px"><button class="btn pri grow" data-act="crUlang" data-i="${i}">🔄 ${u ? 'Gambar ulang' : 'Buat gambar'}</button><button class="btn grow" data-act="crJadiSampul" data-i="${i}">⭐ Jadikan sampul</button></div>
    <div id="crMProg" class="tiny muted" style="margin-top:8px"></div>`);
};
ACT.crUlang = async el => {
  const c = CR.cur, i = Number(el.dataset.i), a = c.adegan[i], nv = $('#crGamEd').value.trim();
  const had = await crImgGet(crKey(c, i));
  if (nv && nv !== a.gambar) a.gambar = nv; else if (had) a.seed = Math.floor(Math.random() * 2e9); // gambar baru dengan seed baru
  save(); el.disabled = true; $('#crMProg').textContent = '🎨 Membuat gambar…';
  try { await crGenOne(c, i); const u = await crImgGet(crKey(c, i)); const b = document.querySelector('.crbig'); if (b) { b.style.backgroundImage = `url(${u})`; b.textContent = ''; } $('#crMProg').textContent = '✅ Selesai'; }
  catch (e) { $('#crMProg').textContent = '⚠️ ' + e.message; } finally { el.disabled = false; }
};
ACT.crJadiSampul = el => { CR.cur.sampul = Number(el.dataset.i); save(); closeModal(); crPaint(); toast('⭐ Dipakai untuk thumbnail & sampul'); };
/* ---------- langkah 5: suara ---------- */
ACT.crSuaraTipe = el => { CR.cur.suara.tipe = el.dataset.v; save(); crPaint(); };
ACT.crPreset = el => { CR.cur.suara.preset = el.dataset.v; save(); crPaint(); };
async function crUpload(blob, nama) {
  const c = CR.cur, info = $('#crRecInfo');
  if (blob.size > 19.5e6) { if (info) info.textContent = '⚠️ File lebih dari 20 MB. Rekam ulang atau bagi ceritanya.'; return; }
  if (info) info.textContent = `⏫ Mengunggah rekaman (${(blob.size / 1e6).toFixed(1)} MB)…`;
  const fd = new FormData(); fd.append('file', blob, nama); fd.append('nama', nama); fd.append('judul', c.rencana?.judul || c.judul);
  try {
    const base = D.settings.workerUrl.trim().replace(/\/$/, '');
    const r = await fetch(base + '/cerita/suara', { method: 'POST', headers: { 'X-Pabrik-Pin': D.settings.pabrikPin || '', 'X-License': D.settings.license || '' }, body: fd });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'gagal ' + r.status);
    c.suara.file_id = j.file_id; c.suara.nama = nama; save();
    if (info) info.textContent = '✅ Rekaman tersimpan (cadangannya juga masuk ke Telegram Anda).';
  } catch (e) { if (info) info.textContent = '⚠️ ' + e.message; }
}
ACT.crRec = async () => {
  if (CR.rec) { CR.rec.stop(); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
  catch (e) { return toast('Izinkan akses mikrofon untuk Potongin'); }
  const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 96000 } : {});
  const chunks = [], t0 = Date.now(); CR.rec = rec;
  rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  const tick = setInterval(() => { const i = $('#crRecInfo'); if (i) i.textContent = `⏺ Merekam ${fmtTs((Date.now() - t0) / 1000)} — bacakan naskah di atas.`; }, 500);
  rec.onstop = async () => {
    clearInterval(tick); stream.getTracks().forEach(t => t.stop()); CR.rec = null;
    const type = rec.mimeType || mime || 'audio/mp4', blob = new Blob(chunks, { type });
    CR.lastAudio = URL.createObjectURL(blob); crPaint();
    await crUpload(blob, `suara-${Date.now()}.${/webm/.test(type) ? 'webm' : 'm4a'}`);
  };
  rec.start(1000); crPaint();
  const btn = $('#crRecBtn'); if (btn) btn.textContent = '⏹ Selesai merekam';
};
ACT.crUpAudio = () => { let i = $('#crAudioPick'); if (!i) { i = document.createElement('input'); i.type = 'file'; i.accept = 'audio/*'; i.id = 'crAudioPick'; i.hidden = true; document.body.appendChild(i); i.addEventListener('change', () => { const f = i.files[0]; if (f) { CR.lastAudio = URL.createObjectURL(f); crPaint(); crUpload(f, f.name); } }); } i.value = ''; i.click(); };
/* ---------- langkah 6: kirim ---------- */
ACT.crKirim = async el => {
  const c = CR.cur; crGrab();
  if (!c.format.yt && !c.format.fb && !c.format.short) return toast('Pilih minimal satu hasil video');
  if (c.suara.tipe === 'rekam' && !c.suara.file_id) return toast('Rekam/unggah suara dulu di langkah 5');
  el.disabled = true; crProg('🚀 Mengirim ke Pabrik…');
  try {
    const r = await api('/cerita/kirim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ judul: c.rencana?.judul || c.judul, jenis: c.jenis, menit: c.menit, gaya: c.gaya, seed: c.seed, rencana: c.rencana, adegan: c.adegan.map((a, i) => ({ narasi: a.narasi, gambar: a.gambar, tokoh: a.tokoh, babak: a.babak, seed: crSeed(c, i), tahun: a.tahun, reaksi: a.reaksi, info: a.info })), kilo: c.kilo || 'mati', suara: { tipe: c.suara.tipe, preset: c.suara.preset, file_id: c.suara.file_id }, format: c.format, fbMenit: c.fbMenit, fbRasio: c.fbRasio, sampul: c.sampul }) });
    c.status = 'dikirim'; c.sentAt = Date.now(); save(); crProg('✅ ' + esc(r.pesan)); toast('🚀 Dikirim ke Pabrik');
  } catch (e) { crProg('⚠️ ' + esc(e.message)); } finally { el.disabled = false; }
};
