/* Amajing Notulen — perekam rapat + transkrip + subtitle + terjemahan + ringkasan + ekspor Word.
 * Semua berjalan di browser. AI: Gemini dengan API key milik pengguna (BYOK).
 * Rekaman disimpan di IndexedDB perangkat; potongan rekaman ditulis tiap 5 detik
 * supaya tidak hilang kalau HP/browser mati di tengah rapat. */
(function () {
  'use strict';
  const VERSION = '2.1.0';
  const GEM = 'https://generativelanguage.googleapis.com/v1beta/';
  const GEM_UP = 'https://generativelanguage.googleapis.com/upload/v1beta/files';

  /* ================= UTIL ================= */
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const lsSet = (k, v) => localStorage.setItem(k, JSON.stringify(v));
  let toastTimer;
  function toast(msg, type = '', ms = 3500) {
    const t = $('#toast'); t.textContent = msg; t.className = 'toast ' + type; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }
  function fmt(sec, forceH) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h || forceH ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
  }
  function parseTime(v) {
    if (typeof v === 'number') return v;
    const m = String(v || '').trim().replace(',', '.').match(/^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
    if (m) return (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
    const n = parseFloat(v); return isNaN(n) ? 0 : n;
  }
  function srtTime(sec) {
    const ms = Math.round((sec % 1) * 1000), s = Math.floor(sec);
    return `${fmt(s, true).padStart(8, '0')},${String(ms).padStart(3, '0')}`;
  }
  const fmtDate = (d) => new Date(d).toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const todayISO = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
  const safeName = (s) => String(s || 'Notulen').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[. ]+$/, '');
  const stripMd = (s) => String(s == null ? '' : s).replace(/\*\*|__|^#+\s*/gm, '').trim();
  function download(blob, name) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  function blobToB64(blob) {
    return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(blob); });
  }
  const LANG_NAMES = { id: 'Indonesia', en: 'Inggris', jv: 'Jawa', su: 'Sunda', ms: 'Melayu', zh: 'Mandarin', ja: 'Jepang', ko: 'Korea', ar: 'Arab', nl: 'Belanda', de: 'Jerman', fr: 'Prancis', es: 'Spanyol', hi: 'Hindi', th: 'Thai', vi: 'Vietnam', tl: 'Tagalog', ru: 'Rusia', pt: 'Portugis', it: 'Italia', tr: 'Turki', mad: 'Madura', ban: 'Bali', min: 'Minang', bug: 'Bugis' };
  const langName = (c) => LANG_NAMES[String(c || '').toLowerCase().split('-')[0]] || (c ? String(c).toUpperCase() : '?');

  /* ================= SETTINGS ================= */
  const S = Object.assign({ key: '', model: 'gemini-3.8-flash', models: null, target: 'Indonesia', style: 'formal', bitrate: 24000, liveSub: null, clean: true, keepRaw: true, skipSilence: false }, lsGet('notulen_settings', {}));
  const saveSettings = () => lsSet('notulen_settings', S);
  const isDemo = () => S.key.trim().toUpperCase() === 'DEMO';
  const targetCode = () => (S.target === 'Inggris' ? 'en' : 'id');
  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

  /* ================= INDEXEDDB ================= */
  let dbP;
  function db() {
    if (!dbP) dbP = new Promise((res, rej) => {
      const r = indexedDB.open('amajing-notulen', 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('rec')) d.createObjectStore('rec', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('chunks')) d.createObjectStore('chunks', { keyPath: 'k', autoIncrement: true }).createIndex('sid', 'sid');
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    return dbP;
  }
  async function tx(store, mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode); const st = t.objectStore(store); let out;
      const r = fn(st); if (r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  }
  const recPut = (rec) => tx('rec', 'readwrite', (s) => s.put(rec));
  const recGet = (id) => tx('rec', 'readonly', (s) => s.get(id));
  const recAll = () => tx('rec', 'readonly', (s) => s.getAll());
  const recDel = (id) => tx('rec', 'readwrite', (s) => s.delete(id));
  const chunkAdd = (c) => tx('chunks', 'readwrite', (s) => s.add(c));
  const chunkAll = () => tx('chunks', 'readonly', (s) => s.getAll());
  const chunkClear = () => tx('chunks', 'readwrite', (s) => s.clear());
  const kvGet = (k) => tx('kv', 'readonly', (s) => s.get(k));
  const kvSet = (k, v) => tx('kv', 'readwrite', (s) => s.put(v, k));

  /* ================= FOLDER PENYIMPANAN =================
   * Laptop & HP Android (Chrome/Edge): pengguna memilih lokasi sekali, lalu dibuat folder
   * "Amajing Notulen". Setiap rekaman = subfolder berisi audio, data.json, Word, SRT, TXT.
   * Browser tanpa dukungan (iPhone/Safari, Firefox) → disimpan di memori aplikasi. */
  const FOLDER_NAME = 'Amajing Notulen';
  const canPickFolder = typeof window.showDirectoryPicker === 'function';
  const F = { dir: null, ok: false };
  const folderActive = () => !!(F.dir && F.ok);
  async function folderInit() {
    if (!canPickFolder) return;
    F.dir = (await kvGet('dir').catch(() => null)) || null;
    if (F.dir) { try { F.ok = (await F.dir.queryPermission({ mode: 'readwrite' })) === 'granted'; } catch { F.ok = false; } }
  }
  async function pickFolder() {
    let base;
    try { base = await window.showDirectoryPicker({ id: 'amajing-notulen', mode: 'readwrite', startIn: 'documents' }); }
    catch (e) { if (e.name === 'TypeError') base = await window.showDirectoryPicker({ mode: 'readwrite' }); else throw e; }
    const dir = base.name === FOLDER_NAME ? base : await base.getDirectoryHandle(FOLDER_NAME, { create: true });
    F.dir = dir; F.ok = true;
    await kvSet('dir', dir);
    S.setupDone = true; S.parentName = base.name === FOLDER_NAME ? '' : base.name; saveSettings();
    await migrateToFolder();
    return dir;
  }
  // izin baca/tulis harus diminta dari klik pengguna
  async function ensurePerm() {
    if (!F.dir) return false;
    if (F.ok) return true;
    try { F.ok = (await F.dir.requestPermission({ mode: 'readwrite' })) === 'granted'; } catch { F.ok = false; }
    updateFolderUI();
    return F.ok;
  }
  const pad2 = (n) => String(n).padStart(2, '0');
  function dirNameFor(rec) {
    const d = new Date(rec.created);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}.${pad2(d.getMinutes())} - ${safeName(rec.title).slice(0, 60)}`;
  }
  const audioExt = (mime) => (/mp4|m4a|aac/.test(mime) ? 'm4a' : /ogg/.test(mime) ? 'ogg' : /mpeg|mp3/.test(mime) ? 'mp3' : /wav/.test(mime) ? 'wav' : 'webm');
  async function writeFile(dirH, name, data) {
    const fh = await dirH.getFileHandle(name, { create: true });
    const w = await fh.createWritable(); await w.write(data); await w.close();
  }
  async function copyDir(src, newName) {
    const dst = await F.dir.getDirectoryHandle(newName, { create: true });
    for await (const [n, h] of src.entries()) { if (h.kind === 'file') await writeFile(dst, n, await h.getFile()); }
    return dst;
  }
  async function recDir(rec, create = true) {
    if (!rec.dir) rec.dir = dirNameFor(rec);
    return F.dir.getDirectoryHandle(rec.dir, { create });
  }
  async function saveToFolder(rec, { outputs = false } = {}) {
    let d = await recDir(rec);
    // ganti nama folder mengikuti judul baru (kalau browser mendukung)
    const want = dirNameFor(rec);
    if (rec.dir !== want) {
      try {
        if (typeof d.move === 'function') { try { await d.move(want); } catch { await copyDir(d, want); await F.dir.removeEntry(rec.dir, { recursive: true }); } }
        else { await copyDir(d, want); await F.dir.removeEntry(rec.dir, { recursive: true }); }
        rec.dir = want; d = await recDir(rec);
      } catch { d = await recDir(rec); /* biarkan nama lama */ }
    }
    if (rec.audio && !rec.audioFile) { const name = 'Rekaman.' + audioExt(rec.mime); await writeFile(d, name, rec.audio); rec.audioFile = name; }
    if (rec.audioRaw && !rec.audioRawFile) { const name = 'Rekaman asli (tanpa penjernih).' + audioExt(rec.mime); await writeFile(d, name, rec.audioRaw); rec.audioRawFile = name; }
    if (rec.audioFix && !rec.audioFixFile) { const name = 'Rekaman diperbaiki.' + audioExt(rec.mimeFix); await writeFile(d, name, rec.audioFix); rec.audioFixFile = name; }
    rec.inFolder = true;
    const data = Object.assign({}, rec); delete data.audio; delete data.audioRaw; delete data.audioFix;
    await writeFile(d, 'data.json', JSON.stringify(data, null, 1));
    if (outputs && rec.tr) {
      await writeFile(d, 'Notulen Rapat.docx', buildDocx(rec, { transcript: true, translation: true, sign: false }));
      await writeFile(d, 'Subtitle - asli.srt', buildSubs(rec, 'srt-asli'));
      if (rec.tr.lang && rec.tr.lang.translated) {
        await writeFile(d, `Subtitle - ${rec.tr.target || 'Indonesia'}.srt`, buildSubs(rec, 'srt-id'));
        await writeFile(d, 'Subtitle - 2 bahasa.srt', buildSubs(rec, 'srt-dual'));
      }
      await writeFile(d, 'Transkrip.txt', rec.title + '\n\n' + transcriptText(rec));
    }
  }
  /** Simpan rekaman: ke folder pilihan (kalau aktif) + catatan ringkas di IndexedDB. */
  async function saveRec(rec, opts = {}) {
    if (folderActive()) {
      try { await saveToFolder(rec, opts); }
      catch (e) { toast('Gagal menyimpan ke folder: ' + e.message + '. Disimpan di aplikasi.', 'err', 7000); rec.inFolder = !!rec.audioFile; }
    } else if (F.dir && rec.inFolder && opts.outputs) {
      toast('Akses folder belum diizinkan — perubahan disimpan di aplikasi dulu.', '', 5000);
    }
    const copy = Object.assign({}, rec);
    if (rec.inFolder && rec.audioFile) copy.audio = null; // audio cukup ada di folder
    if (rec.inFolder && rec.audioRawFile) copy.audioRaw = null;
    if (rec.inFolder && rec.audioFixFile) copy.audioFix = null;
    await recPut(copy);
  }
  const hasRaw = (rec) => !!(rec && (rec.audioRaw || rec.audioRawFile));
  const hasFix = (rec) => !!(rec && (rec.audioFix || rec.audioFixFile));
  // Satu rekaman bisa punya 3 versi audio: 'clean' (berkas utama), 'raw' (asli tanpa penjernih), 'fix' (hasil "Perbaiki audio")
  const SLOT = { clean: ['audio', 'audioFile'], raw: ['audioRaw', 'audioRawFile'], fix: ['audioFix', 'audioFixFile'] };
  const hasSrc = (rec, src) => (src === 'fix' ? hasFix(rec) : src === 'raw' ? hasRaw(rec) : true);
  /** versi yang dipakai AI & pemutar secara bawaan */
  const srcOf = (rec) => { const w = rec.useSrc || (rec.useRaw ? 'raw' : 'clean'); return hasSrc(rec, w) ? w : 'clean'; };
  const mimeOf = (rec, src) => (src === 'fix' ? rec.mimeFix : rec.mime);
  const durOf = (rec, src) => (src === 'fix' ? rec.durationFix : src === 'raw' ? rec.durationRaw : rec.duration) || rec.duration || 0;
  function srcLabel(rec, src) {
    if (src === 'fix') return '🪄 Diperbaiki';
    if (src === 'raw') return 'Asli (tanpa penjernih)';
    return rec.voice && rec.voice.clean ? '✨ Dijernihkan saat merekam' : 'Rekaman asli';
  }
  function fillSrc(sel, rec, val) {
    $(sel).innerHTML = ['fix', 'clean', 'raw'].filter((k) => hasSrc(rec, k)).map((k) => `<option value="${k}">${srcLabel(rec, k)}</option>`).join('');
    $(sel).value = val;
  }
  async function getAudio(rec, src = 'clean') {
    const [key, fileKey] = SLOT[src];
    if (rec[key]) return rec[key];
    if (!rec.inFolder || !rec[fileKey]) throw new Error('Audio rekaman ini tidak ditemukan.');
    if (!(await ensurePerm())) throw new Error('Izinkan akses folder "Amajing Notulen" dulu.');
    const d = await recDir(rec, false);
    rec[key] = await (await d.getFileHandle(rec[fileKey])).getFile();
    return rec[key];
  }
  async function deleteRec(rec) {
    if (rec.inFolder && rec.dir && F.dir && (await ensurePerm())) {
      try { await F.dir.removeEntry(rec.dir, { recursive: true }); } catch (e) { if (e.name !== 'NotFoundError') throw e; }
    }
    await recDel(rec.id);
  }
  // pindahkan rekaman lama (yang masih di memori aplikasi) ke folder
  async function migrateToFolder() {
    const list = (await recAll().catch(() => [])).filter((r) => !r.inFolder && r.audio);
    if (!list.length) return;
    toast(`Memindahkan ${list.length} rekaman lama ke folder…`, '', 6000);
    for (const r of list) { await saveRec(r, { outputs: !!r.tr }); }
    toast(`${list.length} rekaman lama dipindahkan ke folder ${FOLDER_NAME}.`);
  }
  // baca isi folder → rekaman yang ada di folder tapi belum dikenal aplikasi ikut masuk riwayat
  async function syncFromFolder() {
    if (!folderActive()) return { missing: new Set() };
    const known = new Map((await recAll().catch(() => [])).map((r) => [r.id, r]));
    const seen = new Set();
    for await (const [name, h] of F.dir.entries()) {
      if (h.kind !== 'directory') continue;
      try {
        const data = JSON.parse(await (await (await h.getFileHandle('data.json')).getFile()).text());
        if (!data.id) continue;
        seen.add(data.id);
        const k = known.get(data.id);
        if (!k || k.dir !== name) { data.dir = name; data.inFolder = true; data.audio = null; data.audioRaw = null; data.audioFix = null; await recPut(data); }
      } catch { /* bukan folder rekaman */ }
    }
    const missing = new Set([...known.values()].filter((r) => r.inFolder && !seen.has(r.id)).map((r) => r.id));
    return { missing };
  }

  /* ================= NAVIGASI ================= */
  function go(view) {
    $$('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
    $$('.view').forEach((v) => { v.hidden = v.id !== 'view-' + view; });
    if (view === 'riwayat') renderHistory();
    window.scrollTo({ top: 0 });
  }
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => go(b.dataset.view)));
  document.addEventListener('click', (e) => {
    const g = e.target.closest('[data-goto]'); if (g) { e.preventDefault(); go(g.dataset.goto); }
    const o = e.target.closest('[data-open-settings]'); if (o) { e.preventDefault(); openSettings(); }
  });
  function subGo(name) {
    $$('.subtabs button').forEach((b) => b.classList.toggle('on', b.dataset.sub === name));
    $$('.sub').forEach((s) => { s.hidden = s.id !== 'sub-' + name; });
  }
  $$('.subtabs button').forEach((b) => b.addEventListener('click', () => subGo(b.dataset.sub)));

  /* ================= PENGATURAN ================= */
  function openSettings() {
    $('#sKey').value = S.key; $('#sTarget').value = S.target; $('#sStyle').value = S.style; $('#sBitrate').value = String(S.bitrate);
    fillModels(); $('#settingsBg').hidden = false;
  }
  function closeSettings() {
    S.key = $('#sKey').value.trim(); S.target = $('#sTarget').value; S.style = $('#sStyle').value;
    S.bitrate = +$('#sBitrate').value; if ($('#sModel').value) S.model = $('#sModel').value;
    saveSettings(); $('#settingsBg').hidden = true; checkKey();
  }
  function fillModels() {
    const list = S.models || FALLBACK;
    const all = [...new Set([S.model, ...list])];
    $('#sModel').innerHTML = all.map((m) => `<option ${m === S.model ? 'selected' : ''}>${esc(m)}</option>`).join('');
  }
  $('#btnSettings').onclick = openSettings;
  $('#setClose').onclick = closeSettings;
  $('#settingsBg').addEventListener('click', (e) => { if (e.target.id === 'settingsBg') closeSettings(); });
  $('#sKeyShow').onclick = () => { const i = $('#sKey'); i.type = i.type === 'password' ? 'text' : 'password'; };
  $('#sTest').onclick = async () => {
    S.key = $('#sKey').value.trim(); saveSettings();
    const out = $('#sTestOut');
    if (isDemo()) { out.textContent = '✅ Mode DEMO aktif (hasil contoh, tanpa AI).'; return; }
    out.textContent = 'Mengecek…';
    try { await loadModels(); fillModels(); out.textContent = `✅ Key valid. ${S.models.length} model tersedia.`; }
    catch (e) { out.textContent = '❌ ' + friendlyError(e); }
  };
  function checkKey() { $('#keyWarn').hidden = !!S.key; }
  $('#ver').textContent = VERSION;

  /* ================= GEMINI ================= */
  const FALLBACK = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.5-flash', 'gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest', 'gemini-2.5-flash'];

  async function gFetch(url, body, signal, timeoutMs = 180000, method) {
    const to = AbortSignal.timeout(timeoutMs);
    const sig = signal && AbortSignal.any ? AbortSignal.any([signal, to]) : to;
    let r;
    try {
      r = await fetch(/^https:/.test(url) ? url : GEM + url, {
        method: method || (body ? 'POST' : 'GET'), signal: sig,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.key.trim() },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      if (to.aborted && !(signal && signal.aborted)) { const e = new Error('Server Gemini terlalu lama merespons.'); e.status = 504; throw e; }
      throw err;
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error((j.error && j.error.message) || 'HTTP ' + r.status); e.status = r.status;
      const ri = ((j.error && j.error.details) || []).find((d) => d.retryDelay); if (ri) e.retryMs = parseFloat(ri.retryDelay) * 1000;
      throw e;
    }
    return j;
  }
  async function loadModels() {
    const j = await gFetch('models?pageSize=1000');
    const names = (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => m.name.replace('models/', ''));
    S.models = names.filter((n) => /^gemini-[\d.]+-(flash|pro)|^gemini-(flash|pro|flash-lite)-latest$/.test(n) && !/tts|image|embedding|live|robotics|computer|customtools|nano/i.test(n));
    if (!S.models.includes(S.model)) S.model = FALLBACK.find((n) => S.models.includes(n)) || S.models[0] || S.model;
    saveSettings();
    return S.models;
  }
  async function withModels(fn, label, signal) {
    if (!S.models) { try { await loadModels(); } catch (e) { if (e.status === 400 || e.status === 403) throw e; } }
    const avail = S.models;
    const list = [...new Set([S.model, ...FALLBACK])].filter((m) => !avail || avail.includes(m));
    let lastErr;
    for (let mi = 0; mi < list.length; mi++) {
      const model = list[mi];
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (signal && signal.aborted) throw new DOMException('Dibatalkan', 'AbortError');
        try {
          const out = await fn(model);
          if (mi > 0) { S.model = model; saveSettings(); }
          return out;
        } catch (e) {
          lastErr = e;
          if (e.name === 'AbortError') throw e;
          const switchable = [404, 429, 500, 503, 504].includes(e.status);
          if (!switchable) throw e;
          if (attempt === 1 && (e.status === 500 || e.status === 504 || (e.status === 429 && e.retryMs && e.retryMs <= 30000))) {
            const wait = e.retryMs || 4000;
            toast(`${label} sibuk, mencoba lagi dalam ${Math.round(wait / 1000)} dtk…`, '', wait); await sleep(wait); continue;
          }
          if (mi < list.length - 1) toast(`${label}: ${model} ${e.status === 429 ? 'kena limit' : e.status === 404 ? 'tidak tersedia' : 'sibuk'}, mencoba ${list[mi + 1]}…`, '', 4000);
          break;
        }
      }
    }
    throw lastErr || new Error('Tidak ada model yang tersedia.');
  }
  function friendlyError(e) {
    const m = (e && e.message) || String(e);
    if (e && e.name === 'AbortError') return 'Dibatalkan.';
    if (/API key not valid|API_KEY_INVALID/i.test(m)) return 'API key tidak valid. Cek lagi di Pengaturan.';
    if ((e && e.status === 429) || /quota|exhausted/i.test(m)) return 'Kuota/limit Gemini habis untuk sementara. Tunggu 1 menit lalu coba lagi.';
    if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return 'Koneksi gagal. Cek internet kamu.';
    if (/not found|is not supported/i.test(m)) return 'Model tidak tersedia untuk key ini. Klik "Tes key & muat model" di Pengaturan.';
    return m;
  }
  async function genJSON(parts, schema, { label, signal, timeout = 600000, maxTokens = 65536 }) {
    const j = await withModels(async (model) => {
      const body = {
        contents: [{ role: 'user', parts }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.2, maxOutputTokens: maxTokens },
      };
      if (/^gemini-([3-9]|flash|pro)/.test(model) && !/lite/.test(model)) body.generationConfig.thinkingConfig = { thinkingLevel: 'low' };
      try { return await gFetch(`models/${model}:generateContent`, body, signal, timeout); }
      catch (e) {
        if (e.status === 400 && /thinking/i.test(e.message)) { delete body.generationConfig.thinkingConfig; return gFetch(`models/${model}:generateContent`, body, signal, timeout); }
        throw e;
      }
    }, label, signal);
    const cand = (j.candidates || [])[0] || {};
    const txt = ((cand.content && cand.content.parts) || []).filter((p) => !p.thought).map((p) => p.text || '').join('').replace(/^```(?:json)?\s*|\s*```$/g, '');
    if (!txt) throw new Error(cand.finishReason === 'SAFETY' ? 'AI menolak memproses audio ini (filter keamanan).' : 'AI tidak mengembalikan hasil. Coba proses ulang.');
    try { return JSON.parse(txt); }
    catch {
      // keluaran terpotong (terlalu panjang) → selamatkan segmen yang sudah utuh
      const cut = txt.lastIndexOf('},');
      if (cut > 0) { try { return JSON.parse(txt.slice(0, cut + 1) + ']}'); } catch { /* lanjut */ } }
      throw new Error('Hasil AI tidak lengkap. Coba proses ulang.');
    }
  }

  /* ---- unggah audio besar lewat File API ---- */
  async function uploadFile(blob, mime, signal) {
    const start = await fetch(GEM_UP, {
      method: 'POST', signal,
      headers: {
        'x-goog-api-key': S.key.trim(), 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(blob.size), 'X-Goog-Upload-Header-Content-Type': mime, 'Content-Type': 'application/json',
      },
      body: JSON.stringify({ file: { display_name: 'rekaman-rapat' } }),
    });
    let fileObj;
    const upUrl = start.headers.get('x-goog-upload-url');
    if (start.ok && upUrl) {
      const r = await fetch(upUrl, { method: 'POST', signal, headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' }, body: blob });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error((j.error && j.error.message) || 'Unggah gagal (HTTP ' + r.status + ')'); e.status = r.status; throw e; }
      fileObj = j.file;
    } else {
      // cadangan: unggah multipart sekali jalan
      const b = 'notulen' + Math.random().toString(36).slice(2);
      const body = new Blob([
        `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ file: { display_name: 'rekaman-rapat' } })}\r\n--${b}\r\nContent-Type: ${mime}\r\n\r\n`,
        blob, `\r\n--${b}--`]);
      const r = await fetch(GEM_UP, { method: 'POST', signal, headers: { 'x-goog-api-key': S.key.trim(), 'X-Goog-Upload-Protocol': 'multipart', 'Content-Type': 'multipart/related; boundary=' + b }, body });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error((j.error && j.error.message) || 'Unggah gagal (HTTP ' + r.status + ')'); e.status = r.status; throw e; }
      fileObj = j.file;
    }
    for (let i = 0; i < 90 && fileObj.state === 'PROCESSING'; i++) {
      await sleep(2000); fileObj = await gFetch(fileObj.name, null, signal, 30000);
    }
    if (fileObj.state === 'FAILED') throw new Error('Google gagal membaca file audio ini.');
    return fileObj;
  }

  /* ---- konversi cadangan ke WAV 16 kHz mono (kalau format asli ditolak) ---- */
  async function toWav16k(blob) {
    const buf = await blob.arrayBuffer();
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const tmp = new (window.AudioContext || window.webkitAudioContext)();
    const decoded = await tmp.decodeAudioData(buf); tmp.close();
    const off = new Ctx(1, Math.ceil(decoded.duration * 16000), 16000);
    const src = off.createBufferSource(); src.buffer = decoded; src.connect(off.destination); src.start();
    const out = (await off.startRendering()).getChannelData(0);
    const view = new DataView(new ArrayBuffer(44 + out.length * 2));
    const w = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); view.setUint32(4, 36 + out.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
    view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); w(36, 'data'); view.setUint32(40, out.length * 2, true);
    for (let i = 0; i < out.length; i++) { const s = Math.max(-1, Math.min(1, out[i])); view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
    return new Blob([view.buffer], { type: 'audio/wav' });
  }
  function geminiMime(mime) {
    const m = String(mime || '').split(';')[0].toLowerCase();
    if (m === 'video/webm') return 'audio/webm';
    if (m === 'audio/x-m4a' || m === 'audio/m4a') return 'audio/mp4';
    if (m === 'audio/mpeg3' || m === 'audio/x-mp3') return 'audio/mpeg';
    if (m === 'audio/x-wav' || m === 'audio/wave') return 'audio/wav';
    return m || 'audio/webm';
  }

  /* ================= PROMPT ================= */
  const TR_SCHEMA = {
    type: 'OBJECT',
    properties: {
      bahasa_utama: { type: 'STRING', description: 'kode ISO 639-1 bahasa yang paling banyak dipakai' },
      segmen: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            mulai: { type: 'STRING', description: 'MM:SS atau H:MM:SS dari awal audio' },
            selesai: { type: 'STRING' },
            pembicara: { type: 'STRING' },
            teks: { type: 'STRING' },
            bahasa: { type: 'STRING', description: 'kode ISO 639-1, mis. id, en, jv' },
            terjemahan: { type: 'STRING' },
          },
          required: ['mulai', 'selesai', 'pembicara', 'teks', 'bahasa', 'terjemahan'],
        },
      },
    },
    required: ['bahasa_utama', 'segmen'],
  };
  function transcribePrompt(rec, win, knownSpeakers) {
    const tgt = S.target, tc = targetCode();
    const m = rec.meta || {};
    return [
      'Kamu adalah transkriptor dan penerjemah profesional untuk notulen rapat.',
      win ? `PENTING: transkripsikan HANYA bagian audio dari ${fmt(win[0], true)} sampai ${fmt(win[1], true)}. Waktu mulai/selesai tetap dihitung dari awal audio (bukan dari awal bagian).` : 'Transkripsikan seluruh audio dari awal sampai akhir, jangan ada bagian yang dilewati.',
      '',
      'Aturan:',
      '1. Tulis apa yang diucapkan (verbatim bersih): buang "eee", "emm", gagap dan pengulangan kata yang tidak bermakna, tetapi jangan meringkas atau mengubah isi.',
      '2. Pecah menjadi segmen pendek yang cocok untuk subtitle: 1–2 kalimat, maksimal ±12 detik dan ±20 kata per segmen. Segmen baru setiap ganti pembicara.',
      '3. "mulai" dan "selesai" = waktu akurat ucapan tersebut (format MM:SS atau H:MM:SS).',
      '4. "pembicara": pakai "Pembicara 1", "Pembicara 2", dst. secara konsisten berdasarkan suara. Jika seseorang jelas memperkenalkan diri atau dipanggil namanya, pakai nama itu.',
      knownSpeakers && knownSpeakers.length ? `   Label pembicara yang sudah dipakai di bagian sebelumnya: ${knownSpeakers.join(', ')}. Pakai label yang sama untuk suara yang sama.` : '',
      '5. "teks" ditulis dalam BAHASA ASLI yang diucapkan (jangan diterjemahkan), dengan ejaan, huruf kapital, dan tanda baca yang benar. Nama orang, merek, dan istilah ditulis dengan kapitalisasi yang benar.',
      `6. "bahasa" = kode ISO 639-1 bahasa segmen itu (id, en, jv, su, zh, dst.). Bahasa daerah dihitung sebagai bahasa sendiri.`,
      `7. "terjemahan" = terjemahan natural ke Bahasa ${tgt} yang baik dan benar. Jika segmen sudah berbahasa ${tgt} (kode ${tc}), isi "terjemahan" dengan string kosong "". Campuran bahasa (code-mixing) yang sebagian besar ${tgt} tidak perlu diterjemahkan.`,
      '8. Jika ada bagian yang tidak terdengar jelas, tulis [tidak jelas]. Jangan mengarang.',
      '9. Abaikan bagian hening panjang; jangan buat segmen kosong.',
      m.context ? `\nKonteks rapat (untuk membantu ejaan nama & istilah): ${m.context}` : '',
      m.people ? `Peserta yang diketahui: ${m.people}` : '',
    ].filter((x) => x !== '').join('\n');
  }

  const SUM_SCHEMA = {
    type: 'OBJECT',
    properties: {
      judul: { type: 'STRING' },
      ringkasan_umum: { type: 'STRING' },
      peserta: { type: 'ARRAY', items: { type: 'STRING' } },
      agenda: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            judul: { type: 'STRING' }, mulai: { type: 'STRING' }, uraian: { type: 'STRING' },
            poin: { type: 'ARRAY', items: { type: 'STRING' } },
            keputusan: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: ['judul', 'uraian', 'poin'],
        },
      },
      keputusan: { type: 'ARRAY', items: { type: 'STRING' } },
      tindak_lanjut: {
        type: 'ARRAY',
        items: { type: 'OBJECT', properties: { tugas: { type: 'STRING' }, pic: { type: 'STRING' }, tenggat: { type: 'STRING' } }, required: ['tugas', 'pic', 'tenggat'] },
      },
      catatan: { type: 'ARRAY', items: { type: 'STRING' } },
    },
    required: ['judul', 'ringkasan_umum', 'peserta', 'agenda', 'keputusan', 'tindak_lanjut', 'catatan'],
  };
  function summaryPrompt(rec, transcriptText) {
    const tgt = S.target;
    const style = {
      formal: 'Gaya notulen resmi kantor/instansi: kalimat baku, lengkap, dan netral.',
      ringkas: 'Gaya ringkas: uraian tiap agenda cukup 1–2 kalimat, poin-poin padat.',
      detail: 'Gaya detail: uraian tiap agenda 1–2 paragraf, catat argumen, angka, dan alasan penting.',
    }[S.style] || '';
    const m = rec.meta || {};
    return [
      `Kamu adalah notulis rapat profesional. Buat notulen rapat dalam Bahasa ${tgt} dari transkrip di bawah.`,
      style,
      '',
      'Aturan penulisan:',
      `- Bahasa ${tgt} baku${tgt === 'Indonesia' ? ' sesuai EYD/PUEBI' : ''}. Setiap kalimat diawali huruf kapital dan diakhiri tanda titik.`,
      '- "judul" dan judul agenda memakai Huruf Kapital di Awal Setiap Kata, kecuali kata tugas (dan, di, ke, dari, yang, untuk, dengan, atau, pada).',
      '- Nama orang, jabatan, merek, dan singkatan ditulis dengan kapitalisasi yang benar.',
      '- JANGAN memakai markdown (tanpa **, #, atau tanda bintang). JANGAN menulis nomor di depan judul agenda/poin (penomoran dibuat otomatis).',
      '- "ringkasan_umum": 1–3 paragraf (pisahkan paragraf dengan baris baru) berisi tujuan rapat dan hasil utamanya.',
      '- "agenda": urutkan sesuai jalannya rapat. Tiap agenda = satu sub-pembahasan rapat; "mulai" = waktu agenda dimulai (MM:SS); "uraian" = paragraf penjelasan; "poin" = poin-poin penting; "keputusan" = keputusan khusus agenda itu (boleh kosong).',
      '- "keputusan": daftar semua keputusan/kesepakatan rapat.',
      '- "tindak_lanjut": tugas konkret. Jika PIC atau tenggat tidak disebut, isi "-". Jangan mengarang nama atau tanggal.',
      '- "peserta": nama peserta yang terdengar/disebut (pakai label pembicara jika nama tidak diketahui).',
      '- "catatan": hal lain yang perlu dicatat (boleh kosong).',
      '- Hanya tulis informasi yang benar-benar ada di transkrip.',
      m.title ? `\nJudul rapat dari pengguna: ${m.title} (pakai judul ini).` : '',
      m.people ? `Peserta yang diketahui: ${m.people}` : '',
      m.context ? `Konteks: ${m.context}` : '',
      '',
      '=== TRANSKRIP ===',
      transcriptText,
    ].filter((x) => x !== '').join('\n');
  }

  /* ================= PEREKAM ================= */
  const R = {
    mr: null, mr2: null, stream: null, chunks: [], chunks2: [], sid: null, mime: '', t0: 0, acc: 0, timerId: 0, ctx: null, an: null, raf: 0, wake: null, sr: null, levels: [],
    userPaused: false, autoPaused: false, skipped: 0, skipT0: 0, lastVoice: 0, chain: null, stats: null, cleanOn: false, rnnoise: false, pendingStops: 0,
  };
  const SKIP_DELAY = 0.3; // detik: audio ditunda sedikit agar awal kalimat tidak terpotong saat lanjut dari hening
  function pickMime() {
    // Opus mono 24 kbps (±11 MB/jam). Cadangan: AAC di MP4 (Safari/iPhone).
    const c = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm'];
    return c.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) || '';
  }
  const codecLabel = (mime) => (/opus/i.test(mime) ? 'Opus' : /mp4|aac|m4a/i.test(mime) ? 'AAC' : /mpeg|mp3/i.test(mime) ? 'MP3' : /webm/i.test(mime) ? 'WebM' : /wav/i.test(mime) ? 'WAV' : (mime || '?'));
  const mbPerHour = (size, sec) => (sec > 0 ? (size / sec) * 3600 / 1048576 : 0);
  const elapsed = () => R.acc + (R.mr && !R.userPaused ? (performance.now() - R.t0) / 1000 : 0);
  const skippedNow = () => R.skipped + (R.autoPaused ? (performance.now() - R.skipT0) / 1000 : 0);
  function endAutoPause() {
    if (!R.autoPaused) return;
    R.skipped += (performance.now() - R.skipT0) / 1000; R.autoPaused = false;
  }
  // dipanggil ±20×/detik oleh worklet penguat: level, boost, dan "ada suara / hening"
  function onVoiceStats(d) {
    R.stats = d;
    if (!S.skipSilence || !R.mr || R.userPaused || R.mr.state === 'inactive') return;
    const now = performance.now();
    if (d.speech) {
      R.lastVoice = now;
      if (R.autoPaused) { R.mr.resume(); endAutoPause(); }
    } else if (!R.autoPaused && R.mr.state === 'recording' && now - R.lastVoice > (0.55 + SKIP_DELAY) * 1000) {
      R.mr.pause(); R.autoPaused = true; R.skipT0 = now; // sisakan ±1 detik hening
    }
  }
  function recStatusText() {
    if (R.userPaused) return 'Dijeda';
    let t = R.autoPaused ? '⏩ Hening — dilewati' : '● Merekam…';
    if (R.cleanOn) {
      t += ' · ✨ Penjernih ' + (R.rnnoise ? 'aktif' : 'aktif (tanpa peredam noise)');
      if (R.stats) t += ` · boost ${R.stats.gainDb >= 0 ? '+' : ''}${Math.round(R.stats.gainDb)} dB`;
    }
    if (S.skipSilence && R.cleanOn && skippedNow() >= 1) t += ` · hening dilewati ${fmt(skippedNow())}`;
    return t;
  }
  function setRecUI(state) {
    const card = $('.rec-card');
    card.classList.toggle('recording', state === 'recording');
    card.classList.toggle('paused', state === 'paused');
    $('#btnPause').disabled = state === 'idle'; $('#btnStop').disabled = state === 'idle';
    $('#btnPause').textContent = state === 'paused' ? '▶' : '⏸';
    $('#btnPause').setAttribute('aria-label', state === 'paused' ? 'Lanjutkan' : 'Jeda');
    $('#btnRec').setAttribute('aria-label', state === 'idle' ? 'Mulai rekam' : 'Selesai');
    $('#recState').textContent = { idle: 'Siap merekam', recording: '● Merekam…', paused: 'Dijeda' }[state];
    $('#fileIn').disabled = state !== 'idle';
    ['#optClean', '#optRaw', '#optSkip'].forEach((s) => { $(s).disabled = state !== 'idle'; });
    if (state === 'idle') syncVoiceOpts();
  }

  async function startRec() {
    if (F.dir && !F.ok) await ensurePerm(); // minta izin folder selagi masih ada klik pengguna
    if (!window.MediaRecorder || !navigator.mediaDevices) { toast('Browser ini tidak mendukung perekaman. Pakai Chrome/Edge/Safari terbaru.', 'err', 6000); return; }
    const wantClean = S.clean !== false && !!window.AudioWorkletNode && !!window.VoiceChain;
    // Penjernih ON → matikan pemrosesan bawaan browser supaya tidak dobel (kita pakai RNNoise + penguat sendiri)
    const audio = wantClean
      ? { channelCount: 1, sampleRate: 48000, echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      : { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    try {
      R.stream = await navigator.mediaDevices.getUserMedia({ audio });
    } catch (e) {
      toast(e.name === 'NotAllowedError' ? 'Izin mikrofon ditolak. Izinkan mikrofon di pengaturan browser.' : 'Mikrofon tidak bisa dibuka: ' + e.message, 'err', 7000);
      return;
    }
    R.chunks = []; R.chunks2 = []; R.sid = 'r' + Date.now(); R.acc = 0; R.levels = [];
    R.userPaused = false; R.autoPaused = false; R.skipped = 0; R.stats = null; R.cleanOn = false; R.rnnoise = false; R.chain = null;
    let recStream = R.stream;
    try {
      try { R.ctx = new AudioContext({ sampleRate: 48000 }); } catch { R.ctx = new (window.AudioContext || window.webkitAudioContext)(); }
      await R.ctx.resume().catch(() => {});
      const src = R.ctx.createMediaStreamSource(R.stream);
      R.an = R.ctx.createAnalyser(); R.an.fftSize = 1024;
      if (wantClean) {
        try {
          R.chain = await VoiceChain.build(R.ctx, src, { onStats: onVoiceStats });
          const dest = R.ctx.createMediaStreamDestination(); dest.channelCount = 1; dest.channelCountMode = 'explicit';
          let tail = R.chain.output;
          if (S.skipSilence) { const delay = new DelayNode(R.ctx, { maxDelayTime: 1, delayTime: SKIP_DELAY }); tail.connect(delay); tail = delay; }
          tail.connect(dest);
          R.chain.output.connect(R.an);
          recStream = dest.stream; R.cleanOn = true; R.rnnoise = R.chain.rnnoise;
          if (!R.rnnoise) toast('Peredam noise (RNNoise) tidak bisa jalan di browser ini; filter & penguat suara tetap aktif.', '', 6000);
        } catch (e) {
          console.warn(e); toast('Penjernih suara gagal dimulai — merekam tanpa penjernih. (' + e.message + ')', 'err', 7000);
        }
      }
      if (!R.cleanOn) src.connect(R.an);
      drawMeter();
    } catch (e) { console.warn('meter/penjernih', e); }

    R.mime = pickMime();
    const opts = Object.assign({ audioBitsPerSecond: S.bitrate }, R.mime ? { mimeType: R.mime } : {});
    R.mr = new MediaRecorder(recStream, opts);
    R.mime = R.mr.mimeType || R.mime || 'audio/webm';
    R.mr.ondataavailable = (e) => {
      if (!e.data || !e.data.size) return;
      R.chunks.push(e.data);
      chunkAdd({ sid: R.sid, i: R.chunks.length, blob: e.data, mime: R.mime, sec: Math.round(elapsed() - skippedNow()) }).catch(() => {});
    };
    R.pendingStops = 1;
    R.mr.onstop = onRecorderStopped;
    // "Simpan juga rekaman asli" (tanpa penjernih) untuk perbandingan
    R.mr2 = null;
    if (R.cleanOn && S.keepRaw) {
      R.mr2 = new MediaRecorder(R.stream, opts);
      R.mr2.ondataavailable = (e) => { if (e.data && e.data.size) R.chunks2.push(e.data); };
      R.mr2.onstop = onRecorderStopped; R.pendingStops = 2;
      R.mr2.start(5000);
    }
    R.mr.start(5000);
    R.t0 = performance.now(); R.lastVoice = R.t0;
    R.timerId = setInterval(() => { $('#timer').textContent = fmt(elapsed()); if (!R.userPaused) $('#recState').textContent = recStatusText(); }, 250);
    // layar tetap menyala
    requestWake();
    if ($('#liveSub').checked) startLive();
    setRecUI('recording');
    $('#metaCard').hidden = true;
  }
  function pauseRec() {
    if (!R.mr || R.mr.state === 'inactive') return;
    if (!R.userPaused) {
      R.acc = elapsed(); R.userPaused = true;
      if (R.autoPaused) endAutoPause(); else R.mr.pause();
      if (R.mr2 && R.mr2.state === 'recording') R.mr2.pause();
      stopLive(); setRecUI('paused');
    } else {
      R.t0 = performance.now(); R.lastVoice = R.t0; R.userPaused = false;
      R.mr.resume(); if (R.mr2 && R.mr2.state === 'paused') R.mr2.resume();
      if ($('#liveSub').checked) startLive(); setRecUI('recording');
    }
  }
  function stopRec() {
    if (!R.mr || R.mr.state === 'inactive') return;
    R.acc = elapsed(); endAutoPause();
    R.mr.stop(); if (R.mr2 && R.mr2.state !== 'inactive') R.mr2.stop();
  }
  function onRecorderStopped() { if (--R.pendingStops <= 0) finishRec(); }
  async function finishRec() {
    clearInterval(R.timerId); cancelAnimationFrame(R.raf); stopLive();
    R.stream.getTracks().forEach((t) => t.stop());
    if (R.chain) R.chain.destroy();
    if (R.ctx) R.ctx.close().catch(() => {});
    releaseWake();
    const wall = R.acc, duration = Math.max(0, R.acc - R.skipped); // durasi file (hening yang dilewati tidak ikut)
    const blob = new Blob(R.chunks, { type: R.mime });
    const raw = R.mr2 && R.chunks2.length ? new Blob(R.chunks2, { type: R.mime }) : null;
    R.mr = null; R.mr2 = null;
    setRecUI('idle');
    const now = new Date();
    const rec = {
      id: R.sid, created: now.getTime(), title: 'Rekaman ' + now.toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
      duration, mime: R.mime, audio: blob, size: blob.size, status: 'baru', meta: { date: todayISO() }, live: $('#liveFinal').textContent.trim(),
      voice: { clean: R.cleanOn, rnnoise: R.rnnoise, skipSilence: !!(S.skipSilence && R.cleanOn), skippedSec: Math.round(R.skipped), wallSec: Math.round(wall), bitrate: S.bitrate },
    };
    if (raw) { rec.audioRaw = raw; rec.sizeRaw = raw.size; rec.durationRaw = wall; }
    await saveRec(rec);
    await chunkClear().catch(() => {});
    showPending(rec);
    toast(`Rekaman tersimpan (${fmt(duration)}) · ${codecLabel(R.mime)} · ±${mbPerHour(blob.size, duration).toFixed(1)} MB/jam`, '', 6000);
  }
  function drawMeter() {
    const cv = $('#meter'), g = cv.getContext('2d');
    const data = new Uint8Array(R.an.fftSize);
    const loop = () => {
      R.raf = requestAnimationFrame(loop);
      R.an.getByteTimeDomainData(data);
      let peak = 0; for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i] - 128));
      const paused = R.mr && R.mr.state === 'paused';
      R.levels.push(paused ? 0 : Math.min(1, peak / 70)); if (R.levels.length > 120) R.levels.shift();
      g.clearRect(0, 0, cv.width, cv.height);
      const bw = cv.width / 120;
      R.levels.forEach((v, i) => {
        const h = Math.max(2, v * cv.height * 0.95);
        g.fillStyle = v > 0.85 ? '#ff5a5f' : '#5aa9ff';
        g.fillRect(i * bw + 1, (cv.height - h) / 2, bw - 2, h);
      });
    };
    loop();
  }
  async function requestWake() {
    try { if ('wakeLock' in navigator) R.wake = await navigator.wakeLock.request('screen'); } catch { /* tidak didukung */ }
  }
  function releaseWake() { try { R.wake && R.wake.release(); } catch { /* */ } R.wake = null; }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && R.mr && R.mr.state !== 'inactive') requestWake();
  });
  window.addEventListener('beforeunload', (e) => { if (R.mr && R.mr.state !== 'inactive') { e.preventDefault(); e.returnValue = ''; } });

  $('#btnRec').onclick = () => (R.mr ? stopRec() : startRec());
  $('#btnPause').onclick = pauseRec;
  $('#btnStop').onclick = stopRec;

  /* ---- subtitle langsung (Web Speech API, perkiraan) ---- */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { $('#liveSub').closest('label').hidden = true; }
  else {
    $('#liveSub').checked = S.liveSub == null ? !isMobile : S.liveSub;
    $('#liveSub').onchange = () => {
      S.liveSub = $('#liveSub').checked; saveSettings();
      $('#liveHint').hidden = !S.liveSub;
      if (R.mr && R.mr.state === 'recording') (S.liveSub ? startLive() : stopLive());
    };
    $('#liveHint').hidden = !$('#liveSub').checked;
  }
  function startLive() {
    if (!SR || R.sr) return;
    const sr = new SR(); R.sr = sr;
    sr.lang = $('#liveLang').value; sr.continuous = true; sr.interimResults = true;
    $('#liveBox').hidden = false;
    sr.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) { const f = $('#liveFinal'); f.textContent = (f.textContent + ' ' + t.trim()).trim().slice(-4000); }
        else interim += t;
      }
      $('#liveInterim').textContent = interim;
      const box = $('#liveBox'); box.scrollTop = box.scrollHeight;
    };
    sr.onerror = (e) => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { toast('Subtitle langsung tidak diizinkan di browser ini.', 'err'); stopLive(); } };
    sr.onend = () => { if (R.sr === sr && R.mr && R.mr.state === 'recording') { try { sr.start(); } catch { /* */ } } };
    try { sr.start(); } catch { /* */ }
  }
  function stopLive() { const sr = R.sr; R.sr = null; if (sr) { try { sr.stop(); } catch { /* */ } } $('#liveInterim').textContent = ''; }
  $('#liveLang').onchange = () => { if (R.sr) { stopLive(); startLive(); } };

  /* ---- pulihkan rekaman yang terputus ---- */
  async function checkRecovery() {
    const chunks = await chunkAll().catch(() => []);
    if (!chunks.length) return;
    const sec = Math.max(...chunks.map((c) => c.sec || 0));
    $('#recoverInfo').textContent = `${chunks.length} potongan, ±${fmt(sec)} — kemungkinan browser tertutup saat merekam.`;
    $('#recoverCard').hidden = false;
    $('#btnRecover').onclick = async () => {
      const bySid = {}; chunks.forEach((c) => { (bySid[c.sid] = bySid[c.sid] || []).push(c); });
      let last;
      for (const [sid, list] of Object.entries(bySid)) {
        list.sort((a, b) => a.i - b.i);
        const blob = new Blob(list.map((c) => c.blob), { type: list[0].mime });
        const ts = +sid.slice(1) || Date.now();
        last = { id: sid, created: ts, title: 'Rekaman dipulihkan ' + new Date(ts).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), duration: Math.max(...list.map((c) => c.sec || 0)), mime: list[0].mime, audio: blob, size: blob.size, status: 'baru', meta: { date: todayISO() } };
        await saveRec(last);
      }
      await chunkClear(); $('#recoverCard').hidden = true;
      toast('Rekaman berhasil dipulihkan.'); if (last) showPending(last);
    };
    $('#btnDiscard').onclick = async () => {
      if (!confirm('Buang rekaman yang belum tersimpan ini? Tidak bisa dibatalkan.')) return;
      await chunkClear(); $('#recoverCard').hidden = true;
    };
  }

  /* ---- file dari perangkat ---- */
  function mediaDuration(blob) {
    return new Promise((res) => {
      const a = document.createElement('audio'); a.preload = 'metadata'; a.src = URL.createObjectURL(blob);
      const done = (d) => { URL.revokeObjectURL(a.src); res(isFinite(d) ? d : 0); };
      a.onloadedmetadata = () => {
        if (isFinite(a.duration)) return done(a.duration);
        a.ontimeupdate = () => { a.ontimeupdate = null; done(a.duration); };
        a.currentTime = 1e101;
      };
      a.onerror = () => done(0);
      setTimeout(() => done(a.duration), 8000);
    });
  }
  $('#fileIn').onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    if (f.size > 1.9e9) { toast('File terlalu besar (maks ±1,9 GB).', 'err'); return; }
    const duration = await mediaDuration(f);
    const rec = {
      id: 'f' + Date.now(), created: Date.now(), title: f.name.replace(/\.[^.]+$/, ''), duration, mime: f.type || 'audio/mpeg',
      audio: f, size: f.size, status: 'baru', meta: { date: todayISO() },
    };
    await saveRec(rec); showPending(rec);
  };

  /* ---- kartu detail sebelum diproses ---- */
  let current = null;
  const audioUrls = {};
  async function loadAudioInto(rec, sel, src = 'clean') {
    if (audioUrls[sel]) URL.revokeObjectURL(audioUrls[sel]);
    audioUrls[sel] = ''; $(sel).removeAttribute('src');
    try { audioUrls[sel] = URL.createObjectURL(await getAudio(rec, src)); if (current === rec) $(sel).src = audioUrls[sel]; }
    catch (e) { toast(friendlyError(e), 'err', 6000); }
  }
  function voiceInfo(rec) {
    const v = rec.voice || {};
    const parts = [codecLabel(rec.mime) + (v.bitrate ? ` ${Math.round(v.bitrate / 1000)} kbps mono` : ''), `${(rec.size / 1048576).toFixed(1)} MB`, `±${mbPerHour(rec.size, rec.duration).toFixed(1)} MB/jam`];
    if (v.clean) parts.push('✨ penjernih' + (v.rnnoise ? ' + RNNoise' : ''));
    if (v.skipSilence && v.skippedSec >= 1) parts.push(`hening dilewati ${fmt(v.skippedSec)}`);
    if (hasRaw(rec)) parts.push(`asli ${((rec.sizeRaw || 0) / 1048576).toFixed(1)} MB`);
    if (hasFix(rec)) parts.push(`🪄 diperbaiki ${((rec.sizeFix || 0) / 1048576).toFixed(1)} MB`);
    return parts.join(' · ');
  }
  function showPending(rec) {
    current = rec;
    const m = rec.meta || {};
    $('#mTitle').value = m.title || ''; $('#mDate').value = m.date || todayISO(); $('#mPlace').value = m.place || '';
    $('#mLead').value = m.lead || ''; $('#mPeople').value = m.people || ''; $('#mContext').value = m.context || '';
    $('#recInfo').textContent = voiceInfo(rec);
    $('#srcRow').hidden = !hasRaw(rec) && !hasFix(rec);
    fillSrc('#mSource', rec, srcOf(rec));
    $('#mSource').onchange = () => { loadAudioInto(rec, '#previewAudio', $('#mSource').value); };
    loadAudioInto(rec, '#previewAudio', srcOf(rec));
    $('#metaCard').hidden = false; $('#progressCard').hidden = true;
    go('rekam');
    setTimeout(() => $('#metaCard').scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  }
  function readMeta() {
    current.meta = {
      title: $('#mTitle').value.trim(), date: $('#mDate').value, place: $('#mPlace').value.trim(),
      lead: $('#mLead').value.trim(), people: $('#mPeople').value.trim(), context: $('#mContext').value.trim(),
    };
    if (current.meta.title) current.title = current.meta.title;
    current.useSrc = $('#mSource').value || 'clean'; delete current.useRaw;
  }
  $('#btnSaveOnly').onclick = async () => { readMeta(); await saveRec(current); $('#metaCard').hidden = true; toast('Tersimpan di Riwayat.'); go('riwayat'); };
  $('#btnProcess').onclick = async () => { readMeta(); await saveRec(current); process(current); };

  /* ================= PROSES AI ================= */
  let abortCtl = null;
  function setSteps(list, active, err) {
    $('#steps').innerHTML = list.map((s, i) => {
      const st = err && i === active ? 'err' : i < active ? 'done' : i === active ? 'on' : '';
      const ic = st === 'done' ? '✓' : st === 'err' ? '✕' : st === 'on' ? '<span class="spin"></span>' : '○';
      return `<li class="${st}"><span class="ic">${ic}</span>${esc(s)}</li>`;
    }).join('');
  }
  $('#btnCancel').onclick = () => { if (abortCtl) abortCtl.abort(); };

  async function process(rec) {
    if (!S.key) { openSettings(); toast('Masukkan API key Gemini dulu.', 'err'); return; }
    abortCtl = new AbortController(); const signal = abortCtl.signal;
    go('rekam'); $('#metaCard').hidden = true; $('#progressCard').hidden = false;
    $('#btnProcess').disabled = true;
    const useSrc = srcOf(rec);
    const dur = durOf(rec, useSrc);
    const WIN = 15 * 60;
    const windows = dur > 20 * 60 ? Array.from({ length: Math.ceil(dur / WIN) }, (_, i) => [i * WIN, Math.min(dur, (i + 1) * WIN)]) : [null];
    const steps = ['Menyiapkan audio', ...windows.map((w, i) => windows.length > 1 ? `Transkrip & terjemahan bagian ${i + 1}/${windows.length} (${fmt(w[0])}–${fmt(w[1])})` : 'Transkrip, deteksi bahasa & terjemahan'), 'Membuat ringkasan notulen', 'Menyimpan'];
    let step = 0; setSteps(steps, step);
    let uploaded = null;
    try {
      if (isDemo()) return await demoProcess(rec, steps);
      // 1. audio → inline (kecil) atau File API (besar)
      let blob = await getAudio(rec, useSrc), mime = geminiMime(mimeOf(rec, useSrc));
      const audioPart = async () => {
        if (blob.size <= 12 * 1024 * 1024) return { inlineData: { mimeType: mime, data: await blobToB64(blob) } };
        if (!uploaded) uploaded = await uploadFile(blob, mime, signal);
        return { fileData: { mimeType: uploaded.mimeType || mime, fileUri: uploaded.uri } };
      };
      let part = await audioPart();
      step++; setSteps(steps, step);

      // 2. transkrip per bagian
      let segs = [], mainLang = '', converted = false;
      for (let wi = 0; wi < windows.length; wi++) {
        const win = windows[wi];
        const speakers = [...new Set(segs.map((s) => s.spk))];
        let out;
        try {
          out = await genJSON([part, { text: transcribePrompt(rec, win, speakers) }], TR_SCHEMA, { label: 'Transkrip', signal });
        } catch (e) {
          // format audio ditolak → ubah ke WAV lalu ulangi sekali
          if (!converted && e.status === 400 && /mime|unsupported|audio|format|invalid argument/i.test(e.message)) {
            converted = true; toast('Mengubah format audio agar bisa dibaca AI…', '', 5000);
            blob = await toWav16k(await getAudio(rec, useSrc)); mime = 'audio/wav'; uploaded = null; part = await audioPart(); wi--; continue;
          }
          throw e;
        }
        if (!mainLang) mainLang = out.bahasa_utama;
        const got = (out.segmen || []).map((s) => ({
          s: parseTime(s.mulai), e: parseTime(s.selesai), spk: stripMd(s.pembicara) || 'Pembicara',
          text: stripMd(s.teks), lang: String(s.bahasa || '').toLowerCase().slice(0, 3), tr: stripMd(s.terjemahan),
        })).filter((s) => s.text);
        const kept = win ? got.filter((s) => s.s >= win[0] - 2 && s.s < win[1] + 1) : got;
        segs = segs.concat(kept.length ? kept : got);
        step++; setSteps(steps, step);
      }
      segs = cleanSegments(segs, dur);
      if (!segs.length) throw new Error('Tidak ada ucapan yang terdeteksi di rekaman ini.');
      rec.tr = { lang: summarizeLangs(segs, mainLang), segments: segs, target: S.target, model: S.model, source: useSrc };
      rec.status = 'transkrip'; await saveRec(rec);

      // 3. ringkasan
      rec.sum = await summarize(rec, signal);
      step++; setSteps(steps, step);
      rec.status = 'selesai'; if (!rec.meta.title && rec.sum.judul) rec.title = rec.sum.judul;
      await saveRec(rec, { outputs: true });
      step++; setSteps(steps, step);
      toast('Selesai! ✨');
      openResult(rec);
    } catch (e) {
      setSteps(steps, step, true);
      toast(friendlyError(e), 'err', 8000);
      rec.status = rec.tr ? 'transkrip' : 'gagal'; rec.error = friendlyError(e); await saveRec(rec).catch(() => {});
      if (rec.tr) { toast('Transkrip sudah tersimpan. Ringkasan gagal: ' + friendlyError(e), 'err', 9000); openResult(rec); }
      else { $('#metaCard').hidden = false; }
    } finally {
      $('#btnProcess').disabled = false; abortCtl = null;
      if (uploaded) gFetch(uploaded.name, null, null, 20000, 'DELETE').catch(() => {});
    }
  }
  function cleanSegments(segs, dur) {
    segs.sort((a, b) => a.s - b.s);
    const out = [];
    for (const s of segs) {
      const prev = out[out.length - 1];
      if (prev && Math.abs(prev.s - s.s) < 0.5 && prev.text === s.text) continue; // duplikat di perbatasan bagian
      out.push(s);
    }
    out.forEach((s, i) => {
      const next = out[i + 1];
      if (dur && s.s > dur) s.s = Math.max(0, dur - 1);
      if (!(s.e > s.s)) s.e = next ? next.s : s.s + 5;
      if (next && s.e > next.s + 0.5) s.e = next.s;
      if (s.e - s.s > 15) s.e = s.s + 15;
      if (dur && s.e > dur) s.e = dur;
    });
    return out;
  }
  function summarizeLangs(segs, main) {
    const count = {}; segs.forEach((s) => { count[s.lang] = (count[s.lang] || 0) + 1; });
    const list = Object.entries(count).sort((a, b) => b[1] - a[1]).map(([c]) => c);
    return { main: (main || list[0] || '').toLowerCase().slice(0, 3), all: list, translated: segs.some((s) => s.tr) };
  }
  function transcriptText(rec, { preferTr = true } = {}) {
    return rec.tr.segments.map((s) => `[${fmt(s.s)}] ${spkName(rec, s.spk)}: ${s.text}${preferTr && s.tr ? ` (${s.tr})` : ''}`).join('\n');
  }
  async function summarize(rec, signal) {
    const sum = await genJSON([{ text: summaryPrompt(rec, transcriptText(rec)) }], SUM_SCHEMA, { label: 'Ringkasan', signal, timeout: 300000, maxTokens: 16384 });
    const clean = (a) => (Array.isArray(a) ? a.map(stripMd).filter(Boolean) : []);
    return {
      judul: stripMd(sum.judul), ringkasan_umum: stripMd(sum.ringkasan_umum), peserta: clean(sum.peserta),
      agenda: (sum.agenda || []).map((a) => ({ judul: stripMd(a.judul).replace(/^\d+(\.\d+)*[.)]?\s+/, ''), mulai: a.mulai || '', uraian: stripMd(a.uraian), poin: clean(a.poin), keputusan: clean(a.keputusan) })),
      keputusan: clean(sum.keputusan),
      tindak_lanjut: (sum.tindak_lanjut || []).map((t) => ({ tugas: stripMd(t.tugas), pic: stripMd(t.pic) || '-', tenggat: stripMd(t.tenggat) || '-' })),
      catatan: clean(sum.catatan),
    };
  }

  /* ---- mode DEMO: hasil contoh tanpa AI ---- */
  async function demoProcess(rec, steps) {
    for (let i = 1; i < steps.length; i++) { await sleep(700); setSteps(steps, i); }
    const d = Math.max(rec.duration || 60, 60);
    const raw = [
      ['Pembicara 1', 'id', 'Selamat pagi semuanya, terima kasih sudah hadir. Kita mulai rapat evaluasi penjualan bulan November.', ''],
      ['Pembicara 1', 'id', 'Agenda pertama adalah capaian penjualan, lalu rencana promo akhir tahun.', ''],
      ['Pembicara 2', 'id', 'Penjualan November naik dua belas persen dibanding Oktober, terutama dari seri Vivobook.', ''],
      ['Mr. John', 'en', 'Great job, team. The regional office is very happy with these numbers.', 'Kerja bagus, tim. Kantor regional sangat senang dengan angka-angka ini.'],
      ['Mr. John', 'en', 'For December, I suggest we focus on the back-to-school bundle.', 'Untuk Desember, saya sarankan kita fokus pada paket bundel kembali ke sekolah.'],
      ['Pembicara 2', 'id', 'Setuju. Kami usulkan promo cicilan nol persen selama dua minggu pertama.', ''],
      ['Pembicara 1', 'id', 'Baik, kita sepakati promo cicilan nol persen. Sari tolong siapkan materinya paling lambat tanggal lima Desember.', ''],
      ['Pembicara 3', 'jv', 'Nggih, mangke kula siapaken materine.', 'Baik, nanti saya siapkan materinya.'],
    ];
    const step = d / raw.length;
    rec.tr = { segments: raw.map((r, i) => ({ s: i * step, e: (i + 1) * step - 0.3, spk: r[0], lang: r[1], text: r[2], tr: r[3] })), target: S.target, model: 'DEMO', source: srcOf(rec) };
    rec.tr.lang = summarizeLangs(rec.tr.segments, 'id');
    rec.sum = {
      judul: rec.meta.title || 'Rapat Evaluasi Penjualan November dan Rencana Promo Akhir Tahun',
      ringkasan_umum: 'Rapat membahas capaian penjualan bulan November serta rencana promo untuk bulan Desember.\nPenjualan November naik 12% dibandingkan Oktober, dan rapat menyepakati promo cicilan 0% untuk dua minggu pertama Desember.',
      peserta: ['Pembicara 1 (pemimpin rapat)', 'Pembicara 2', 'Mr. John (kantor regional)', 'Pembicara 3 (Sari)'],
      agenda: [
        { judul: 'Capaian Penjualan November', mulai: '00:00', uraian: 'Tim melaporkan kenaikan penjualan yang didorong oleh seri Vivobook. Kantor regional mengapresiasi hasil tersebut.', poin: ['Penjualan naik 12% dibanding Oktober.', 'Kontributor utama adalah seri Vivobook.'], keputusan: [] },
        { judul: 'Rencana Promo Akhir Tahun', mulai: fmt(step * 4), uraian: 'Mr. John menyarankan fokus pada paket bundel kembali ke sekolah. Tim mengusulkan promo cicilan 0%.', poin: ['Fokus Desember pada paket bundel kembali ke sekolah.', 'Usulan promo cicilan 0% selama dua minggu pertama.'], keputusan: ['Promo cicilan 0% disetujui untuk dua minggu pertama Desember.'] },
      ],
      keputusan: ['Promo cicilan 0% dijalankan pada dua minggu pertama Desember.', 'Fokus penjualan Desember pada paket bundel kembali ke sekolah.'],
      tindak_lanjut: [{ tugas: 'Menyiapkan materi promo cicilan 0%.', pic: 'Sari', tenggat: '5 Desember' }, { tugas: 'Menyusun paket bundel kembali ke sekolah.', pic: '-', tenggat: '-' }],
      catatan: ['Ini adalah hasil contoh mode DEMO, bukan hasil AI dari rekamanmu.'],
    };
    rec.status = 'selesai'; if (!rec.meta.title) rec.title = rec.sum.judul;
    await saveRec(rec, { outputs: true });
    $('#btnProcess').disabled = false; abortCtl = null;
    toast('Selesai (mode DEMO).'); openResult(rec);
  }

  /* ================= HASIL ================= */
  const spkName = (rec, spk) => (rec.speakers && rec.speakers[spk]) || spk;
  function openResult(rec) {
    current = rec;
    $('#progressCard').hidden = true; $('#metaCard').hidden = true;
    $('#hasilEmpty').hidden = true; $('#hasil').hidden = false;
    $('#rTitle').value = rec.title;
    const m = rec.meta || {};
    $('#rMeta').textContent = [m.date ? fmtDate(m.date) : fmtDate(rec.created), 'Durasi ' + fmt(rec.duration), m.place].filter(Boolean).join(' · ');
    const L = (rec.tr && rec.tr.lang) || {};
    $('#rBadges').innerHTML = rec.tr
      ? [`<span class="badge">🗣 Bahasa terdeteksi: ${esc((L.all || [L.main]).map(langName).join(', '))}</span>`,
        L.translated ? `<span class="badge tr">🌐 Diterjemahkan ke ${esc(rec.tr.target || 'Indonesia')}</span>` : '',
        `<span class="badge">${rec.tr.segments.length} segmen</span>`].join('')
      : '<span class="badge">Belum diproses</span>';
    const play = rec.playSrc && hasSrc(rec, rec.playSrc) ? rec.playSrc : rec.tr && hasSrc(rec, rec.tr.source || 'clean') ? rec.tr.source || 'clean' : srcOf(rec);
    $('#playSrcRow').hidden = !hasRaw(rec) && !hasFix(rec);
    fillSrc('#playSrc', rec, play);
    $('#playSrc').onchange = () => { const t = $('#player').currentTime; loadAudioInto(rec, '#player', $('#playSrc').value).then(() => { $('#player').currentTime = t; }); };
    $('#playSrcNote').textContent = rec.tr ? `Subtitle dibuat dari: ${srcLabel(rec, rec.tr.source || 'clean')}.` : '';
    $('#btnAudioFix').hidden = !hasFix(rec);
    $('#btnAudioRaw').hidden = !hasRaw(rec);
    $('#rVoice').textContent = voiceInfo(rec);
    loadAudioInto(rec, '#player', play);
    $('#showTr').closest('label').hidden = !L.translated;
    renderSummary(); renderTranscript(); renderSpeakers();
    subGo(rec.sum ? 'ringkasan' : 'transkrip');
    go('hasil');
  }
  $('#rTitle').addEventListener('change', async () => { current.title = $('#rTitle').value.trim() || current.title; current.meta.title = current.title; await saveRec(current, { outputs: true }); });

  function renderSummary() {
    const rec = current, box = $('#sub-ringkasan');
    if (!rec.sum) {
      box.innerHTML = rec.tr ? '<p>Ringkasan belum dibuat.</p><button class="btn primary" id="btnSumOnly">✨ Buat ringkasan</button>' : '<p>Rekaman ini belum diproses.</p><button class="btn primary" id="btnProcNow">✨ Proses sekarang</button>';
      const b1 = $('#btnSumOnly'); if (b1) b1.onclick = async () => {
        b1.disabled = true; b1.textContent = 'Membuat ringkasan…';
        try { rec.sum = await summarize(rec); rec.status = 'selesai'; await saveRec(rec, { outputs: true }); renderSummary(); } catch (e) { toast(friendlyError(e), 'err', 7000); b1.disabled = false; b1.textContent = '✨ Buat ringkasan'; }
      };
      const b2 = $('#btnProcNow'); if (b2) b2.onclick = () => showPending(rec);
      return;
    }
    const s = rec.sum, m = rec.meta || {};
    let n = 0, h = '<div class="sum">';
    h += '<table><tbody>' + infoRows(rec).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('') + '</tbody></table>';
    h += `<h2>${++n}. Ringkasan Umum</h2>` + paras(s.ringkasan_umum);
    if (s.agenda.length) {
      h += `<h2>${++n}. Pembahasan</h2>`;
      s.agenda.forEach((a, i) => {
        h += `<h4>${n}.${i + 1} ${esc(a.judul)}${a.mulai ? ` <a href="#" class="small" data-seek="${parseTime(a.mulai)}">⏱ ${esc(a.mulai)}</a>` : ''}</h4>` + paras(a.uraian);
        if (a.poin.length) h += '<ul>' + a.poin.map((p) => `<li>${esc(p)}</li>`).join('') + '</ul>';
        if (a.keputusan.length) h += '<p><b>Keputusan:</b></p><ul>' + a.keputusan.map((p) => `<li>${esc(p)}</li>`).join('') + '</ul>';
      });
    }
    if (s.keputusan.length) h += `<h2>${++n}. Keputusan Rapat</h2><ol>` + s.keputusan.map((p) => `<li>${esc(p)}</li>`).join('') + '</ol>';
    if (s.tindak_lanjut.length) {
      h += `<h2>${++n}. Tindak Lanjut</h2><table><thead><tr><th>No</th><th>Tugas</th><th>PIC</th><th>Tenggat</th></tr></thead><tbody>`
        + s.tindak_lanjut.map((t, i) => `<tr><td>${i + 1}</td><td>${esc(t.tugas)}</td><td>${esc(t.pic)}</td><td>${esc(t.tenggat)}</td></tr>`).join('') + '</tbody></table>';
    }
    if (s.catatan.length) h += `<h2>${++n}. Catatan Lain</h2><ul>` + s.catatan.map((p) => `<li>${esc(p)}</li>`).join('') + '</ul>';
    h += `<div class="row"><button class="btn ghost" id="btnReSum">🔄 Buat ulang ringkasan</button><button class="btn primary" id="btnWord2">⬇️ Unduh Word</button></div></div>`;
    box.innerHTML = h;
    $('#btnWord2').onclick = exportWord;
    $('#btnReSum').onclick = async (e) => {
      const b = e.target; b.disabled = true; b.textContent = 'Membuat ulang…';
      try { rec.sum = await summarize(rec); await saveRec(rec, { outputs: true }); renderSummary(); toast('Ringkasan diperbarui.'); }
      catch (err) { toast(friendlyError(err), 'err', 7000); b.disabled = false; b.textContent = '🔄 Buat ulang ringkasan'; }
    };
    void m;
  }
  const paras = (t) => String(t || '').split(/\n+/).filter((x) => x.trim()).map((p) => `<p>${esc(p.trim())}</p>`).join('');
  function infoRows(rec) {
    const m = rec.meta || {}, s = rec.sum || {}, L = (rec.tr && rec.tr.lang) || {};
    const people = m.people || (s.peserta || []).join(', ');
    return [
      ['Hari, tanggal', fmtDate(m.date || rec.created)],
      ['Durasi rekaman', fmt(rec.duration)],
      m.place ? ['Tempat', m.place] : null,
      m.lead ? ['Pemimpin rapat', m.lead] : null,
      people ? ['Peserta', people] : null,
      L.all ? ['Bahasa', L.all.map(langName).join(', ') + (L.translated ? ` (diterjemahkan ke ${rec.tr.target || 'Indonesia'})` : '')] : null,
    ].filter(Boolean);
  }
  document.addEventListener('click', (e) => {
    const a = e.target.closest('[data-seek]'); if (!a) return;
    e.preventDefault(); const p = $('#player'); p.currentTime = +a.dataset.seek; p.play().catch(() => {});
    $('#player').scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  function renderTranscript() {
    const rec = current, q = $('#trSearch').value.trim().toLowerCase();
    if (!rec.tr) { $('#trList').innerHTML = '<p class="muted">Belum ada transkrip.</p>'; return; }
    const showTr = $('#showTr').checked;
    $('#trList').innerHTML = rec.tr.segments.map((s, i) => {
      if (q && !(s.text + ' ' + s.tr + ' ' + spkName(rec, s.spk)).toLowerCase().includes(q)) return '';
      return `<div class="seg" data-i="${i}" data-seek="${s.s}"><div class="t">${fmt(s.s)}</div><div><div class="who">${esc(spkName(rec, s.spk))}${s.lang && s.lang !== targetCodeOf(rec) ? `<span class="lang">${esc(s.lang.toUpperCase())}</span>` : ''}</div>`
        + `<div>${esc(s.text)}</div>${showTr && s.tr ? `<div class="tr">${esc(s.tr)}</div>` : ''}</div></div>`;
    }).join('') || '<p class="muted">Tidak ditemukan.</p>';
  }
  const targetCodeOf = (rec) => ((rec.tr && rec.tr.target) === 'Inggris' ? 'en' : 'id');
  $('#trSearch').addEventListener('input', renderTranscript);
  $('#showTr').addEventListener('change', () => { renderTranscript(); updateSub(true); });

  function renderSpeakers() {
    const rec = current;
    if (!rec.tr) { $('#speakersBox').hidden = true; return; }
    const spks = [...new Set(rec.tr.segments.map((s) => s.spk))];
    $('#speakersBox').hidden = false;
    $('#speakerInputs').innerHTML = spks.map((s) => `<div class="row"><span>${esc(s)}</span><input data-spk="${esc(s)}" value="${esc(spkName(rec, s) === s ? '' : spkName(rec, s))}" placeholder="Nama asli"></div>`).join('');
    $$('#speakerInputs input').forEach((inp) => inp.addEventListener('change', async () => {
      rec.speakers = rec.speakers || {};
      if (inp.value.trim()) rec.speakers[inp.dataset.spk] = inp.value.trim(); else delete rec.speakers[inp.dataset.spk];
      await saveRec(rec, { outputs: true }); renderTranscript(); toast('Nama pembicara disimpan. Klik "Buat ulang ringkasan" agar ringkasan ikut memakai nama ini.', '', 5000);
    }));
  }

  /* ---- subtitle sinkron dengan pemutar ---- */
  let lastSeg = -2;
  function updateSub(force) {
    const rec = current; if (!rec || !rec.tr) return;
    const t = $('#player').currentTime, segs = rec.tr.segments;
    let idx = -1;
    for (let i = 0; i < segs.length; i++) { if (segs[i].s <= t + 0.05 && t < segs[i].e) { idx = i; break; } if (segs[i].s > t) break; }
    if (idx === lastSeg && !force) return;
    lastSeg = idx;
    const s = segs[idx];
    $('#subOrig').innerHTML = s ? `<div class="sub-who">${esc(spkName(rec, s.spk))}</div>${esc(s.text)}` : '';
    $('#subTr').textContent = s && s.tr && $('#showTr').checked ? s.tr : '';
    $$('.seg.now').forEach((el) => el.classList.remove('now'));
    const el = $(`.seg[data-i="${idx}"]`);
    if (el) { el.classList.add('now'); if (!$('#sub-transkrip').hidden) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  }
  $('#player').addEventListener('timeupdate', () => updateSub());
  $('#player').addEventListener('seeked', () => updateSub(true));

  /* ================= EKSPOR ================= */
  function buildDocx(rec, { transcript, translation, sign }) {
    const s = rec.sum || {}, d = new DocxBuilder({ title: rec.title, footer: 'Notulen — ' + rec.title });
    d.title('Notulen Rapat');
    d.subtitle(rec.title);
    d.table(infoRows(rec).map(([k, v]) => [[{ t: k, b: true }], [{ t: v }]]), { header: false, widths: [2600, 6760] });
    let n = 0;
    if (s.ringkasan_umum) { d.h1(`${++n}. Ringkasan Umum`); String(s.ringkasan_umum).split(/\n+/).filter((x) => x.trim()).forEach((p) => d.p(p.trim())); }
    if (s.agenda && s.agenda.length) {
      d.h1(`${++n}. Pembahasan`);
      s.agenda.forEach((a, i) => {
        d.h2(`${n}.${i + 1}  ${a.judul}`);
        if (a.uraian) String(a.uraian).split(/\n+/).filter((x) => x.trim()).forEach((p) => d.p(p.trim()));
        if (a.poin.length) d.bullets(a.poin);
        if (a.keputusan.length) { d.p([{ t: 'Keputusan:', b: true }], { spaceAfter: 60, keepNext: true }); d.bullets(a.keputusan); }
      });
    }
    if (s.keputusan && s.keputusan.length) { d.h1(`${++n}. Keputusan Rapat`); d.numbered(s.keputusan); }
    if (s.tindak_lanjut && s.tindak_lanjut.length) {
      d.h1(`${++n}. Tindak Lanjut`);
      d.table([['No', 'Tugas', 'PIC', 'Tenggat'], ...s.tindak_lanjut.map((t, i) => [String(i + 1), t.tugas, t.pic, t.tenggat])], { widths: [700, 5060, 1900, 1700] });
    }
    if (s.catatan && s.catatan.length) { d.h1(`${++n}. Catatan Lain`); d.bullets(s.catatan); }
    if (sign) {
      d.spacer();
      d.table([
        [[{ t: 'Pemimpin Rapat', b: true }], [{ t: 'Notulis', b: true }]],
        [[{ t: '\n\n\n' + ((rec.meta && rec.meta.lead) || '(.................................)') }], [{ t: '\n\n\n(.................................)' }]],
      ], { header: false, widths: [4680, 4680] });
    }
    if (transcript && rec.tr) {
      d.pageBreak();
      d.h1(`${++n}. Transkrip Lengkap`);
      if (rec.tr.lang && rec.tr.lang.translated && translation) d.p([{ t: `Teks asli ditulis biasa; terjemahan ke Bahasa ${rec.tr.target || 'Indonesia'} ditulis miring.`, i: true, color: '595959' }]);
      rec.tr.segments.forEach((sg) => {
        const runs = [{ t: `[${fmt(sg.s)}]  `, color: '2F5496' }, { t: spkName(rec, sg.spk) + ': ', b: true }, { t: sg.text }];
        if (sg.tr) {
          if (translation) runs.push({ t: '\n' + sg.tr, i: true, color: '595959' });
          else { runs.pop(); runs.push({ t: sg.tr }); }
        }
        d.p(runs, { spaceAfter: 100, align: 'left' });
      });
    }
    return d.toBlob();
  }
  const docName = (rec) => `Notulen - ${safeName(rec.title)} - ${(rec.meta && rec.meta.date) || todayISO()}.docx`;
  function wordOpts() { return { transcript: $('#wTranscript').checked, translation: $('#wTranslation').checked, sign: $('#wSign').checked }; }
  function exportWord() {
    if (!current || !current.tr) { toast('Proses rekaman dulu.', 'err'); return; }
    download(buildDocx(current, wordOpts()), docName(current)); toast('Dokumen Word diunduh.');
  }
  $('#btnWord').onclick = exportWord;
  $('#btnShareWord').onclick = async () => {
    if (!current || !current.tr) return;
    const file = new File([buildDocx(current, wordOpts())], docName(current), { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: current.title }); } catch { /* batal */ }
    } else { download(file, file.name); toast('Browser ini tidak bisa berbagi file, jadi diunduh.'); }
  };

  function buildSubs(rec, kind) {
    const [fmtType, mode] = kind.split('-');
    const lines = rec.tr.segments.map((s, i) => {
      const who = spkName(rec, s.spk);
      let text = mode === 'asli' ? s.text : mode === 'id' ? (s.tr || s.text) : (s.tr ? `${s.text}\n${s.tr}` : s.text);
      text = `${who}: ${text}`;
      if (fmtType === 'vtt') return `${srtTime(s.s).replace(',', '.')} --> ${srtTime(s.e).replace(',', '.')}\n${text}`;
      return `${i + 1}\n${srtTime(s.s)} --> ${srtTime(s.e)}\n${text}`;
    });
    return (fmtType === 'vtt' ? 'WEBVTT\n\n' : '') + lines.join('\n\n') + '\n';
  }
  $$('[data-sub-dl]').forEach((b) => b.addEventListener('click', () => {
    if (!current || !current.tr) return;
    const kind = b.dataset.subDl, ext = kind.split('-')[0];
    const suffix = { asli: 'asli', id: (current.tr.target || 'Indonesia').toLowerCase(), dual: '2-bahasa' }[kind.split('-')[1]];
    download(new Blob([buildSubs(current, kind)], { type: 'text/plain;charset=utf-8' }), `${safeName(current.title)} - ${suffix}.${ext}`);
  }));
  $('#btnTxt').onclick = () => {
    if (!current || !current.tr) return;
    download(new Blob([current.title + '\n\n' + transcriptText(current)], { type: 'text/plain;charset=utf-8' }), `Transkrip - ${safeName(current.title)}.txt`);
  };
  $('#btnAudio').onclick = () => {
    if (!current) return;
    const ext = /mp4|m4a|aac/.test(current.mime) ? 'm4a' : /ogg/.test(current.mime) ? 'ogg' : /mpeg|mp3/.test(current.mime) ? 'mp3' : /wav/.test(current.mime) ? 'wav' : 'webm';
    getAudio(current).then((a) => download(a, `${safeName(current.title)}.${ext}`));
  };
  $('#btnAudioRaw').onclick = () => {
    if (!current || !hasRaw(current)) return;
    getAudio(current, 'raw').then((a) => download(a, `${safeName(current.title)} - asli (tanpa penjernih).${audioExt(current.mime)}`)).catch((e) => toast(friendlyError(e), 'err'));
  };
  $('#btnAudioFix').onclick = () => {
    if (!current || !hasFix(current)) return;
    getAudio(current, 'fix').then((a) => download(a, `${safeName(current.title)} - diperbaiki.${audioExt(current.mimeFix)}`)).catch((e) => toast(friendlyError(e), 'err'));
  };

  /* ================= PERBAIKI AUDIO (rekaman yang sudah jadi) ================= */
  const X = { rec: null, src: 'clean', out: null, worker: null, job: 0, urls: {}, show: 'after', from: '' };
  const FIX_MAX = (isMobile ? 1.5 : 4) * 3600; // detik; lebih dari ini memori browser tidak cukup
  const FIX_SR = 16000; // cukup untuk suara manusia (sampai 8 kHz) dan hemat memori di HP
  // Pakai rekaman asli kalau ada, kecuali urutan waktunya beda dengan subtitle / audio utama (hening dilewati)
  function fixBase(rec) {
    if (!hasRaw(rec)) return 'clean';
    if (rec.tr && (rec.tr.source === 'fix' ? rec.fixFrom : rec.tr.source) === 'raw') return 'raw';
    return rec.voice && rec.voice.skippedSec >= 1 ? 'clean' : 'raw';
  }
  function openFix(rec, from) {
    if (R.mr) { toast('Selesaikan rekaman yang sedang berjalan dulu.', 'err'); return; }
    X.rec = rec; X.from = from; X.src = fixBase(rec); X.out = null;
    const twice = X.src === 'clean' && !!(rec.voice && rec.voice.clean);
    $('#fixName').textContent = `${rec.title} · ${fmt(durOf(rec, X.src))}`;
    $('#fixBase').textContent = twice ? 'Rekaman ini sudah dijernihkan saat merekam. Coba "Ringan" dulu supaya suaranya tidak terkikis.' : '';
    $('#fixStrength').value = twice ? '0' : '1';
    $('#fixProg').hidden = true; $('#fixResult').hidden = true; $('#fixRun').hidden = false; $('#fixRun').textContent = '🪄 Perbaiki sekarang';
    $('#fixBg').hidden = false;
    if (durOf(rec, X.src) > FIX_MAX) {
      $('#fixRun').hidden = true;
      $('#fixBase').textContent = `Rekaman ini terlalu panjang untuk diperbaiki di sini (maksimal ±${isMobile ? '1,5 jam di HP; coba di laptop' : '4 jam'}). Potong dulu, lalu buka lagi lewat "Pilih file audio".`;
    }
  }
  function stopFixWork() { X.job++; if (X.worker) { X.worker.terminate(); X.worker = null; } }
  function clearFixUrls() { const a = $('#fixAudio'); a.pause(); a.removeAttribute('src'); Object.values(X.urls).forEach((u) => URL.revokeObjectURL(u)); X.urls = {}; }
  function closeFix() { stopFixWork(); clearFixUrls(); X.rec = X.out = null; $('#fixBg').hidden = true; }
  function fixStage(txt, f) { $('#fixProgTxt').textContent = txt; $('#fixBar').value = f; }
  // decode → mono 16 kHz Int16, sekalian dinaikkan agar presisi 16-bit tidak terbuang untuk rekaman pelan
  async function decodeForFix(blob) {
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const buf = await new Ctx(1, 1, FIX_SR).decodeAudioData(await blob.arrayBuffer());
    const n = buf.length, nc = buf.numberOfChannels, ch = Array.from({ length: nc }, (_, c) => buf.getChannelData(c));
    const at = nc === 1 ? (i) => ch[0][i] : (i) => { let v = 0; for (let c = 0; c < nc; c++) v += ch[c][i]; return v / nc; };
    let peak = 0; for (let i = 0; i < n; i++) { const a = Math.abs(at(i)); if (a > peak) peak = a; }
    if (!n || peak < 1e-5) throw new Error('Rekaman ini tidak berisi suara.');
    const pre = Math.min(100, 0.9 / peak), pcm = new Int16Array(n);
    for (let i = 0; i < n; i++) pcm[i] = Math.round(at(i) * pre * 32767);
    return { pcm, pre };
  }
  function runFix(pcm, pre, opts) {
    return new Promise((res, rej) => {
      const w = new Worker('repair-worker.js'); X.worker = w;
      const label = { process: ['Meredam noise & dengung…', 0.15, 0.6], encode: ['Menyimpan audio…', 0.75, 0.25] };
      w.onmessage = ({ data }) => {
        if (data.type === 'progress') { const [t, a, b] = label[data.stage]; fixStage(t, a + b * data.value); return; }
        w.terminate(); if (X.worker === w) X.worker = null;
        if (data.type === 'done') res(data); else rej(new Error(data.message));
      };
      w.onerror = (e) => { w.terminate(); if (X.worker === w) X.worker = null; rej(new Error(e.message || 'mesin audio gagal dimuat')); };
      w.postMessage({ pcm, sr: FIX_SR, pre, opts }, [pcm.buffer]);
    });
  }
  async function startFix() {
    stopFixWork(); clearFixUrls(); X.out = null;
    const job = X.job, rec = X.rec;
    const opts = { strength: +$('#fixStrength').value, boost: $('#fixBoost').checked, hum: $('#fixHum').checked, bitrate: S.bitrate };
    $('#fixRun').hidden = true; $('#fixResult').hidden = true; $('#fixProg').hidden = false; fixStage('Membuka rekaman…', 0.03);
    try {
      const before = await getAudio(rec, X.src); if (job !== X.job) return;
      const { pcm, pre } = await decodeForFix(before); if (job !== X.job) return;
      const out = await runFix(pcm, pre, opts); if (job !== X.job) return;
      X.out = Object.assign(out, { opts });
      X.urls = { before: URL.createObjectURL(before), after: URL.createObjectURL(out.blob) };
      X.show = 'after'; $('#fixAudio').src = X.urls.after; markAB();
      const s = out.stats, n = (v) => (v === null ? '–' : Math.round(v) + ' dB');
      $('#fixStats').innerHTML = s.speechIn === null ? '' : '<tr><th></th><th>Sebelum</th><th>Sesudah</th></tr>'
        + `<tr><td>Suara orang</td><td>${n(s.speechIn)}</td><td>${n(s.speechOut)}</td></tr>`
        + `<tr><td>Bagian yang pelan</td><td>${n(s.quietIn)}</td><td>${n(s.quietOut)}</td></tr>`
        + (s.noiseIn === null ? '' : `<tr><td>Noise saat jeda</td><td>${n(s.noiseIn)}</td><td>${n(s.noiseOut)}</td></tr>`
          + `<tr><td><b>Jarak suara–noise</b></td><td>${n(s.speechIn - s.noiseIn)}</td><td><b>${n(s.speechOut - s.noiseOut)}</b></td></tr>`);
      if (s.noiseIn !== null && s.speechIn - s.noiseIn >= 40) $('#fixBase').textContent = 'Rekaman ini sudah cukup bersih, jadi perbedaannya mungkin hanya sedikit.';
      $('#fixSize').textContent = `${codecLabel(out.blob.type)} · ${(out.blob.size / 1048576).toFixed(1)} MB · ±${mbPerHour(out.blob.size, out.duration).toFixed(1)} MB/jam. Rekaman asli tidak diubah.`;
      $('#fixResult').hidden = false; $('#fixRun').textContent = '🔄 Ulangi dengan pengaturan ini';
    } catch (e) {
      if (job !== X.job) return;
      console.warn(e);
      const msg = String(e.message || e);
      const m = /memory|alloc|array buffer/i.test(msg) ? 'Rekaman terlalu panjang untuk memori perangkat ini. Coba di laptop.'
        : e.name === 'EncodingError' || /decode/i.test(msg) ? 'Format audio ini tidak bisa dibuka browser.' : msg;
      toast('Gagal memperbaiki: ' + m, 'err', 8000);
    }
    $('#fixProg').hidden = true; $('#fixRun').hidden = false;
  }
  function markAB() { $$('[data-ab]').forEach((b) => b.classList.toggle('on', b.dataset.ab === X.show)); }
  $$('[data-ab]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.ab === X.show) return;
      const a = $('#fixAudio'), t = a.currentTime, playing = !a.paused;
      X.show = b.dataset.ab; markAB(); a.src = X.urls[X.show];
      a.addEventListener('loadedmetadata', () => { a.currentTime = t; if (playing) a.play().catch(() => {}); }, { once: true });
    };
  });
  async function saveFix() {
    const rec = X.rec, o = X.out, from = X.from; if (!rec || !o) return;
    $('#fixSave').disabled = true;
    try {
      if (rec.audioFixFile && folderActive()) { try { await (await recDir(rec, false)).removeEntry(rec.audioFixFile); } catch { /* sudah tidak ada */ } }
      Object.assign(rec, {
        audioFix: o.blob, audioFixFile: null, mimeFix: o.blob.type, sizeFix: o.blob.size, durationFix: o.duration, fixFrom: X.src,
        fix: { strength: o.opts.strength, boost: o.opts.boost, hum: o.opts.hum, stats: o.stats }, useSrc: 'fix', playSrc: 'fix',
      });
      await saveRec(rec);
      closeFix();
      if (from === 'riwayat') { renderHistory(); if (current === rec && !$('#metaCard').hidden) refreshPendingAudio(rec); }
      else if (from === 'hasil') openResult(rec);
      else refreshPendingAudio(rec);
      toast(rec.tr ? '🪄 Tersimpan. Agar transkripnya ikut memakai audio ini, pilih Unduh → Proses ulang.' : '🪄 Tersimpan. AI akan memakai audio yang diperbaiki.', '', 7000);
    } catch (e) { toast('Gagal menyimpan: ' + friendlyError(e), 'err', 7000); }
    $('#fixSave').disabled = false;
  }
  // segarkan bagian audio saja, supaya isian detail rapat yang belum disimpan tidak hilang
  function refreshPendingAudio(rec) {
    $('#recInfo').textContent = voiceInfo(rec); $('#srcRow').hidden = false;
    fillSrc('#mSource', rec, 'fix'); loadAudioInto(rec, '#previewAudio', 'fix');
  }
  $('#btnFix').onclick = () => { if (current) openFix(current, 'rekam'); };
  $('#btnFix2').onclick = () => { if (current) openFix(current, 'hasil'); };
  $('#fixRun').onclick = startFix; $('#fixSave').onclick = saveFix; $('#fixClose').onclick = closeFix;
  $('#fixCancel').onclick = () => { stopFixWork(); $('#fixProg').hidden = true; $('#fixRun').hidden = false; };

  /* ---- opsi suara di kartu rekam ---- */
  function syncVoiceOpts() {
    const ok = !!window.AudioWorkletNode && !!window.VoiceChain;
    $('#optClean').checked = ok && S.clean !== false; $('#optClean').disabled = !ok;
    $('#optRaw').checked = !!S.keepRaw; $('#optSkip').checked = !!S.skipSilence;
    const on = $('#optClean').checked;
    $('#optRaw').disabled = !on || !!R.mr; $('#optSkip').disabled = !on || !!R.mr;
    $('#optRawRow').classList.toggle('off', !on); $('#optSkipRow').classList.toggle('off', !on);
    $('#cleanHint').textContent = !ok ? 'Browser ini belum mendukung penjernih suara (AudioWorklet).'
      : on ? 'Redam desis/AC/kipas dulu, lalu boost suara pelan/jauh + limiter (tidak pecah). Hanya rentang suara manusia 80–7.500 Hz.'
        : 'Mati: rekaman memakai pengolahan bawaan browser seperti versi 1.';
  }
  $('#optClean').onchange = () => { S.clean = $('#optClean').checked; saveSettings(); syncVoiceOpts(); };
  $('#optRaw').onchange = () => { S.keepRaw = $('#optRaw').checked; saveSettings(); };
  $('#optSkip').onchange = () => { S.skipSilence = $('#optSkip').checked; saveSettings(); };
  syncVoiceOpts();

  $('#btnCopySum').onclick = async () => {
    if (!current || !current.sum) return;
    const s = current.sum; let n = 0; const L = [];
    L.push('NOTULEN RAPAT', current.title, '');
    infoRows(current).forEach(([k, v]) => L.push(`${k}: ${v}`));
    L.push('', `${++n}. RINGKASAN UMUM`, s.ringkasan_umum);
    if (s.agenda.length) { L.push('', `${++n}. PEMBAHASAN`); s.agenda.forEach((a, i) => { L.push('', `${n}.${i + 1} ${a.judul}`, a.uraian); a.poin.forEach((p) => L.push('• ' + p)); a.keputusan.forEach((p) => L.push('✔ ' + p)); }); }
    if (s.keputusan.length) { L.push('', `${++n}. KEPUTUSAN RAPAT`); s.keputusan.forEach((p, i) => L.push(`${i + 1}. ${p}`)); }
    if (s.tindak_lanjut.length) { L.push('', `${++n}. TINDAK LANJUT`); s.tindak_lanjut.forEach((t, i) => L.push(`${i + 1}. ${t.tugas} — PIC: ${t.pic}, tenggat: ${t.tenggat}`)); }
    if (s.catatan.length) { L.push('', `${++n}. CATATAN LAIN`); s.catatan.forEach((p) => L.push('• ' + p)); }
    try { await navigator.clipboard.writeText(L.join('\n')); toast('Ringkasan disalin. Tinggal tempel di WhatsApp/email.'); }
    catch { toast('Gagal menyalin.', 'err'); }
  };
  $('#btnRedo').onclick = () => { if (current && confirm('Proses ulang rekaman ini? Transkrip & ringkasan lama akan diganti.')) showPending(current); };

  /* ================= RIWAYAT ================= */
  async function renderHistory() {
    let missing = new Set();
    try { missing = (await syncFromFolder()).missing; } catch (e) { toast('Gagal membaca folder: ' + e.message, 'err'); }
    const list = (await recAll().catch(() => [])).sort((a, b) => b.created - a.created);
    const st = { baru: '⚪ Belum diproses', transkrip: '🟡 Transkrip saja', selesai: '🟢 Selesai', gagal: '🔴 Gagal' };
    $('#histList').innerHTML = list.length ? list.map((r) => `
      <div class="card hist" data-id="${esc(r.id)}">
        <div class="info" data-open="${esc(r.id)}"><b>${esc(r.title)}</b>
          <div class="muted small">${esc(new Date(r.created).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }))} · ${fmt(r.duration)} · ${(r.size / 1048576).toFixed(1)} MB</div>
          <div class="st">${st[r.status] || r.status}${r.status === 'gagal' && r.error ? ' — ' + esc(r.error) : ''}</div>
          <div class="muted small">${hasFix(r) ? '🪄 Audio diperbaiki · ' : ''}${missing.has(r.id) ? '⚠️ Folder rekaman tidak ditemukan (dipindah/dihapus?)' : r.inFolder ? '📁 ' + esc(FOLDER_NAME + '/' + r.dir) : '📱 Memori aplikasi'}</div></div>
        <button class="icon-btn" data-fix="${esc(r.id)}" aria-label="Perbaiki audio" title="Perbaiki audio">🪄</button>
        <button class="icon-btn" data-del="${esc(r.id)}" aria-label="Hapus">🗑</button>
      </div>`).join('') : '<div class="card empty">Belum ada rekaman.</div>';
    $$('[data-open]').forEach((el) => el.onclick = async () => {
      const r = await recGet(el.dataset.open); if (!r) return;
      if (r.tr) openResult(r); else showPending(r);
    });
    $$('[data-fix]').forEach((el) => el.onclick = async () => {
      const r = current && current.id === el.dataset.fix ? current : await recGet(el.dataset.fix); if (r) openFix(r, 'riwayat');
    });
    $$('[data-del]').forEach((el) => el.onclick = async () => {
      const r = await recGet(el.dataset.del); if (!r) return;
      const msg = r.inFolder ? `Hapus rekaman ini beserta foldernya "${r.dir}" di folder ${FOLDER_NAME} (audio, Word, subtitle)?` : 'Hapus rekaman ini beserta transkrip & ringkasannya dari perangkat?';
      if (!confirm(msg + ' Tidak bisa dibatalkan.')) return;
      try { await deleteRec(r); } catch (e) { toast('Gagal menghapus: ' + e.message, 'err'); return; }
      if (current && current.id === el.dataset.del) { current = null; $('#hasil').hidden = true; $('#hasilEmpty').hidden = false; }
      renderHistory();
    });
  }

  /* ================= MULAI ================= */
  /* ---- UI folder ---- */
  function updateFolderUI() {
    $('#permCard').hidden = !(F.dir && !F.ok);
    const box = $('#sFolder');
    if (!canPickFolder) {
      box.textContent = '📱 Memori aplikasi — browser ini belum bisa memilih folder (pakai Chrome/Edge untuk fitur folder).';
      $('#sFolderPick').hidden = true;
    } else if (!F.dir) {
      box.textContent = '📱 Memori aplikasi (belum memilih folder).';
    } else {
      box.textContent = `${S.parentName ? S.parentName + ' / ' : ''}${F.dir.name}${F.ok ? ' ✅' : ' — ⚠️ belum diizinkan'}`;
    }
  }
  async function doPickFolder() {
    try {
      await pickFolder();
      $('#setupBg').hidden = true; updateFolderUI();
      toast(`Folder siap: ${S.parentName ? S.parentName + '/' : ''}${FOLDER_NAME}`);
      if (!$('#view-riwayat').hidden) renderHistory();
    } catch (e) {
      if (e.name === 'AbortError') return;
      toast(e.name === 'SecurityError' || /system|restricted/i.test(e.message)
        ? 'Folder itu tidak boleh dipakai (folder sistem). Pilih Documents atau buat folder baru di picker.'
        : 'Gagal memilih folder: ' + e.message, 'err', 7000);
    }
  }
  $('#btnPerm').onclick = async () => {
    if (await ensurePerm()) { toast('Akses folder diizinkan.'); await migrateToFolder(); if (!$('#view-riwayat').hidden) renderHistory(); }
    else toast('Akses folder ditolak.', 'err');
  };
  $('#sFolderPick').onclick = doPickFolder;
  $('#setupPick').onclick = doPickFolder;
  $('#setupSkip').onclick = () => { S.setupDone = true; saveSettings(); $('#setupBg').hidden = true; updateFolderUI(); };
  $('#setupOk').onclick = $('#setupSkip').onclick;
  function showSetup() {
    $('#setupYes').hidden = !canPickFolder; $('#setupNo').hidden = canPickFolder;
    $('#setupTip').textContent = isMobile
      ? 'Di HP: buka folder tujuan (mis. Documents atau kartu SD), ketuk "Gunakan folder ini" lalu "Izinkan". Folder utama penyimpanan dan folder Download tidak boleh dipilih langsung oleh Android — buat/pilih subfolder di dalamnya.'
      : 'Contoh: pilih Documents atau D:\\. Folder "Amajing Notulen" dibuat otomatis di dalamnya.';
    $('#setupBg').hidden = false;
  }

  checkKey();
  checkRecovery();
  folderInit().then(() => {
    updateFolderUI();
    if (!S.setupDone && !/[?&]demo=1/.test(location.search)) showSetup();
  });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});

  /* ---- Instal aplikasi (PWA) ---- */
  let deferredPrompt = null;
  const isInstalled = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const hideInstall = () => $$('[data-inst]').forEach((el) => { el.hidden = true; });
  if (isInstalled()) hideInstall();
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredPrompt = e; });
  window.addEventListener('appinstalled', () => { hideInstall(); toast('✅ Amajing Notulen terpasang!'); });
  $('#installLink').onclick = async (e) => {
    e.preventDefault();
    if (!deferredPrompt) { $('#installBg').hidden = false; return; } // iPhone / browser tanpa prompt → panduan
    deferredPrompt.prompt();
    const choice = await deferredPrompt.userChoice.catch(() => null);
    deferredPrompt = null;
    if (choice && choice.outcome === 'accepted') hideInstall();
  };
  $('#instClose').onclick = () => { $('#installBg').hidden = true; };
  $('#instOk').onclick = $('#instClose').onclick;
  $('#installBg').addEventListener('click', (e) => { if (e.target.id === 'installBg') $('#installBg').hidden = true; });
  // uji otomatis: ?demo=1 membuka hasil contoh
  if (/[?&]demo=1/.test(location.search)) {
    (async () => {
      const prevKey = S.key; S.key = 'DEMO';
      const blob = new Blob([new Uint8Array(1000)], { type: 'audio/webm' });
      const rec = { id: 'demo' + Date.now(), created: Date.now(), title: 'Contoh', duration: 96, mime: 'audio/webm', audio: blob, size: blob.size, status: 'baru', meta: { date: todayISO(), place: 'Ruang Rapat Lt. 2', lead: 'Budi Santoso' } };
      current = rec; await recPut(rec); await process(rec); S.key = prevKey;
    })();
  }
  window.__notulen = { buildDocx, buildSubs, F, saveRec, syncFromFolder, R, S, getAudio, get current() { return current; } };
})();
