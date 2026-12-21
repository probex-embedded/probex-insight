# SPDX-License-Identifier: BSD-3-Clause
"""Rebuild or verify page algorithms, coverage and all three client paths."""
import argparse
from collections import Counter
import csv
import hashlib
import re
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ROOT / "src-tauri/vendor/probex-host-tools/desktop/tools"


def fetch(directory):
    directory.mkdir(parents=True, exist_ok=True)
    for name, profile in json.loads((TOOLS / "page-debug-profiles.json").read_bytes()).items():
        pdf = directory / f"{name}.pdf"
        if pdf.exists():
            data = pdf.read_bytes()
        else:
            with urlopen(profile["manual"], timeout=60) as response:
                data = response.read()
        if hashlib.sha256(data).hexdigest() != profile["sha256"]:
            raise ValueError(f"Unreviewed manual revision for {name}")
        if not pdf.exists():
            pdf.write_bytes(data)


def run(*args, **env):
    print("+", *args, flush=True)
    subprocess.run(args, cwd=ROOT, env={**os.environ, **env}, check=True)


def sync_blocked(routes, write):
    reasons = {
        "lacks UnInit": "缺少 UnInit，无法确认调试现场恢复",
        "workspace": "工作 RAM 范围或大小不满足要求",
        "Single erase sector": "仅一个擦除扇区，禁用 Flash 软件断点",
        "support deferred": "暂缓支持",
        "No complete": "没有可用的完整代码擦除扇区",
        "context save": "尚未支持该内核的现场保存",
        "geometry": "Flash 地址或扇区布局不兼容",
    }
    with routes.open() as stream:
        rows = sorted(row for row in csv.reader(stream, delimiter="\t") if row[3] == "blocked")
    dest = routes.with_name("flashloader-blocked.csv")
    with TemporaryDirectory() as work:
        generated = Path(work) / dest.name
        with generated.open("w", encoding="utf-8-sig", newline="") as stream:
            writer = csv.writer(stream, lineterminator="\n")
            writer.writerow(["厂商", "型号", "内核", "阻塞原因", "原始诊断"])
            for vendor, name, core, _, message in rows:
                reason = next((text for key, text in reasons.items() if key in message), message)
                writer.writerow([vendor, name, core, reason, message])
        if write:
            dest.write_bytes(generated.read_bytes())
        elif dest.read_bytes() != generated.read_bytes():
            raise ValueError(f"Stale {dest}")


def sync_summary(report, write):
    with report.open() as stream:
        counts = Counter(row["policy"] for row in csv.DictReader(stream, delimiter="\t"))
    flm = sum(n for k, n in counts.items() if k.startswith("debug-"))
    manifest = json.loads((TOOLS.parents[1] / "crates/probex-cortex/debug-capabilities.json").read_bytes())
    algorithms = len({a["fingerprint"] for a in manifest["algorithms"]})
    path = report.with_suffix(".md")
    original = path.read_text()
    with (report.parent / "flm-audit/flashloader.tsv").open() as stream:
        routes = Counter(row["path"] for row in csv.DictReader(stream, delimiter="\t"))
    text = re.sub(r"共 [\d,]+ 条，其中 [\d,]+ 条有专用路径，[\d,]+ 条可尝试通用 Flashloader，[\d,]+ 条返回",
                  f"共 {sum(routes.values()):,} 条，其中 {routes['dedicated']:,} 条有专用路径，"
                  f"{routes['download']:,} 条可尝试通用 Flashloader，{routes['blocked']:,} 条返回", original)
    for policy, n in counts.items():
        text, found = re.subn(rf"(?m)^\| {re.escape(policy)} \| [\d,]+ \|", f"| {policy} | {n:,} |", text)
        if found != 1:
            raise ValueError(f"Missing or duplicate policy {policy}")
    text = re.sub(r"共计 [\d,]+ 条目录记录，其中 [\d,]+ 条走 FLM",
                  f"共计 {flm + counts['direct-nvmc']:,} 条目录记录，其中 {flm:,} 条走 FLM", text)
    text = re.sub(r"目前 [\d,]+ 条 FLM 绑定复用 \d+ 份调试算法",
                  f"目前 {flm:,} 条 FLM 绑定复用 {algorithms} 份调试算法", text)
    if write:
        path.write_text(text)
    elif text != original:
        raise ValueError(f"Stale {path}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="regenerate tracked artifacts before verification")
    parser.add_argument("--manual-dir", type=Path, help="re-extract pinned AT32 PID tables from FAMILY.pdf")
    parser.add_argument("--fetch", action="store_true", help="download missing manuals into --manual-dir")
    parser.add_argument("--quick", action="store_true", help="only check profiles, builds and Unicorn")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Tests require Python assertions")
    if args.fetch:
        if not args.manual_dir:
            parser.error("--fetch requires --manual-dir")
        fetch(args.manual_dir)
    py = [sys.executable, "-B"]
    build = [*py, TOOLS / "build_page_debug.py"]
    if args.manual_dir:
        build += ["--manual-dir", args.manual_dir.resolve()]
    run(*py, "scripts/test_page_debug.py")
    if args.write:
        run(*build)
    run(*build, "--check")
    run(*py, TOOLS / "build_stm32_sector_debug.py", "--check")
    run(*py, "scripts/check-debug-flm.py")
    if args.quick:
        return
    run(*py, "scripts/audit_flm.py", *([] if args.write else ["--check"]))
    report = ROOT / "docs/cortex-debug-flash.tsv"
    with TemporaryDirectory() as work:
        actual = Path(work) / report.name
        run("cargo", "test", "--locked", "--manifest-path", "src-tauri/Cargo.toml",
            PROBEX_PATCH_AUDIT=str(actual), PROBEX_GENERIC_AUDIT=str(Path(work) / "flashloader.tsv"))
        routes = ROOT / "docs/flm-audit/flashloader.tsv"
        generated = (Path(work) / routes.name).read_bytes()
        if args.write:
            routes.write_bytes(generated)
        elif routes.read_bytes() != generated:
            raise ValueError(f"Stale {routes}")
        sync_blocked(routes, args.write)
        if args.write:
            report.write_bytes(actual.read_bytes())
        elif report.read_bytes() != actual.read_bytes():
            raise ValueError(f"Stale {report}")
    run(*py, "scripts/test_flm_audit.py")
    sync_summary(report, args.write)
    run("npm", "test")
    run("npm", "run", "test:web")


if __name__ == "__main__":
    main()
