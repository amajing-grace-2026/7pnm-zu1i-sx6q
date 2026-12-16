/* Amajing Notulen v2 — Web Worker "Perbaiki audio" untuk rekaman yang SUDAH jadi.
 *
 * Urutan: high-pass 80 Hz + buang dengung 50 Hz ─► peredam noise spektral (mesin Pembersih Suara)
 *         ─► ratakan volume (suara pelan dikeraskan) ─► limiter ─► Opus (cadangan: MP3 32 kbps)
 * Semua di perangkat pengguna; tidak ada audio yang dikirim ke mana pun.
 */
'use strict';
importScripts('vendor/pembersih-suara/dsp.js');

const I16 = 32768;
const db = (x) => 10 * Math.log10(Math.max(x, 1e-12));
let lastPost = 0;
function progress(stage, f) {
  const now = Date.now();
  if (f < 1 && now - lastPost < 120) return;
  lastPost = now; postMessage({ type: 'progress', stage, value: f });
}
const pct = (arr, p) => { const a = Float32Array.from(arr).sort(); return a.length ? a[Math.min(a.length - 1, Math.floor(p * (a.length - 1)))] : -120; };

/** level (dB) per potongan 20 ms; scale mengubah skala buffer ke skala penuh */
function levels(x, F, scale) {
  const n = Math.max(1, Math.floor(x.length / F)), out = new Float32Array(n), k = scale / I16;
  for (let f = 0; f < n; f++) {
    let s = 0;
    for (let i = f * F, e = Math.min(x.length, i + F); i < e; i++) { const v = x[i] * k; s += v * v; }
    out[f] = db(s / F);
  }
  return out;
}
/** potongan mana yang berisi suara orang (dihitung dari hasil yang noise-nya sudah diredam) */
function speechMask(lv) {
  const live = lv.filter((v) => v > -100);
  const thr = Math.max(pct(live, 0.1) + 9, pct(live, 0.95) - 32);
  return Uint8Array.from(lv, (v) => (v > thr ? 1 : 0));
}
/** Ratakan volume: tiap bagian bicara dibawa ke ±targetDb. Boleh melihat ke depan karena file sudah lengkap. */
function levelGains(lv, mask, pauseDb, { targetDb = -20, maxDb = 24, minDb = -12 } = {}) {
  const n = lv.length, W = 75; // ±1,5 detik
  const ps = new Float64Array(n + 1), pc = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) { ps[i + 1] = ps[i] + (mask[i] ? Math.pow(10, lv[i] / 10) : 0); pc[i + 1] = pc[i] + mask[i]; }
  const g = new Float32Array(n).fill(NaN);
  let any = false;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    const a = Math.max(0, i - W), b = Math.min(n, i + W + 1), c = pc[b] - pc[a];
    g[i] = Math.min(maxDb, Math.max(minDb, targetDb - db((ps[b] - ps[a]) / c))); any = true;
  }
  if (!any) return new Float32Array(n);
  // saat hening: sambungkan gain sebelum & sesudahnya, supaya volume noise tidak naik-turun
  let prev = -1;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    if (prev < 0) g.fill(g[i], 0, i);
    else for (let j = prev + 1; j < i; j++) g[j] = g[prev] + (g[i] - g[prev]) * (j - prev) / (i - prev);
    prev = i;
  }
  g.fill(g[prev], prev + 1);
  // jeda panjang tidak ikut dikeraskan: kembali ke volume semula. Sisakan 0,4 detik di sekitar ucapan
  // supaya awal & akhir kata tidak terpotong.
  const PAD = 20; let last = -1e9; const near = new Uint8Array(n);
  for (let i = 0; i < n; i++) { if (mask[i]) last = i; if (i - last <= PAD) near[i] = 1; }
  last = 1e9;
  for (let i = n - 1; i >= 0; i--) { if (mask[i]) last = i; if (last - i <= PAD) near[i] = 1; }
  for (let i = 0; i < n; i++) if (!near[i] && g[i] > pauseDb) g[i] = pauseDb;
  const cs = new Float64Array(n + 1), out = new Float32Array(n), S = 15; // haluskan ±0,3 detik
  for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + g[i];
  for (let i = 0; i < n; i++) { const a = Math.max(0, i - S), b = Math.min(n, i + S + 1); out[i] = (cs[b] - cs[a]) / (b - a); }
  return out;
}
/** kalikan gain per potongan + limiter (lookahead 8 ms); hasil menimpa x */
function applyLevel(x, F, gainsDb, scale, sr, ceiling = 0.89) {
  const L = x.length, n = gainsDb.length, k = scale / I16;
  const gainAt = (i) => {
    const p = i / F - 0.5, a = Math.max(0, Math.min(n - 1, Math.floor(p))), b = Math.min(n - 1, a + 1), t = Math.min(1, Math.max(0, p - a));
    return gainsDb[a] + (gainsDb[b] - gainsDb[a]) * t;
  };
  const B = Math.round(sr / 1000), nb = Math.ceil(L / B);
  const need = new Float32Array(nb), gb = new Float32Array(nb + 1);
  for (let b = 0; b <= nb; b++) gb[b] = Math.pow(10, gainAt(b * B) / 20);
  for (let b = 0; b < nb; b++) {
    let pk = 0;
    for (let i = b * B, e = Math.min(L, i + B); i < e; i++) { const v = Math.abs(x[i]); if (v > pk) pk = v; }
    pk *= k * Math.max(gb[b], gb[b + 1]); need[b] = pk > ceiling ? ceiling / pk : 1;
  }
  const R = 8, mn = new Float32Array(nb), lim = new Float32Array(nb + 1);
  for (let b = 0; b < nb; b++) { let m = 1; for (let j = Math.max(0, b - R - 1); j <= Math.min(nb - 1, b + R + 1); j++) if (need[j] < m) m = need[j]; mn[b] = m; }
  for (let b = 0; b <= nb; b++) { let s = 0, c = 0; for (let j = Math.max(0, b - R); j <= Math.min(nb - 1, b + R); j++) { s += mn[j]; c++; } lim[b] = c ? s / c : 1; }
  let peak = 0;
  for (let b = 0; b < nb; b++) {
    for (let j = 0, i = b * B; j < B && i < L; j++, i++) {
      const t = j / B;
      let y = x[i] * k * (gb[b] + (gb[b + 1] - gb[b]) * t) * (lim[b] + (lim[b + 1] - lim[b]) * t);
      if (y > ceiling) y = ceiling; else if (y < -ceiling) y = -ceiling;
      if (Math.abs(y) > peak) peak = Math.abs(y);
      x[i] = DSP.toI16(y * I16);
    }
  }
  return peak;
}
function meanDb(lv, mask, want) {
  let s = 0, c = 0;
  for (let i = 0; i < lv.length; i++) if (mask[i] === want && lv[i] > -100) { s += Math.pow(10, lv[i] / 10); c++; }
  return c ? db(s / c) : null;
}

/* ---------- Opus (WebCodecs) → WebM ---------- */
const cat = (parts) => { let n = 0; for (const p of parts) n += p.length; const u = new Uint8Array(n); let o = 0; for (const p of parts) { u.set(p, o); o += p.length; } return u; };
const str = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
function uint(v, len) { const b = []; do { b.unshift(v % 256); v = Math.floor(v / 256); } while (v > 0); while (len && b.length < len) b.unshift(0); return Uint8Array.from(b); }
const f64 = (v) => { const d = new DataView(new ArrayBuffer(8)); d.setFloat64(0, v); return new Uint8Array(d.buffer); };
function el(id, body) { // ukuran selalu 8 byte: sederhana dan sah
  const b = Array.isArray(body) ? cat(body) : body, sz = uint(b.length, 8); sz[0] = 1;
  return cat([uint(id), sz, b]);
}
function webm(chunks, head, durMs) {
  const pre = head[10] | (head[11] << 8);
  const clusters = []; let cur = null;
  for (const c of chunks) {
    const ms = Math.round(c.ts / 1000);
    if (!cur || ms - cur.t >= 5000) { cur = { t: ms, blocks: [] }; clusters.push(cur); }
    const rel = ms - cur.t;
    cur.blocks.push(el(0xA3, [Uint8Array.of(0x81, rel >> 8, rel & 255, 0x80), c.data]));
  }
  const cl = clusters.map((c) => el(0x1F43B675, [el(0xE7, uint(c.t)), ...c.blocks]));
  const info = el(0x1549A966, [el(0x2AD7B1, uint(1000000)), el(0x4489, f64(durMs)), el(0x4D80, str('Amajing Notulen')), el(0x5741, str('Amajing Notulen'))]);
  const tracks = el(0x1654AE6B, el(0xAE, [
    el(0xD7, uint(1)), el(0x73C5, uint(1)), el(0x83, uint(2)), el(0x86, str('A_OPUS')),
    el(0x56AA, uint(Math.round(pre / 48000 * 1e9))), el(0x56BB, uint(80000000)), el(0x63A2, head), el(0xE1, [el(0xB5, f64(48000)), el(0x9F, uint(1))]),
  ]));
  const cues = (pos) => el(0x1C53BB6B, clusters.map((c, i) => el(0xBB, [el(0xB3, uint(c.t, 6)), el(0xB7, [el(0xF7, uint(1)), el(0xF1, uint(pos[i], 6))])])));
  let p = info.length + tracks.length + cues(clusters.map(() => 0)).length;
  const pos = cl.map((c) => { const q = p; p += c.length; return q; });
  const ebml = el(0x1A45DFA3, [el(0x4286, uint(1)), el(0x42F7, uint(1)), el(0x42F2, uint(4)), el(0x42F3, uint(8)), el(0x4282, str('webm')), el(0x4287, uint(4)), el(0x4285, uint(2))]);
  const segSize = uint(p, 8); segSize[0] = 1;
  return new Blob([ebml, uint(0x18538067), segSize, info, tracks, cues(pos), ...cl], { type: 'audio/webm;codecs=opus' });
}
async function encodeOpus(pcm, sr, bitrate) {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') throw new Error('no-webcodecs');
  const cfg = { codec: 'opus', sampleRate: sr, numberOfChannels: 1, bitrate };
  if (!(await AudioEncoder.isConfigSupported(cfg)).supported) throw new Error('opus-unsupported');
  const chunks = []; let head = null, err = null;
  const enc = new AudioEncoder({
    output: (c, meta) => {
      const u = new Uint8Array(c.byteLength); c.copyTo(u); chunks.push({ ts: c.timestamp, data: u });
      const d = meta && meta.decoderConfig && meta.decoderConfig.description;
      if (d && !head) head = new Uint8Array(ArrayBuffer.isView(d) ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d.slice(0));
    },
    error: (e) => { err = e; },
  });
  enc.configure(cfg);
  const B = sr; // 1 detik per potong
  for (let s = 0; s < pcm.length; s += B) {
    if (err) throw err;
    const part = pcm.slice(s, s + B);
    const ad = new AudioData({ format: 's16', sampleRate: sr, numberOfFrames: part.length, numberOfChannels: 1, timestamp: Math.round(s / sr * 1e6), data: part });
    enc.encode(ad); ad.close();
    while (enc.encodeQueueSize > 30 && !err) await new Promise((r) => setTimeout(r, 2));
    progress('encode', s / pcm.length);
  }
  await enc.flush();
  if (err) throw err;
  enc.close();
  if (!chunks.length) throw new Error('opus-empty');
  if (!head || head.length < 19) head = cat([str('OpusHead'), Uint8Array.of(1, 1, 0x38, 1, sr & 255, (sr >> 8) & 255, 0, 0, 0, 0, 0)]);
  return webm(chunks, head, pcm.length / sr * 1000);
}
function encodeMp3(pcm, sr) {
  importScripts('vendor/lamejs/lame.min.js');
  const enc = new lamejs.Mp3Encoder(1, sr, 32), parts = [], B = 1152 * 32;
  for (let s = 0; s < pcm.length; s += B) {
    const o = enc.encodeBuffer(pcm.subarray(s, s + B)); if (o.length) parts.push(new Uint8Array(o));
    progress('encode', s / pcm.length);
  }
  const o = enc.flush(); if (o.length) parts.push(new Uint8Array(o));
  return new Blob(parts, { type: 'audio/mpeg' });
}

onmessage = async (ev) => {
  const { pcm, sr, pre, opts } = ev.data; // pcm sudah dikalikan `pre` supaya presisi 16-bit terpakai penuh
  try {
    const res = new Int16Array(pcm.length), F = Math.round(sr * 0.02), preDb = 20 * Math.log10(pre);
    DSP.processChannel(pcm, res, sr, { strength: opts.strength, hum: opts.hum, snore: false, profile: { mode: 'auto' } }, (f) => progress('process', f));
    const lvIn = levels(pcm, F, 1), lvClean = levels(res, F, 2), mask = speechMask(lvClean);
    // tanpa boost: kembalikan ke volume semula
    const gains = opts.boost ? levelGains(lvClean, mask, -preDb) : new Float32Array(lvClean.length).fill(-preDb);
    const peak = applyLevel(res, F, gains, 2, sr);
    const lvOut = levels(res, F, 1);
    const mean = (lv, w, off) => { const v = meanDb(lv, mask, w); return v === null ? null : v + off; };
    // noise latar = nilai tengah (median) potongan tanpa ucapan; batuk/gumaman sesaat tidak ikut menentukan
    const noise = (lv, off) => { const a = []; for (let i = 0; i < lv.length; i++) if (!mask[i]) a.push(Math.max(-90, lv[i] + off)); return a.length >= 25 ? pct(a, 0.5) : null; };
    // "bagian yang pelan" = 20% bagian bicara terpelan, dihitung per ±3 detik ucapan (bukan per suku kata)
    const quiet = (lv, off) => {
      const a = []; let sum = 0, c = 0;
      for (let i = 0; i < lv.length; i++) { if (mask[i]) { sum += Math.pow(10, lv[i] / 10); c++; } if (c === 100) { a.push(db(sum / c)); sum = c = 0; } }
      return a.length >= 5 ? pct(a, 0.2) + off : null;
    };
    const stats = {
      speechIn: mean(lvIn, 1, -preDb), speechOut: mean(lvOut, 1, 0), noiseIn: noise(lvIn, -preDb), noiseOut: noise(lvOut, 0),
      quietIn: quiet(lvIn, -preDb), quietOut: quiet(lvOut, 0), peakDb: 20 * Math.log10(Math.max(peak, 1e-6)),
    };
    let blob;
    try { if (opts.forceMp3) throw new Error('mp3'); blob = await encodeOpus(res, sr, opts.bitrate || 24000); }
    catch (e) { if (!opts.forceMp3) console.warn('Opus tidak tersedia, pakai MP3:', e); blob = encodeMp3(res, sr); }
    postMessage({ type: 'done', blob, stats, duration: pcm.length / sr });
  } catch (e) { postMessage({ type: 'error', message: String((e && e.message) || e) }); }
};
