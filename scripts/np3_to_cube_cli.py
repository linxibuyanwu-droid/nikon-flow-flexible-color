# -*- coding: utf-8 -*-
"""Standalone SDK-homogeneous NP3 -> 3D LUT (.cube) CLI for Nikon Flow V5.

Zero hardcoded personal paths. Self-contained stdlib + numpy + Pillow only.
Uses deterministic convex optimization matching NP3_SDK同源LUT验证实验_V2:
  1. Official Nikon Image SDK (sdk-worker.exe) renders (4x4 area-averaged to uint16)
  2. Orientation alignment (fixes portrait ori=6 vs ori=3 mismatch)
  3. Edge-rejected degree-3 RGB polynomial ridge prior (20 basis terms)
  4. Full-resolution trilinear-splat residual accumulation into 65^3 grid
  5. 3D 6-neighbor Neumann Laplacian-regularized Jacobi-PCG solver
  6. Atomic Adobe/Iridas .cube export (65^3 and/or 33^3)

Emits newline-delimited JSON progress events on stdout for Electron IPC.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import signal
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from threading import Event, Lock

STOP_EVENT = Event()
_ACTIVE_PROCS_LOCK = Lock()
_ACTIVE_PROCS: set = set()
POOL_FACTOR = 4
EDGE_SIGMA = 0.045
SAMPLE_EXTS = {".nef", ".nrw"}


def _configure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


_configure_utf8_stdio()


def _emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _kill_active_procs() -> None:
    with _ACTIVE_PROCS_LOCK:
        procs = list(_ACTIVE_PROCS)
    for proc in procs:
        try:
            proc.kill()
        except Exception:
            pass


def _handle_stop(_signum, _frame) -> None:
    STOP_EVENT.set()
    _kill_active_procs()


def cmd_probe() -> int:
    info: dict = {"ok": False, "python": sys.version.split()[0], "executable": sys.executable}
    try:
        import numpy as np
        from PIL import Image  # noqa: F401
        import PIL

        info["numpy"] = np.__version__
        info["pillow"] = PIL.__version__
        info["ok"] = True
        _emit(info)
        return 0
    except Exception as exc:
        info["error"] = str(exc)
        _emit(info)
        return 2


def _area_downsample_u16(arr, factor: int):
    import numpy as np

    h, w, c = arr.shape
    nh = (h // factor) * factor
    nw = (w // factor) * factor
    pooled = (
        arr[:nh, :nw, :]
        .reshape(nh // factor, factor, nw // factor, factor, c)
        .astype(np.float32)
        .mean(axis=(1, 3))
    )
    return np.clip(np.rint(pooled), 0, 65535).astype(np.uint16)


def _align_to_default(np_arr, def_arr):
    import numpy as np

    step = max(1, min(16, min(def_arr.shape[0], def_arr.shape[1])))
    d_sub = def_arr[::step, ::step, :].astype(np.float32)
    cands = (0, 2) if np_arr.shape[:2] == def_arr.shape[:2] else (1, 3)
    best_k, best_mae = cands[0], 1e18
    for k in cands:
        rot = np.rot90(np_arr, k) if k else np_arr
        if rot.shape[:2] != def_arr.shape[:2]:
            continue
        mae = float(np.mean(np.abs(rot[::step, ::step, :].astype(np.float32) - d_sub)))
        if mae < best_mae:
            best_mae, best_k = mae, k
    return np.rot90(np_arr, best_k) if best_k else np_arr


def _poly3_features(rgb):
    import numpy as np

    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    r2, g2, b2 = r * r, g * g, b * b
    return np.stack(
        [
            np.ones_like(r), r, g, b,
            r2, r * g, r * b, g2, g * b, b2,
            r2 * r, r2 * g, r2 * b, r * g2, r * g * b, r * b2,
            g2 * g, g2 * b, g * b2, b2 * b,
        ],
        axis=-1,
    )


def _fit_poly3_prior(x_sample, y_sample, w_sample, ridge: float = 1e-4):
    import numpy as np

    x = _poly3_features(x_sample).astype(np.float64)
    sw = np.sqrt(np.maximum(w_sample, 0.0))[:, None]
    xw = x * sw
    yw = y_sample.astype(np.float64) * sw
    xtx = xw.T @ xw
    reg = np.eye(xtx.shape[0], dtype=np.float64) * ridge
    reg[0, 0] = 0.0
    return np.linalg.solve(xtx + reg, xw.T @ yw)


def _eval_grid_poly3(coef, n: int):
    import numpy as np

    ax = np.linspace(0.0, 1.0, n, dtype=np.float64)
    b, g, r = np.meshgrid(ax, ax, ax, indexing="ij")
    pts = np.stack((r, g, b), axis=-1).reshape(-1, 3)
    return np.clip(_poly3_features(pts) @ coef, 0.0, 1.0).reshape(n, n, n, 3)


def _trilinear_eval_bgr(cube_bgr, rgb, clip: bool = True):
    import numpy as np

    n = cube_bgr.shape[0]
    flat = np.clip(rgb, 0.0, 1.0).reshape(-1, 3)
    v = flat * (n - 1)
    i0 = np.minimum(np.floor(v).astype(np.int32), n - 2)
    f = v - i0
    ir, ig, ib = i0[:, 0], i0[:, 1], i0[:, 2]
    fr, fg, fb = f[:, 0:1], f[:, 1:2], f[:, 2:3]
    c00 = cube_bgr[ib, ig, ir] * (1.0 - fr) + cube_bgr[ib, ig, ir + 1] * fr
    c01 = cube_bgr[ib, ig + 1, ir] * (1.0 - fr) + cube_bgr[ib, ig + 1, ir + 1] * fr
    c10 = cube_bgr[ib + 1, ig, ir] * (1.0 - fr) + cube_bgr[ib + 1, ig, ir + 1] * fr
    c11 = cube_bgr[ib + 1, ig + 1, ir] * (1.0 - fr) + cube_bgr[ib + 1, ig + 1, ir + 1] * fr
    out = (c00 * (1.0 - fg) + c01 * fg) * (1.0 - fb) + (c10 * (1.0 - fg) + c11 * fg) * fb
    if clip:
        out = np.clip(out, 0.0, 1.0)
    return out.reshape(rgb.shape)


def _edge_weights(img_f32):
    import numpy as np

    dx = np.zeros_like(img_f32)
    dy = np.zeros_like(img_f32)
    if img_f32.shape[1] > 1:
        dx[:, :-1, :] = np.abs(img_f32[:, 1:, :] - img_f32[:, :-1, :])
    if img_f32.shape[0] > 1:
        dy[:-1, :, :] = np.abs(img_f32[1:, :, :] - img_f32[:-1, :, :])
    g = (dx + dy).mean(axis=-1)
    return 1.0 / (1.0 + (g / EDGE_SIGMA) ** 2)


def _splat_accumulate(w_acc, wr_acc, x, r, w, n: int) -> None:
    import numpy as np

    v = np.clip(x, 0.0, 1.0) * (n - 1)
    i0 = np.minimum(v.astype(np.int32), n - 2)
    f = v - i0
    ir, ig, ib = i0[:, 0], i0[:, 1], i0[:, 2]
    fr, fg, fb = f[:, 0], f[:, 1], f[:, 2]
    n2 = n * n
    base = ib * n2 + ig * n + ir
    offsets = (0, 1, n, n + 1, n2, n2 + 1, n2 + n, n2 + n + 1)
    w_list = (
        (1 - fb) * (1 - fg) * (1 - fr),
        (1 - fb) * (1 - fg) * fr,
        (1 - fb) * fg * (1 - fr),
        (1 - fb) * fg * fr,
        fb * (1 - fg) * (1 - fr),
        fb * (1 - fg) * fr,
        fb * fg * (1 - fr),
        fb * fg * fr,
    )
    for off, cw in zip(offsets, w_list):
        idx = base + off
        ww = (w * cw).astype(np.float64)
        w_acc += np.bincount(idx, weights=ww, minlength=w_acc.size)
        for ch in range(3):
            wr_acc[:, ch] += np.bincount(idx, weights=ww * r[:, ch], minlength=w_acc.size)


def _solve_laplacian_cg(w_acc, wr_acc, n: int, lam: float, max_iter: int = 220, tol: float = 1e-6):
    import numpy as np

    w_grid = w_acc.reshape(n, n, n)
    nz = w_grid[w_grid > 1e-6]
    w_scale = float(np.median(nz)) if nz.size else 1.0
    lam_eff = lam * w_scale
    deg = np.zeros((n, n, n), dtype=np.float64)
    deg[1:, :, :] += 1
    deg[:-1, :, :] += 1
    deg[:, 1:, :] += 1
    deg[:, :-1, :] += 1
    deg[:, :, 1:] += 1
    deg[:, :, :-1] += 1
    diag = w_grid + lam_eff * deg
    inv_diag = 1.0 / np.maximum(diag, 1e-12)

    def apply_a(x):
        out = diag * x
        out[1:, :, :] -= lam_eff * x[:-1, :, :]
        out[:-1, :, :] -= lam_eff * x[1:, :, :]
        out[:, 1:, :] -= lam_eff * x[:, :-1, :]
        out[:, :-1, :] -= lam_eff * x[:, 1:, :]
        out[:, :, 1:] -= lam_eff * x[:, :, :-1]
        out[:, :, :-1] -= lam_eff * x[:, :, 1:]
        return out

    sol = np.zeros((n, n, n, 3), dtype=np.float64)
    for ch in range(3):
        b = wr_acc[:, ch].reshape(n, n, n)
        x = np.zeros((n, n, n), dtype=np.float64)
        r = b - apply_a(x)
        z = inv_diag * r
        p = z.copy()
        rz = float(np.sum(r * z))
        bnorm = float(np.linalg.norm(b)) + 1e-12
        for _ in range(max_iter):
            if STOP_EVENT.is_set():
                raise KeyboardInterrupt("cancelled")
            ap = apply_a(p)
            denom = float(np.sum(p * ap))
            if denom <= 1e-18:
                break
            alpha = rz / denom
            x += alpha * p
            r -= alpha * ap
            if float(np.linalg.norm(r)) / bnorm < tol:
                break
            z = inv_diag * r
            rz_new = float(np.sum(r * z))
            p = z + (rz_new / max(rz, 1e-18)) * p
            rz = rz_new
        sol[..., ch] = x
    return sol


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _write_cube(cube_bgr, path: Path, title: str, np3_sha256: str = "", np3_file: str = "") -> dict:
    import numpy as np

    n = cube_bgr.shape[0]
    flat = np.clip(cube_bgr, 0.0, 1.0).reshape(-1, 3)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    safe_title = str(title).replace("\r", " ").replace("\n", " ").replace('"', "'")
    lines = [
        f'TITLE "{safe_title}"',
        "# Generated by Nikon Flow NP3 -> CUBE (official Nikon Image SDK homogeneous fit)",
    ]
    if np3_sha256:
        lines.append(f"# NP3_SHA256: {str(np3_sha256).strip().lower()}")
    if np3_file:
        safe_file = str(np3_file).replace("\r", " ").replace("\n", " ").strip()
        if safe_file:
            lines.append(f"# NP3_FILE: {safe_file}")
    lines.extend([
        f"LUT_3D_SIZE {n}",
        "DOMAIN_MIN 0.0 0.0 0.0",
        "DOMAIN_MAX 1.0 1.0 1.0",
    ])
    with tmp.open("w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines) + "\n")
        np.savetxt(f, flat, fmt="%.6f", delimiter=" ")
    os.replace(tmp, path)
    return {
        "size": int(n),
        "path": str(path),
        "bytes": int(path.stat().st_size),
        "sha256": _sha256_file(path),
    }


def _load_udc_lut257(udc_json_path: str | None):
    if not udc_json_path:
        return None
    import numpy as np

    raw = json.loads(Path(udc_json_path).read_text(encoding="utf-8"))
    pts = raw.get("lut257") if isinstance(raw, dict) else raw
    if not isinstance(pts, list) or len(pts) != 257:
        raise ValueError(f"UDC JSON 须包含 257 点 lut257 数组（当前 {type(pts).__name__}）")
    for idx, val in enumerate(pts):
        if isinstance(val, bool) or not isinstance(val, int):
            raise ValueError(f"UDC JSON 第 {idx} 项须为整数（当前 {type(val).__name__}: {val!r}）")
        if val < 0 or val > 32767:
            raise ValueError(f"UDC 15-bit 曲线点越界（索引 {idx}：{val}），预期 0..32767")
    lut = np.asarray(pts, dtype=np.float64)
    return np.clip((lut / 32767.0).astype(np.float32), 0.0, 1.0)


def apply_udc_y601_add(rgb01, lut257, normalized: bool = False):
    """Apply Nikon 978 B UDC tone curve in BT.601 YCbCr Y channel (additive delta).

    Calibrated against Nikon NX Studio 1.11.0 (04_japanesque_aras, 10 Z30 shots):
    mean dE2000 = 0.5075 (PSNR 46.98 dB) vs legacy per-channel RGB dE2000 = 3.678 (31.11 dB).
    """
    import numpy as np

    arr = np.clip(np.asarray(rgb01, dtype=np.float32), 0.0, 1.0)
    lut = np.asarray(lut257, dtype=np.float32)
    if lut.size != 257:
        raise ValueError(f"Expected 257-point UDC LUT, got {lut.size}")
    if not np.all(np.isfinite(lut)):
        raise ValueError("UDC LUT contains non-finite values")
    if not normalized:
        lut = lut / 32767.0
    lut = np.clip(lut, 0.0, 1.0)
    y = 0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]
    pos = np.clip(y, 0.0, 1.0) * (lut.size - 1)
    idx0 = np.minimum(pos.astype(np.int32), lut.size - 2)
    frac = pos - idx0
    y_mapped = lut[idx0] * (1.0 - frac) + lut[idx0 + 1] * frac
    delta = (y_mapped - y)[..., None]
    return np.clip(arr + delta, 0.0, 1.0)


def _sample_cache_key(nef_path: Path) -> str:
    resolved = str(nef_path.resolve()).lower()
    ext = nef_path.suffix.lower().lstrip(".") or "raw"
    digest = hashlib.sha1(resolved.encode("utf-8")).hexdigest()[:8]
    return f"s_{ext}_{digest}"


def _is_valid_cached_render(dst_npy: Path, nef_path: Path) -> bool:
    import numpy as np

    dst_meta = dst_npy.with_suffix(".json")
    if not dst_npy.is_file() or not dst_meta.is_file():
        return False
    try:
        st = nef_path.stat()
        meta = json.loads(dst_meta.read_text(encoding="utf-8"))
    except Exception:
        return False
    if not isinstance(meta, dict):
        return False
    if meta.get("nef") != nef_path.name:
        return False
    src_bytes = meta.get("src_bytes")
    src_mtime_ms = meta.get("src_mtime_ms")
    out_shape = meta.get("out_shape")
    if isinstance(src_bytes, bool) or not isinstance(src_bytes, int) or src_bytes != st.st_size:
        return False
    if isinstance(src_mtime_ms, bool) or not isinstance(src_mtime_ms, (int, float)):
        return False
    try:
        mtime_f = float(src_mtime_ms)
    except (OverflowError, ValueError, TypeError):
        return False
    if not math.isfinite(mtime_f) or mtime_f < 0.0 or mtime_f > 1e16:
        return False
    if abs(mtime_f - round(st.st_mtime * 1000.0)) > 1000.0:
        return False
    if not (isinstance(out_shape, list) and len(out_shape) == 3 and all(isinstance(x, int) and not isinstance(x, bool) and x > 0 for x in out_shape) and out_shape[2] == 3):
        return False
    try:
        arr = np.load(dst_npy, allow_pickle=False, mmap_mode="r")
        if arr.dtype != np.dtype("<u2") or tuple(arr.shape) != tuple(out_shape) or not arr.flags["C_CONTIGUOUS"]:
            return False
    except Exception:
        return False
    return True


def _render_one(sdk_root: Path, sdk_worker: Path, tmp_root: Path, nef_path: Path, slug: str, param_arg: str, dst_npy: Path, resume: bool) -> tuple[bool, float, str]:
    import numpy as np

    if STOP_EVENT.is_set():
        return (False, 0.0, "cancelled")
    dst_meta = dst_npy.with_suffix(".json")
    if resume and _is_valid_cached_render(dst_npy, nef_path):
        return (True, 0.0, "cached")
    try:
        src_stat = nef_path.stat()
    except OSError as exc:
        return (False, 0.0, f"FAIL: RAW 无法读取: {exc}")
    dst_npy.parent.mkdir(parents=True, exist_ok=True)
    last_err = ""
    for attempt in range(1, 3):
        if STOP_EVENT.is_set():
            return (False, 0.0, "cancelled")
        sub_hash = hashlib.sha1(f"{slug}:{attempt}:{os.getpid()}:{time.time_ns()}".encode("utf-8")).hexdigest()[:12]
        sub = tmp_root / f"r_{sub_hash}"
        sub.mkdir(parents=True, exist_ok=True)
        prefix = sub / "out"
        for label, val in (
            ("SDK 根目录", str(sdk_root)),
            ("SDK Profiles", str(sdk_root / "Profiles")),
            ("SDK ICC", str(sdk_root / "Profiles" / "NKsRGB.icm")),
            ("RAW 原片", str(nef_path)),
            ("临时交换文件", str(prefix) + ".swap"),
            ("参数文件", str(param_arg)),
        ):
            if len(val.encode("utf-8")) >= 255:
                try:
                    sub.rmdir()
                except OSError:
                    pass
                return (False, 0.0, f"FAIL: {label} UTF-8 长度超过官方 SDK 限制（{len(val.encode('utf-8'))} >= 255 字节）")
        env = os.environ.copy()
        env["TEMP"] = str(sub)
        env["TMP"] = str(sub)
        t0 = time.perf_counter()
        try:
            proc = subprocess.Popen(
                [str(sdk_worker), str(sdk_root), str(nef_path), str(prefix), param_arg],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=env,
            )
            with _ACTIVE_PROCS_LOCK:
                _ACTIVE_PROCS.add(proc)
            try:
                if STOP_EVENT.is_set():
                    proc.kill()
                    proc.communicate(timeout=5)
                    return (False, 0.0, "cancelled")
                _stdout, stderr_txt = proc.communicate(timeout=240)
                rc = proc.returncode
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.communicate(timeout=5)
                raise RuntimeError("sdk-worker timed out (240s)")
            finally:
                with _ACTIVE_PROCS_LOCK:
                    _ACTIVE_PROCS.discard(proc)
            dt = time.perf_counter() - t0
            if STOP_EVENT.is_set():
                return (False, 0.0, "cancelled")
            if rc != 0:
                raise RuntimeError(f"sdk-worker rc={rc} {(stderr_txt or '')[-240:]}")
            meta = json.loads(Path(str(prefix) + ".json").read_text(encoding="utf-8"))
            dtype = np.uint16 if meta["bytes_per_component"] == 2 else np.uint8
            arr = np.fromfile(Path(str(prefix) + ".rgb"), dtype=dtype).reshape(meta["height"], meta["width"], 3)
            if dtype == np.uint8:
                arr = arr.astype(np.uint16) * 257
            small_u16 = _area_downsample_u16(arr, POOL_FACTOR)
            tmp_npy = dst_npy.with_name(dst_npy.name + ".tmp")
            with tmp_npy.open("wb") as f:
                np.save(f, small_u16, allow_pickle=False)
            os.replace(tmp_npy, dst_npy)
            tmp_meta = dst_meta.with_name(dst_meta.name + ".tmp")
            tmp_meta.write_text(
                json.dumps(
                    {
                        "nef": nef_path.name,
                        "src_path": str(nef_path.resolve()),
                        "src_bytes": int(src_stat.st_size),
                        "src_mtime_ms": int(round(src_stat.st_mtime * 1000.0)),
                        "slug": slug,
                        "src_w": meta["width"],
                        "src_h": meta["height"],
                        "orientation": meta.get("orientation", 1),
                        "out_shape": list(small_u16.shape),
                        "elapsed_s": round(dt, 2),
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            os.replace(tmp_meta, dst_meta)
            return (True, dt, f"ok@{attempt}")
        except Exception as exc:
            last_err = str(exc)
            time.sleep(1.5 * attempt)
        finally:
            for item in sub.glob("*"):
                try:
                    item.unlink()
                except OSError:
                    pass
            try:
                sub.rmdir()
            except OSError:
                pass
    return (False, 0.0, f"FAIL: {last_err}")


def _collect_samples(sample_dir: Path, max_count: int) -> list[Path]:
    found = []
    for p in sorted(sample_dir.iterdir()):
        if not p.is_file() or p.is_symlink():
            continue
        if p.suffix.lower() in SAMPLE_EXTS and p.stat().st_size > 0:
            found.append(p)
    if max_count > 0:
        found = found[:max_count]
    return found


def _fit_from_pairs(
    pairs: list[tuple[Path, Path]],
    sizes: list[int],
    out_dir: Path,
    out_name: str,
    lam: float,
    title: str,
    t_start: float,
    exact_names: bool = False,
    udc_lut257=None,
    np3_sha256: str = "",
    np3_file: str = "",
) -> list[dict]:
    import numpy as np

    total = len(pairs)
    xs_sub, ys_sub, ws_sub = [], [], []
    udc_hint = "（含 Rec.601 Y 曲线烘焙）" if udc_lut257 is not None else ""
    _emit({"event": "progress", "stage": "prior", "done": 0, "total": total, "percent": 65, "elapsed_s": round(time.perf_counter() - t_start, 1), "eta_s": 0, "detail": f"拟合三阶 RGB 多项式先验{udc_hint}…"})
    for idx, (base_npy, flt_npy) in enumerate(pairs, 1):
        if STOP_EVENT.is_set():
            raise KeyboardInterrupt("cancelled")
        def_u16 = np.load(base_npy)
        flt_u16 = _align_to_default(np.load(flt_npy), def_u16)
        x = def_u16.astype(np.float32) / 65535.0
        y = flt_u16.astype(np.float32) / 65535.0
        if udc_lut257 is not None:
            y = apply_udc_y601_add(y, udc_lut257, normalized=True)
        w = _edge_weights(x)
        stride = max(1, min(10, min(x.shape[0], x.shape[1])))
        xs_sub.append(x[::stride, ::stride, :].reshape(-1, 3))
        ys_sub.append(y[::stride, ::stride, :].reshape(-1, 3))
        ws_sub.append(w[::stride, ::stride].reshape(-1))
        if idx == total or idx % max(1, total // 5) == 0:
            pct = 65 + int(8 * idx / total)
            _emit({"event": "progress", "stage": "prior", "done": idx, "total": total, "percent": pct, "elapsed_s": round(time.perf_counter() - t_start, 1), "eta_s": 0, "detail": f"采样先验 {idx}/{total}"})

    coef = _fit_poly3_prior(np.concatenate(xs_sub, axis=0), np.concatenate(ys_sub, axis=0), np.concatenate(ws_sub, axis=0), ridge=1e-4)
    prior65 = _eval_grid_poly3(coef, 65)
    del xs_sub, ys_sub, ws_sub

    w_acc = np.zeros(65 ** 3, dtype=np.float64)
    wr_acc = np.zeros((65 ** 3, 3), dtype=np.float64)
    for idx, (base_npy, flt_npy) in enumerate(pairs, 1):
        if STOP_EVENT.is_set():
            raise KeyboardInterrupt("cancelled")
        def_u16 = np.load(base_npy)
        flt_u16 = _align_to_default(np.load(flt_npy), def_u16)
        x = def_u16.astype(np.float32) / 65535.0
        y = flt_u16.astype(np.float32) / 65535.0
        if udc_lut257 is not None:
            y = apply_udc_y601_add(y, udc_lut257, normalized=True)
        w = _edge_weights(x).reshape(-1)
        xf = x.reshape(-1, 3)
        yf = y.reshape(-1, 3)
        res = yf - _trilinear_eval_bgr(prior65, xf, clip=True)
        _splat_accumulate(w_acc, wr_acc, xf, res, w, 65)
        pct = 73 + int(14 * idx / total)
        if idx == total or idx % max(1, total // 10) == 0:
            _emit({"event": "progress", "stage": "splat", "done": idx, "total": total, "percent": pct, "elapsed_s": round(time.perf_counter() - t_start, 1), "eta_s": 0, "detail": f"累积 3D 残差 {idx}/{total}"})

    _emit({"event": "progress", "stage": "solve", "done": 0, "total": 1, "percent": 88, "elapsed_s": round(time.perf_counter() - t_start, 1), "eta_s": 0, "detail": "3D 6-邻域拉普拉斯 PCG 求解…"})
    delta = _solve_laplacian_cg(w_acc, wr_acc, 65, lam)
    cube65 = np.clip(prior65 + delta, 0.0, 1.0)
    cov_any = float((w_acc > 1e-6).mean() * 100.0)
    cov_w10 = float((w_acc > 10.0).mean() * 100.0)

    _emit({"event": "progress", "stage": "export", "done": 0, "total": len(sizes), "percent": 94, "elapsed_s": round(time.perf_counter() - t_start, 1), "eta_s": 0, "detail": "写出标准 Adobe .cube 文件…"})
    outputs = []
    for idx, sz in enumerate(sizes, 1):
        cube_data = cube65 if sz == 65 else cube65[::2, ::2, ::2, :].copy()
        if exact_names:
            file_name = f"{out_name}.cube" if len(sizes) == 1 else f"{out_name}_{sz}.cube"
        else:
            file_name = f"{out_name}_SDK_{sz}.cube"
        out_path = out_dir / file_name
        meta = _write_cube(cube_data, out_path, f"{title} SDK {sz}", np3_sha256=np3_sha256, np3_file=np3_file)
        meta["coverageAnyPct"] = round(cov_any, 2)
        meta["coverageW10Pct"] = round(cov_w10, 2)
        outputs.append(meta)
        _emit({"event": "progress", "stage": "export", "done": idx, "total": len(sizes), "percent": 94 + int(5 * idx / len(sizes)), "elapsed_s": round(time.perf_counter() - t_start, 1), "eta_s": 0, "detail": f"已生成 {out_path.name}"})
    return outputs


def cmd_convert(args) -> int:
    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)
    t_start = time.perf_counter()
    sizes = sorted({int(x.strip()) for x in args.sizes.split(",") if x.strip()}, reverse=True)
    if not sizes or any(s not in (33, 65) for s in sizes):
        _emit({"event": "error", "message": "仅支持输出规格 65 或 33"})
        return 2

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    title = args.title or args.out_name
    try:
        udc_lut257 = _load_udc_lut257(args.udc_json)
    except Exception as exc:
        _emit({"event": "error", "message": f"读取 UDC 曲线失败：{exc}"})
        return 2
    udc_mode = "y601-add" if udc_lut257 is not None else None

    np3_file = Path(args.np3).name if args.np3 else ""
    np3_sha = str(getattr(args, "np3_sha256", "") or "").strip().lower()
    if not np3_sha and args.np3 and Path(args.np3).is_file():
        np3_sha = _sha256_file(Path(args.np3))

    if args.fit_only:
        pairs = []
        if args.pairs_manifest:
            manifest = json.loads(Path(args.pairs_manifest).read_text(encoding="utf-8"))
            entries = manifest.get("pairs") if isinstance(manifest, dict) else manifest
            if not isinstance(entries, list):
                _emit({"event": "error", "message": "pairs-manifest 格式无效"})
                return 2
            for entry in entries:
                if not isinstance(entry, dict) or not entry.get("base") or not entry.get("filter"):
                    _emit({"event": "error", "message": "pairs-manifest 项缺少 base/filter 路径"})
                    return 2
                bp = Path(entry["base"])
                fp = Path(entry["filter"])
                if not bp.is_file() or not fp.is_file():
                    _emit({"event": "error", "message": f"pairs-manifest 样本缺失：{bp.name} / {fp.name}"})
                    return 2
                pairs.append((bp, fp))
        elif args.allow_legacy_glob:
            base_dir = Path(args.base_cache_dir)
            flt_dir = Path(args.filter_cache_dir)
            for bp in sorted(base_dir.glob("*.npy")):
                stem = bp.name.replace("__default.npy", "")
                fp = flt_dir / f"{stem}.npy"
                if fp.exists():
                    pairs.append((bp, fp))
        else:
            _emit({"event": "error", "message": "fit-only 模式必须提供 --pairs-manifest（如需兼容扫描历史目录请显式附加 --allow-legacy-glob）"})
            return 2
        if not pairs:
            _emit({"event": "error", "message": "fit-only 模式未找到成对的 .npy 缓存"})
            return 2
        _emit({"event": "start", "slug": args.slug, "sampleCount": len(pairs), "sizes": sizes, "udcMode": udc_mode})
        outputs = _fit_from_pairs(pairs, sizes, out_dir, args.out_name, args.lambda_val, title, t_start, bool(args.exact_name), udc_lut257=udc_lut257, np3_sha256=np3_sha, np3_file=np3_file)
        _emit({"event": "done", "slug": args.slug, "outputs": outputs, "pairs": len(pairs), "udcMode": udc_mode, "elapsed_s": round(time.perf_counter() - t_start, 2)})
        return 0

    sdk_root = Path(args.sdk_root)
    sdk_worker = sdk_root / "Bin" / "x64" / "Release" / "sdk-worker.exe"
    if not sdk_worker.is_file():
        _emit({"event": "error", "message": f"未找到官方 sdk-worker.exe：{sdk_worker}"})
        return 2
    sample_dir = Path(args.sample_dir)
    if not sample_dir.is_dir():
        _emit({"event": "error", "message": f"底图样本目录不存在：{sample_dir}"})
        return 2
    samples = _collect_samples(sample_dir, args.sample_count)
    if len(samples) < 5:
        _emit({"event": "error", "message": f"有效 RAW 底图样本不足（当前 {len(samples)} 张，至少需要 5 张）"})
        return 2

    cache_dir = Path(args.cache_dir)
    base_dir = cache_dir / "base_u16"
    flt_dir = cache_dir / "filters_u16" / args.slug
    tmp_root = cache_dir / "_tmp"
    base_dir.mkdir(parents=True, exist_ok=True)
    flt_dir.mkdir(parents=True, exist_ok=True)
    tmp_root.mkdir(parents=True, exist_ok=True)

    resume = bool(args.resume and not args.force)
    _emit({"event": "start", "slug": args.slug, "sampleCount": len(samples), "sizes": sizes, "workers": args.workers})

    # Phase A: Base default renders (shared across all NP3 presets!)
    base_tasks = [(s, _sample_cache_key(s), "default", base_dir / f"{_sample_cache_key(s)}__default.npy") for s in samples]
    total_base = len(base_tasks)
    done = cached = fresh = 0
    base_ok: dict[str, Path] = {}
    failed = []
    ex_base = ThreadPoolExecutor(max_workers=max(1, min(6, args.workers)))
    try:
        futs = {ex_base.submit(_render_one, sdk_root, sdk_worker, tmp_root, nef, "base", param, dst, resume): (nef.name, skey, dst) for nef, skey, param, dst in base_tasks}
        for fut in as_completed(futs):
            name, skey, dst = futs[fut]
            ok, _dt, note = fut.result()
            done += 1
            if not ok:
                if note != "cancelled":
                    failed.append({"stage": "base", "name": name, "error": note})
            else:
                base_ok[skey] = dst
                if note == "cached":
                    cached += 1
                else:
                    fresh += 1
            elapsed = time.perf_counter() - t_start
            eta = (elapsed / fresh) * (total_base - done) if fresh > 0 else 0
            pct = int(28 * done / total_base)
            _emit({"event": "progress", "stage": "base", "done": done, "total": total_base, "cached": cached, "percent": pct, "elapsed_s": round(elapsed, 1), "eta_s": round(max(0.0, eta), 1), "detail": f"基底底图 {done}/{total_base}（缓存 {cached}）· {name}"})
            if STOP_EVENT.is_set():
                _kill_active_procs()
                break
    finally:
        ex_base.shutdown(wait=not STOP_EVENT.is_set(), cancel_futures=True)

    if STOP_EVENT.is_set():
        _emit({"event": "cancelled", "slug": args.slug, "elapsed_s": round(time.perf_counter() - t_start, 2)})
        return 130

    # Phase B: Target NP3 renders
    flt_tasks = [(s, _sample_cache_key(s), str(args.params_file), flt_dir / f"{_sample_cache_key(s)}.npy") for s in samples]
    total_flt = len(flt_tasks)
    done = cached = fresh = 0
    flt_ok: dict[str, Path] = {}
    t_flt = time.perf_counter()
    ex_flt = ThreadPoolExecutor(max_workers=max(1, min(6, args.workers)))
    try:
        futs = {ex_flt.submit(_render_one, sdk_root, sdk_worker, tmp_root, nef, args.slug, param, dst, resume): (nef.name, skey, dst) for nef, skey, param, dst in flt_tasks}
        for fut in as_completed(futs):
            name, skey, dst = futs[fut]
            ok, _dt, note = fut.result()
            done += 1
            if not ok:
                if note != "cancelled":
                    failed.append({"stage": "render", "name": name, "error": note})
            else:
                flt_ok[skey] = dst
                if note == "cached":
                    cached += 1
                else:
                    fresh += 1
            elapsed = time.perf_counter() - t_start
            flt_elapsed = time.perf_counter() - t_flt
            eta = (flt_elapsed / fresh) * (total_flt - done) if fresh > 0 else 0
            pct = 28 + int(37 * done / total_flt)
            _emit({"event": "progress", "stage": "render", "done": done, "total": total_flt, "cached": cached, "percent": pct, "elapsed_s": round(elapsed, 1), "eta_s": round(max(0.0, eta), 1), "detail": f"渲染目标配方 {done}/{total_flt}（缓存 {cached}）· {name}"})
            if STOP_EVENT.is_set():
                _kill_active_procs()
                break
    finally:
        ex_flt.shutdown(wait=not STOP_EVENT.is_set(), cancel_futures=True)

    if STOP_EVENT.is_set():
        _emit({"event": "cancelled", "slug": args.slug, "elapsed_s": round(time.perf_counter() - t_start, 2)})
        return 130

    pairs = []
    for s in samples:
        skey = _sample_cache_key(s)
        bp = base_ok.get(skey)
        fp = flt_ok.get(skey)
        if bp is not None and fp is not None:
            pairs.append((bp, fp))
    if len(pairs) < max(3, int(len(samples) * 0.5)):
        first_err = failed[0]["error"] if failed else ""
        _emit({"event": "error", "message": f"有效显影样本对过少（{len(pairs)}/{len(samples)}），失败 {len(failed)} 张" + (f"：{first_err}" if first_err else "")})
        return 1

    try:
        outputs = _fit_from_pairs(pairs, sizes, out_dir, args.out_name, args.lambda_val, title, t_start, bool(args.exact_name), udc_lut257=udc_lut257, np3_sha256=np3_sha, np3_file=np3_file)
    except KeyboardInterrupt:
        _emit({"event": "cancelled", "slug": args.slug, "elapsed_s": round(time.perf_counter() - t_start, 2)})
        return 130

    _emit(
        {
            "event": "done",
            "slug": args.slug,
            "outputs": outputs,
            "pairs": len(pairs),
            "failedCount": len(failed),
            "udcMode": udc_mode,
            "elapsed_s": round(time.perf_counter() - t_start, 2),
        }
    )
    return 0


def main() -> int:
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser(description="Nikon Flow NP3 -> CUBE LUT Converter CLI")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("probe", help="Check Python, numpy, and Pillow availability")

    conv = sub.add_parser("convert", help="Render samples via official Nikon SDK and fit .cube 3D LUT")
    conv.add_argument("--np3", default="")
    conv.add_argument("--np3-sha256", default="")
    conv.add_argument("--params-file", default="")
    conv.add_argument("--sdk-root", default="")
    conv.add_argument("--sample-dir", default="")
    conv.add_argument("--out-dir", required=True)
    conv.add_argument("--cache-dir", default="")
    conv.add_argument("--base-cache-dir", default="")
    conv.add_argument("--filter-cache-dir", default="")
    conv.add_argument("--pairs-manifest", default="", help="JSON manifest restricting fit-only to exact batch pairs")
    conv.add_argument("--allow-legacy-glob", action="store_true", help="Allow legacy directory glob when --pairs-manifest is omitted")
    conv.add_argument("--udc-json", default="", help="Optional JSON file with 257-point UDC curve (0..32767) applied via BT.601 Y additive delta")
    conv.add_argument("--sizes", default="65")
    conv.add_argument("--sample-count", type=int, default=100)
    conv.add_argument("--workers", type=int, default=4)
    conv.add_argument("--lambda-val", type=float, default=1.0)
    conv.add_argument("--slug", required=True)
    conv.add_argument("--out-name", required=True)
    conv.add_argument("--title", default="")
    conv.add_argument("--exact-name", action="store_true", help="Output <out-name>.cube (single size) or <out-name>_<size>.cube (multi size)")
    conv.add_argument("--resume", action="store_true")
    conv.add_argument("--force", action="store_true")
    conv.add_argument("--fit-only", action="store_true")

    args = parser.parse_args()
    if args.command == "probe":
        return cmd_probe()
    return cmd_convert(args)


if __name__ == "__main__":
    raise SystemExit(main())
