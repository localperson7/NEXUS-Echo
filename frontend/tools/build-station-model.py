#!/usr/bin/env python3
"""Build the web model of the Yandex Station Mini 2 from the owner's STL (ANE-3D-02).

    python3 frontend/tools/build-station-model.py /path/to/base.stl frontend/assets/models/station-mini2.glb

The STL is only read. What the script does, and why:

* Top panel, rim with the speaker slots, the central Alice button with its ring groove, and the
  fabric tag are taken from the STL triangle for triangle (welded, crease-aware normals).
* The fabric side (≈370k of the 500k triangles) is a fine knit relief of ±0.015 units. At web
  resolution it only aliases, so it is rebuilt as a surface of revolution that follows the STL's
  own measured radius at every height; the knit returns in the browser as a normal map.
* Orientation: STL Z-up → glTF Y-up. The clock faces +Z, with the STL's badge rotated to its
  photographed front-right location. Pivot at the centre of the base. Scale: nominal Ø97 × 54 mm.
* Encoding: KHR_mesh_quantization (int16 positions, int8 normals, uint16 indices per primitive),
  which three.js reads natively — no WASM decoder, so the panel's CSP stays unchanged.

Output also includes `extras` with the measured landmarks (ring groove, logo, top height) that the
viewer uses to place the light ring and the clock display.
"""

from __future__ import annotations

import hashlib
import json
import math
import struct
import sys

import numpy as np

EXPECTED_SHA256 = "db996b3c357ace68832104620664447fa0ad4da98275bcd62a323ff654d8a8ee"
REAL_DIAMETER_M = 0.097
REAL_HEIGHT_M = 0.054
CREASE_DEG = 35.0
SEGMENTS = 192  # around the fabric surface of revolution


def load_stl(path: str) -> np.ndarray:
    data = open(path, "rb").read()
    n = struct.unpack("<I", data[80:84])[0]
    if len(data) != 84 + 50 * n:
        raise SystemExit("not a binary STL of the expected size")
    dt = np.dtype([("n", "<f4", (3,)), ("v", "<f4", (3, 3)), ("a", "<u2")])
    return np.frombuffer(data, dtype=dt, count=n, offset=84)["v"].astype(np.float64)


def classify(tris: np.ndarray) -> np.ndarray:
    c = tris.mean(1)
    r = np.hypot(c[:, 0], c[:, 1])
    z = c[:, 2]
    a = np.degrees(np.arctan2(c[:, 1], c[:, 0]))
    part = np.full(len(tris), "fabric", dtype=object)
    part[z < 0.03] = "bottom"
    inner = (r <= 0.895) & (z >= 0.03) & (z <= 0.905)
    part[inner] = np.where(z[inner] > 0.8, "top", "bottom")
    part[(z > 0.905) & (r < 0.885)] = "top"
    part[(z > 0.905) & (r >= 0.885)] = "rim"
    part[(r > 0.895) & (a > -115) & (a < -70) & (z > 0.55)] = "tag"
    return part


def welded_mesh(tris: np.ndarray, crease_deg: float = CREASE_DEG):
    """Triangles → (positions, normals, indices) with smooth normals that keep creases sharp."""
    corners = tris.reshape(-1, 3)
    key = np.round(corners, 6)
    uniq, vid = np.unique(key, axis=0, return_inverse=True)
    vid = vid.reshape(-1, 3)
    fn = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])  # area-weighted
    unit = fn / np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-20)
    smooth = np.zeros((len(uniq), 3))
    for k in range(3):
        np.add.at(smooth, vid[:, k], fn)
    smooth /= np.maximum(np.linalg.norm(smooth, axis=1, keepdims=True), 1e-20)
    cos_t = math.cos(math.radians(crease_deg))
    normals = np.empty((len(tris), 3, 3))
    for k in range(3):
        s = smooth[vid[:, k]]
        sharp = (s * unit).sum(1) < cos_t
        normals[:, k] = np.where(sharp[:, None], unit, s)
    # Deduplicate (vertex, normal) pairs.
    flat_pos = uniq[vid.reshape(-1)]
    flat_nrm = normals.reshape(-1, 3)
    pair = np.concatenate([vid.reshape(-1, 1).astype(np.float64), np.round(flat_nrm, 3)], axis=1)
    _, first, inv = np.unique(pair, axis=0, return_index=True, return_inverse=True)
    return flat_pos[first], flat_nrm[first], inv.reshape(-1, 3)


def revolution(profile_z: np.ndarray, profile_r: np.ndarray, segments: int = SEGMENTS):
    """Fabric side and top lip: a surface of revolution through the measured profile. UV v is the
    arc length along the profile (so the knit flows over the edge), u goes once around."""
    rows = len(profile_z)
    arc = np.concatenate([[0.0], np.cumsum(np.hypot(np.diff(profile_r), np.diff(profile_z)))])
    ang = np.linspace(0, 2 * math.pi, segments + 1)
    pos, nrm, uv = [], [], []
    # Profile tangent (dr, dz) → outward normal (dz, -dr) in the (radial, z) plane.
    dr, dz = np.gradient(profile_r), np.gradient(profile_z)
    for i in range(rows):
        nr, nz = dz[i], -dr[i]
        ln = math.hypot(nr, nz) or 1.0
        nr, nz = nr / ln, nz / ln
        for j in range(segments + 1):
            x, y = math.cos(ang[j]), math.sin(ang[j])
            pos.append((profile_r[i] * x, profile_r[i] * y, profile_z[i]))
            nrm.append((nr * x, nr * y, nz))
            uv.append((j / segments, arc[i] / arc[-1]))
    idx = []
    w = segments + 1
    for i in range(rows - 1):
        for j in range(segments):
            a, b, c, d = i * w + j, i * w + j + 1, (i + 1) * w + j, (i + 1) * w + j + 1
            idx += [(a, b, d), (a, d, c)]
    return np.array(pos), np.array(nrm), np.array(idx), np.array(uv)


def cap(z: float, radius: float, segments: int = SEGMENTS, facing: float = -1.0):
    ang = np.linspace(0, 2 * math.pi, segments, endpoint=False)
    pos = [(0.0, 0.0, z)] + [(radius * math.cos(t), radius * math.sin(t), z) for t in ang]
    nrm = [(0.0, 0.0, facing)] * len(pos)
    idx = [(0, 1 + (j + 1) % segments, 1 + j) if facing < 0 else (0, 1 + j, 1 + (j + 1) % segments) for j in range(segments)]
    return np.array(pos), np.array(nrm), np.array(idx)


def to_gltf_space(p: np.ndarray) -> np.ndarray:
    """STL (x, y, z), Z-up, front at +Y → glTF (−x, z, y), Y-up, front at +Z (a proper rotation)."""
    return np.stack([-p[:, 0], p[:, 2], p[:, 1]], axis=1)


def build(stl_path: str, out_path: str) -> dict:
    raw = open(stl_path, "rb").read()
    digest = hashlib.sha256(raw).hexdigest()
    tris = load_stl(stl_path)
    part = classify(tris)
    lo, hi = tris.reshape(-1, 3).min(0), tris.reshape(-1, 3).max(0)
    diameter = float(max(hi[0] - lo[0], hi[1] - lo[1]))
    scale = REAL_DIAMETER_M / diameter

    # Measured fabric profile (mean radius per height band, lightly smoothed).
    fab = tris[part == "fabric"].reshape(-1, 3)
    fr, fz = np.hypot(fab[:, 0], fab[:, 1]), fab[:, 2]
    zs = np.linspace(0.012, 0.915, 40)
    rs = np.array([fr[(fz > z - 0.02) & (fz < z + 0.02)].mean() for z in zs])
    rs = np.convolve(np.pad(rs, 2, mode="edge"), np.ones(5) / 5, mode="valid")

    # Top lip: the fabric wraps over the edge down to the plastic panel. Its outer envelope,
    # measured as a polar profile around the lip's centre of curvature.
    rim = tris[part == "rim"].reshape(-1, 3)
    rr, rz = np.hypot(rim[:, 0], rim[:, 1]), rim[:, 2]
    cr, cz = 0.895, 0.925
    th = np.degrees(np.arctan2(rz - cz, rr - cr))
    dist = np.hypot(rr - cr, rz - cz)
    lip_r, lip_z = [], []
    for t0 in np.arange(-5, 176, 7.5):
        m = (th >= t0 - 3.75) & (th < t0 + 3.75)
        if m.sum() < 30:
            continue
        d = np.percentile(dist[m], 70)
        lip_r.append(cr + d * math.cos(math.radians(t0)))
        lip_z.append(cz + d * math.sin(math.radians(t0)))
    lip_r, lip_z = np.array(lip_r), np.array(lip_z)
    keep = (lip_z > zs[-1] + 0.004) & (lip_r > 0.884)  # above the side, outside the panel
    base_top = 0.042
    prof_r = np.concatenate([[rs[0] - 0.003], rs[2:], lip_r[keep], [0.884]])
    prof_z = np.concatenate([[base_top], zs[2:], lip_z[keep], [lip_z[keep][-1] - 0.002]])

    primitives = []
    top_triangles = tris[part == "top"]
    tr, tz = np.hypot(top_triangles[..., 0], top_triangles[..., 1]), top_triangles[..., 2]
    panel_z = float(np.median(tz[(tr > 0.2) & (tr < 0.6)]))
    logo_z = float(tz[tr < 0.03].max())
    # Keep the measured groove under a diffuser that sits flush with the photographed panel.
    top_triangles[..., 2] = np.where(tr < 0.165, np.minimum(tz, panel_z), tz)
    p, n, i = welded_mesh(top_triangles)
    centres = top_triangles.mean(1)
    # The slot and microphone wells are dark inside while the upper bevel still catches light.
    recessed = (np.hypot(centres[:, 0], centres[:, 1]) > 0.6) & (centres[:, 2] < 0.9515)
    for name, selection in (("top", ~recessed), ("recess", recessed)):
        faces = i[selection]
        vertices, indices = np.unique(faces.ravel(), return_inverse=True)
        primitives.append((name, p[vertices], n[vertices], indices.reshape(-1, 3), None))

    # Join the measured lid and fabric profiles with the thin, dark lip visible outside the slots.
    p, n, i, _ = revolution(np.array([0.950, 0.9568, 0.9591, 0.9593]),
                           np.array([0.903, 0.891, 0.876, 0.871]))
    primitives.append(("seal", p, n, i, None))

    p, n, i = welded_mesh(tris[part == "tag"])
    # The embossed badge sits to the right of the clock in the photos.
    a = math.radians(-134)
    rotation = np.array([[math.cos(a), -math.sin(a)], [math.sin(a), math.cos(a)]])
    p[:, :2] = p[:, :2] @ rotation.T
    n[:, :2] = n[:, :2] @ rotation.T
    primitives.append(("tag", p, n, i, None))
    p, n, i, uv = revolution(prof_z, prof_r)
    primitives.append(("fabric", p, n, i, uv))
    p, n, i, _ = revolution(np.array([0, 0.006, 0.022, base_top]),
                           rs[0] - np.array([0.023, 0.014, 0.006, 0.003]))
    cp, cn, ci = cap(0, rs[0] - 0.023)
    primitives.append(("bottom", np.vstack([p, cp]), np.vstack([n, cn]), np.vstack([i, ci + len(p)]), None))

    # Landmarks measured from the STL (model units → metres in glTF space).
    top = top_triangles.reshape(-1, 3)
    tr, tz = np.hypot(top[:, 0], top[:, 1]), top[:, 2]
    groove = (tr > 0.10) & (tr < 0.17) & (tz < 0.9555)
    height_scale = REAL_HEIGHT_M / max(p[:, 2].max() for _, p, _, _, _ in primitives)
    landmarks = {
        "source_sha256": digest,
        "scale_m_per_unit": scale,
        "diameter_m": diameter * scale,
        "height_m": REAL_HEIGHT_M,
        "top_panel_y_m": panel_z * height_scale,
        "ring_groove_inner_m": float(np.percentile(tr[groove], 2)) * scale if groove.any() else None,
        "ring_groove_outer_m": float(np.percentile(tr[groove], 98)) * scale if groove.any() else None,
        "ring_groove_y_m": float(tz[groove].min()) * height_scale if groove.any() else None,
        "logo_radius_m": 0.085 * scale,
        "logo_top_y_m": min(logo_z, panel_z) * height_scale,
        "fabric_radius_m": float(rs.mean()) * scale,
        "fabric_top_y_m": float(zs[-1]) * height_scale,
        "front": "+Z (clock), badge at front-right",
    }

    write_glb(out_path, primitives, np.array([scale, height_scale, scale]), landmarks)
    tri_count = {name: int(len(i)) for name, _, _, i, _ in primitives}
    return {"sha256": digest, "triangles": tri_count, "total": sum(tri_count.values()), **landmarks}


def write_glb(path: str, primitives, scale: np.ndarray, landmarks: dict) -> None:
    buf = bytearray()
    views, accessors, prims, materials = [], [], [], []

    def add_view(data: bytes, target: int | None, stride: int | None = None) -> int:
        while len(buf) % 4:
            buf.append(0)
        view = {"buffer": 0, "byteOffset": len(buf), "byteLength": len(data)}
        if target:
            view["target"] = target
        if stride:
            view["byteStride"] = stride
        buf.extend(data)
        views.append(view)
        return len(views) - 1

    for name, pos, nrm, idx, uv in primitives:
        p = to_gltf_space(pos) * scale
        n = to_gltf_space(nrm) / scale
        n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-20)
        if len(p) > 65535:
            raise SystemExit(f"{name}: {len(p)} vertices exceed uint16 indices; split the part")
        # Positions: int16, normalized over the part's bounding box, offset/scale on the node.
        # A uniform scale per part: a non-uniform node scale would skew the normals in three.js.
        lo, hi = p.min(0), p.max(0)
        centre = (lo + hi) / 2
        half = float(np.max(hi - lo)) / 2 or 1e-9
        q = np.round((p - centre) / half * 32767).astype(np.int16)
        qp = np.zeros((len(q), 4), np.int16); qp[:, :3] = q
        qn = np.zeros((len(n), 4), np.int8); qn[:, :3] = np.round(n * 127).astype(np.int8)
        vp = add_view(qp.tobytes(), 34962, 8)
        vn = add_view(qn.tobytes(), 34962, 4)
        vi = add_view(idx.astype(np.uint16).tobytes(), 34963)
        accessors.append({"bufferView": vp, "componentType": 5122, "normalized": True, "count": len(q), "type": "VEC3",
                          "min": q.min(0).tolist(), "max": q.max(0).tolist()})
        ap = len(accessors) - 1
        accessors.append({"bufferView": vn, "componentType": 5120, "normalized": True, "count": len(n), "type": "VEC3"})
        an = len(accessors) - 1
        accessors.append({"bufferView": vi, "componentType": 5123, "count": int(idx.size), "type": "SCALAR"})
        ai = len(accessors) - 1
        attrs = {"POSITION": ap, "NORMAL": an}
        if uv is not None:
            quv = np.round(np.clip(uv, 0, 1) * 65535).astype(np.uint16)
            vu = add_view(quv.tobytes(), 34962, 4)
            accessors.append({"bufferView": vu, "componentType": 5123, "normalized": True, "count": len(quv), "type": "VEC2"})
            attrs["TEXCOORD_0"] = len(accessors) - 1
        materials.append({"name": name, "pbrMetallicRoughness": {"baseColorFactor": [0.05, 0.05, 0.055, 1], "metallicFactor": 0, "roughnessFactor": 0.8}})
        prims.append((name, {"attributes": attrs, "indices": ai, "material": len(materials) - 1},
                      centre.tolist(), [half, half, half]))

    meshes = [{"name": name, "primitives": [prim]} for name, prim, _, _ in prims]
    nodes = [{"name": name, "mesh": k, "translation": t, "scale": s} for k, (name, _, t, s) in enumerate(prims)]
    doc = {
        "asset": {"version": "2.0", "generator": "ANE build-station-model.py"},
        "extensionsUsed": ["KHR_mesh_quantization"],
        "extensionsRequired": ["KHR_mesh_quantization"],
        "scene": 0,
        "scenes": [{"nodes": list(range(len(nodes))), "extras": landmarks}],
        "nodes": nodes, "meshes": meshes, "materials": materials,
        "accessors": accessors, "bufferViews": views, "buffers": [{"byteLength": len(buf)}],
    }
    js = json.dumps(doc, separators=(",", ":")).encode()
    js += b" " * (-len(js) % 4)
    bin_ = bytes(buf) + b"\0" * (-len(buf) % 4)
    total = 12 + 8 + len(js) + 8 + len(bin_)
    with open(path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total))
        f.write(struct.pack("<I4s", len(js), b"JSON")); f.write(js)
        f.write(struct.pack("<I4s", len(bin_), b"BIN\0")); f.write(bin_)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    report = build(sys.argv[1], sys.argv[2])
    if report["sha256"] != EXPECTED_SHA256:
        print("! the STL differs from the one this pipeline was tuned on (landmark thresholds may need review)")
    print(json.dumps(report, indent=2))
