/* Amajing Pembersih Suara — mesin DSP.
 * Dipakai oleh worker.js (pemrosesan), app.js (resampler saat menyiapkan audio),
 * dan bisa di-load di Node untuk pengujian (module.exports).
 * Semua sinyal disimpan sebagai Int16Array supaya hemat memori di HP.
 * Buffer hasil menyimpan sinyal dengan skala 0,5 (headroom 6 dB) sampai tahap akhir.
 */
(function (root) {
  'use strict';

  var TAU = Math.PI * 2;
  var I16 = 32768;

  // ---------------------------------------------------------------- FFT real (N titik lewat FFT kompleks N/2)
  function RFFT(n) {
    var m = n >> 1, bits = 0, i, b, r, x;
    this.n = n; this.m = m;
    while ((1 << bits) < m) bits++;
    this.rev = new Uint32Array(m);
    for (i = 0; i < m; i++) {
      r = 0; x = i;
      for (b = 0; b < bits; b++) { r = (r << 1) | (x & 1); x >>= 1; }
      this.rev[i] = r;
    }
    var h = Math.max(1, m >> 1);
    this.cm = new Float64Array(h); this.sm = new Float64Array(h);
    for (i = 0; i < h; i++) { this.cm[i] = Math.cos(TAU * i / m); this.sm[i] = Math.sin(TAU * i / m); }
    this.cn = new Float64Array(m + 1); this.sn = new Float64Array(m + 1);
    for (i = 0; i <= m; i++) { this.cn[i] = Math.cos(TAU * i / n); this.sn[i] = Math.sin(TAU * i / n); }
    this.zr = new Float64Array(m); this.zi = new Float64Array(m);
  }
  RFFT.prototype._fft = function (re, im, inv) {
    var m = this.m, rev = this.rev, cm = this.cm, sm = this.sm, i, j, k, t;
    for (i = 0; i < m; i++) {
      j = rev[i];
      if (j > i) { t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (var size = 2; size <= m; size <<= 1) {
      var half = size >> 1, step = m / size;
      for (i = 0; i < m; i += size) {
        for (j = 0, k = 0; j < half; j++, k += step) {
          var wr = cm[k], wi = inv ? sm[k] : -sm[k];
          var a = i + j, bb = a + half;
          var tr = re[bb] * wr - im[bb] * wi, ti = re[bb] * wi + im[bb] * wr;
          re[bb] = re[a] - tr; im[bb] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  };
  // x: panjang n -> re, im: panjang n/2+1
  RFFT.prototype.forward = function (x, re, im) {
    var m = this.m, zr = this.zr, zi = this.zi, i, k;
    for (i = 0; i < m; i++) { zr[i] = x[2 * i]; zi[i] = x[2 * i + 1]; }
    this._fft(zr, zi, false);
    for (k = 0; k <= m; k++) {
      var k1 = k === m ? 0 : k, k2 = k === 0 ? 0 : m - k;
      if (k2 === m) k2 = 0;
      var fer = (zr[k1] + zr[k2]) * 0.5, fei = (zi[k1] - zi[k2]) * 0.5;
      var for_ = (zi[k1] + zi[k2]) * 0.5, foi = -(zr[k1] - zr[k2]) * 0.5;
      var wr = this.cn[k], wi = -this.sn[k];
      re[k] = fer + wr * for_ - wi * foi;
      im[k] = fei + wr * foi + wi * for_;
    }
  };
  // re, im: panjang n/2+1 -> out: panjang n
  RFFT.prototype.inverse = function (re, im, out) {
    var m = this.m, zr = this.zr, zi = this.zi, k, i;
    for (k = 0; k < m; k++) {
      var j = m - k;
      var ar = re[k], ai = im[k], cr = re[j], ci = -im[j];
      var fer = (ar + cr) * 0.5, fei = (ai + ci) * 0.5;
      var dr = (ar - cr) * 0.5, di = (ai - ci) * 0.5;
      var wr = this.cn[k], wi = this.sn[k]; // 1/W^k = e^{+i2πk/n}
      var for_ = dr * wr - di * wi, foi = dr * wi + di * wr;
      zr[k] = fer - foi; zi[k] = fei + for_; // Fe + i*Fo
    }
    this._fft(zr, zi, true);
    var s = 1 / m;
    for (i = 0; i < m; i++) { out[2 * i] = zr[i] * s; out[2 * i + 1] = zi[i] * s; }
  };

  // ---------------------------------------------------------------- Biquad (rumus RBJ, bentuk DF2T)
  function Biquad(b0, b1, b2, a1, a2) {
    this.b0 = b0; this.b1 = b1; this.b2 = b2; this.a1 = a1; this.a2 = a2; this.z1 = 0; this.z2 = 0;
  }
  Biquad.prototype.run = function (buf, n) {
    var b0 = this.b0, b1 = this.b1, b2 = this.b2, a1 = this.a1, a2 = this.a2, z1 = this.z1, z2 = this.z2;
    for (var i = 0; i < n; i++) {
      var x = buf[i], y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      buf[i] = y;
    }
    // buang angka denormal supaya tidak lambat di bagian hening panjang
    this.z1 = Math.abs(z1) < 1e-25 ? 0 : z1;
    this.z2 = Math.abs(z2) < 1e-25 ? 0 : z2;
  };
  function rbj(type, fs, f0, Q) {
    var w = TAU * f0 / fs, cs = Math.cos(w), al = Math.sin(w) / (2 * Q), b0, b1, b2;
    if (type === 'hp') { b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = b0; }
    else if (type === 'lp') { b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = b0; }
    else { b0 = 1; b1 = -2 * cs; b2 = 1; } // notch
    var a0 = 1 + al;
    return new Biquad(b0 / a0, b1 / a0, b2 / a0, (-2 * cs) / a0, (1 - al) / a0);
  }
  // High-pass Butterworth orde 4 di 80 Hz + (opsional) notch 50 Hz dan harmoniknya
  function makeFilters(sr, hum) {
    var list = [rbj('hp', sr, 80, 0.5412), rbj('hp', sr, 80, 1.3066)];
    if (hum) {
      for (var h = 1; h <= 8; h++) {
        var f = 50 * h;
        if (f > sr * 0.45) break;
        list.push(rbj('notch', sr, f, f / 3)); // lebar takik ±3 Hz
      }
    }
    return list;
  }

  // ---------------------------------------------------------------- Resampler sederhana (turun rate)
  // Low-pass Butterworth orde 8 di 0,45 x rate tujuan, lalu interpolasi linear. Bisa dipakai bertahap (streaming).
  function Resampler(inRate, outRate) {
    this.ratio = inRate / outRate;
    this.pos = 0; this.prev = 0;
    this.lp = [];
    if (outRate < inRate) {
      var fc = 0.45 * outRate, qs = [0.5098, 0.6013, 0.9000, 2.5629];
      for (var i = 0; i < qs.length; i++) this.lp.push(rbj('lp', inRate, fc, qs[i]));
    }
  }
  Resampler.prototype.push = function (block) {
    var n = block.length, i;
    if (!n) return new Float32Array(0);
    var buf = new Float32Array(block);
    for (i = 0; i < this.lp.length; i++) this.lp[i].run(buf, n);
    var out = new Float32Array(Math.ceil(n / this.ratio) + 2), w = 0, pos = this.pos;
    while (pos <= n - 1) {
      var k = Math.floor(pos), f = pos - k;
      var a = k < 0 ? this.prev : buf[k];
      var b = k + 1 < n ? buf[k + 1] : a;
      out[w++] = a + f * (b - a);
      pos += this.ratio;
    }
    this.pos = pos - n;
    this.prev = buf[n - 1];
    return out.subarray(0, w);
  };

  // ---------------------------------------------------------------- Parameter kekuatan
  // alpha = faktor over-subtraction, floorDb = batas maksimal pengurangan noise, snoreDb = pengurangan dengkuran
  var STRENGTH = [
    { name: 'Ringan', alpha: 1.0, floorDb: -10, snoreDb: -6 },
    { name: 'Sedang', alpha: 1.6, floorDb: -16, snoreDb: -10 },
    { name: 'Kuat', alpha: 2.4, floorDb: -24, snoreDb: -15 }
  ];

  function fftSizeFor(sr) { return sr >= 32000 ? 2048 : 1024; }
  function hannPeriodic(n) {
    var w = new Float64Array(n);
    for (var i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(TAU * i / n);
    return w;
  }
  // baca satu frame dari buffer hasil (skala 0,5) ke frame berjendela
  function readFrame(src, p, n, win, frame) {
    var L = src.length, k = 2 / I16;
    for (var i = 0; i < n; i++) {
      var idx = p + i;
      frame[i] = (idx >= 0 && idx < L ? src[idx] * k : 0) * win[i];
    }
  }

  // ---------------------------------------------------------------- Profil noise
  // Otomatis: ambil contoh frame merata di seluruh file. Noise per bin = min(
  //   rata-rata 15% frame paling senyap, persentil-10 per bin yang dikoreksi bias distribusi eksponensial).
  function profileAuto(src, sr, n) {
    var hop = n >> 2, K = (n >> 1) + 1, L = src.length;
    var maxStart = Math.max(0, L - n);
    var M = Math.max(1, Math.min(2500, Math.floor(maxStart / hop) + 1));
    var fft = new RFFT(n), win = hannPeriodic(n), frame = new Float64Array(n);
    var re = new Float64Array(K), im = new Float64Array(K);
    var P = new Float32Array(M * K), E = new Float64Array(M), j, k;
    for (j = 0; j < M; j++) {
      var p = M === 1 ? 0 : Math.round(j * maxStart / (M - 1));
      readFrame(src, p, n, win, frame);
      fft.forward(frame, re, im);
      var e = 0, o = j * K;
      for (k = 0; k < K; k++) { var v = re[k] * re[k] + im[k] * im[k]; P[o + k] = v; e += v; }
      E[j] = e;
    }
    // urutkan frame berdasarkan energi; abaikan frame hening digital kalau masih ada frame lain
    var idx = []; for (j = 0; j < M; j++) idx.push(j);
    idx.sort(function (a, b) { return E[a] - E[b]; });
    var nonSilent = idx.filter(function (i) { return E[i] > 1e-9; });
    var pool = nonSilent.length >= 3 ? nonSilent : idx;
    var q = Math.max(1, Math.min(pool.length, Math.max(3, Math.ceil(pool.length * 0.15))));
    var noise = new Float64Array(K);
    for (j = 0; j < q; j++) { var o2 = pool[j] * K; for (k = 0; k < K; k++) noise[k] += P[o2 + k]; }
    for (k = 0; k < K; k++) noise[k] /= q;
    if (pool.length >= 40) {
      var col = new Float32Array(pool.length), pi = Math.floor(0.1 * (pool.length - 1));
      for (k = 0; k < K; k++) {
        for (j = 0; j < pool.length; j++) col[j] = P[pool[j] * K + k];
        col.sort();
        var est = col[pi] / 0.1054; // persentil-10 distribusi eksponensial = 0,1054 x rata-rata
        if (est < noise[k]) noise[k] = est;
      }
    }
    for (k = 0; k < K; k++) if (!(noise[k] > 1e-12)) noise[k] = 1e-12;
    return noise;
  }
  // Manual: rata-rata semua frame di rentang [start, end) (dalam sampel)
  function profileRange(src, sr, n, start, end) {
    var hop = n >> 2, K = (n >> 1) + 1;
    start = Math.max(0, Math.floor(start)); end = Math.min(src.length, Math.floor(end));
    if (end - start < n) throw new Error('RANGE_TOO_SHORT');
    var fft = new RFFT(n), win = hannPeriodic(n), frame = new Float64Array(n);
    var re = new Float64Array(K), im = new Float64Array(K), noise = new Float64Array(K), c = 0, k;
    for (var p = start; p + n <= end; p += hop) {
      readFrame(src, p, n, win, frame);
      fft.forward(frame, re, im);
      for (k = 0; k < K; k++) noise[k] += re[k] * re[k] + im[k] * im[k];
      c++;
    }
    for (k = 0; k < K; k++) { noise[k] /= c; if (!(noise[k] > 1e-12)) noise[k] = 1e-12; }
    return noise;
  }

  function clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
  function toI16(v) { v = Math.round(v); return v > 32767 ? 32767 : v < -32768 ? -32768 : v; }

  // ---------------------------------------------------------------- Proses satu channel
  // orig: Int16Array asli (tidak diubah). res: Int16Array tujuan (panjang sama), diisi hasil skala 0,5.
  // opts: { strength: 0|1|2, hum: bool, snore: bool, profile: {mode:'auto'} | {mode:'manual', start, end} }
  // progress(f) dipanggil dengan f 0..1. Mengembalikan statistik.
  function processChannel(orig, res, sr, opts, progress) {
    progress = progress || function () {};
    var L = orig.length, i, k, s0;
    var cfg = STRENGTH[opts.strength] || STRENGTH[1];

    // 1) Filter: high-pass 80 Hz + notch dengung
    var filters = makeFilters(sr, !!opts.hum), B = 65536, buf = new Float32Array(B);
    for (s0 = 0; s0 < L; s0 += B) {
      var nb = Math.min(B, L - s0);
      for (i = 0; i < nb; i++) buf[i] = orig[s0 + i] / I16;
      for (k = 0; k < filters.length; k++) filters[k].run(buf, nb);
      for (i = 0; i < nb; i++) res[s0 + i] = toI16(buf[i] * 0.5 * I16);
      progress(0.08 * (s0 + nb) / L);
    }

    // 2) Profil noise
    var n = fftSizeFor(sr), hop = n >> 2, K = (n >> 1) + 1;
    var noise = opts.profile && opts.profile.mode === 'manual'
      ? profileRange(res, sr, n, opts.profile.start, opts.profile.end)
      : profileAuto(res, sr, n);
    progress(0.12);

    // 3) STFT + spectral gating (Wiener decision-directed) + penekan dengkuran, overlap-add in-place
    var fft = new RFFT(n), win = hannPeriodic(n), frame = new Float64Array(n), outF = new Float64Array(n);
    var re = new Float64Array(K), im = new Float64Array(K), P = new Float64Array(K);
    var G = new Float64Array(K), Gs = new Float64Array(K), prevA2 = new Float64Array(K), ola = new Float64Array(n);
    var alpha = cfg.alpha, gFloor = Math.pow(10, cfg.floorDb / 20), DD = 0.98, olaScale = 1 / 1.5;
    var binHz = sr / n;
    var kLo0 = Math.max(1, Math.ceil(60 / binHz)), kLo1 = Math.min(K - 1, Math.floor(500 / binHz));
    var kTap = Math.min(K - 1, Math.floor(800 / binHz));
    var kM0 = Math.min(K - 1, Math.ceil(1000 / binHz)), kM1 = Math.min(K - 1, Math.floor(4000 / binHz));
    var Nlow = 0, Nmid = 0;
    for (k = kLo0; k <= kLo1; k++) Nlow += noise[k];
    for (k = kM0; k <= kM1; k++) Nmid += noise[k];
    var snoreFloor = Math.pow(10, cfg.snoreDb / 20), dt = hop / sr;
    var sn = { inBurst: false, start: 0, off: 0, lastEnd: -1e9, lastLen: 0, recurring: false, sm: 0 };
    var snoreFrames = 0;
    var H = Math.ceil(L / hop), inE = new Float32Array(H), outE = new Float32Array(H);
    var peak = 0, first = true, fi = 0;
    var totalFrames = Math.ceil((L + n - hop) / hop);
    var EPS = 1e-12;

    for (var p = -n + hop; p < L; p += hop, fi++) {
      readFrame(res, p, n, win, frame);
      fft.forward(frame, re, im);
      var Elow = 0, Emid = 0;
      for (k = 0; k < K; k++) P[k] = re[k] * re[k] + im[k] * im[k];
      for (k = kLo0; k <= kLo1; k++) Elow += P[k];
      for (k = kM0; k <= kM1; k++) Emid += P[k];

      // gain pengurang noise
      for (k = 0; k < K; k++) {
        var Nk = noise[k] * alpha, gam = P[k] / Nk, inst = gam > 1 ? gam - 1 : 0;
        var xi = first ? inst : DD * prevA2[k] / Nk + (1 - DD) * inst;
        G[k] = xi / (1 + xi);
      }
      first = false;
      Gs[0] = Math.max(gFloor, (2 * G[0] + G[1]) / 3);
      for (k = 1; k < K - 1; k++) Gs[k] = Math.max(gFloor, 0.25 * G[k - 1] + 0.5 * G[k] + 0.25 * G[k + 1]);
      Gs[K - 1] = Math.max(gFloor, (G[K - 2] + 2 * G[K - 1]) / 3);
      for (k = 0; k < K; k++) prevA2[k] = Gs[k] * Gs[k] * P[k];

      // penekan dengkuran: semburan energi rendah (60–500 Hz) yang berulang, bukan dominan suara bicara
      if (opts.snore) {
        var t = p / sr;
        var lowSig = Math.max(Elow - Nlow, 0), midSig = Math.max(Emid - Nmid, 0);
        var lowExc = 10 * Math.log10((Elow + EPS) / (Nlow + EPS));
        var tilt = 10 * Math.log10((lowSig + EPS) / (midSig + 0.25 * Nmid + EPS));
        var like = clamp01((lowExc - 8) / 6) * clamp01((tilt - 14) / 8);
        var cand = like >= 0.5;
        if (cand) {
          if (!sn.inBurst) {
            var gap = t - sn.lastEnd;
            sn.inBurst = true; sn.start = t;
            sn.recurring = gap >= 0.8 && gap <= 15 && sn.lastLen >= 0.25 && sn.lastLen <= 5;
          }
          sn.off = 0;
        } else if (sn.inBurst) {
          sn.off += dt;
          if (sn.off >= 0.15) {
            sn.inBurst = false;
            var endT = t - sn.off;
            sn.lastLen = endT - sn.start; sn.lastEnd = endT;
          }
        }
        var active = sn.inBurst && sn.recurring && (t - sn.start) <= 5;
        var target = active ? 1 : 0;
        sn.sm += (target - sn.sm) * (target > sn.sm ? 0.6 : 0.15);
        if (sn.sm > 0.01) {
          var sg = 1 - sn.sm * (1 - snoreFloor);
          for (k = 0; k <= kLo1; k++) Gs[k] *= sg;
          for (k = kLo1 + 1; k <= kTap; k++) Gs[k] *= sg + (1 - sg) * (k - kLo1) / (kTap - kLo1 + 1);
          if (p >= 0 && sn.sm > 0.5) snoreFrames++;
        }
      }

      for (k = 0; k < K; k++) { re[k] *= Gs[k]; im[k] *= Gs[k]; }
      fft.inverse(re, im, outF);
      for (i = 0; i < n; i++) ola[i] += outF[i] * win[i] * olaScale;

      // sampel [p, p+hop) sudah lengkap: tulis ke buffer hasil (posisi ini sudah tidak dibaca lagi)
      var hi = p >= 0 ? (p / hop) | 0 : -1, ei = 0, eo = 0;
      for (i = 0; i < hop; i++) {
        var idx = p + i;
        if (idx >= 0 && idx < L) {
          var y = ola[i], a = y < 0 ? -y : y, x0 = orig[idx] / I16;
          if (a > peak) peak = a;
          res[idx] = toI16(y * 0.5 * I16);
          ei += x0 * x0; eo += y * y;
        }
      }
      if (hi >= 0 && hi < H) { inE[hi] = ei; outE[hi] = eo; }
      ola.copyWithin(0, hop); ola.fill(0, n - hop);
      if ((fi & 255) === 0) progress(0.12 + 0.88 * fi / totalFrames);
    }
    progress(1);

    // statistik: perubahan level di 10% bagian paling senyap dan 10% bagian paling keras (sebelum normalisasi)
    // abaikan potongan hening digital (< −100 dBFS), misalnya jeda kosong di awal/akhir file
    var minE = hop * 1e-10, ord = []; for (i = 0; i < H; i++) if (inE[i] > minE) ord.push(i);
    ord.sort(function (a, b) { return inE[a] - inE[b]; });
    var q = Math.max(1, Math.floor(ord.length * 0.1)), li = 0, lo = 0, rat = [];
    // bagian senyap: median rasio per potongan (tahan terhadap beberapa potongan yang menyimpang)
    for (i = 0; i < q && i < ord.length; i++) rat.push((outE[ord[i]] + EPS) / (inE[ord[i]] + EPS));
    rat.sort(function (a, b) { return a - b; });
    for (i = Math.max(0, ord.length - q); i < ord.length; i++) { li += inE[ord[i]]; lo += outE[ord[i]]; }
    return {
      peak: peak,
      quietDb: rat.length ? 10 * Math.log10(rat[rat.length >> 1]) : 0,
      loudDb: ord.length ? 10 * Math.log10((lo + EPS) / (li + EPS)) : 0,
      snoreSec: snoreFrames * dt
    };
  }

  // Kalikan buffer hasil (skala 0,5) dengan faktor akhir -> PCM 16-bit final
  function applyGain(res, f) {
    for (var i = 0, L = res.length; i < L; i++) res[i] = toI16(res[i] * f);
  }

  // ---------------------------------------------------------------- WAV 16-bit
  function wavParts(chans, sr) {
    var nc = chans.length, L = chans[0].length, bytes = L * nc * 2;
    var h = new DataView(new ArrayBuffer(44));
    function str(o, s) { for (var i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); }
    str(0, 'RIFF'); h.setUint32(4, 36 + bytes, true); str(8, 'WAVE');
    str(12, 'fmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, nc, true);
    h.setUint32(24, sr, true); h.setUint32(28, sr * nc * 2, true); h.setUint16(32, nc * 2, true); h.setUint16(34, 16, true);
    str(36, 'data'); h.setUint32(40, bytes, true);
    var parts = [h.buffer];
    if (nc === 1) { parts.push(chans[0]); return parts; }
    var C = 1 << 20;
    for (var s = 0; s < L; s += C) {
      var m = Math.min(C, L - s), blk = new Int16Array(m * nc);
      for (var i = 0; i < m; i++) for (var c = 0; c < nc; c++) blk[i * nc + c] = chans[c][s + i];
      parts.push(blk);
    }
    return parts;
  }

  // ---------------------------------------------------------------- MP3 (lamejs, LGPL) — encoder dipasok dari luar
  function mp3Kbps(sr, nc) { return sr >= 32000 ? (nc === 1 ? 128 : 192) : (nc === 1 ? 64 : 96); }
  function encodeMp3(lame, chans, sr, progress) {
    var nc = chans.length, L = chans[0].length, kbps = mp3Kbps(sr, nc);
    var enc = new lame.Mp3Encoder(nc, sr, kbps), parts = [], B = 1152 * 32;
    for (var s = 0; s < L; s += B) {
      var e = Math.min(L, s + B), l = chans[0].subarray(s, e);
      var out = nc === 1 ? enc.encodeBuffer(l) : enc.encodeBuffer(l, chans[1].subarray(s, e));
      if (out.length) parts.push(new Uint8Array(out));
      if (progress && ((s / B) & 15) === 0) progress(e / L);
    }
    var fin = enc.flush();
    if (fin.length) parts.push(new Uint8Array(fin));
    if (progress) progress(1);
    return parts;
  }

  // ---------------------------------------------------------------- Pengurai frame MP3 (untuk decode bertahap via WebCodecs)
  var BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  var BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  var SRT = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  function mp3Header(u8, i) {
    if (i + 4 > u8.length || u8[i] !== 0xFF || (u8[i + 1] & 0xE0) !== 0xE0) return null;
    var ver = (u8[i + 1] >> 3) & 3, layer = (u8[i + 1] >> 1) & 3;
    if (ver === 1 || layer !== 1) return null;
    var bri = (u8[i + 2] >> 4) & 15, sri = (u8[i + 2] >> 2) & 3;
    if (bri === 0 || bri === 15 || sri === 3) return null;
    var pad = (u8[i + 2] >> 1) & 1, mode = (u8[i + 3] >> 6) & 3;
    var sr = SRT[ver][sri], br = (ver === 3 ? BR1 : BR2)[bri] * 1000;
    var len = ver === 3 ? Math.floor(144 * br / sr) + pad : Math.floor(72 * br / sr) + pad;
    return { ver: ver, sr: sr, len: len, spf: ver === 3 ? 1152 : 576, ch: mode === 3 ? 1 : 2 };
  }
  function isMp3(u8) {
    if (u8.length > 3 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) return true;
    var h = mp3Header(u8, 0);
    return !!(h && mp3Header(u8, h.len));
  }
  function parseMp3(u8) {
    var pos = 0, L = u8.length;
    if (L > 10 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
      pos = 10 + (((u8[6] & 0x7f) << 21) | ((u8[7] & 0x7f) << 14) | ((u8[8] & 0x7f) << 7) | (u8[9] & 0x7f));
      if (u8[5] & 0x10) pos += 10;
    }
    var base = null;
    while (pos + 4 <= L) { // cari frame pertama yang diikuti frame valid
      var h = mp3Header(u8, pos), h2 = h && mp3Header(u8, pos + h.len);
      if (h && h2 && h2.sr === h.sr && h2.ver === h.ver) { base = h; break; }
      pos++;
    }
    if (!base) return null;
    var cap = 4096, off = new Uint32Array(cap), len = new Uint32Array(cap), count = 0, lost = false;
    while (pos + 4 <= L) {
      var f = mp3Header(u8, pos);
      var ok = f && f.sr === base.sr && f.ver === base.ver && pos + f.len <= L;
      if (ok && lost) { var nx = mp3Header(u8, pos + f.len); ok = !!(nx && nx.sr === base.sr) || pos + f.len === L; }
      if (!ok) { pos++; lost = true; continue; }
      lost = false;
      if (count === cap) {
        cap *= 2;
        var o2 = new Uint32Array(cap); o2.set(off); off = o2;
        var l2 = new Uint32Array(cap); l2.set(len); len = l2;
      }
      off[count] = pos; len[count] = f.len; count++;
      pos += f.len;
    }
    // frame info Xing/Info/VBRI (tanpa audio) dibuang
    var skip = 0;
    if (count) {
      var a = off[0], e = Math.min(a + len[0], L), tag = '';
      for (var j = a + 4; j + 4 <= e && j < a + 64; j++) {
        tag = String.fromCharCode(u8[j], u8[j + 1], u8[j + 2], u8[j + 3]);
        if (tag === 'Xing' || tag === 'Info' || tag === 'VBRI') { skip = 1; break; }
      }
    }
    return {
      sampleRate: base.sr, channels: base.ch, spf: base.spf,
      offsets: off.subarray(skip, count), lengths: len.subarray(skip, count), count: count - skip
    };
  }

  // ---------------------------------------------------------------- Puncak untuk gambar waveform
  function peaks(chans, cols) {
    var L = chans[0].length, out = new Float32Array(cols);
    for (var c = 0; c < cols; c++) {
      var a = Math.floor(c * L / cols), b = Math.max(a + 1, Math.floor((c + 1) * L / cols)), m = 0;
      var step = Math.max(1, Math.floor((b - a) / 4000)); // cukup sampling untuk kolom yang sangat panjang
      for (var ch = 0; ch < chans.length; ch++) {
        var d = chans[ch];
        for (var i = a; i < b && i < L; i += step) { var v = d[i] < 0 ? -d[i] : d[i]; if (v > m) m = v; }
      }
      out[c] = m / I16;
    }
    return out;
  }

  var api = {
    RFFT: RFFT, Biquad: Biquad, rbj: rbj, makeFilters: makeFilters, Resampler: Resampler,
    STRENGTH: STRENGTH, fftSizeFor: fftSizeFor, profileAuto: profileAuto, profileRange: profileRange,
    processChannel: processChannel, applyGain: applyGain, wavParts: wavParts,
    mp3Kbps: mp3Kbps, encodeMp3: encodeMp3, isMp3: isMp3, parseMp3: parseMp3, peaks: peaks, toI16: toI16
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DSP = api;
})(typeof self !== 'undefined' ? self : this);
