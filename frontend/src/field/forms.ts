// @ts-nocheck: vendored from Untitled-Web, type-checked there under its own settings.
// Copied from Untitled-Web/src/field/forms.ts: the matter of the series. Change it there first.
import * as THREE from 'three';

/** Anything the matter can become. Sculptures are meshes; the rest exist only as loose filings. */
export type FormId =
  | 'brackets' | 'void' | 'desktop' | 'media' | 'echo' | 'pig' | 'crab' | 'mini' | 'mind' | 'os' | 'mobile' | 'hub'
  | 'none' | 'dust' | 'wave' | 'frames' | 'image' | 'plate' | 'word';

export interface Form {
  id: FormId;
  geometry: THREE.BufferGeometry | null;
  scale: number;
  grains: THREE.InstancedBufferAttribute;
  /** How much of the body has condensed: above 1 is a finished object, below 0 is filings only. */
  solid: number;
  /** Share of the filings that stay visible at rest. */
  share: number;
  drift: number;
  rot: [number, number, number];
}

const ROT: Partial<Record<FormId, [number, number, number]>> = {
  brackets: [.04, -.34, 0], void: [.05, -.3, 0], desktop: [.2, -.5, -.08], media: [.1, -.45, .12], echo: [-.72, .22, .12],
  pig: [.12, -.55, 0], crab: [.1, -.4, 0], mini: [.06, -.5, 0], mind: [.1, -.75, 0], os: [.16, -.62, 0],
  mobile: [.12, -.62, .1], hub: [.16, -.5, .2], wave: [.3, -.35, 0], frames: [.18, -.7, 0], image: [.05, -.45, 0], plate: [-.62, 0, 0],
};
const SOLID: Partial<Record<FormId, number>> = { os: .56 };
const MESHES = new Set<FormId>(['brackets', 'void', 'desktop', 'media', 'echo', 'pig', 'crab', 'mini', 'mind', 'os']);

function mulberry(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Undo the byte planes and the delta coding written by media-src/field/sculpt.py. */
function unplane(bytes: Uint8Array, offset: number, count: number, comps: number, size: 1 | 2 | 4) {
  const total = count * comps;
  const out = size === 1 ? new Int8Array(total) : size === 2 ? new Int16Array(total) : new Int32Array(total);
  for (let c = 0; c < comps; c++) {
    let prev = 0;
    for (let i = 0; i < count; i++) {
      const at = c * count + i;
      let v = bytes[offset + at];
      if (size > 1) v |= bytes[offset + total + at] << 8;
      if (size > 2) v |= (bytes[offset + total * 2 + at] << 16) | (bytes[offset + total * 3 + at] << 24);
      prev = size === 1 ? ((prev + v) << 24) >> 24 : size === 2 ? ((prev + v) << 16) >> 16 : (prev + v) | 0;
      out[i * comps + c] = prev;
    }
  }
  return { out, next: offset + total * size };
}

async function readMesh(url: string) {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`Form ${url} is unavailable`);
  const raw = new Uint8Array(await response.arrayBuffer());
  // A host may already have unpacked the gzip layer for us.
  const bytes = raw[0] === 0x1f && raw[1] === 0x8b
    ? new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
    : raw;
  const head = new DataView(bytes.buffer, bytes.byteOffset);
  const nv = head.getUint32(4, true), nt = head.getUint32(8, true), scale = head.getFloat32(12, true);
  const p0 = unplane(bytes, 16, nv, 3, 2);
  const p1 = unplane(bytes, p0.next, nv, 3, 2);
  const n0 = unplane(bytes, p1.next, nv, 3, 1);
  const n1 = unplane(bytes, n0.next, nv, 3, 1);
  const co = unplane(bytes, n1.next, nv, 2, 1);
  const ix = unplane(bytes, co.next, nt * 3, 1, 4);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(p0.out, 3, true));
  geometry.setAttribute('p1', new THREE.BufferAttribute(p1.out, 3, true));
  geometry.setAttribute('normal', new THREE.BufferAttribute(n0.out, 3, true));
  geometry.setAttribute('n1', new THREE.BufferAttribute(n1.out, 3, true));
  geometry.setAttribute('co', new THREE.BufferAttribute(new Uint8Array(co.out.buffer), 2, true));
  const index = ix.out as Int32Array;
  geometry.setIndex(new THREE.BufferAttribute(nv < 65536 ? new Uint16Array(index) : new Uint32Array(index), 1));
  return { geometry, scale, points: p1.out as Int16Array, index };
}

function sampleMesh(points: Int16Array, index: Int32Array, scale: number, count: number, rand: () => number) {
  const tris = index.length / 3, k = scale / 32767, sum = new Float32Array(tris);
  let area = 0;
  for (let t = 0; t < tris; t++) {
    const a = index[t * 3] * 3, b = index[t * 3 + 1] * 3, c = index[t * 3 + 2] * 3;
    const ux = points[b] - points[a], uy = points[b + 1] - points[a + 1], uz = points[b + 2] - points[a + 2];
    const vx = points[c] - points[a], vy = points[c + 1] - points[a + 1], vz = points[c + 2] - points[a + 2];
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    sum[t] = area;
  }
  const out = new Float32Array(count * 3);
  let t = 0;
  for (let i = 0; i < count; i++) { // stratified, so one linear walk is enough
    const target = ((i + rand()) / count) * area;
    while (t < tris - 1 && sum[t] < target) t++;
    let u = rand(), v = rand();
    if (u + v > 1) { u = 1 - u; v = 1 - v; }
    const a = index[t * 3] * 3, b = index[t * 3 + 1] * 3, c = index[t * 3 + 2] * 3;
    for (let j = 0; j < 3; j++) out[i * 3 + j] = (points[a + j] + (points[b + j] - points[a + j]) * u + (points[c + j] - points[a + j]) * v) * k;
  }
  return out;
}

/**
 * Pair filings between forms by height and angle, so neighbours travel together as strands instead of crossing at random.
 * The shared shuffle keeps any prefix of the list an even sample, which lets the engine draw fewer grains on slow GPUs.
 */
function braid(points: Float32Array, shuffle: Uint32Array) {
  const n = shuffle.length, byHeight = new Uint32Array(n);
  for (let i = 0; i < n; i++) byHeight[i] = i;
  byHeight.sort((a, b) => points[b * 3 + 1] - points[a * 3 + 1]);
  const rows = 90, row = Math.ceil(n / rows), angle = new Float32Array(n);
  for (let i = 0; i < n; i++) angle[i] = Math.atan2(points[i * 3], points[i * 3 + 2]);
  const out = new Float32Array(n * 3);
  for (let r = 0; r < rows; r++) byHeight.subarray(r * row, Math.min(n, (r + 1) * row)).sort((a, b) => angle[a] - angle[b]);
  for (let i = 0; i < n; i++) {
    const from = byHeight[i] * 3, to = shuffle[i] * 3;
    out[to] = points[from]; out[to + 1] = points[from + 1]; out[to + 2] = points[from + 2];
  }
  return out;
}

const TAU = Math.PI * 2;

function procedural(id: FormId, n: number, r: () => number, word: string): Float32Array {
  const p = new Float32Array(n * 3);
  const put = (i: number, x: number, y: number, z: number) => { p[i * 3] = x; p[i * 3 + 1] = y; p[i * 3 + 2] = z; };
  if (id === 'wave') { // MP3: a bar waveform standing in space
    const bars = 72;
    for (let i = 0; i < n; i++) {
      const b = Math.floor(r() * bars), x = (b / (bars - 1)) * 2 - 1;
      const env = Math.exp(-x * x * 1.6) * (.25 + .75 * Math.abs(Math.sin(b * .9) * Math.cos(b * .37 + 1) + .35 * Math.sin(b * 2.3)));
      const a = r() * TAU, rad = .018;
      put(i, x * 1.75 + Math.cos(a) * rad, (r() * 2 - 1) * (.06 + env * 1.05), Math.sin(a) * rad * 3);
    }
  } else if (id === 'frames') { // MP4: a run of frames
    for (let i = 0; i < n; i++) {
      const f = Math.floor(r() * 9), z = (f - 4) * .34, w = 1.12, h = .63;
      const side = r();
      let x = (r() * 2 - 1) * w, y = (r() * 2 - 1) * h;
      if (side < .62) { if (r() < w / (w + h)) y = Math.sign(r() - .5) * h; else x = Math.sign(r() - .5) * w; } else {
        // the picture inside: one shape that moves from frame to frame
        const a = r() * TAU, q = Math.sqrt(r()) * .24;
        x = Math.cos(a) * q - .62 + f * .155; y = Math.sin(a) * q - .1 + .28 * Math.sin((f / 8) * Math.PI);
      }
      put(i, x + z * .12, y, z);
    }
  } else if (id === 'image') { // original image: a halftone plane, darker dots hold more filings
    const g = 74, gh = 48;
    for (let i = 0; i < n;) {
      const cx = Math.floor(r() * g), cy = Math.floor(r() * gh), u = cx / (g - 1), v = cy / (gh - 1);
      const sun = Math.hypot((u - .68) * 1.52, v - .7) < .17, far = v < .42 + .13 * Math.sin(u * 5.2 + .4) + .03 * Math.sin(u * 23), near = v < .20 + .11 * Math.sin(u * 4.1 + 3.4);
      const tone = near ? 1 : far ? .5 : sun ? .92 : .07 + .10 * v;
      if (r() > tone * tone + .02) continue;
      const a = r() * TAU, q = Math.sqrt(r()) * .0205 * Math.sqrt(tone);
      put(i++, (u * 2 - 1) * 1.55 + Math.cos(a) * q, (v * 2 - 1) * 1.02 + Math.sin(a) * q, near ? .22 : far ? .1 : 0);
    }
  } else if (id === 'hub') { // everything joined: filings along the field lines of one magnet
    for (let i = 0; i < n; i++) {
      const turn = Math.floor(r() * 14) / 14 * TAU, shell = .55 + Math.floor(r() * 5) * .42, th = .16 + r() * (Math.PI - .32);
      const s2 = Math.sin(th) ** 2, rad = shell * s2, j = .012 + .02 * r();
      const x = rad * Math.sin(th) * Math.cos(turn), y = rad * Math.cos(th) * 1.5, z = rad * Math.sin(th) * Math.sin(turn);
      if (r() < .12) { const a = r() * TAU, q = .13 * Math.sqrt(r()); put(i, Math.cos(a) * q, (r() * 2 - 1) * .5, Math.sin(a) * q); } else put(i, x + (r() - .5) * j, y + (r() - .5) * j, z + (r() - .5) * j);
    }
  } else if (id === 'mobile') { // a phone that has not condensed yet: rim, camera, a grid of apps
    const w = .78, h = 1.62, c = .2, straightX = w - c, straightY = h - c;
    for (let i = 0; i < n; i++) {
      const k = r();
      let x: number, y: number, z = (r() - .5) * .2;
      if (k < .5) {
        const peri = 4 * straightX + 4 * straightY + TAU * c;
        let q = r() * peri;
        const sx = r() < .5 ? -1 : 1, sy = r() < .5 ? -1 : 1;
        if (q < 4 * straightX) { x = (r() * 2 - 1) * straightX; y = sy * h; } else if ((q -= 4 * straightX) < 4 * straightY) { x = sx * w; y = (r() * 2 - 1) * straightY; } else {
          const a = r() * Math.PI / 2; x = sx * (straightX + Math.cos(a) * c); y = sy * (straightY + Math.sin(a) * c);
        }
      } else if (k < .92) {
        const cx = Math.floor(r() * 4), cy = Math.floor(r() * 6), q = .118;
        x = (cx - 1.5) * .35 + (r() * 2 - 1) * q; y = (cy - 2.5) * .42 - .08 + (r() * 2 - 1) * q; z = .1 + r() * .02;
      } else { x = (r() * 2 - 1) * .2; y = h - .2 + (r() * 2 - 1) * .035; z = .1; }
      put(i, x, y, z);
    }
  } else if (id === 'plate') {
    for (let i = 0; i < n; i++) put(i, r() * 2.9 - 1.45, r() * 2.9 - 1.45, 0);
  } else if (id === 'word') {
    const w = 1600, h = 420, canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const c = canvas.getContext('2d', { willReadFrequently: true })!;
    let size = 430;
    const font = () => { c.font = `700 ${size}px "Unbounded", sans-serif`; };
    font();
    size = Math.min(size, (size * 1540) / c.measureText(word).width); font();
    c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(word, w / 2, h / 2 + size * .04);
    const data = c.getImageData(0, 0, w, h).data, hits: number[] = [];
    for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) if (data[(y * w + x) * 4 + 3] > 120) hits.push(x, y);
    for (let i = 0; i < n; i++) {
      const k = Math.floor(r() * (hits.length / 2)) * 2;
      put(i, ((hits[k] + r() * 2) / w - .5) * 5.6, -((hits[k + 1] + r() * 2) / h - .5) * 1.47, (r() - .5) * .16);
    }
  } else { // dust and none: the whole room
    for (let i = 0; i < n; i++) put(i, (r() * 2 - 1) * 5.2, (r() * 2 - 1) * 3.1, -4.2 + r() * 7);
  }
  return p;
}

export class Forms {
  private cache = new Map<string, Promise<Form>>();
  private shuffle: Uint32Array;
  constructor(readonly count: number, private base: string) {
    const rand = mulberry(11);
    this.shuffle = new Uint32Array(count);
    for (let i = 0; i < count; i++) this.shuffle[i] = i;
    for (let i = count - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1)), t = this.shuffle[i];
      this.shuffle[i] = this.shuffle[j]; this.shuffle[j] = t;
    }
  }

  load(id: FormId, word = 'UNTITLED'): Promise<Form> {
    const key = id === 'word' ? `word:${word}` : id;
    let hit = this.cache.get(key);
    if (!hit) {
      hit = this.build(id, word);
      hit.catch(() => this.cache.delete(key));
      this.cache.set(key, hit);
    }
    return hit;
  }

  private async build(id: FormId, word: string): Promise<Form> {
    const rand = mulberry(id.length * 97 + id.charCodeAt(0));
    let geometry: THREE.BufferGeometry | null = null, scale = 1, points: Float32Array;
    if (MESHES.has(id)) {
      const mesh = await readMesh(`${this.base}field/${id}.bin`);
      ({ geometry, scale } = mesh);
      points = sampleMesh(mesh.points, mesh.index, scale, this.count, rand);
    } else {
      if (id === 'word') await document.fonts?.load('700 100px "Unbounded"', word).catch(() => undefined);
      points = procedural(id, this.count, rand, word);
    }
    const loose = !geometry;
    return {
      id, geometry, scale,
      grains: new THREE.InstancedBufferAttribute(braid(points, this.shuffle), 3),
      solid: loose ? -1 : SOLID[id] ?? 2,
      share: id === 'none' ? .012 : id === 'dust' ? .16 : 1,
      drift: id === 'none' || id === 'dust' ? .5 : id === 'plate' ? 0 : loose || (SOLID[id] ?? 2) < 1 ? .03 : 0,
      rot: ROT[id] ?? [0, 0, 0],
    };
  }
}
