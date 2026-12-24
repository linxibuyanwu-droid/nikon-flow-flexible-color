#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Extract raw little-endian binary assets for Z30SdkRuntime from kaiji_fc_assets.npz.

Developer-time helper only. Z30SdkRuntime runs purely in Node.js with zero Python dependency.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
from pathlib import Path

import numpy as np

DEFAULT_NPZ = Path(
    r"E:\Software\nikonapp\NP3色彩对比实验_WL_vs_SDK\wl_src\wonder-lantern-z30-main"
    r"\src\z30_extensions\host\cloud_np3\assets\kaiji_fc_assets.npz"
)
DEFAULT_LICENSE = Path(
    r"E:\Software\nikonapp\NP3色彩对比实验_WL_vs_SDK\wl_src\wonder-lantern-z30-main"
    r"\licenses\Z30-Direct-ISP-Tool-Whitebox-MIT-NC.txt"
)
DEFAULT_OUT = Path(r"E:\Software\nikonapp\08-Tools\work\windows-v5.0.0\Z30SdkRuntime")

EXPORT_KEYS = [
    ("coef_1002_z30", "u1", "coef_1002_z30.bin"),
    ("s_zero_baseline_z30", "u1", "s_zero_baseline_z30.bin"),
    ("upstream_wfc_l25", "<f4", "upstream_wfc_l25.bin"),
    ("icc_srgb_mntr", "u1", "icc_srgb_mntr.bin"),
    ("srgb_matrix_rgb2xyz", "<f8", "srgb_matrix_rgb2xyz.bin"),
    ("srgb_wtpt", "<f8", "srgb_wtpt.bin"),
    ("cam2nx_y17", "<f8", "cam2nx_y17.bin"),
    ("cml10_trc_srgb_f32", "<f4", "cml10_trc_srgb_f32.bin"),
]


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--npz", type=Path, default=DEFAULT_NPZ)
    ap.add_argument("--license", type=Path, default=DEFAULT_LICENSE)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = ap.parse_args()

    if not args.npz.is_file():
        raise FileNotFoundError(f"Asset NPZ not found: {args.npz}")
    if not args.license.is_file():
        raise FileNotFoundError(f"License file not found: {args.license}")

    assets_dir = args.out / "assets"
    assets_dir.mkdir(parents=True, exist_ok=True)

    z = np.load(args.npz, allow_pickle=False)
    manifest_assets = {}
    for key, dtype_str, filename in EXPORT_KEYS:
        if key not in z.files:
            raise KeyError(f"Missing key {key!r} in {args.npz}")
        arr = np.ascontiguousarray(z[key].astype(dtype_str, copy=False))
        raw = arr.tobytes()
        out_file = assets_dir / filename
        out_file.write_bytes(raw)
        manifest_assets[key] = {
            "file": filename,
            "dtype": dtype_str,
            "shape": [int(x) for x in arr.shape],
            "bytes": len(raw),
            "sha256": sha256_bytes(raw),
        }

    license_dst = args.out / "LICENSE-MIT-NC.txt"
    shutil.copyfile(args.license, license_dst)
    license_bytes = license_dst.read_bytes()

    manifest = {
        "name": "Z30SdkRuntime",
        "version": "1.0.0-whitebox65",
        "source": "Miku-Z/z30-direct-isp-tool (Kaiji white-box 65^3)",
        "profile": "z30",
        "gridSize": 65,
        "license": "MIT-NC",
        "licenseNotice": "Non-Commercial Use Only — Copyright (c) 2026 Miku-Z",
        "licenseFile": "LICENSE-MIT-NC.txt",
        "licenseSha256": sha256_bytes(license_bytes),
        "runtime": "node-pure-cjs",
        "assets": manifest_assets,
    }
    manifest_path = assets_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Extracted {len(manifest_assets)} binary assets to {assets_dir}")
    print(f"Copied license to {license_dst}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
