/**
 * 768d Adaptive Soft-Whitening Isotropy Core (Node.js zero-dependency mirror).
 *
 * Mirrors repo/argent/lantern/core/isotropy_frame.py:
 * - Adaptive PCA soft-whitening fit & <0.05ms read-time projection
 * - Background noise Z-score calibration
 * - CJK 2-gram + ASCII term extraction & OOV dual-lock computation
 */

import fs from 'node:fs';

export const SCHEMA_FRAME = 'lantern-isotropy-frame/v1';

const CJK_RUN_RE = /[\u3400-\u9fff]+/g;
const ASCII_TERM_RE = /[a-z0-9][a-z0-9_.-]{1,}/g;

const POLICY = (() => {
  let base = {};
  try {
    base = JSON.parse(fs.readFileSync(new URL('../../atlas/core/memory-policy.json', import.meta.url), 'utf8'));
  } catch {
    base = {};
  }
  const overlayPath = process.env.ARGENT_POLICY_OVERLAY;
  if (overlayPath) {
    try {
      const overlay = JSON.parse(fs.readFileSync(overlayPath, 'utf8'));
      if (overlay && typeof overlay === 'object') Object.assign(base, overlay);
    } catch { /* ignore unreadable overlay */ }
  }
  return base;
})();

const CJK_STOP_BIGRAMS = new Set(POLICY.cjk_stop_bigrams || []);
const PROJECT_STOP_TERMS = new Set(POLICY.high_df_stop_terms || []);
const ASCII_STOPWORDS = new Set(POLICY.ascii_stopwords || []);

function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function encodeF32B64(values) {
  const f32 = values instanceof Float32Array ? values : Float32Array.from(values);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString('base64');
}

function decodeF32B64(b64Str) {
  if (!b64Str) return new Float32Array(0);
  const buf = Buffer.from(b64Str, 'base64');
  const count = Math.floor(buf.byteLength / 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = buf.readFloatLE(i * 4);
  }
  return out;
}

function adaptiveParams(n) {
  if (!n || n <= 0) throw new Error('Cannot fit isotropy frame on empty vector set');
  let m = Math.min(24, Math.max(4, Math.floor(Math.sqrt(n) / 3)));
  if (n < 16) {
    m = n > 2 ? Math.min(m, Math.max(1, n - 2)) : 1;
  }
  const eps = n < 2000 ? 0.025 : 0.005;
  return { m, eps };
}

function deterministicSampleIndices(n, maxSamples = 12000, seed = 20261213) {
  if (n <= maxSamples) {
    const all = new Array(n);
    for (let i = 0; i < n; i += 1) all[i] = i;
    return all;
  }
  const rng = mulberry32(seed);
  const pool = new Array(n);
  for (let i = 0; i < n; i += 1) pool[i] = i;
  for (let i = 0; i < maxSamples; i += 1) {
    const j = i + Math.floor(rng() * (n - i));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  return pool.slice(0, maxSamples).sort((a, b) => a - b);
}

function normalizeVecF32(vec) {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  const out = new Float32Array(vec.length);
  if (norm <= 1e-12) return out;
  const inv = 1 / norm;
  for (let i = 0; i < vec.length; i += 1) out[i] = vec[i] * inv;
  return out;
}

export function fitIsotropyFrame(vectors, opts = {}) {
  const n = vectors?.length || 0;
  if (n === 0) throw new Error('vectors must be non-empty');
  const dims = vectors[0].length;
  const maxSamples = opts.maxSamples ?? 12000;
  const noisePairs = opts.noisePairs ?? 5000;
  const seed = opts.seed ?? 20261213;
  const { m, eps } = adaptiveParams(n);

  const sampleIdx = deterministicSampleIndices(n, maxSamples, seed);
  const ns = sampleIdx.length;
  const mu = new Float64Array(dims);
  for (let r = 0; r < ns; r += 1) {
    const row = vectors[sampleIdx[r]];
    for (let d = 0; d < dims; d += 1) mu[d] += row[d];
  }
  for (let d = 0; d < dims; d += 1) mu[d] /= ns;

  let rawMeanNormSq = 0;
  for (let d = 0; d < dims; d += 1) rawMeanNormSq += mu[d] * mu[d];
  const rawMeanNorm = Math.sqrt(rawMeanNormSq);

  const centered = new Float64Array(ns * dims);
  for (let r = 0; r < ns; r += 1) {
    const row = vectors[sampleIdx[r]];
    const off = r * dims;
    for (let d = 0; d < dims; d += 1) centered[off + d] = row[d] - mu[d];
  }

  // Covariance matrix C = (1 / ns) * Xc^T Xc
  const cov = new Float64Array(dims * dims);
  for (let r = 0; r < ns; r += 1) {
    const off = r * dims;
    for (let i = 0; i < dims; i += 1) {
      const ri = centered[off + i];
      if (ri === 0) continue;
      const cRow = i * dims;
      for (let j = i; j < dims; j += 1) {
        cov[cRow + j] += ri * centered[off + j];
      }
    }
  }
  const invN = 1 / Math.max(1, ns);
  for (let i = 0; i < dims; i += 1) {
    for (let j = i; j < dims; j += 1) {
      const val = cov[i * dims + j] * invN;
      cov[i * dims + j] = val;
      cov[j * dims + i] = val;
    }
  }

  const rng = mulberry32(seed + 17);
  const eigvals = [];
  const eigvecsFlat = new Float32Array(m * dims);

  for (let k = 0; k < m; k += 1) {
    const v = new Float64Array(dims);
    for (let d = 0; d < dims; d += 1) v[d] = rng() - 0.5;
    for (let prev = 0; prev < k; prev += 1) {
      const pOff = prev * dims;
      let dot = 0;
      for (let d = 0; d < dims; d += 1) dot += v[d] * eigvecsFlat[pOff + d];
      for (let d = 0; d < dims; d += 1) v[d] -= dot * eigvecsFlat[pOff + d];
    }
    let vn = 0;
    for (let d = 0; d < dims; d += 1) vn += v[d] * v[d];
    vn = Math.sqrt(vn);
    if (vn <= 1e-12) {
      v.fill(0);
      v[k % dims] = 1;
    } else {
      for (let d = 0; d < dims; d += 1) v[d] /= vn;
    }

    const w = new Float64Array(dims);
    for (let it = 0; it < 40; it += 1) {
      for (let i = 0; i < dims; i += 1) {
        let sum = 0;
        const cRow = i * dims;
        for (let j = 0; j < dims; j += 1) sum += cov[cRow + j] * v[j];
        w[i] = sum;
      }
      for (let prev = 0; prev < k; prev += 1) {
        const pOff = prev * dims;
        let dot = 0;
        for (let d = 0; d < dims; d += 1) dot += w[d] * eigvecsFlat[pOff + d];
        for (let d = 0; d < dims; d += 1) w[d] -= dot * eigvecsFlat[pOff + d];
      }
      let lam = 0;
      for (let d = 0; d < dims; d += 1) lam += w[d] * w[d];
      lam = Math.sqrt(lam);
      if (lam <= 1e-12) break;
      const invL = 1 / lam;
      let diff = 0;
      for (let d = 0; d < dims; d += 1) {
        const nxt = w[d] * invL;
        diff += Math.abs(nxt - v[d]);
        v[d] = nxt;
      }
      if (diff < 1e-7) break;
    }

    let rq = 0;
    for (let i = 0; i < dims; i += 1) {
      let rowDot = 0;
      const cRow = i * dims;
      for (let j = 0; j < dims; j += 1) rowDot += cov[cRow + j] * v[j];
      rq += v[i] * rowDot;
    }
    rq = Math.max(0, rq);
    eigvals.push(rq);
    const kOff = k * dims;
    for (let d = 0; d < dims; d += 1) eigvecsFlat[kOff + d] = v[d];

    for (let i = 0; i < dims; i += 1) {
      const vi = rq * v[i];
      const cRow = i * dims;
      for (let j = 0; j < dims; j += 1) cov[cRow + j] -= vi * v[j];
    }
  }

  const scales = eigvals.map((lam) => Math.sqrt(eps / (lam + eps)) - 1);
  const muF32 = new Float32Array(dims);
  for (let d = 0; d < dims; d += 1) muF32[d] = mu[d];

  const whitened = new Array(ns);
  const tmpC = new Float32Array(dims);
  for (let r = 0; r < ns; r += 1) {
    const off = r * dims;
    for (let d = 0; d < dims; d += 1) tmpC[d] = centered[off + d];
    const vp = new Float32Array(tmpC);
    for (let k = 0; k < m; k += 1) {
      const kOff = k * dims;
      let dot = 0;
      for (let d = 0; d < dims; d += 1) dot += tmpC[d] * eigvecsFlat[kOff + d];
      const coef = scales[k] * dot;
      for (let d = 0; d < dims; d += 1) vp[d] += coef * eigvecsFlat[kOff + d];
    }
    whitened[r] = normalizeVecF32(vp);
  }

  // Noise calibration
  const rngN = mulberry32(seed + 99);
  const pairCount = ns > 1 ? Math.min(noisePairs, Math.max(1, Math.floor((ns * (ns - 1)) / 2))) : 0;
  let rawSum = 0;
  let rawSq = 0;
  let whiteSum = 0;
  let whiteSq = 0;
  for (let p = 0; p < pairCount; p += 1) {
    const i = Math.floor(rngN() * ns);
    let j = Math.floor(rngN() * ns);
    if (i === j) j = (i + 1) % ns;
    const vi = vectors[sampleIdx[i]];
    const vj = vectors[sampleIdx[j]];
    const wi = whitened[i];
    const wj = whitened[j];
    let rDot = 0;
    let wDot = 0;
    for (let d = 0; d < dims; d += 1) {
      rDot += vi[d] * vj[d];
      wDot += wi[d] * wj[d];
    }
    rawSum += rDot;
    rawSq += rDot * rDot;
    whiteSum += wDot;
    whiteSq += wDot * wDot;
  }
  const rawPairMean = pairCount > 0 ? rawSum / pairCount : 0;
  const rawPairStd = pairCount > 0 ? Math.sqrt(Math.max(0, rawSq / pairCount - rawPairMean * rawPairMean)) : 0;
  const noiseMean = pairCount > 0 ? whiteSum / pairCount : 0;
  const noiseStd = pairCount > 0
    ? Math.max(Math.sqrt(Math.max(0, whiteSq / pairCount - noiseMean * noiseMean)), 1e-4)
    : 1e-4;

  return {
    schema: SCHEMA_FRAME,
    model_fingerprint: String(opts.modelFingerprint || ''),
    source_digest: String(opts.sourceDigest || ''),
    dimensions: dims,
    sample_count: n,
    whiten_k: m,
    whiten_eps: eps,
    raw_mean_norm: Number(rawMeanNorm.toFixed(6)),
    raw_pair_mean: Number(rawPairMean.toFixed(6)),
    raw_pair_std: Number(rawPairStd.toFixed(6)),
    noise_mean: Number(noiseMean.toFixed(6)),
    noise_std: Number(noiseStd.toFixed(6)),
    eigvals: eigvals.map((x) => Number(x.toFixed(8))),
    scales: scales.map((x) => Number(x.toFixed(8))),
    mu_f32_b64: encodeF32B64(muF32),
    eigvecs_f32_b64: encodeF32B64(eigvecsFlat),
    created_at: new Date().toISOString(),
  };
}

export function parseIsotropyFrame(frameDict) {
  if (!frameDict || frameDict.schema !== SCHEMA_FRAME) return null;
  const dimensions = Number(frameDict.dimensions || 0);
  const whitenK = Number(frameDict.whiten_k || 0);
  if (dimensions <= 0 || whitenK < 0) return null;
  const mu = decodeF32B64(frameDict.mu_f32_b64);
  const eigvecs = decodeF32B64(frameDict.eigvecs_f32_b64);
  const scales = Float32Array.from(frameDict.scales || []);
  if (mu.length !== dimensions || eigvecs.length !== whitenK * dimensions) return null;

  const eigvecsT = new Float32Array(dimensions * whitenK);
  for (let i = 0; i < whitenK; i += 1) {
    const rowOff = i * dimensions;
    for (let d = 0; d < dimensions; d += 1) {
      eigvecsT[d * whitenK + i] = eigvecs[rowOff + d];
    }
  }

  return {
    schema: SCHEMA_FRAME,
    modelFingerprint: String(frameDict.model_fingerprint || ''),
    sourceDigest: String(frameDict.source_digest || ''),
    dimensions,
    whitenK,
    noiseMean: Number(frameDict.noise_mean ?? 0),
    noiseStd: Math.max(Number(frameDict.noise_std ?? 0.074), 1e-4),
    scales,
    mu,
    eigvecs,
    _eigvecsT: eigvecsT,
    _dots: new Float64Array(whitenK),
    raw: frameDict,
  };
}

export function loadIsotropyFrame(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (data && data.schema === SCHEMA_FRAME) return parseIsotropyFrame(data);
    const embedded = data?.isotropy_frame || data?._isotropy_frame;
    return embedded ? parseIsotropyFrame(embedded) : null;
  } catch {
    return null;
  }
}

export function projectWhitenedVector(vec, frame, outBuf = null, cBuf = null) {
  const dims = frame.dimensions;
  const k = frame.whitenK;
  const vp = outBuf || new Float32Array(dims);
  const eigT = frame._eigvecsT;

  if (eigT && k === 24) {
    const mu = frame.mu;
    const scales = frame.scales;
    let d0 = 0, d1 = 0, d2 = 0, d3 = 0, d4 = 0, d5 = 0, d6 = 0, d7 = 0;
    let d8 = 0, d9 = 0, d10 = 0, d11 = 0, d12 = 0, d13 = 0, d14 = 0, d15 = 0;
    let d16 = 0, d17 = 0, d18 = 0, d19 = 0, d20 = 0, d21 = 0, d22 = 0, d23 = 0;
    for (let d = 0; d < dims; d += 1) {
      const val = vec[d] - mu[d];
      vp[d] = val;
      const b = d * 24;
      d0 += val * eigT[b]; d1 += val * eigT[b + 1]; d2 += val * eigT[b + 2]; d3 += val * eigT[b + 3];
      d4 += val * eigT[b + 4]; d5 += val * eigT[b + 5]; d6 += val * eigT[b + 6]; d7 += val * eigT[b + 7];
      d8 += val * eigT[b + 8]; d9 += val * eigT[b + 9]; d10 += val * eigT[b + 10]; d11 += val * eigT[b + 11];
      d12 += val * eigT[b + 12]; d13 += val * eigT[b + 13]; d14 += val * eigT[b + 14]; d15 += val * eigT[b + 15];
      d16 += val * eigT[b + 16]; d17 += val * eigT[b + 17]; d18 += val * eigT[b + 18]; d19 += val * eigT[b + 19];
      d20 += val * eigT[b + 20]; d21 += val * eigT[b + 21]; d22 += val * eigT[b + 22]; d23 += val * eigT[b + 23];
    }
    d0 *= scales[0]; d1 *= scales[1]; d2 *= scales[2]; d3 *= scales[3];
    d4 *= scales[4]; d5 *= scales[5]; d6 *= scales[6]; d7 *= scales[7];
    d8 *= scales[8]; d9 *= scales[9]; d10 *= scales[10]; d11 *= scales[11];
    d12 *= scales[12]; d13 *= scales[13]; d14 *= scales[14]; d15 *= scales[15];
    d16 *= scales[16]; d17 *= scales[17]; d18 *= scales[18]; d19 *= scales[19];
    d20 *= scales[20]; d21 *= scales[21]; d22 *= scales[22]; d23 *= scales[23];
    let normSq = 0;
    for (let d = 0; d < dims; d += 1) {
      const b = d * 24;
      const val = vp[d]
        + d0 * eigT[b] + d1 * eigT[b + 1] + d2 * eigT[b + 2] + d3 * eigT[b + 3]
        + d4 * eigT[b + 4] + d5 * eigT[b + 5] + d6 * eigT[b + 6] + d7 * eigT[b + 7]
        + d8 * eigT[b + 8] + d9 * eigT[b + 9] + d10 * eigT[b + 10] + d11 * eigT[b + 11]
        + d12 * eigT[b + 12] + d13 * eigT[b + 13] + d14 * eigT[b + 14] + d15 * eigT[b + 15]
        + d16 * eigT[b + 16] + d17 * eigT[b + 17] + d18 * eigT[b + 18] + d19 * eigT[b + 19]
        + d20 * eigT[b + 20] + d21 * eigT[b + 21] + d22 * eigT[b + 22] + d23 * eigT[b + 23];
      vp[d] = val;
      normSq += val * val;
    }
    const norm = Math.sqrt(normSq);
    if (norm <= 1e-12) {
      vp.fill(0);
      return vp;
    }
    const inv = 1 / norm;
    const d4b = dims & ~3;
    for (let d = 0; d < d4b; d += 4) {
      vp[d] *= inv;
      vp[d + 1] *= inv;
      vp[d + 2] *= inv;
      vp[d + 3] *= inv;
    }
    for (let d = d4b; d < dims; d += 1) vp[d] *= inv;
    return vp;
  }

  if (eigT && k > 0) {
    const mu = frame.mu;
    const scales = frame.scales;
    const dots = frame._dots;
    dots.fill(0);
    const k4 = k & ~3;
    for (let d = 0; d < dims; d += 1) {
      const val = vec[d] - mu[d];
      vp[d] = val;
      const base = d * k;
      let i = 0;
      for (; i < k4; i += 4) {
        dots[i] += val * eigT[base + i];
        dots[i + 1] += val * eigT[base + i + 1];
        dots[i + 2] += val * eigT[base + i + 2];
        dots[i + 3] += val * eigT[base + i + 3];
      }
      for (; i < k; i += 1) {
        dots[i] += val * eigT[base + i];
      }
    }
    for (let i = 0; i < k; i += 1) {
      dots[i] *= scales[i];
    }
    let normSq = 0;
    for (let d = 0; d < dims; d += 1) {
      const base = d * k;
      let adj = 0;
      let i = 0;
      for (; i < k4; i += 4) {
        adj += dots[i] * eigT[base + i]
          + dots[i + 1] * eigT[base + i + 1]
          + dots[i + 2] * eigT[base + i + 2]
          + dots[i + 3] * eigT[base + i + 3];
      }
      for (; i < k; i += 1) {
        adj += dots[i] * eigT[base + i];
      }
      const val = vp[d] + adj;
      vp[d] = val;
      normSq += val * val;
    }
    const norm = Math.sqrt(normSq);
    if (norm <= 1e-12) {
      vp.fill(0);
      return vp;
    }
    const inv = 1 / norm;
    const d4 = dims & ~3;
    for (let d = 0; d < d4; d += 4) {
      vp[d] *= inv;
      vp[d + 1] *= inv;
      vp[d + 2] *= inv;
      vp[d + 3] *= inv;
    }
    for (let d = d4; d < dims; d += 1) vp[d] *= inv;
    return vp;
  }

  const mu = frame.mu;
  const eigvecs = frame.eigvecs;
  const scales = frame.scales;
  const c = cBuf || new Float32Array(dims);
  const d4 = dims & ~3;

  for (let d = 0; d < d4; d += 4) {
    const v0 = vec[d] - mu[d];
    const v1 = vec[d + 1] - mu[d + 1];
    const v2 = vec[d + 2] - mu[d + 2];
    const v3 = vec[d + 3] - mu[d + 3];
    c[d] = v0; vp[d] = v0;
    c[d + 1] = v1; vp[d + 1] = v1;
    c[d + 2] = v2; vp[d + 2] = v2;
    c[d + 3] = v3; vp[d + 3] = v3;
  }
  for (let d = d4; d < dims; d += 1) {
    const val = vec[d] - mu[d];
    c[d] = val;
    vp[d] = val;
  }
  for (let i = 0; i < k; i += 1) {
    const off = i * dims;
    let dot0 = 0;
    let dot1 = 0;
    let dot2 = 0;
    let dot3 = 0;
    for (let d = 0; d < d4; d += 4) {
      const eOff = off + d;
      dot0 += c[d] * eigvecs[eOff];
      dot1 += c[d + 1] * eigvecs[eOff + 1];
      dot2 += c[d + 2] * eigvecs[eOff + 2];
      dot3 += c[d + 3] * eigvecs[eOff + 3];
    }
    let dot = dot0 + dot1 + dot2 + dot3;
    for (let d = d4; d < dims; d += 1) dot += c[d] * eigvecs[off + d];
    const coef = scales[i] * dot;
    for (let d = 0; d < d4; d += 4) {
      const eOff = off + d;
      vp[d] += coef * eigvecs[eOff];
      vp[d + 1] += coef * eigvecs[eOff + 1];
      vp[d + 2] += coef * eigvecs[eOff + 2];
      vp[d + 3] += coef * eigvecs[eOff + 3];
    }
    for (let d = d4; d < dims; d += 1) vp[d] += coef * eigvecs[off + d];
  }
  let n0 = 0;
  let n1 = 0;
  let n2 = 0;
  let n3 = 0;
  for (let d = 0; d < d4; d += 4) {
    const x0 = vp[d];
    const x1 = vp[d + 1];
    const x2 = vp[d + 2];
    const x3 = vp[d + 3];
    n0 += x0 * x0;
    n1 += x1 * x1;
    n2 += x2 * x2;
    n3 += x3 * x3;
  }
  let normSq = n0 + n1 + n2 + n3;
  for (let d = d4; d < dims; d += 1) {
    const x = vp[d];
    normSq += x * x;
  }
  const norm = Math.sqrt(normSq);
  if (norm <= 1e-12) {
    vp.fill(0);
    return vp;
  }
  const inv = 1 / norm;
  for (let d = 0; d < d4; d += 4) {
    vp[d] *= inv;
    vp[d + 1] *= inv;
    vp[d + 2] *= inv;
    vp[d + 3] *= inv;
  }
  for (let d = d4; d < dims; d += 1) vp[d] *= inv;
  return vp;
}

export function whitenMatrix(flatF32, count, dims, frame) {
  const out = new Float32Array(count * dims);
  const cBuf = new Float32Array(dims);
  const outBuf = new Float32Array(dims);
  for (let i = 0; i < count; i += 1) {
    const slice = flatF32.subarray(i * dims, (i + 1) * dims);
    projectWhitenedVector(slice, frame, outBuf, cBuf);
    out.set(outBuf, i * dims);
  }
  return out;
}

export function computeZScore(score, frame) {
  const mean = Number(frame?.noiseMean ?? frame?.noise_mean ?? 0);
  const std = Math.max(Number(frame?.noiseStd ?? frame?.noise_std ?? 0.074), 1e-4);
  return (Number(score) - mean) / std;
}

export function extractLexicalTerms(text, opts = {}) {
  const dropStopwords = opts.dropStopwords !== false;
  const raw = String(text || '').normalize('NFKC').toLowerCase();

  const cjkBigrams = [];
  const seenCjk = new Set();
  for (const match of raw.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    if (run.length < 2) continue;
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2);
      if (dropStopwords && CJK_STOP_BIGRAMS.has(bg)) continue;
      if (!seenCjk.has(bg)) {
        seenCjk.add(bg);
        cjkBigrams.push(bg);
      }
    }
  }

  const asciiTerms = [];
  const seenAscii = new Set();
  for (const match of raw.matchAll(ASCII_TERM_RE)) {
    const tok = match[0].replace(/^[._-]+|[._-]+$/g, '');
    if (tok.length < 2) continue;
    if (dropStopwords && ASCII_STOPWORDS.has(tok)) continue;
    if (!seenAscii.has(tok)) {
      seenAscii.add(tok);
      asciiTerms.push(tok);
    }
  }

  return {
    cjkBigrams,
    asciiTerms,
    allTerms: cjkBigrams.concat(asciiTerms),
  };
}

export function computeOovDualLock(query, topCandidates = [], opts = {}) {
  const termDfMap = opts.termDfMap || null;
  const corpusDocCount = Number(opts.corpusDocCount || 0);
  const top1ZScore = opts.top1ZScore ?? null;
  const top1WhitenedScore = opts.top1WhitenedScore ?? null;
  const noiseStd = opts.noiseStd ?? null;
  const top1RerankScore = opts.top1RerankScore ?? null;
  const hasEntityHit = Boolean(opts.hasEntityHit);
  const hasGenuinePpr = Boolean(opts.hasGenuinePpr);

  const { asciiTerms, allTerms: queryTerms } = extractLexicalTerms(query, { dropStopwords: true });
  if (queryTerms.length === 0) {
    return {
      triggered: false,
      hasTermDf: Boolean(termDfMap),
      reason: null,
      oovRatio: 0,
      rareHitRatio: 1,
      lexicalCoverage: 1,
      rareTerms: [],
      oovTerms: [],
    };
  }

  const top3 = (topCandidates || []).slice(0, 3);
  const top3Text = top3
    .map((item) => [item?.title, item?._internal_text, item?.content, item?.snippet, item?.text, item?.body].filter(Boolean).join(' '))
    .join('\n');
  const top3Lower = top3Text.toLowerCase();
  const top3Terms = new Set(extractLexicalTerms(top3Text, { dropStopwords: false }).allTerms);

  const termInTop3 = (term) => top3Terms.has(term) || top3Lower.includes(term);

  if (!termDfMap) {
    let hits = 0;
    for (const t of queryTerms) if (termInTop3(t)) hits += 1;
    return {
      triggered: false,
      hasTermDf: false,
      reason: null,
      oovRatio: 0,
      rareHitRatio: 1,
      lexicalCoverage: Number((hits / Math.max(1, queryTerms.length)).toFixed(4)),
      rareTerms: [],
      oovTerms: [],
    };
  }

  const docCount = Math.max(1, corpusDocCount || Object.keys(termDfMap).length || 1);
  const nonHighFreq = [];
  const oovTerms = [];

  for (const term of queryTerms) {
    const df = Number(termDfMap[term] ?? 0);
    if (df === 0) oovTerms.push(term);
    if (df > 200 || df / docCount > 0.15) continue;
    nonHighFreq.push(term);
  }

  const rareTechTerms = [];
  const rareTechSet = new Set();
  for (const term of asciiTerms) {
    if (PROJECT_STOP_TERMS.has(term)) continue;
    const df = Number(termDfMap[term] ?? 0);
    if (df > 200 || df / docCount > 0.15) continue;
    if (df <= 2 && !rareTechSet.has(term)) {
      rareTechSet.add(term);
      rareTechTerms.push(term);
    }
  }

  const evalTerms = nonHighFreq.length > 0 ? nonHighFreq : queryTerms;
  let lexHits = 0;
  for (const t of evalTerms) if (termInTop3(t)) lexHits += 1;
  const lexicalCoverage = lexHits / Math.max(1, evalTerms.length);
  const oovRatio = oovTerms.length / Math.max(1, queryTerms.length);

  let techHits = 0;
  for (const t of rareTechTerms) if (termInTop3(t)) techHits += 1;
  const techHitRatio = rareTechTerms.length > 0 ? techHits / rareTechTerms.length : 1;
  const techMissing = rareTechTerms.length - techHits;

  let effectiveZ = (top1ZScore !== null && top1ZScore !== undefined) ? Number(top1ZScore) : null;
  if (effectiveZ !== null && noiseStd !== null && noiseStd !== undefined) {
    const nStd = Math.max(Number(noiseStd), 1e-4);
    if (nStd > 0.11) {
      effectiveZ = effectiveZ * (nStd / 0.11);
    }
  }

  const whitenedExempt = effectiveZ === null && top1WhitenedScore !== null && top1WhitenedScore !== undefined && Number(top1WhitenedScore) >= 0.35;
  const rerankExempt = (top1RerankScore !== null && top1RerankScore !== undefined && Number(top1RerankScore) >= 0.80) || whitenedExempt;

  const hasZeroDfTech = rareTechTerms.some((t) => Number(termDfMap[t] ?? 0) === 0 && !termInTop3(t));

  const singleOovTechMiss =
    rareTechTerms.length === 1 &&
    Number(termDfMap[rareTechTerms[0]] ?? 0) === 0 &&
    !termInTop3(rareTechTerms[0]) &&
    oovTerms.length >= 2 &&
    lexicalCoverage < 0.30 &&
    (effectiveZ === null || effectiveZ < 6.5) &&
    !rerankExempt;

  const cond1 =
    (
      rareTechTerms.length >= 2 &&
      techHitRatio < 0.35 &&
      techMissing >= 2 &&
      (effectiveZ === null || effectiveZ < (hasZeroDfTech ? 6.5 : 4.2)) &&
      !rerankExempt
    ) || singleOovTechMiss;

  const cond2 =
    !hasEntityHit &&
    !hasGenuinePpr &&
    oovTerms.length >= 2 &&
    oovRatio >= 0.34 &&
    lexicalCoverage < 0.25 &&
    (effectiveZ === null || effectiveZ < (oovRatio >= 0.45 && lexicalCoverage < 0.15 ? 6.5 : 3.5)) &&
    !rerankExempt;

  return {
    triggered: Boolean(cond1 || cond2),
    hasTermDf: true,
    reason: cond1 ? 'rare_tech_symbol_miss' : (cond2 ? 'cjk_oov_abstain' : null),
    oovRatio: Number(oovRatio.toFixed(4)),
    rareHitRatio: Number(techHitRatio.toFixed(4)),
    lexicalCoverage: Number(lexicalCoverage.toFixed(4)),
    rareTerms: rareTechTerms,
    oovTerms,
  };
}
