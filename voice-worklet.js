/* Amajing Notulen v2 — prosesor suara (AudioWorklet).
 *
 * notulen-agc     : penguat otomatis (auto gain / normalisasi suara).
 *                   Menaikkan suara pelan/jauh sampai ±-20 dBFS, maks +21 dB.
 *                   Gain hanya NAIK saat ada suara orang (bukan saat hening),
 *                   jadi sisa noise tidak ikut dikeraskan. Juga memberi sinyal
 *                   "ada suara / hening" ke aplikasi (dipakai fitur lewati jeda).
 * notulen-limiter : limiter peak dengan lookahead 5 ms, batas 0,9 (≈ -0,9 dBFS)
 *                   supaya suara keras tidak pecah.
 */

const dB = (x) => 20 * Math.log10(Math.max(x, 1e-9));

class AgcProcessor extends AudioWorkletProcessor {
  constructor(opts) {
    super();
    const o = (opts && opts.processorOptions) || {};
    this.target = Math.pow(10, (o.targetDb ?? -20) / 20);   // level suara yang dituju
    this.maxGain = Math.pow(10, (o.maxGainDb ?? 21) / 20);  // boost maksimal
    this.minGain = Math.pow(10, (o.minGainDb ?? -6) / 20);
    this.gain = 1; this.env = 0; this.vad = 0; this.floor = 1e-3;
    this.speech = false; this.hang = 0; this.tick = 0;
    this.enabled = true;
    this.port.onmessage = (e) => { if (e.data && 'enabled' in e.data) this.enabled = !!e.data.enabled; };
  }
  process(inputs, outputs) {
    const inp = inputs[0] && inputs[0][0];
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    if (!inp) { out.fill(0); return true; }
    const n = inp.length;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += inp[i] * inp[i];
    const rms = Math.sqrt(sum / n);
    // pengikut level: naik cepat, turun pelan (~300 ms)
    this.env = rms > this.env ? this.env * 0.6 + rms * 0.4 : this.env * 0.992 + rms * 0.008;
    // pengikut cepat (±65 ms) khusus deteksi suara, supaya akhir kalimat cepat terdeteksi
    this.vad = rms > this.vad ? rms : this.vad * 0.96 + rms * 0.04;
    // perkiraan lantai noise: ikuti level terendah, naik sangat pelan
    if (this.env < this.floor) this.floor = this.floor * 0.9 + this.env * 0.1;
    else this.floor *= 1.0004;
    // ada suara orang = level ±10 dB di atas lantai noise dan tidak terlalu senyap
    const voiced = this.vad > this.floor * 3.2 && this.vad > 3e-4;
    if (voiced) this.hang = 75; else if (this.hang > 0) this.hang--; // tahan ±200 ms
    this.speech = this.hang > 0;

    let desired = this.enabled ? this.target / Math.max(this.env, 1e-6) : 1;
    desired = Math.min(this.maxGain, Math.max(this.minGain, desired));
    const prev = this.gain;
    if (!this.enabled) this.gain = 1;
    else if (desired < this.gain) this.gain += (desired - this.gain) * 0.08;          // turun cepat (hindari pecah)
    else if (this.speech) this.gain += (desired - this.gain) * 0.004;                 // naik pelan, hanya saat ada suara
    // saat hening gain ditahan → noise tidak ikut dikeraskan
    const step = (this.gain - prev) / n;
    for (let i = 0; i < n; i++) out[i] = inp[i] * (prev + step * (i + 1));

    if (++this.tick >= 19) { // ±50 ms
      this.tick = 0;
      this.port.postMessage({ gainDb: dB(this.gain), levelDb: dB(this.env * this.gain), floorDb: dB(this.floor), speech: this.speech });
    }
    return true;
  }
}
registerProcessor('notulen-agc', AgcProcessor);

class LimiterProcessor extends AudioWorkletProcessor {
  constructor(opts) {
    super();
    const o = (opts && opts.processorOptions) || {};
    this.ceiling = o.ceiling ?? 0.9;
    this.look = Math.round(sampleRate * 0.005);     // lookahead 5 ms
    this.buf = new Float32Array(this.look + 1); this.w = 0;
    this.gain = 1; this.target = 1; this.hold = 0;
    this.attack = 4 / this.look;                     // sampai target sebelum puncak keluar
    this.release = 1 - Math.exp(-1 / (sampleRate * 0.08)); // lepas ±80 ms
  }
  process(inputs, outputs) {
    const inp = inputs[0] && inputs[0][0];
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    const n = out.length, L = this.buf.length, c = this.ceiling;
    for (let i = 0; i < n; i++) {
      const x = inp ? inp[i] : 0;
      const a = Math.abs(x);
      const need = a > c ? c / a : 1;
      if (need < this.target) { this.target = need; this.hold = this.look; }
      else if (this.hold > 0) this.hold--;
      else this.target = 1;
      if (this.target < this.gain) this.gain += (this.target - this.gain) * Math.min(1, this.attack);
      else this.gain += (this.target - this.gain) * this.release;
      // tunda sinyal 5 ms (lookahead), lalu kalikan gain
      const delayed = this.buf[this.w]; this.buf[this.w] = x; this.w = (this.w + 1) % L;
      let y = delayed * this.gain;
      if (y > c) y = c; else if (y < -c) y = -c;     // pengaman terakhir: tidak pernah lewat batas
      out[i] = y;
    }
    return true;
  }
}
registerProcessor('notulen-limiter', LimiterProcessor);
