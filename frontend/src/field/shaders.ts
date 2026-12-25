// @ts-nocheck: vendored from Untitled-Web, type-checked there under its own settings.
// Copied from Untitled-Web/src/field/shaders.ts: the matter of the series. Change it there first.
/** GLSL for the Untitled matter. No texture noise anywhere: every field is a sum of sines, so it stays cheap on phones. */

const STUDIO = /* glsl */ `
uniform float uT, uDark, uIris, uLamp;
uniform vec4 uTint;
float box(vec3 r, vec3 c, vec3 u, vec3 v, vec2 h, float s) {
  float k = dot(r, c);
  vec2 q = abs(vec2(dot(r, u), dot(r, v)) / max(k, 1e-3));
  vec2 e = smoothstep(h + s, h - s, q);
  return e.x * e.y * step(0., k);
}
// A photographic studio made of four softboxes; the only light in the site.
vec3 studio(vec3 r, float s) {
  float c0 = cos(uLamp), s0 = sin(uLamp);
  r.xz = mat2(c0, -s0, s0, c0) * r.xz;
  vec3 c = mix(vec3(.10, .115, .13), vec3(.62, .66, .69), smoothstep(-.35, .9, r.y)) * mix(.34, .06, uDark);
  c += vec3(1., 1., 1.02) * 2.6 * box(r, vec3(-.532, .726, .436), vec3(.633, 0., .774), vec3(.357, .674, -.647), vec2(.62, .17), .03 + s);
  c += vec3(.92, .97, 1.) * 1.7 * box(r, vec3(.951, .12, .3), vec3(-.301, 0., .954), vec3(0., 1., 0.), vec2(.09, 1.1), .02 + s);
  c += vec3(1., .97, .93) * 1.1 * box(r, vec3(-.993, -.052, -.104), vec3(-.104, 0., .994), vec3(0., 1., 0.), vec2(.22, .8), .05 + s);
  c += vec3(.9, .95, 1.) * .55 * box(r, vec3(.197, -.936, .295), vec3(1., 0., 0.), vec3(0., .3, .954), vec2(.8, .25), .12 + s);
  // whatever is on screen in front of the matter lights it
  c += uTint.rgb * uTint.a * 2.2 * box(r, vec3(0., .1, .995), vec3(1., 0., 0.), vec3(0., .995, -.1), vec2(1.1, .62), .22 + s);
  return c;
}
vec3 film(float x) { return .62 + .38 * cos(6.28318 * (x * vec3(1., 1.10, 1.22) + vec3(0., .08, .2))); }
vec3 liquid(vec3 n, vec3 v, float cav, float ao, float edge, float s) {
  float nv = clamp(dot(n, v), 0., 1.);
  float F = .045 + .955 * pow(1. - nv, 5.);
  vec3 e = studio(reflect(-v, n), s);
  vec3 tf = film(1.15 * (1. - nv) + .35 * cav + edge * .9);
  vec3 c = e * (F + .16) * mix(vec3(1.), tf * 1.7, clamp(uIris + edge * .55, 0., 1.)) * mix(.3, 1., ao);
  c += vec3(.010, .012, .015) * ao + tf * tf * edge * edge * .4;
  return c;
}
`;

const FRONT = /* glsl */ `
float wob(vec3 p) {
  float a = sin(p.x * 2.3 + sin(p.y * 1.9 + 1.) * 1.3) * cos(p.z * 2.1 + p.y * 1.4);
  float b = sin(p.y * 5.1 + sin(p.z * 4.3) * 1.1 + p.x * 2.7) * cos(p.x * 4.7 - p.z * 3.1);
  float c = sin(p.x * 11.3 + p.y * 7.1) * sin(p.y * 10.1 - p.z * 9.7);
  return a * .55 + b * .3 + c * .15;
}
// 0 leaves (or lands) first, 1 last: a directional sweep with a slightly torn edge
float front(vec3 p, vec3 d) { return clamp(.5 + dot(p, d) * .285 + wob(p) * .115, 0., 1.); }
`;

export const meshVertex = /* glsl */ `
attribute vec3 p1, n1;
attribute vec2 co;
uniform float uSpike, uScale, uBarOn, uCut, uPhase, uRole, uSolid;
uniform float uBars[15];
uniform vec2 uMVel;
uniform vec3 uM, uDir, uPulse;
uniform vec4 uHit[4];
varying vec3 vN, vW;
varying float vC, vA, vG;
${STUDIO}${FRONT}
float bar(float x) {
  float i = clamp(x / .23333 + 7., 0., 14.);
  int k = int(floor(i));
  return mix(uBars[k], uBars[min(k + 1, 14)], smoothstep(0., 1., fract(i)));
}
void main() {
  vec3 q0 = position * uScale, q1 = p1 * uScale;
  vec3 wp = (modelMatrix * vec4(q1, 1.)).xyz;
  vec2 md = wp.xy - uM.xy;
  float mdist2 = dot(md, md);
  float near = exp(-mdist2 * 1.45) * step(-50., uM.x);
  float swipe = length(uMVel);
  float ring = 0.;
  for (int i = 0; i < 4; i++) {
    float hd = length(wp - uHit[i].xyz) - uHit[i].w * 4.2;
    ring += exp(-hd * hd * 7.) * exp(-uHit[i].w * 1.6) * step(0., uHit[i].w);
  }
  ring = min(ring, 1.);
  float breathe = .5 + .5 * sin(uT * 1.1 + q0.y * 2.3 + q0.x * 1.7);
  float k = clamp(uSpike * (.86 + .14 * breathe) + near * (.92 + swipe * .55) + ring * 1.15, -.15, 1.9);
  vec3 p = mix(q0, q1, k);
  // Magnetic crest pulls subtly toward the cursor like living ferrofluid
  vec3 pull = vec3(-md.x * .085, -md.y * .085, .075) * near;
  p += normal * (ring * .055 + near * (.028 + swipe * .03)) + pull;
  // Subtle liquid shear from fast cursor swipe
  p.xy += uMVel * near * .055;
  if (uBarOn > .001) {
    float b = bar(q0.x);
    float cy = .22 * sin(q0.x * 1.45 + .3);
    p.yz = vec2(cy, 0.) + (p.yz - vec2(cy, 0.)) * mix(1., .42 + b * .95, uBarOn);
  }
  vec3 n = normalize(mix(normal, n1, clamp(k, 0., 1.)));
  float f = front(q0, uDir);
  // the leaving body erodes from the leading edge, the arriving body grows from the near side
  vG = uRole < .5 ? f - uCut : uCut - f;
  vG = min(vG, uSolid - f);
  p += n * smoothstep(.10, 0., vG) * .035 * uPhase;
  vC = co.x * k; vA = co.y;
  vec4 W = modelMatrix * vec4(p, 1.);
  vW = W.xyz; vN = mat3(modelMatrix) * n;
  gl_Position = projectionMatrix * viewMatrix * W;
}`;

export const meshFragment = /* glsl */ `
varying vec3 vN, vW;
varying float vC, vA, vG;
uniform float uPhase, uSolid;
${STUDIO}
void main() {
  if (vG < 0.) discard;
  float edge = max(uPhase, step(uSolid, 1.)) * smoothstep(.045, 0., vG);
  vec3 n = normalize(vN);
  if (!gl_FrontFacing) n = -n;
  gl_FragColor = vec4(liquid(n, normalize(cameraPosition - vW), vC, vA, edge, .015), 1.);
}`;

export const grainVertex = /* glsl */ `
attribute vec3 pa, pb;
attribute vec4 rnd;
uniform float uP, uPR, uSize, uRestA, uRestB, uFracA, uFracB, uStill;
uniform vec2 uSolids, uMVel;
uniform vec3 uM, uDirA, uDirB, uCA, uCB, uAxis, uLift, uSty, uPlate;
uniform vec4 uHit[4];
uniform mat4 mA, mB;
varying float vE, vL;
varying vec3 vW, vS;
varying vec2 vQ;
${STUDIO}${FRONT}
vec3 flow(vec3 p) { return vec3(sin(p.z) + cos(p.y), sin(p.x) + cos(p.z), sin(p.y) + cos(p.x)); }
#ifdef PLATE
// Chladni figure: grains walk down the vibration gradient until they reach a still line.
vec3 plate(vec2 p) {
  float n = uPlate.x * 1.5708, m = uPlate.y * 1.5708;
  for (int i = 0; i < 12; i++) {
    vec2 cn = cos(n * p), cm = cos(m * p), sn = sin(n * p), sm = sin(m * p);
    float f = cn.x * cm.y - cm.x * cn.y;
    vec2 g = vec2(-n * sn.x * cm.y + m * sm.x * cn.y, -m * cn.x * sm.y + n * cm.x * sn.y);
    p -= clamp(f * g / (dot(g, g) + 2.5), -.06, .06) * 1.15;
  }
  float amp = cos(n * p.x) * cos(m * p.y) - cos(m * p.x) * cos(n * p.y);
  float vibe = uPlate.z;
  float hzSpeed = 24. + vibe * 54.;
  vec2 jitter = vec2(sin(uT * hzSpeed + rnd.x * 41.3), cos(uT * hzSpeed * 1.13 + rnd.y * 37.7)) * (.016 * vibe * vibe);
  return vec3(p + jitter, amp * .09 * vibe * sin(uT * hzSpeed + rnd.z * 6.283));
}
#endif
// Mid-flight the matter has a shape of its own: a rope of strands between two places, or a ring around one.
vec3 path(vec3 A, vec3 B, float t) {
  float q = t * t * (3. - 2. * t);
  float w = smoothstep(0., .34, t) * smoothstep(1., .66, t);
  float k = floor(rnd.x * 21.), h = fract(k * .618 + .13), fine = fract(rnd.x * 21.);
  float hump = sin(3.14159 * t);
  vec3 e1 = normalize(cross(uAxis, vec3(0., .25, 1.))), e2 = cross(uAxis, e1);
  vec3 c = mix(uCA, uCB, q), s;
  if (uSty.z < .5) {
    float phi = k * 2.399 + uSty.y * t + sin(t * 7. + h * 6.) * .5;
    float r = (.10 + .30 * h) * (.55 + .75 * hump) * uSty.x;
    s = c + uLift * hump + (e1 * cos(phi) + e2 * sin(phi)) * r;
    s += uLift.y * vec3(0., .55, .3) * sin(t * 6.28318);
  } else {
    float phi = -1.5708 + sign(uSty.y) * 6.28318 * (q * 1.15 + .04 * h), r = uSty.x * (1. + .42 * (h - .5)) * (.75 + .25 * hump);
    s = c + r * vec3(cos(phi), sin(phi) * .42, sin(phi) * .9) + vec3(sin(phi) * .22, .10 * sin(phi * 3. + h * 6.), 0.);
  }
  vec3 fluff = (rnd.xyz - .5) * (.05 + .07 * fine * fine) + flow(s * 2.3 + vec3(h * 4., uT * .25, 0.)) * .045;
  return mix(mix(A, B, q), s + fluff, w);
}
vec3 bend(vec3 p, float free) {
  vec2 d = p.xy - uM.xy;
  float g = exp(-dot(d, d) * 2.1) * step(-50., uM.x);
  // Magnetic swirl + cursor velocity wake for loose ferrofluid grains
  vec2 swirl = vec2(-d.y, d.x) * (g * .26 * free);
  p.xy += (normalize(d + 1e-4) * g * .38 + swirl + uMVel * g * .42) * free;
  p.z += g * .14 * free;
  for (int i = 0; i < 4; i++) {
    float hd = length(p - uHit[i].xyz) - uHit[i].w * 4.2;
    p += normalize(p - uHit[i].xyz + 1e-4) * exp(-hd * hd * 9.) * exp(-uHit[i].w * 1.7) * step(0., uHit[i].w) * .46 * free;
  }
  return p;
}
void main() {
  float fa = front(pa, uDirA), fb = front(pb, uDirB);
  float s0 = fa * .5, s1 = max(s0 + .32, .5 + fb * .5);
  float t = clamp((uP - s0) / (s1 - s0), 0., 1.);
  vec3 a = pa, b = pb;
#ifdef PLATE
  b = plate(pb.xy);
#endif
  vec3 A = (mA * vec4(a, 1.)).xyz, B = (mB * vec4(b, 1.)).xyz;
  float restA = step(t, 0.) * step(uSolids.x, fa) * step(rnd.z, uFracA);
  float restB = step(1., t) * step(uSolids.y, fb) * step(rnd.z, uFracB);
  float fly = step(1e-4, t) * step(t, .9999);
  float alive = max(max(restA, restB), fly * step(rnd.z, max(uFracA, uFracB) + .55));
  float arc = sin(3.14159 * t);
  float loose = max(arc, max(restA, restB));
  vec3 p = path(A, B, t), p2 = path(A, B, min(t + .014, 1.));
  float rest = max(restA, restB);
#ifdef PLATE
  p += flow(p * 1.7 + vec3(uT * .25, 0., rnd.x * 4.)) * rest * mix(uRestA, uRestB, step(.5, t)) * .5 * uPlate.z;
  p += (rnd.xyz - .5) * restB * (.01 + .028 * uPlate.z);
#else
  p += flow(p * 1.7 + vec3(uT * .25, 0., rnd.x * 4.)) * rest * mix(uRestA, uRestB, step(.5, t)) * .5;
#endif
  p = bend(p, loose); p2 = bend(p2, loose);
  vec3 v = p2 - p;
  float sp = length(v);
  vec3 toM = vec3(p.xy - uM.xy, .2);
  vec3 idle = normalize(mix(flow(p * 1.1 + rnd.y * .4), vec3(-toM.y, toM.x, 0.) * 2., exp(-dot(toM.xy, toM.xy) * .9) * step(-50., uM.x)) + 1e-4);
  vec3 T = normalize(mix(v / max(sp, 1e-5), idle, rest));
  vec3 V = normalize(cameraPosition - p), S = normalize(cross(T, V) + 1e-5);
  float sz = (mix(.0016, .0046, rnd.y * rnd.y) + .012 * pow(rnd.w, 46.)) * uSize * (.8 + .5 * arc);
  float len = sz + mix(min(sp * 1.2, .055) * (.25 + .75 * rnd.z), .011 * uSize * rnd.w, rest);
#ifdef PLATE
  len = mix(len, sz * 1.5, restB);
#endif
  vec3 P = p + S * position.x * sz + T * position.y * len;
  vQ = position.xy; vL = len / sz; vS = S; vW = P;
  vE = fly * (1. - smoothstep(0., .12, t) * smoothstep(1., .88, t)) * uStill;
  gl_Position = alive > .5 ? projectionMatrix * viewMatrix * vec4(P, 1.) : vec4(9., 9., 9., 1.);
}`;

export const grainFragment = /* glsl */ `
varying float vE, vL;
varying vec3 vW, vS;
varying vec2 vQ;
${STUDIO}
void main() {
  float c = max(abs(vQ.y) * vL - (vL - 1.), 0.);
  float d = vQ.x * vQ.x + c * c;
  if (d > 1.) discard;
  vec3 v = normalize(cameraPosition - vW);
  vec3 n = normalize(vS * vQ.x + v * sqrt(1. - d));
  vec3 c3 = liquid(n, v, .05, 1., vE * .22, .12) + vec3(.05, .055, .06) * uDark;
#ifdef PLATE
  c3 += vec3(.42, .46, .5) * uDark * (.4 + .6 * n.y);
#endif
  gl_FragColor = vec4(c3, 1.);
}`;

export const skyVertex = /* glsl */ `varying vec2 u; void main() { u = uv; gl_Position = vec4(position.xy, 1., 1.); }`;
export const skyFragment = /* glsl */ `
varying vec2 u;
uniform vec2 uAspect;
uniform vec4 uShade;
${STUDIO}
void main() {
  float d = length((u - vec2(.54, .56)) * vec2(1.2, 1.));
  vec3 c = mix(vec3(.95, .977, .995), vec3(.0052, .0057, .0068), uDark);
  vec2 s = (u - uShade.xy) * uAspect / vec2(1., .34);
  c *= 1. - uShade.w * exp(-dot(s, s) / (uShade.z * uShade.z)) * (1. - uDark);
  c += uTint.rgb * uTint.a * exp(-d * d * 5.) * mix(.10, .26, uDark);
  gl_FragColor = vec4(c, 1.);
}`;


export const screenVertex = /* glsl */ `
uniform float uPos, uIndex, uW, uH, uRad, uGap, uVel, uIn;
varying vec2 u; varying float vD;
void main() {
  u = uv;
  float off = uIndex - uPos;
  float a = (off * uGap + position.x * uW) / uRad;
  float bow = uRad - uRad * cos(a);
  float lift = (1. - uIn) * -(2.6 + abs(off) * .5);
  vec3 p = vec3(sin(a) * uRad, position.y * uH + lift, bow * .95 - abs(uVel) * .05 * cos(position.x * 3.14159));
  p.x += uVel * .10 * position.y;
  vD = abs(off);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.);
}`;
export const screenFragment = /* glsl */ `
varying vec2 u; varying float vD;
uniform sampler2D uMap; uniform float uVel, uIn, uReady;
void main() {
  float k = uVel * .010;
  vec3 c = vec3(texture2D(uMap, u + vec2(k, 0.)).r, texture2D(uMap, u).g, texture2D(uMap, u - vec2(k, 0.)).b);
  c = pow(c, vec3(2.2)) * 1.32;
  float sheen = smoothstep(.0, .5, u.y) * .02;
  gl_FragColor = vec4((c + sheen) * mix(1., .20, smoothstep(.35, 1.5, vD)) * uReady, uIn);
}`;

export const finalFragment = /* glsl */ `
varying vec2 u; uniform sampler2D tDiffuse; uniform float uT, uCA, uDark;
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + .03)) / (x * (2.43 * x + .59) + .14), 0., 1.); }
void main() {
  vec2 d = u - .5;
  vec3 c = texture2D(tDiffuse, u).rgb;
  if (uCA > .0004) {
    vec2 o = d * uCA * (1. + dot(d, d) * 9.);
    c = vec3(texture2D(tDiffuse, u - o * 2.).r * .5 + texture2D(tDiffuse, u - o).r * .5, c.g, texture2D(tDiffuse, u + o).b * .5 + texture2D(tDiffuse, u + o * 2.).b * .5);
  }
  c = pow(aces(c * .92), vec3(1. / 2.2));
  float g = fract(sin(dot(gl_FragCoord.xy + fract(uT) * 61., vec2(12.9898, 78.233))) * 43758.5453) - .5;
  gl_FragColor = vec4(c + g * .026, 1.);
}`;
