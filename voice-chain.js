/* Amajing Notulen v2 — rantai "Penjernih suara" (Web Audio).
 *
 *   mic ─► high-pass 80 Hz (×2, 24 dB/oktaf) ─► low-pass 7.500 Hz
 *       ─► RNNoise (peredam noise, WASM, 48 kHz)        ← noise diredam DULU
 *       ─► auto gain (boost suara pelan, maks +21 dB)    ← baru dikeraskan
 *       ─► kompresor ringan ─► limiter (batas 0,9) ─► keluaran mono
 *
 * Bisa dipakai dengan AudioContext (rekam langsung) maupun OfflineAudioContext
 * (uji / proses file).  window.VoiceChain.build(ctx, source, opts) → Promise<chain>
 */
(function (global) {
  'use strict';
  const BASE = (document.currentScript && document.currentScript.src) ? new URL('.', document.currentScript.src).href : './';
  const wasmCache = {};
  const hasSimd = () => WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
  async function rnnoiseWasm() {
    const file = hasSimd() ? 'rnnoise_simd.wasm' : 'rnnoise.wasm';
    if (!wasmCache[file]) wasmCache[file] = fetch(BASE + 'vendor/rnnoise/' + file).then((r) => { if (!r.ok) throw new Error('wasm ' + r.status); return r.arrayBuffer(); });
    return (await wasmCache[file]).slice(0); // salinan: buffer dipindah ke worklet
  }
  const loaded = new WeakMap();
  async function loadModules(ctx) {
    if (loaded.has(ctx)) return loaded.get(ctx);
    const p = (async () => {
      await ctx.audioWorklet.addModule(BASE + 'voice-worklet.js');
      let rnn = false;
      if (ctx.sampleRate === 48000) {
        try { await ctx.audioWorklet.addModule(BASE + 'vendor/rnnoise/rnnoise-worklet.js'); rnn = true; } catch (e) { console.warn('RNNoise gagal dimuat', e); }
      }
      return { rnn };
    })();
    loaded.set(ctx, p);
    return p;
  }
  const mono = (node) => { node.channelCount = 1; node.channelCountMode = 'explicit'; node.channelInterpretation = 'speakers'; return node; };

  async function build(ctx, source, opts = {}) {
    const { rnn } = await loadModules(ctx);
    const nodes = [];
    const add = (n) => { nodes.push(mono(n)); return n; };
    const hp1 = add(new BiquadFilterNode(ctx, { type: 'highpass', frequency: 80, Q: 0.7071 }));
    const hp2 = add(new BiquadFilterNode(ctx, { type: 'highpass', frequency: 80, Q: 0.7071 }));
    const lp = add(new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 7500, Q: 0.7071 }));
    let denoise = null;
    if (rnn && opts.denoise !== false) {
      denoise = add(new AudioWorkletNode(ctx, '@sapphi-red/web-noise-suppressor/rnnoise', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
        processorOptions: { maxChannels: 1, wasmBinary: await rnnoiseWasm() },
      }));
    }
    const agc = add(new AudioWorkletNode(ctx, 'notulen-agc', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      processorOptions: { targetDb: opts.targetDb ?? -20, maxGainDb: opts.maxGainDb ?? 21 },
    }));
    const comp = add(new DynamicsCompressorNode(ctx, { threshold: -24, knee: 10, ratio: 3, attack: 0.005, release: 0.25 }));
    const lim = add(new AudioWorkletNode(ctx, 'notulen-limiter', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { ceiling: 0.9 },
    }));
    const chain = [hp1, hp2, lp, denoise, agc, comp, lim].filter(Boolean);
    source.connect(chain[0]);
    for (let i = 0; i < chain.length - 1; i++) chain[i].connect(chain[i + 1]);
    if (opts.onStats) agc.port.onmessage = (e) => opts.onStats(e.data);
    return {
      input: chain[0], output: lim, agc, rnnoise: !!denoise,
      destroy() { try { source.disconnect(chain[0]); } catch { /* */ } chain.forEach((n) => { try { n.disconnect(); } catch { /* */ } if (n.port) n.port.postMessage('destroy'); }); },
    };
  }

  /** Proses AudioBuffer secara offline (dipakai untuk uji & perbandingan). */
  async function processBuffer(buf, opts = {}) {
    const sr = 48000;
    const len = Math.ceil(buf.duration * sr);
    const off = new OfflineAudioContext(1, len, sr);
    const src = new AudioBufferSourceNode(off, { buffer: buf });
    const chain = await build(off, src, opts);
    chain.output.connect(off.destination);
    src.start();
    // RNNoise memuat WASM-nya secara async di dalam worklet; beri waktu sebelum audio mengalir
    if (chain.rnnoise) off.suspend(128 / sr).then(() => setTimeout(() => off.resume(), 600));
    return off.startRendering();
  }

  global.VoiceChain = { build, processBuffer, loadModules };
})(typeof window !== 'undefined' ? window : globalThis);
