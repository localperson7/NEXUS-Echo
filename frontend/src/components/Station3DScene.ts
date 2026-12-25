// ANE-3D-02 — the three.js scene behind Station3D. Imperative on purpose: React only feeds it state.
//
// Visualization only. It never talks to the backend or the speaker; it draws what it is given.
// Rendering is on demand, with one loop for camera motion and explicit RGB previews.

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import modelUrl from "../../assets/models/station-mini2.glb";
import type { BodyColor } from "../lib/display";
import type { Rgb } from "../lib/rgb";
import {
  CLOCK_TEX, DEFAULT_PRESET, DISPLAY, drawClock, isDark, knitTextureData, LIMITS, landmarksFrom,
  PRESETS, RING_TEX, ringStops, TARGET_Y, blendViews, cameraFov, cameraPosition,
  type Face3D, type Landmarks, type PresetId, type RingKind, type Spherical,
} from "../lib/station3d";

export interface SceneEvents {
  onReady(): void;
  onError(message: string): void;
  onContextLost(): void;
  /** The view left a preset (user dragged) or reached one. */
  onView(preset: PresetId | null): void;
}

const TRANSITION_MS = 750;
const BODY_PALETTE = {
  black: { fabric: 0x333238, top: 0x25242a },
  white: { fabric: 0xbbb9b7, top: 0xccc8c7 },
  red: { fabric: 0x63303f, top: 0x572534 },
  blue: { fabric: 0x343f6c, top: 0x293355 },
} satisfies Record<BodyColor, { fabric: number; top: number }>;

export class StationScene {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(cameraFov(1), 1, 0.01, 2);
  private controls: OrbitControls;
  private disposables: { dispose(): void }[] = [];
  private modelRequest = new AbortController();
  private raf = 0;
  private timer = 0;
  private visible: boolean;
  private reduced: boolean;
  private lm: Landmarks = landmarksFrom(undefined);

  private clockCanvas = document.createElement("canvas");
  private clockTex: THREE.CanvasTexture;
  private ringCanvas = document.createElement("canvas");
  private ringTex: THREE.CanvasTexture;
  private transition: { from: Spherical; to: Spherical; start: number; preset: PresetId } | null = null;
  private face: Face3D | null = null;
  private ringColors: Rgb[] | null = null;
  private ringDirty = true;
  private ringAnim: ((t: number) => Rgb[]) | null = null;
  private ringFrameAt = -Infinity;
  private ringKind: RingKind = "unknown";
  private shell: ReturnType<StationScene["materials"]> | null = null;
  private disposed = false;
  private ready = false;

  constructor(private canvas: HTMLCanvasElement, private events: SceneEvents, reducedMotion: boolean) {
    this.reduced = reducedMotion;
    this.visible = !document.hidden;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.debug.onShaderError = () => {
      this.ready = false;
      this.cancelFrame();
      this.events.onError("Ошибка отрисовки WebGL.");
    };

    canvas.addEventListener("webglcontextlost", this.onLost, false);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.target.set(0, TARGET_Y, 0);
    this.controls.enablePan = false;
    this.controls.enableZoom = false; // the wheel keeps scrolling the page
    this.controls.enableDamping = !this.reduced;
    this.controls.dampingFactor = 0.075;
    this.controls.rotateSpeed = 0.7;
    this.controls.minPolarAngle = LIMITS.minPolar;
    this.controls.maxPolarAngle = LIMITS.maxPolar;
    this.controls.addEventListener("start", this.onStart);
    this.controls.addEventListener("change", this.request);
    // Touch: horizontal drags rotate, vertical swipes keep scrolling the page.
    canvas.style.touchAction = "pan-y";
    this.setView(PRESETS[DEFAULT_PRESET]);

    this.clockCanvas.width = CLOCK_TEX.w;
    this.clockCanvas.height = CLOCK_TEX.h;
    this.clockTex = new THREE.CanvasTexture(this.clockCanvas);
    this.clockTex.colorSpace = THREE.SRGBColorSpace;
    this.clockTex.anisotropy = Math.min(4, this.renderer.capabilities.getMaxAnisotropy());
    this.ringCanvas.width = this.ringCanvas.height = RING_TEX.size;
    this.ringTex = new THREE.CanvasTexture(this.ringCanvas);
    this.ringTex.colorSpace = THREE.SRGBColorSpace;
    this.disposables.push(this.clockTex, this.ringTex);
    void this.load();
  }

  /* ---------- model ---------- */

  private async load() {
    try {
      const response = await fetch(modelUrl, { signal: this.modelRequest.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = await response.arrayBuffer();
      if (this.modelRequest.signal.aborted) return;
      const gltf = await new GLTFLoader().parseAsync(bytes, "");
      const root = gltf.scene;
      const meshes: THREE.Mesh[] = [];
      root.traverse((object) => { if (object instanceof THREE.Mesh) meshes.push(object); });
      const originalMaterials = new Set(meshes.flatMap(({ material }) => material));
      originalMaterials.forEach((material) => material.dispose());
      const geometry = new Set(meshes.map((mesh) => mesh.geometry));
      if (this.modelRequest.signal.aborted) {
        geometry.forEach((meshGeometry) => meshGeometry.dispose());
        return;
      }
      this.disposables.push(...geometry);
      this.lm = landmarksFrom(root.userData);
      this.addLighting();
      const mats = this.shell = this.materials();
      for (const mesh of meshes) {
        mesh.material = mats[mesh.name as keyof typeof mats] ?? mats.top;
      }
      this.scene.add(root);
      this.addRing();
      this.addVolumeMarks();
      this.addShadow();
      this.ready = true;
      this.events.onReady();
      this.request();
    } catch (error) {
      if (!this.disposed) this.events.onError(error instanceof Error ? error.message : "Модель не загрузилась.");
    }
  }

  private addLighting() {
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    try {
      const target = pmrem.fromScene(room, 0.05);
      this.scene.environment = target.texture;
      this.scene.environmentIntensity = 0.36;
      this.disposables.push(target);
    } finally {
      room.dispose();
      pmrem.dispose();
    }
    const key = new THREE.DirectionalLight(0xfff5eb, 1.7);
    key.position.set(-0.26, 0.40, 0.42);
    const rim = new THREE.DirectionalLight(0xe8edff, 1.35);
    rim.position.set(0.24, 0.25, -0.18);
    const fill = new THREE.HemisphereLight(0xf1f3ff, 0x211f1e, 0.7);
    this.scene.add(key, rim, fill);
  }

  private materials() {
    const size = 256;
    const knit = knitTextureData(size);
    const texture = (bytes: Uint8Array, colorSpace: THREE.ColorSpace = THREE.NoColorSpace) => {
      const tex = new THREE.DataTexture(bytes, size, size, THREE.RGBAFormat);
      tex.colorSpace = colorSpace;
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(16, 3.25);
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
      tex.needsUpdate = true;
      return tex;
    };
    const normal = texture(knit.normal);
    const albedo = texture(knit.color, THREE.SRGBColorSpace);
    const fabric = new THREE.MeshPhysicalMaterial({
      color: BODY_PALETTE.black.fabric, map: albedo, roughness: 0.94, normalMap: normal, normalScale: new THREE.Vector2(0.8, 0.8),
      sheen: 0.6, sheenColor: new THREE.Color(0x4c4b51), sheenRoughness: 0.85,
    });
    // Project the LEDs onto the actual fabric surface. Use the same weave for the light mask.
    fabric.onBeforeCompile = (shader) => {
      shader.uniforms.stationClock = { value: this.clockTex };
      shader.vertexShader = `varying vec3 stationSurface;\n${shader.vertexShader}`.replace(
        "#include <project_vertex>",
        "#include <project_vertex>\nstationSurface = (modelMatrix * vec4(transformed, 1.0)).xyz;",
      );
      shader.fragmentShader = `uniform sampler2D stationClock;\nvarying vec3 stationSurface;\n${shader.fragmentShader}`.replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
        vec2 clockUv = vec2(
          atan(stationSurface.x, stationSurface.z) / ${DISPLAY.angle} + 0.5,
          (stationSurface.y - ${DISPLAY.centerY}) / ${DISPLAY.height} + 0.5
        );
        if (all(greaterThan(clockUv, vec2(0.0))) && all(lessThan(clockUv, vec2(1.0)))) {
          vec4 clockLight = texture2D(stationClock, clockUv);
          float transmit = 1.0 - 0.78 * texture2D(map, vMapUv).r;
          totalEmissiveRadiance += clockLight.rgb * (clockLight.a * transmit * 2.2);
        }`,
      );
    };
    const top = new THREE.MeshPhysicalMaterial({ color: BODY_PALETTE.black.top, roughness: 0.74, specularIntensity: 0.44 });
    const tag = new THREE.MeshStandardMaterial({ color: BODY_PALETTE.black.top, roughness: 0.76 });
    const bottom = new THREE.MeshStandardMaterial({ color: 0x111113, roughness: 0.95 });
    const recess = new THREE.MeshPhysicalMaterial({ color: 0x08080a, roughness: 0.98, specularIntensity: 0.08 });
    this.disposables.push(normal, albedo, fabric, top, tag, bottom, recess);
    return { fabric, top, tag, bottom, recess };
  }

  /** A circular diffuser around the dark, rounded triangular Alice mark. */
  private addRing() {
    const width = this.lm.ringOuter * 3.5;
    const geo = new THREE.PlaneGeometry(width, width);
    const mat = new THREE.MeshBasicMaterial({
      map: this.ringTex, transparent: true, blending: THREE.NormalBlending, depthWrite: false, toneMapped: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = this.lm.logoTopY + 0.00009;
    mesh.renderOrder = 2;
    mesh.name = "rgb-ring";
    this.scene.add(mesh);
    this.disposables.push(geo, mat);
  }

  private addVolumeMarks() {
    const material = new THREE.MeshStandardMaterial({ color: 0x303037, roughness: 0.72 });
    this.disposables.push(material);
    const halfWidth = 0.00036;
    const end = 0.00325;
    const minus = [[-end, -halfWidth], [end, -halfWidth], [end, halfWidth], [-end, halfWidth]];
    const plus = [
      [-end, -halfWidth], [-halfWidth, -halfWidth], [-halfWidth, -end], [halfWidth, -end],
      [halfWidth, -halfWidth], [end, -halfWidth], [end, halfWidth], [halfWidth, halfWidth],
      [halfWidth, end], [-halfWidth, end], [-halfWidth, halfWidth], [-end, halfWidth],
    ];
    for (const [x, points] of [[-0.0246, minus], [0.0246, plus]] as const) {
      const shape = new THREE.Shape(points.map(([u, v]) => new THREE.Vector2(u!, v!)));
      const geo = new THREE.ExtrudeGeometry(shape, {
        depth: 0.00011, bevelEnabled: true, bevelSize: 0.00010, bevelThickness: 0.00010, bevelSegments: 2,
      });
      const mesh = new THREE.Mesh(geo, material);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(x, this.lm.topPanelY + 0.00004, 0);
      this.scene.add(mesh);
      this.disposables.push(geo);
    }
  }

  /** Soft contact shadow under the speaker (a texture, not a real-time shadow map). */
  private addShadow() {
    const c = document.createElement("canvas");
    c.width = c.height = 256;
    const g = c.getContext("2d")!;
    const grad = g.createRadialGradient(128, 128, 40, 128, 128, 128);
    grad.addColorStop(0, "rgba(0,0,0,0.55)");
    grad.addColorStop(0.55, "rgba(0,0,0,0.28)");
    grad.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
    const tex = new THREE.CanvasTexture(c);
    const geo = new THREE.PlaneGeometry(0.15, 0.15);
    const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = 0.0004;
    this.scene.add(mesh);
    this.disposables.push(tex, geo, mat);
  }

  /* ---------- state from React ---------- */

  setFace(face: Face3D) {
    this.face = face;
    this.request();
  }

  setBody(body: BodyColor) {
    if (!this.shell) return;
    const palette = BODY_PALETTE[body];
    this.shell.fabric.color.setHex(palette.fabric);
    this.shell.top.color.setHex(palette.top);
    this.shell.tag.color.setHex(palette.top);
    this.request();
  }

  /** `animate` only for RGB Studio preview effects; live device data is never animated here. */
  setRing(kind: RingKind, colors: Rgb[] | null, animate: ((t: number) => Rgb[]) | null) {
    this.ringKind = kind;
    this.ringColors = colors;
    this.ringAnim = kind === "preview" || kind === "demo" ? animate : null;
    this.ringDirty = true;
    this.request();
  }

  private drawRing(colors: Rgb[] | null) {
    const ctx = this.ringCanvas.getContext("2d");
    if (!ctx) return;
    const s = RING_TEX.size;
    ctx.clearRect(0, 0, s, s);
    const c = s / 2;
    const r = s / 3.5;
    const diffuser = new Path2D();
    diffuser.arc(c, c, r, 0, Math.PI * 2);
    diffuser.moveTo(c, c - r * 0.52);
    diffuser.bezierCurveTo(c + r * 0.19, c - r * 0.52, c + r * 0.56, c + r * 0.06, c + r * 0.44, c + r * 0.25);
    diffuser.bezierCurveTo(c + r * 0.34, c + r * 0.43, c - r * 0.34, c + r * 0.43, c - r * 0.44, c + r * 0.25);
    diffuser.bezierCurveTo(c - r * 0.56, c + r * 0.06, c - r * 0.19, c - r * 0.52, c, c - r * 0.52);
    diffuser.closePath();
    ctx.fillStyle = "rgba(35,34,39,0.68)";
    ctx.fill(diffuser, "evenodd");
    if (!isDark(colors)) {
      const dim = this.ringKind === "device-stale" ? 0.4 : 1;
      // Canvas top maps to the back of the speaker. Offsets advance clockwise from there.
      const grad = ctx.createConicGradient(-Math.PI / 2, c, c);
      for (const st of ringStops(colors!)) {
        const [r, g, b] = st.color.slice(4, -1).split(",").map(Number);
        grad.addColorStop(st.offset, `rgba(${r},${g},${b},${st.alpha * dim})`);
      }
      ctx.fillStyle = grad;
      ctx.globalAlpha = 0.28;
      ctx.filter = "blur(10px)";
      ctx.fill(diffuser, "evenodd");
      ctx.globalAlpha = 1;
      ctx.filter = "blur(2px)";
      ctx.fill(diffuser, "evenodd");
      ctx.filter = "none";
    }
    this.ringTex.needsUpdate = true;
  }

  setReducedMotion(reduced: boolean) {
    if (reduced === this.reduced) return;
    this.reduced = reduced;
    this.controls.enableDamping = !reduced;
    if (reduced && this.transition) this.goTo(this.transition.preset);
    this.ringDirty = true;
    this.request();
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    if (visible) this.request();
    else this.cancelFrame();
  }

  resize(width: number, height: number) {
    if (!width || !height) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.fov = cameraFov(this.camera.aspect);
    this.camera.updateProjectionMatrix();
    this.request();
  }

  /* ---------- camera ---------- */

  private spherical(): Spherical {
    const o = this.camera.position.clone().sub(this.controls.target);
    const s = new THREE.Spherical().setFromVector3(o);
    return { azimuth: s.theta, polar: s.phi, distance: s.radius };
  }

  private setView(v: Spherical) {
    const [x, y, z] = cameraPosition(v);
    this.camera.position.set(x, y, z);
    this.camera.lookAt(this.controls.target);
    this.controls.update();
  }

  goTo(preset: PresetId) {
    const to = PRESETS[preset];
    const from = this.spherical();
    // Flush any drag momentum before setting an exact preset.
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = !this.reduced;
    this.transition = null;
    if (this.reduced) {
      this.setView(to);
      this.events.onView(preset);
      this.request();
      return;
    }
    this.transition = { from, to, start: performance.now(), preset };
    this.request();
  }

  reset() {
    this.goTo(DEFAULT_PRESET);
  }

  private onStart = () => {
    this.transition = null;
    this.events.onView(null);
  };

  /* ---------- loop ---------- */

  private request = () => {
    if (this.raf || this.disposed || !this.visible || !this.ready) return;
    window.clearTimeout(this.timer);
    this.timer = 0;
    this.raf = requestAnimationFrame(this.tick);
  };

  private cancelFrame() {
    cancelAnimationFrame(this.raf);
    window.clearTimeout(this.timer);
    this.raf = this.timer = 0;
  }

  private tick = (now: number) => {
    this.raf = 0;
    if (this.disposed || !this.visible) return;
    if (this.transition) {
      const t = (now - this.transition.start) / TRANSITION_MS;
      this.setView(blendViews(this.transition.from, this.transition.to, t));
      if (t >= 1) {
        this.events.onView(this.transition.preset);
        this.transition = null;
      }
      if (this.transition) this.request();
    } else {
      this.controls.update(); // the change event requests the next frame during inertia
    }
    if (this.face) {
      const ctx = this.clockCanvas.getContext("2d");
      if (ctx) drawClock(ctx, this.face);
      this.clockTex.needsUpdate = true;
      this.face = null;
    }
    const animate = this.reduced ? null : this.ringAnim;
    const frameMs = 1000 / 24;
    if (this.ringDirty || (animate && now - this.ringFrameAt >= frameMs)) {
      this.drawRing(animate ? animate(now / 1000) : this.ringColors);
      this.ringFrameAt = now;
      this.ringDirty = false;
    }
    this.renderer.render(this.scene, this.camera);
    if (this.ready && animate && !this.raf) {
      this.timer = window.setTimeout(this.request, Math.max(0, frameMs - (now - this.ringFrameAt)));
    }
  };

  private onLost = (e: Event) => {
    e.preventDefault();
    this.ready = false;
    this.modelRequest.abort();
    this.cancelFrame();
    this.events.onContextLost();
  };

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.modelRequest.abort();
    this.cancelFrame();
    this.canvas.removeEventListener("webglcontextlost", this.onLost);
    this.controls.removeEventListener("start", this.onStart);
    this.controls.removeEventListener("change", this.request);
    this.controls.dispose();
    this.disposables.forEach((d) => d.dispose());
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
