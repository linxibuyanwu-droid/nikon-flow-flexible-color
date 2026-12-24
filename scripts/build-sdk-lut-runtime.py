# -*- coding: utf-8 -*-
"""Build standalone SdkLutRuntime/ from verified V1 (5) + V2 Phase 3 (6) 65^3 .cube LUTs.

Converts ASCII Adobe .cube tables into compact little-endian uint16 binary files
(65^3 * 3 * 2 = 1,647,750 B each) with exact np3Sha256 bindings and SHA-256 manifest.
Zero whitebox / MIT-NC code or assets included.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np

ROOT = Path(r"E:\Software\nikonapp\08-Tools\work\windows-v5.0.0")
OUT_DIR = ROOT / "SdkLutRuntime"
LUT_DIR = OUT_DIR / "luts"
BUNDLED_NP3 = ROOT / "assets" / "bundled-cloud-archive" / "np3"

V1_DIR = Path(r"E:\Software\nikonapp\NP3_SDK同源LUT拟合实验_200x5")
V2_DIR = Path(r"E:\Software\nikonapp\NP3_SDK同源LUT验证实验_V2")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def load_cube_u16(cube_path: Path) -> tuple[int, np.ndarray, float]:
    size = None
    vals = []
    with cube_path.open("r", encoding="utf-8") as f:
        for raw in f:
            line = raw.strip()
            if not line or line.startswith("#") or line.startswith("TITLE") or line.startswith("DOMAIN_"):
                continue
            if line.startswith("LUT_3D_SIZE"):
                size = int(line.split()[1])
                continue
            parts = line.split()
            if len(parts) == 3:
                vals.append((float(parts[0]), float(parts[1]), float(parts[2])))
    if size is None or len(vals) != size ** 3:
        raise ValueError(f"Invalid cube {cube_path}: size={size}, count={len(vals)}")
    arr_f = np.clip(np.asarray(vals, dtype=np.float64), 0.0, 1.0)
    arr_u16 = np.rint(arr_f * 65535.0).astype("<u2")
    max_err_lsb = float(np.max(np.abs(arr_u16.astype(np.float64) - arr_f * 65535.0)))
    return size, arr_u16, max_err_lsb


def main() -> None:
    LUT_DIR.mkdir(parents=True, exist_ok=True)
    for old in LUT_DIR.glob("*.bin"):
        old.unlink()

    bundled_map = {
        sha256_bytes(p.read_bytes()): p.name
        for p in BUNDLED_NP3.iterdir()
        if p.is_file() and p.suffix.lower() == ".np3"
    }

    v1_split = json.loads((V1_DIR / "meta" / "dataset_split.json").read_text(encoding="utf-8"))
    v1_sum = json.loads((V1_DIR / "results" / "summary_overall.json").read_text(encoding="utf-8"))
    v1_de = {r["slug"]: r["sdk_lut65_de"] for r in v1_sum.get("by_filter", [])}

    v2_split = json.loads((V2_DIR / "meta" / "dataset_v2.json").read_text(encoding="utf-8"))
    v2_sum = json.loads((V2_DIR / "results" / "phase3_stress_report.json").read_text(encoding="utf-8"))
    v2_de = {r["slug"]: r["metrics_65"]["de_mean"] for r in v2_sum.get("reports", [])}

    sources = []
    for f in v1_split["filters"]:
        sources.append({
            "slug": f["slug"],
            "np3Path": Path(f["path"]),
            "cubePath": V1_DIR / "output_luts" / f"{f['slug']}_SDK_65.cube",
            "source": "sdk-homogeneous-v1-200x5",
            "avgDeltaE2000": v1_de.get(f["slug"]),
        })
    for f in v2_split["phase3_filters"]:
        sources.append({
            "slug": f["slug"],
            "np3Path": Path(f["path"]),
            "cubePath": V2_DIR / "output_luts_phase3" / f"{f['slug']}_SDK_65.cube",
            "source": "sdk-homogeneous-v2-phase3-n100",
            "avgDeltaE2000": v2_de.get(f["slug"]),
        })

    entries = []
    for item in sources:
        np3_path = item["np3Path"]
        cube_path = item["cubePath"]
        if not np3_path.is_file() or not cube_path.is_file():
            raise FileNotFoundError(f"Missing {np3_path} or {cube_path}")
        np3_sha = sha256_bytes(np3_path.read_bytes())
        if np3_sha not in bundled_map:
            raise RuntimeError(f"SHA not found in bundled archive: {np3_path.name} ({np3_sha})")
        size, arr_u16, max_err_lsb = load_cube_u16(cube_path)
        if max_err_lsb > 0.5001:
            raise RuntimeError(f"Quantization error > 0.5 LSB: {cube_path.name} ({max_err_lsb})")
        bin_name = f"{item['slug']}_65.bin"
        bin_bytes = arr_u16.tobytes()
        (LUT_DIR / bin_name).write_bytes(bin_bytes)
        entries.append({
            "np3Sha256": np3_sha,
            "np3Name": bundled_map[np3_sha],
            "label": bundled_map[np3_sha].replace(".NP3", "").replace(".np3", "").replace("_", " "),
            "size": size,
            "file": bin_name,
            "bytes": len(bin_bytes),
            "sha256": sha256_bytes(bin_bytes),
            "format": "uint16le-rgb-r-fastest",
            "source": item["source"],
            "avgDeltaE2000": item["avgDeltaE2000"],
            "maxQuantErrLsb": round(max_err_lsb, 4),
        })

    manifest = {
        "version": "1.0.0-sdklut65",
        "license": "Nikon-SDK-Local-Fit",
        "note": "Official Nikon Image SDK homogeneous 65^3 uint16 LUTs; contains zero MIT-NC whitebox code or assets.",
        "entries": entries,
    }
    (OUT_DIR / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    total_bytes = sum(e["bytes"] for e in entries)
    print(f"BUILT SdkLutRuntime: {len(entries)} LUTs, total={total_bytes:,} bytes ({total_bytes / (1024*1024):.2f} MiB)")


if __name__ == "__main__":
    main()
