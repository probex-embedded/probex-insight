# SPDX-License-Identifier: BSD-3-Clause
"""Generate an evidence inventory, never modify runtime capabilities."""
import argparse
import csv
import hashlib
import json
import os
import subprocess
from collections import Counter, defaultdict
from pathlib import Path
from tempfile import TemporaryDirectory

import unicorn
from flm_probe import emulate, region, static_scan

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "src-tauri/vendor/probex-host-tools/crates/probex-cortex/debug-capabilities.json"
DIRECT, GUARD, REPLACE, BLOCKED = "direct", "guard", "replace", "unsupported"
CLASSES = [DIRECT, GUARD, REPLACE, BLOCKED]


def matching_rules(vendor, trace, rules):
    stores = trace.get("stores", {})
    for rule in rules:
        if rule["vendor"] != vendor or not rule["writes"]:
            continue
        if any(all([call, value] in stores.get(addr, []) for addr, value in rule["writes"].items())
               for call in rule["calls"]):
            yield rule["name"]


def classify(row, image, trace, static, rules):
    """A successful synthetic run alone never promotes an FLM."""
    debug = row["debug"]
    if debug:
        if debug["fingerprint"] == image["fingerprint"]:
            return DIRECT, ["approved-binding"]
        return REPLACE, ["approved-substitute"]
    replace = list(matching_rules(row["vendor"], trace, rules))
    if image["entries"]["uninit"] is None:
        replace.append("missing-uninit")
    if replace:
        return REPLACE, replace
    blocked = {
        "no-trace": "skip" in trace,
        "external-board": image["external"] or row["board"],
        "fixed-layout": image["fixed"] or image["pinned"],
        "secondary-core": row["ap"] or row["processor"] is not None,
        "security-view": row["ownership"] not in ("unspecified", "TrustZone-off"),
        "address-alias": row["physical"] != row["base"],
        "alternate-window": row["base"] != 0x08000000,
        "unsupported-abi": image["erased"] != 255 or image["alignment"] != 4,
    }
    needs = {
        "core-context": row["core"] not in ("Cortex-M0", "Cortex-M3", "Cortex-M23"),
        "script-setup": row["script"] or row["setup"],
        "large-workspace": bool(image["layout"] and image["layout"]["ram"]["size"] > 4096),
        "identity-controller-review": True,
        "privileged-instruction-review": bool(static["possibleInstructions"]),
        "cleanup-residue": any(trace.get("nonzeroAfterCleanup", {}).values()),
        "system-register": any(region(int(addr, 16)) == "system" for addr in trace.get("writes", [])),
        "peripheral-write": any(region(int(addr, 16)) == "peripheral" for addr in trace.get("writes", [])),
        "incomplete-sample": trace.get("truncated") or any(
            outcome != "return-0" for outcome in trace.get("calls", {}).values()),
    }
    reasons = [key for key, value in blocked.items() if value]
    status = BLOCKED if reasons else GUARD
    reasons.extend(k for k, v in needs.items() if v)
    return status, reasons


def key_for(row, image):
    # All parameters that can change the simulated instruction stream.
    return json.dumps([image["fingerprint"], row["core"], row["base"], image["layout"],
                       image["header"], image["fixed"], image["pinned"], image["alignment"], image["regions"]], sort_keys=True)


def inventory(folder, registry):
    scans, profiles, rows = {}, {}, []
    device_rules = {int(d["part"], 16): d["algorithm"] for d in registry["devices"]}
    rules = json.loads(Path(__file__).with_name("flm_audit_rules.json").read_text())
    nvmc = {item["name"]: item for item in registry["nvmc"]}
    with (folder / "banks.jsonl").open() as stream:
        for line in stream:
            row = json.loads(line)
            normal, debug = row.pop("download"), row.pop("debug")
            for role, image in (("download", normal), ("debug", debug)):
                if not image:
                    continue
                sha = image["sha"]
                path = folder / sha
                if sha not in scans:
                    if hashlib.sha256(path.read_bytes()).hexdigest() != sha:
                        raise ValueError("FLM export digest mismatch")
                    scans[sha] = static_scan(path)
                key = key_for(row, image)
                if key not in profiles:
                    trace = emulate(path.read_bytes(), image, row["core"], row["base"])
                    profiles[key] = {"id": len(profiles) + 1, "core": row["core"],
                                     "base": row["base"], "observation": trace,
                                     **{k: image[k] for k in ("sha", "fingerprint", "page", "entries",
                                        "static", "layout", "regions", "fixed", "pinned", "header", "alignment")}}
                if role == "debug":
                    row["approved"] = device_rules[image["part"]]
                    row["part"] = hex(image["part"])
                row[role] = profiles[key]["id"]
            download = profiles[key_for(row, normal)]
            status, reasons = classify({**row, "debug": debug}, normal, download["observation"],
                                       scans[normal["sha"]], rules)
            device = nvmc.get(row["device"])
            direct = (device and row["vendor"] == registry["nvmcVendor"] and row["ap"] == 0
                      and row["processor"] is None and not row["script"] and row["base"] == row["physical"] == 0
                      and row["size"] == device["pages"] * 4096)
            row["path"] = ("flm" if status == DIRECT else "substitute") if debug else ("nvmc" if direct else "-")
            row["class"], row["reason"] = status, ",".join(reasons)
            rows.append(row)
    if not rows:
        raise ValueError("No built-in FLMs exported")
    return rows, list(profiles.values()), scans


def table(path, fields, rows):
    with path.open("w", newline="", encoding="utf-8") as out:
        writer = csv.DictWriter(out, fields, delimiter="\t", lineterminator="\n", extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)


def group(rows, field):
    grouped = defaultdict(list)
    for row in rows:
        grouped[row[field]].append(row)
    return grouped


def aggregate(groups):
    # A group can have multiple policies. Count it once by the best available binding.
    return Counter(min((r["class"] for r in items), key=CLASSES.index) for items in groups.values())


def report(out, rows, profiles, scans):
    out.mkdir(parents=True, exist_ok=True)
    # Report native bindings. The report is never an input to admission.
    pages = {}
    for r in rows:
        if r["vendor"] == "ArteryTek" or (r["vendor"] == "NXP" and r["device"].startswith(("MK", "K32"))):
            name = r["device"]
            entry = pages.setdefault(name, dict(device=name, algorithm="-", part_or_reason="no compatible layout"))
            if r.get("approved"):
                entry.update(algorithm=r["approved"], part_or_reason=r["part"])
    table(out / "page-debug-review.tsv", ["device", "algorithm", "part_or_reason"],
          [pages[n] for n in sorted(pages)])
    by_id = {p["id"]: p for p in profiles}
    for row in rows:
        p = by_id[row["download"]]
        row.update(sha=p["sha"], fingerprint=p["fingerprint"], base=hex(row["base"]))
    table(out / "banks.tsv", "index vendor device core ap processor bank name base size download debug approved path class reason fingerprint".split(), rows)
    for key, bindings in group(rows, "download").items():
        candidate = by_id[key]
        candidate["classes"] = Counter(r["class"] for r in bindings)
        candidate["review"] = sorted({reason for r in bindings for reason in r["reason"].split(",")})
    algorithms = group(rows, "fingerprint")
    devices = group(rows, "index")
    codes = group(rows, "sha")
    summary = []
    for p in profiles:
        p["candidate"] = {
            "core": p["core"].removeprefix("Cortex-"), "fingerprint": p["fingerprint"],
            "regions": p["regions"], "controller": None,
        }

    for fingerprint, bindings in sorted(algorithms.items()):
        ids = sorted({r["download"] for r in bindings})
        traces = [by_id[i]["observation"] for i in ids]
        writes = {addr for t in traces for addr in t.get("writes", [])}
        summary.append({"fingerprint": fingerprint, "sha": bindings[0]["sha"],
                        "example": bindings[0]["device"], "targets": len(group(bindings, "index")),
                        "banks": len(bindings), "profiles": ",".join(map(str, ids)),
                        "class": min((r["class"] for r in bindings), key=CLASSES.index),
                        **{c: sum(r["class"] == c for r in bindings) for c in CLASSES},
                        "reasons": ",".join(sorted({v for r in bindings for v in r["reason"].split(",")})),
                        "writes": ",".join(sorted({region(int(addr, 16)) for addr in writes})),
                        "outcomes": ",".join(sorted({result.split("-")[0] for t in traces
                                                    for result in t.get("calls", {}).values()}))})
    table(out / "algorithms.tsv", ["fingerprint", "sha", "example", "targets", "banks", "class",
                                  *CLASSES, "profiles", "writes", "outcomes", "reasons"], summary)
    evidence = {"schema": "offline-flm-audit-v1", "unicorn": unicorn.__version__, "static": scans,
                "profiles": profiles}
    (out / "candidates.json").write_text(json.dumps(evidence, indent=2, sort_keys=True) + "\n")
    counts = [aggregate(codes), aggregate(algorithms), aggregate(devices), Counter(r["class"] for r in rows)]
    enabled = [r for r in rows if r["path"] != "-"]
    group_enabled = group(enabled, "index")
    covered = len(group_enabled)
    paths = Counter(r["path"] for r in enabled)
    traces = [p["observation"] for p in profiles]
    outcomes = Counter(v.split("-")[0] for t in traces for v in t.get("calls", {}).values())
    sampled = {p["fingerprint"] for p in profiles if "calls" in p["observation"]}
    replacements = Counter(r["reason"] for r in rows if r["class"] == REPLACE)
    residue = sum(any(t.get("nonzeroAfterCleanup", {}).values()) for t in traces)
    paired = sum(k.endswith("Cleanup") and v == "return-0" for t in traces for k, v in t.get("calls", {}).items())
    watches = [r for r in rows if r["reason"] == "watchdog-configuration"]
    mixed = sum(len({r["class"] for r in group_rows}) > 1 for group_rows in algorithms.values())
    lines = [
        "# 内置 Flash 算法批量审核", "",
        f"专用调试路径覆盖 **{covered:,} / {len(devices):,} 条目标记录（{covered/len(devices):.2%}）**。"
        f"其中 {paths['flm']} 条直接使用下载算法，{paths['substitute']} 条使用调试替代算法，"
        f"{paths['nvmc']} 条走 NVMC 直写。下表只对原始下载算法分类。手动选择 Software 时还可尝试[通用 Flashloader](../cortex-debug-flash.md)，详见[逐目标路径](flashloader.tsv)。", "",
        "| 分类 | 代码摘要 | 算法指纹 | 目标记录 | Bank 绑定 |", "|---|---:|---:|---:|---:|",
    ]
    for status, label in zip(CLASSES, ["可直接复用", "需要额外保护或审核", "需要替代算法", "暂不支持"]):
        lines.append(f"| {label} ({status}) | " + " | ".join(f"{c[status]:,}" for c in counts) + " |")
    lines += ["| 合计 | " + " | ".join(f"{sum(c.values()):,}" for c in counts) + " |", "",
              "同一组按表中从上到下首个适用分类计一次。目标按目录记录计，可能含同名核或封装。"
              f"同一代码可有不同入口和页长。{mixed} 个指纹跨越多个分类，支持判定始终以具体 Bank 为准。", "",
              f"静态扫描 {len(scans)} 份代码（含调试专用代码）。Unicorn 采样覆盖 "
              f"{len(sampled.intersection(algorithms))}/{len(algorithms)} 个下载指纹，"
              f"共 {len(traces)} 种调用环境，其中 {sum('skip' in t for t in traces)} 种跳过。"
              f"入口调用 {sum(outcomes.values()):,} 次，返回 {outcomes['return']:,} 次（含错误码），"
              f"达到指令上限 {outcomes['budget']:,} 次，异常或离开代码区 "
              f"{outcomes['fault'] + outcomes['outside']:,} 次。", "",
              f"Init 与 UnInit 配对成功返回 {paired} 次。{residue} 种调用环境在清理后仍有非零的模拟寄存器。"
              "模拟页没有真实外设语义，这些记录只用来定位需要核对的寄存器。", "",
              f"替代组中，{replacements['approved-substitute']} 条绑定已有调试专用算法。"
              f"{len(watches):,} 条命中看门狗配置写入规则（{len(group(watches, 'fingerprint'))} 个指纹），"
              f"{replacements['missing-uninit']} 条缺少 UnInit。后两类均需重新审查或提供替代实现。", "",
              "## 各厂商覆盖", "",
              "| 厂商 | 可烧录目标 | 可用调试目标 | 覆盖率 | 需保护 | 需替代 | 暂不支持 |",
              "|---|---:|---:|---:|---:|---:|---:|"]
    for vendor, bindings in sorted(group(rows, "vendor").items(), key=lambda item: -len(group(item[1], "index"))):
        targets = group(bindings, "index")
        active = len(set(targets).intersection(group_enabled))
        totals = aggregate(targets)
        lines.append(f"| {vendor} | {len(targets):,} | {active:,} | {active/len(targets):.2%} | "
                     f"{totals[GUARD]:,} | {totals[REPLACE]:,} | {totals[BLOCKED]:,} |")
    lines += ["", "调试覆盖包含替代算法及 NVMC 直写，后三列按原下载算法分类，不能与调试目标数相加。", "",
              "## 优先复核的候选算法", "",
              "按尚未覆盖的目标记录数排序。同一目标可能涉及多个算法，数量不可相加。", "",
              "| 示例型号 | 算法指纹前缀 | 目标记录 | 主要检查项 |", "|---|---|---:|---|"]
    remaining = group([r for r in rows if r["class"] == GUARD and r["index"] not in group_enabled],
                      "fingerprint")
    for fingerprint, bindings in sorted(remaining.items(), key=lambda pair: (-len(group(pair[1], "index")), pair[0]))[:10]:
        tasks = sorted({v for r in bindings for v in r["reason"].split(",")})
        lines.append(f"| {bindings[0]['device']} | `{fingerprint[:12]}` | {len(group(bindings, 'index'))} | {', '.join(tasks)} |")
    lines += ["", "[算法清单](algorithms.tsv) · [逐 Bank 清单](banks.tsv) · [候选描述与采样证据](candidates.json) · "
              "[方法、限制与复现步骤](../cortex-debug-flash.md#批量算法分析)", ""]
    (out / "README.md").write_text("\n".join(lines))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / "docs/flm-audit")
    parser.add_argument("--check", action="store_true", help="fail if the published inventory differs")
    args = parser.parse_args()
    with TemporaryDirectory() as temp:
        subprocess.run(["cargo", "test", "--locked", "--manifest-path", "src-tauri/Cargo.toml",
                        "--lib", "cortex_patch::flm_audit::export_flm_catalog", "--", "--ignored", "--exact"],
                       cwd=ROOT, env={**os.environ, "PROBEX_FLM_EXPORT": temp}, check=True)
        destination = Path(temp) / "report" if args.check else args.out
        report(destination, *inventory(Path(temp), json.loads(CONFIG.read_text())))
        if args.check:
            for generated in destination.iterdir():
                if generated.read_bytes() != (args.out / generated.name).read_bytes():
                    raise SystemExit(f"Stale FLM audit: {generated.name}")
        print((destination / "README.md").read_text().splitlines()[2])


if __name__ == "__main__":
    main()
