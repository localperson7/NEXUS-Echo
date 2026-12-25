// @ts-nocheck: vendored from Untitled-Web, type-checked there under its own settings.
// Copied from Untitled-Web/src/field/engine.ts: the matter of the series.
// Echo adds one thing: the loop sleeps when nothing is happening (see `wake`).
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { field, type Cue, type Engine } from './field';
import { Forms, type Form, type FormId } from './forms';
import * as glsl from './shaders';

const CAMERA_Z = 8.6;
const HALF_H = Math.tan((14 * Math.PI) / 180) * CAMERA_Z;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (t: number) => mix(t, t * t * (3 - 2 * t), .75);
const toward = (a: number, b: number, rate: number, dt: number) => mix(a, b, 1 - Math.exp(-rate * dt));

interface Pose { x: number; y: number; z: number; s: number; rx: number; ry: number; rz: number }
interface Stop { el: HTMLElement; cue: Cue; top: number; height: number }
interface Slot { form: Form; pose: Pose; goal: Pose; mesh: THREE.Mesh; mat: THREE.ShaderMaterial; matrix: THREE.Matrix4; solid: number }

const FULLSCREEN = `varying vec2 u; void main() { u = uv; gl_Position = vec4(position.xy, 0., 1.); }`;

export async function createEngine(canvas: HTMLCanvasElement, base: string, still: boolean): Promise<Engine> {
  const small = Math.min(window.innerWidth, window.innerHeight) < 620 || window.matchMedia('(pointer: coarse)').matches;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false });
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.debug.checkShaderErrors = false;
  let ratio = Math.min(window.devicePixelRatio || 1, small ? 1.4 : 1.5);
  renderer.setPixelRatio(ratio);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(28, 1, .05, 60);
  const forms = new Forms(small ? 42000 : 130000, base);

  // ---- shared uniforms -------------------------------------------------------------------------------------------
  const u = {
    uT: { value: 0 }, uDark: { value: 0 }, uIris: { value: .14 }, uLamp: { value: 0 }, uTint: { value: new THREE.Vector4() },
    uSpike: { value: 0 }, uM: { value: new THREE.Vector3(-99, 0, 0) }, uMVel: { value: new THREE.Vector2(0, 0) }, uHit: { value: [0, 1, 2, 3].map(() => new THREE.Vector4(0, 0, 0, -1)) },
    uBarOn: { value: 0 }, uBars: { value: new Array<number>(15).fill(.5) }, uPhase: { value: 0 },
  };

  const sky = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false, vertexShader: glsl.skyVertex, fragmentShader: glsl.skyFragment,
    uniforms: { ...u, uAspect: { value: new THREE.Vector2(1, 1) }, uShade: { value: new THREE.Vector4(.5, .1, .3, 0) } },
  }));
  sky.frustumCulled = false; sky.renderOrder = -10;
  scene.add(sky);
  const shade = (sky.material as THREE.ShaderMaterial).uniforms.uShade.value as THREE.Vector4;
  const skyAspect = (sky.material as THREE.ShaderMaterial).uniforms.uAspect.value as THREE.Vector2;


  // ---- the matter ------------------------------------------------------------------------------------------------
  const blank = await forms.load('none');
  const empty = new THREE.BufferGeometry();
  empty.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
  const makeSlot = (role: number): Slot => {
    const mat = new THREE.ShaderMaterial({
      vertexShader: glsl.meshVertex, fragmentShader: glsl.meshFragment, side: THREE.DoubleSide,
      uniforms: { ...u, uRole: { value: role }, uScale: { value: 1 }, uCut: { value: 0 }, uSolid: { value: 2 }, uDir: { value: new THREE.Vector3(0, 1, 0) } },
    });
    const mesh = new THREE.Mesh(empty, mat);
    mesh.frustumCulled = false; mesh.visible = false;
    scene.add(mesh);
    const pose = { x: 0, y: 0, z: 0, s: 1, rx: 0, ry: 0, rz: 0 };
    return { form: blank, pose, goal: { ...pose }, mesh, mat, matrix: new THREE.Matrix4(), solid: -1 };
  };
  let a = makeSlot(0), b = makeSlot(1);

  const quad = new THREE.PlaneGeometry(2, 2);
  const grains = new THREE.InstancedBufferGeometry();
  grains.index = quad.index;
  grains.setAttribute('position', quad.attributes.position);
  grains.instanceCount = forms.count;
  const rnd = new Float32Array(forms.count * 4);
  for (let i = 0; i < rnd.length; i++) rnd[i] = Math.random();
  grains.setAttribute('rnd', new THREE.InstancedBufferAttribute(rnd, 4));
  const g = {
    ...u, uP: { value: 0 }, uPR: { value: 1 }, uSize: { value: small ? 1.7 : 1.12 }, uStill: { value: 1 },
    uRestA: { value: 0 }, uRestB: { value: 0 }, uFracA: { value: 1 }, uFracB: { value: 1 }, uSolids: { value: new THREE.Vector2() },
    uDirA: { value: new THREE.Vector3() }, uDirB: { value: new THREE.Vector3() }, uCA: { value: new THREE.Vector3() }, uCB: { value: new THREE.Vector3() },
    uAxis: { value: new THREE.Vector3(0, 1, 0) }, uLift: { value: new THREE.Vector3() }, uSty: { value: new THREE.Vector3(.3, 5, .4) },
    uPlate: { value: new THREE.Vector3(3, 5, 0) }, mA: { value: a.matrix }, mB: { value: b.matrix },
  };
  const grainMat = (plate: boolean) => new THREE.ShaderMaterial({
    vertexShader: glsl.grainVertex, fragmentShader: glsl.grainFragment, uniforms: g, side: THREE.DoubleSide, defines: plate ? { PLATE: 1 } : {},
  });
  const loose = grainMat(false), plated = grainMat(true);
  const cloud = new THREE.Mesh(grains, loose);
  cloud.frustumCulled = false;
  scene.add(cloud);

  // ---- the reel of real product screens --------------------------------------------------------------------------
  const reel = new THREE.Group();
  reel.visible = false;
  scene.add(reel);
  const reelShared = { uPos: { value: 0 }, uVel: { value: 0 }, uIn: { value: 0 }, uRad: { value: 9 }, uGap: { value: 4.2 } };
  let reelItems: { mesh: THREE.Mesh; tint: THREE.Color }[] = [];
  function buildReel() {
    const loader = new THREE.TextureLoader(), plane = new THREE.PlaneGeometry(1, 1, 40, 1);
    const wide = Math.min(4.05, camera.aspect * HALF_H * 2 * .84);
    reelShared.uGap.value = small ? wide * 1.08 : 4.3;
    reelItems = field.screens.map(({ src, ratio: aspect }, index) => {
      const h = aspect > 1 ? wide / aspect : Math.min(3.05, HALF_H * 1.35), w = h * aspect;
      const mat = new THREE.ShaderMaterial({
        transparent: true, vertexShader: glsl.screenVertex, fragmentShader: glsl.screenFragment,
        uniforms: { ...reelShared, uIndex: { value: index }, uW: { value: w }, uH: { value: h }, uMap: { value: null as THREE.Texture | null }, uReady: { value: 0 } },
      });
      const mesh = new THREE.Mesh(plane, mat);
      mesh.frustumCulled = false; mesh.renderOrder = 5;
      const tint = new THREE.Color(.2, .22, .25);
      loader.load(src, (map) => {
        map.colorSpace = THREE.NoColorSpace; map.anisotropy = 8;
        mat.uniforms.uMap.value = map;
        const c = document.createElement('canvas'); c.width = c.height = 8;
        const x = c.getContext('2d', { willReadFrequently: true })!;
        x.drawImage(map.image as CanvasImageSource, 0, 0, 8, 8);
        const d = x.getImageData(0, 0, 8, 8).data;
        // the most colourful patch lights the matter, not the grey average
        let best = -1;
        for (let i = 0; i < d.length; i += 4) {
          const hi = Math.max(d[i], d[i + 1], d[i + 2]), sat = (hi - Math.min(d[i], d[i + 1], d[i + 2])) * 2 + hi * .3;
          if (sat > best) { best = sat; tint.setRGB(d[i] / 255, d[i + 1] / 255, d[i + 2] / 255); }
        }
        const top = Math.max(tint.r, tint.g, tint.b, .05);
        tint.multiplyScalar(.9 / top);
      });
      reel.add(mesh);
      return { mesh, tint };
    });
  }

  // ---- picture ---------------------------------------------------------------------------------------------------
  const target = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: small ? 2 : 4 });
  const composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(4, 4), .2, .5, 1);
  bloom.enabled = !small;
  composer.addPass(bloom);
  const final = new ShaderPass({ uniforms: { tDiffuse: { value: null }, uT: u.uT, uDark: u.uDark, uCA: { value: 0 } }, vertexShader: FULLSCREEN, fragmentShader: glsl.finalFragment });
  final.uniforms.uT = u.uT;
  composer.addPass(final);

  let width = 0, height = 0, aspect = 1, narrow = false;
  function resize() {
    const w = document.documentElement.clientWidth, h = window.innerHeight;
    if (w === width && Math.abs(h - height) < (small ? 120 : 1)) return; // ignore the mobile address bar
    width = w; height = h; aspect = w / h; narrow = aspect < .95;
    camera.aspect = aspect; camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    composer.setPixelRatio(ratio); composer.setSize(w, h);
    skyAspect.set(aspect, 1);
    rescan();
  }

  // ---- reading the page ------------------------------------------------------------------------------------------
  let stops: Stop[] = [], active: Stop | null = null;
  function measure() {
    const y = window.scrollY;
    for (const stop of stops) {
      const box = stop.el.getBoundingClientRect();
      stop.top = box.top + y; stop.height = box.height;
    }
  }
  function rescan() {
    stops = [...document.querySelectorAll<HTMLElement>('[data-cue]')].map((el) => ({ el, cue: JSON.parse(el.dataset.cue!) as Cue, top: 0, height: 0 }));
    measure();
    preload();
  }
  const seen = new Set<FormId>();
  function preload() {
    if (!stops.length) return;
    const from = Math.max(0, active ? stops.indexOf(active) : 0);
    for (const { cue } of stops.slice(from, from + 3)) want(cue.form);
  }
  function want(id: FormId) {
    if (seen.has(id)) return;
    seen.add(id);
    void forms.load(id).then((form) => { warm(form); }).catch(() => seen.delete(id));
  }
  // Upload buffers while nothing is happening, so the first frame of a pour never stalls.
  const warmed = new Set<Form>();
  function warm(form: Form) {
    if (warmed.has(form)) return;
    warmed.add(form);
    if (!form.geometry) return;
    const probe = new THREE.Mesh(form.geometry, a.mat);
    probe.frustumCulled = false; probe.scale.setScalar(0);
    scene.add(probe);
    window.setTimeout(() => scene.remove(probe), 120);
  }

  // ---- morphing --------------------------------------------------------------------------------------------------
  let p = 1, pouring = false, heading = 1, clock = 0, pourTime = 2.1, waiting: string | null = null, currentKey = 'none', cameFrom = 'none', epoch = 0, pours = 0;
  const v1 = new THREE.Vector3();
  const keyOf = (cue: Cue, id: FormId) => (id === 'word' ? `word:${cue.word ?? 'UNTITLED'}` : id);

  function bind(slot: Slot, form: Form, solid: number) {
    slot.form = form; slot.solid = solid;
    slot.mesh.geometry = form.geometry ?? empty;
    slot.mat.uniforms.uScale.value = form.scale;
    slot.mat.uniforms.uSolid.value = solid;
  }
  function pour(form: Form, solid: number, key: string) {
    // the standing body becomes the leaving one
    const old = pouring && p < .5 ? a : b;
    const next = old === a ? b : a;
    a = old; b = next;
    a.mat.uniforms.uRole.value = 0; b.mat.uniforms.uRole.value = 1;
    bind(b, form, solid);
    aim(b, liveCue, .5);
    Object.assign(b.pose, b.goal);
    grains.setAttribute('pa', a.form.grains); grains.setAttribute('pb', b.form.grains);
    cloud.material = form.id === 'plate' ? plated : loose;
    g.mA.value = a.matrix; g.mB.value = b.matrix;
    p = 0; clock = 0; heading = 1; flowV = 1; pouring = true; cameFrom = currentKey; currentKey = key; pours++;
    const travel = Math.hypot(b.goal.x - a.pose.x, b.goal.y - a.pose.y);
    pourTime = still ? .01 : a.form.id === 'none' ? 1.7 : 1.75 + Math.min(.7, travel * .22);
    // every pour has its own gesture: a rope across the room, a storm on the spot, a burst into the air
    const spin = pours % 2 ? 1 : -1;
    if (travel > .8) { g.uSty.value.set(1, spin * 7, 0); g.uLift.value.set(0, .55 * spin, .8); } else { g.uSty.value.set(1.75 * b.goal.s, spin, 1); g.uLift.value.set(0, 0, 0); }
    field.stats.form = form.id;
    field.sound?.('pour', clamp(travel / 2 + .4));
    field.emit();
  }
  function request(id: FormId, cue: Cue) {
    const key = keyOf(cue, id);
    if (pouring && key === cameFrom && cameFrom !== currentKey) { // changed their mind: flow back from right here
      heading = -1; waiting = null; epoch++;
      return;
    }
    if (key === currentKey) { heading = 1; if (waiting) { waiting = null; epoch++; } return; }
    if (key === waiting || (pouring && p > .12 && p < .9)) return; // a third form waits for this gesture, which speeds up below
    waiting = key;
    const ticket = ++epoch;
    seen.add(id);
    void forms.load(id, cue.word).then((form) => {
      if (ticket !== epoch) return;
      waiting = null;
      warm(form);
      pour(form, cue.solid ?? form.solid, key);
    }).catch(() => { if (ticket === epoch) { waiting = null; currentKey = key; } });
  }

  // ---- input -----------------------------------------------------------------------------------------------------
  const pointer = { x: 0, y: 0, on: false, sx: 0, sy: 0 };
  const turn = { x: 0, y: 0, vx: 0, vy: 0, held: false, px: 0, py: 0 };
  const onMove = (event: PointerEvent) => {
    wake(2500);
    pointer.x = (event.clientX / width) * 2 - 1; pointer.y = -((event.clientY / height) * 2 - 1);
    if (!pointer.on) { pointer.sx = pointer.x; pointer.sy = pointer.y; }
    pointer.on = event.pointerType !== 'touch' || event.buttons > 0;
    if (turn.held) {
      const dx = event.clientX - turn.px, dy = event.clientY - turn.py;
      turn.px = event.clientX; turn.py = event.clientY;
      api.drag(dx, dy);
    }
  };
  const interactive = 'a, button, input, select, textarea, label, summary, video, dialog, pre, table, p, li, h1, h2, h3, .reel, [data-solid]';
  const onDown = (event: PointerEvent) => {
    wake();
    if (event.button || (event.target as Element).closest?.(interactive)) return;
    onMove(event);
    const w = world(pointer.x, pointer.y), body = b.pose;
    if (Math.hypot(w.x - body.x, w.y - body.y) > 1.9 * body.s || b.form.share < .5) return;
    api.pulse(w.x, w.y);
    if (event.pointerType === 'touch') return;
    turn.held = true; turn.px = event.clientX; turn.py = event.clientY;
    document.documentElement.dataset.grab = '';
    event.preventDefault();
  };
  const onUp = () => { turn.held = false; delete document.documentElement.dataset.grab; };
  const onLeave = (event: PointerEvent) => { if (!event.relatedTarget || event.pointerType === 'touch') pointer.on = false; };
  const world = (x: number, y: number) => ({ x: x * HALF_H * aspect, y: y * HALF_H });
  window.addEventListener('pointermove', onMove, { passive: true });
  window.addEventListener('pointerdown', onDown);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
  document.addEventListener('pointerout', onLeave);
  window.addEventListener('resize', resize);
  const stir = () => wake();
  window.addEventListener('resize', stir);
  window.addEventListener('scroll', stir, { passive: true });
  document.addEventListener('visibilitychange', stir);
  const observer = new ResizeObserver(() => { measure(); wake(1500); });
  observer.observe(document.body);

  // ---- frame -----------------------------------------------------------------------------------------------------
  let last = performance.now(), spikeV = 0, scrollWas = window.scrollY, scrollV = 0, reelPos = 0, reelV = 0, reelIn = 0, raf = 0, alive = true;
  let liveCue: Cue = { form: 'none' }, hovering = false, flowV = 1, frames = 0, since = last, slow = 0, tone: boolean | null = null, born = -1;

  function local(stop: Stop) { return clamp((window.scrollY - stop.top) / Math.max(1, stop.height - height)); }

  function aim(slot: Slot, cue: Cue, k: number) {
    const f = slot.form, goal = slot.goal;
    goal.x = cue.x ?? 0; goal.y = cue.y ?? 0; goal.z = cue.z ?? 0; goal.s = cue.s ?? 1;
    goal.rx = f.rot[0] + (cue.rx ?? 0); goal.ry = f.rot[1] + (cue.ry ?? 0) + (cue.spin ?? 0) * (k - .5); goal.rz = f.rot[2] + (cue.rz ?? 0);
  }

  let awakeUntil = performance.now() + 5000;
  function wake(ms = 4000) {
    awakeUntil = Math.max(awakeUntil, performance.now() + ms);
    if (!raf && alive && !document.hidden) { last = since = performance.now(); frames = 0; raf = requestAnimationFrame(frame); }
  }

  function frame(now: number) {
    if (!alive) return;
    raf = 0;
    if (document.hidden) return;
    // Music keeps it awake; otherwise it comes to rest a few seconds after the last touch or change.
    if (born < 0 || pouring || waiting || field.wish.awake || now < awakeUntil) raf = requestAnimationFrame(frame);
    const raw = (now - last) / 1000, dt = Math.min(raw, .05);
    last = now;
    u.uT.value = still ? 0 : (u.uT.value + dt) % 1000;
    const { wish, tuning } = field, y = window.scrollY;
    scrollV = toward(scrollV, (y - scrollWas) / Math.max(dt, .008), 9, dt); scrollWas = y;

    // which section is speaking
    let now_: Stop | null = stops[0] ?? null;
    for (const stop of stops) if (stop.top <= y + height * .58) now_ = stop;
    if (now_ && now_ !== active) { active = now_; preload(); }
    const source = active?.cue ?? { form: 'none' as FormId };
    const cue: Cue = narrow && source.m ? { ...source, ...source.m } : source;
    liveCue = cue;
    const k = active ? local(active) : 0;
    const across = active ? clamp((y + height - active.top) / (active.height + height)) : 0;

    // form
    // The gallery of screens is never covered: a shape chosen in a toy higher up does not reach it.
    const id = cue.drive === 'screens' ? cue.form : wish.form ?? cue.form;
    // a body keeps its place until the next form is ready to take over
    const asking = keyOf(cue, id);
    if (asking === currentKey) aim(b, cue, across); else if (pouring && asking === cameFrom) aim(a, cue, across);
    request(id, cue);
    if (pouring) {
      const asked = keyOf(cue, id), hurry = asked !== currentKey && asked !== cameFrom ? 2.2 : 1;
      // velocity follows the heading through a spring-like lag, so a reversal slows down before it turns round
      flowV = toward(flowV, heading * hurry * mix(.7, 1.25, clamp(tuning.flow / 2)), 7, dt);
      clock = clamp(clock + (dt / pourTime) * flowV);
      p = clock;
      if (p >= 1 && heading > 0) { pouring = false; field.sound?.('land'); }
      if (p <= 0 && heading < 0) {
        // back where it started: the body that was leaving is the standing one again
        const back = a; a = b; b = back;
        a.mat.uniforms.uRole.value = 0; b.mat.uniforms.uRole.value = 1;
        grains.setAttribute('pa', a.form.grains); grains.setAttribute('pb', b.form.grains);
        g.mA.value = a.matrix; g.mB.value = b.matrix;
        cloud.material = b.form.id === 'plate' ? plated : loose;
        currentKey = cameFrom; cameFrom = 'none'; pouring = false; p = 1; field.stats.form = b.form.id; field.emit();
      }
    }
    const pe = ease(p);

    // poses
    const solidGoal = cue.solid ?? b.form.solid;
    b.solid = toward(b.solid, solidGoal, 3, dt); b.mat.uniforms.uSolid.value = b.solid;
    if (!turn.held) { turn.vx *= Math.exp(-2.6 * dt); turn.vy *= Math.exp(-2.6 * dt); turn.x += turn.vx * dt; turn.y += turn.vy * dt; turn.y = toward(turn.y, 0, 1.1, dt); }
    const drive = cue.drive === 'through' && !still;
    for (const slot of [a, b]) {
      const { pose, goal } = slot, rate = drive && slot === b ? 60 : 4.2;
      let { x, y: gy, z, s, rx, ry, rz } = goal;
      if (drive && slot === b) { // the camera falls into the empty middle of the brackets
        const e = k * k * (3 - 2 * k), late = clamp((k - .12) / .88) ** 1.7;
        rx = mix(rx, 0, e); ry = mix(ry, 0, clamp(k * 1.8)); rz = mix(rz, 0, e) + late * .5;
        z = late * 9.6;
        const q = clamp(k * 1.5);
        x = mix(x, 0, q); gy = mix(gy, 0, q);
      }
      pose.x = toward(pose.x, x, rate, dt); pose.y = toward(pose.y, gy, rate, dt); pose.z = toward(pose.z, z, rate, dt); pose.s = toward(pose.s, s, rate, dt);
      pose.rx = toward(pose.rx, rx, rate, dt); pose.ry = toward(pose.ry, ry, rate, dt); pose.rz = toward(pose.rz, rz, rate, dt);
      const room = slot.form.share < .5 || (slot.form.id === 'plate' && g.uPlate.value.z < .01), sway = still || room ? 0 : Math.sin(u.uT.value * .42) * .07;
      const gazeY = !still && !room && !drive && pointer.on ? pointer.sx * .22 : 0;
      const gazeX = !still && !room && !drive && pointer.on ? -pointer.sy * .15 : 0;
      slot.mesh.position.set(pose.x, pose.y, pose.z);
      slot.mesh.rotation.set(pose.rx + (room ? 0 : turn.y + gazeX), pose.ry + sway + (room ? 0 : turn.x + gazeY + (wish.turn ?? 0)), pose.rz);
      slot.mesh.scale.setScalar(pose.s);
      slot.mesh.updateMatrixWorld();
      slot.matrix.copy(slot.mesh.matrixWorld);
    }

    // direction of the pour, handed to each body in its own frame
    v1.set(b.pose.x - a.pose.x, b.pose.y - a.pose.y, 0);
    const far = v1.length() > .8;
    if (far) g.uAxis.value.copy(v1.normalize()); else g.uAxis.value.set(0, 1, 0);
    // both bodies drain and fill from the bottom, in step with how the filings were paired
    for (const dir of [a.mat.uniforms.uDir.value, b.mat.uniforms.uDir.value, g.uDirA.value, g.uDirB.value] as THREE.Vector3[]) dir.set(.10, .985, .08);
    g.uCA.value.set(a.pose.x, a.pose.y, a.pose.z); g.uCB.value.set(b.pose.x, b.pose.y, b.pose.z);

    a.mat.uniforms.uCut.value = pe / .5 * 1.06 - .03; b.mat.uniforms.uCut.value = pouring ? (pe - .5) / .5 * 1.06 - .03 : 3;
    a.mesh.visible = pouring && pe < .55 && !!a.form.geometry && a.solid > 0;
    b.mesh.visible = (!pouring || pe > .46) && !!b.form.geometry && b.solid > 0;
    u.uPhase.value = pouring ? 1 : 0;

    g.uP.value = pouring ? pe : 1;
    g.uSolids.value.set(a.solid, b.solid);
    g.uFracA.value = a.form.share; g.uFracB.value = b.form.share; g.uRestA.value = a.form.drift; g.uRestB.value = b.form.drift;
    const plate = wish.plate;
    if (plate) { g.uPlate.value.x = toward(g.uPlate.value.x, plate.n, 3.2, dt); g.uPlate.value.y = toward(g.uPlate.value.y, plate.m, 3.2, dt); g.uPlate.value.z = toward(g.uPlate.value.z, plate.hum, 6, dt); }
    cloud.visible = pouring || b.solid < 1.02;

    // spikes: a damped spring, so the surface overshoots and settles like a liquid
    const surge = pouring ? (pe < .22 ? .45 : pe > .8 ? .25 : 0) : 0;
    const goal = (wish.spike ?? cue.spike ?? 1) * tuning.spike + surge + clamp(Math.abs(scrollV) / 5200, 0, .3);
    spikeV += ((goal - u.uSpike.value) * 60 - spikeV * 7.5) * dt;
    u.uSpike.value = still ? goal : u.uSpike.value + spikeV * dt;

    // magnet + velocity wake
    const prevSx = pointer.sx, prevSy = pointer.sy;
    pointer.sx = toward(pointer.sx, pointer.x, 9, dt); pointer.sy = toward(pointer.sy, pointer.y, 9, dt);
    const vx = pointer.on ? clamp((pointer.sx - prevSx) / Math.max(dt, .008) * .12, -1.6, 1.6) : 0;
    const vy = pointer.on ? clamp((pointer.sy - prevSy) / Math.max(dt, .008) * .12, -1.6, 1.6) : 0;
    u.uMVel.value.x = toward(u.uMVel.value.x, vx, 8, dt);
    u.uMVel.value.y = toward(u.uMVel.value.y, vy, 8, dt);
    if (pointer.on && tuning.magnet > .02 && (!drive || k < .2)) {
      const w = world(pointer.sx, pointer.sy);
      u.uM.value.set(w.x, w.y, 0);
      const swipeSpeed = Math.hypot(vx, vy);
      if (swipeSpeed > .45 && Math.hypot(w.x - b.pose.x, w.y - b.pose.y) < 1.9 * b.pose.s) {
        spikeV += swipeSpeed * 2.4 * dt;
      }
    } else {
      u.uM.value.x = -99;
    }
    for (const hit of u.uHit.value) if (hit.w >= 0) { hit.w += dt; if (hit.w > 2.4) hit.w = -1; }

    // the hand cursor appears only where there is something to hold
    const w0 = pointer.on && !small ? world(pointer.sx, pointer.sy) : null;
    const over = !!w0 && !drive && b.form.share > .5 && id !== 'word' && Math.hypot(w0.x - b.pose.x, w0.y - b.pose.y) < 1.5 * b.pose.s;
    if (over !== hovering) { hovering = over; document.documentElement.toggleAttribute('data-over', over); }

    // blades
    u.uBarOn.value = toward(u.uBarOn.value, wish.bars && b.form.id === 'desktop' ? 1 : 0, 5, dt);
    if (wish.bars) for (let i = 0; i < 15; i++) u.uBars.value[i] = toward(u.uBars.value[i], wish.bars[i] ?? .5, 14, dt);

    // light
    const dark = wish.dark ?? cue.dark ?? false;
    u.uDark.value = wish.fade ?? toward(u.uDark.value, dark ? 1 : 0, 3, dt);
    if (dark !== tone) { tone = dark; document.documentElement.dataset.tone = dark ? 'dark' : 'light'; }
    u.uIris.value = toward(u.uIris.value, tuning.iris, 5, dt);
    u.uLamp.value = toward(u.uLamp.value, tuning.lamp + pointer.sx * .10, 5, dt);

    // the reel
    const reeling = cue.drive === 'screens';
    if (reeling && !reelItems.length && field.screens.length) buildReel();
    reelIn = toward(reelIn, reeling ? 1 : 0, reeling ? 3 : 7, dt);
    reel.visible = reelIn > .01;
    if (reel.visible && reelItems.length) {
      const top = reelItems.length - 1, wasAt = reelPos;
      reelPos = toward(reelPos, clamp(wish.screen ?? k * top, 0, top), 5.5, dt);
      reelV = toward(reelV, (reelPos - wasAt) / Math.max(dt, .004), 8, dt);
      reelShared.uPos.value = reelPos; reelShared.uVel.value = clamp(reelV, -3, 3); reelShared.uIn.value = 1 - (1 - reelIn) ** 2;
      reel.position.set(0, narrow ? .55 : .28, narrow ? -.6 : 0);
      reelItems.forEach(({ mesh }, i) => {
        const m = (mesh.material as THREE.ShaderMaterial).uniforms;
        mesh.visible = Math.abs(i - reelPos) < 2.6 && !!m.uMap.value;
        if (m.uMap.value) m.uReady.value = toward(m.uReady.value, 1, 4, dt);
      });
      const near = Math.round(reelPos);
      const { r, g: gr, b: bl } = reelItems[near].tint, t = u.uTint.value;
      t.x = toward(t.x, r, 4, dt); t.y = toward(t.y, gr, 4, dt); t.z = toward(t.z, bl, 4, dt); t.w = toward(t.w, reelIn, 4, dt);
      if (near !== field.reel) { field.reel = near; field.sound?.('tick'); field.emit(); }
    } else u.uTint.value.w = toward(u.uTint.value.w, 0, 5, dt);


    // contact shadow under a standing body
    const sx = b.pose.x / (HALF_H * aspect) * .5 + .5, sy = (b.pose.y - 1.95 * b.pose.s) / HALF_H * .5 + .5;
    shade.set(sx, sy, .30 * b.pose.s, toward(shade.w, b.solid > .5 && !drive ? (pouring ? pe * .16 : .16) : 0, 4, dt));

    if (!still) {
      camera.position.x = toward(camera.position.x, pointer.on ? pointer.sx * .16 : 0, 3, dt);
      camera.position.y = toward(camera.position.y, pointer.on ? pointer.sy * .1 : 0, 3, dt);
    }
    camera.position.z = CAMERA_Z; camera.lookAt(0, 0, 0);
    final.uniforms.uCA.value = still ? 0 : (pouring ? Math.sin(Math.PI * pe) * .0012 : 0) + clamp(Math.abs(scrollV) / 9000, 0, .002) + (drive ? k * k * .006 : 0);
    composer.render(dt);
    if (born < 0) { born = now; canvas.dataset.live = ''; field.live = true; field.emit(); window.dispatchEvent(new Event('site:field')); }

    // quality governor: lower the resolution only after a sustained slow second, never because of one hitch
    frames++;
    if (now - since > 1000) {
      const fps = (frames * 1000) / (now - since);
      field.stats.fps = Math.round(fps); field.stats.scale = ratio; field.stats.grains = grains.instanceCount;
      slow = fps < 50 && raw < .1 ? slow + 1 : 0;
      if (slow >= 2 && now - born > 4000) {
        slow = 0;
        if (ratio > .8) { ratio = Math.max(.8, ratio * .8); renderer.setPixelRatio(ratio); composer.setPixelRatio(ratio); }
        else if (bloom.enabled) bloom.enabled = false;
        else if (grains.instanceCount > 20000) grains.instanceCount = Math.floor(grains.instanceCount * .6);
      }
      frames = 0; since = now;
    }
  }

  const api: Engine = {
    rescan() { rescan(); active = null; wake(); },
    pulse(x, y) {
      wake(2500);
      const at = x === undefined ? { x: b.pose.x, y: b.pose.y } : { x, y: y ?? 0 };
      // Each press starts a wave of its own: restarting a running one would snap the body back.
      // Presses closer than a third of a second share a wave, so a free slot is always an almost faded one.
      const waves = u.uHit.value;
      if (waves.some((hit) => hit.w >= 0 && hit.w < .35)) return;
      const slot = waves.find((hit) => hit.w < 0) ?? waves.reduce((old, hit) => (hit.w > old.w ? hit : old));
      slot.set(at.x, at.y, .4, 0);
      field.sound?.('poke', 1);
    },
    replay() { if (!pouring) pour(b.form, b.solid, currentKey); },
    drag(dx, dy) {
      const speed = 5.2 / width;
      turn.x += dx * speed; turn.y = clamp(turn.y + dy * speed, -.7, .7);
      turn.vx = dx * speed * 55; turn.vy = dy * speed * 30;
    },
    leaving() { spikeV += 9; },
    dispose() {
      alive = false; cancelAnimationFrame(raf); observer.disconnect();
      window.removeEventListener('resize', stir); window.removeEventListener('scroll', stir); document.removeEventListener('visibilitychange', stir);
      window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onUp);
      document.removeEventListener('pointerout', onLeave); window.removeEventListener('resize', resize);
      composer.dispose(); target.dispose(); renderer.dispose();
    },
  };

  grains.setAttribute('pa', blank.grains); grains.setAttribute('pb', blank.grains);
  bind(a, blank, -1); bind(b, blank, -1);
  resize();
  renderer.compile(scene, camera);
  raf = requestAnimationFrame(frame);
  return api;
}
