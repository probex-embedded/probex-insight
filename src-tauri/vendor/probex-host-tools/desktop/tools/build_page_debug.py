# SPDX-License-Identifier: BSD-3-Clause
"""Compile reviewed page profiles, matching only exact catalog and manual IDs."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import subprocess
import zipfile

from build_stm32_sector_debug import (CRATE, MANIFEST, TOOLS, build_native_loader,
                                      encode_manifest, fingerprint, read_json)

ASSETS = TOOLS.parent / "assets"
PROFILES = TOOLS / "page-debug-profiles.json"
IDS = TOOLS / "page-debug-ids.tsv"


def extract(text, family):
    rows = []
    for hi, lo, name, size in re.findall(
            r"0x([\da-fA-F]{4})_?([\da-fA-F]{4})\s+(AT32F[\w-]+)\s+(\d+)\s*KB", text):
        if not name.startswith(family):
            raise ValueError(name)
        rows.append((name, int(hi + lo, 16), int(size)))
    if not rows:
        raise ValueError(f"Missing PID table for {family}")
    return rows


def manual_rows(profiles, directory):
    if not directory:
        return IDS.read_bytes()
    lines = ["device\tpid\tkib"]
    for family, p in profiles.items():
        if "series" not in p:
            continue
        pdf = directory / (family + ".pdf")
        if hashlib.sha256(pdf.read_bytes()).hexdigest() != p["sha256"]:
            raise ValueError(f"Unreviewed revision of {pdf}")
        text = subprocess.check_output(["pdftotext", "-layout", pdf, "-"], text=True)
        lines.extend(f"{n}\t{pid:#010x}\t{k}" for n, pid, k in extract(text, family))
    return ("\n".join(lines) + "\n").encode()


def catalog():
    with zipfile.ZipFile(ASSETS / "programmer-catalog.zip") as z:
        for item in json.loads(z.read("devices.json")):
            d = item["device"]
            if d["vendor"] == "ArteryTek" or (d["banks"] and
                    d["vendor"] == "NXP" and d["name"].startswith(("MK", "K32"))):
                yield d["name"], d
    for item in json.loads((ASSETS / "pyocd-devices.json").read_bytes()):
        if item["vendor"] == "NXP" and item["model"].startswith(("MK", "K32")):
            yield item["model"], item


def eligible(d, family, kib, offset):
    if not d or d.get("ap", 0) != 0:
        return False
    if offset:
        return (d.get("size") == kib * 1024 and d["core"] == "Cortex-M0+" and d["start"] == 0 and d["erased"] == 255
                and d["source"] == f'target_{d["model"]}.py' and d["regions"] == [[0, 1024]]
                and d["ram_start"] == 0x20000000 - offset and d["ram_size"] >= offset + 4096)
    if d["family"] != family or d["core"] != "Cortex-M4" or d["processor"] or len(d["banks"]) != 1:
        return False
    b = d["banks"][0]
    return (b["origin"] == {"Bundled": "Inventory"} and b["default"] and not b["setup"]
            and b["loader"].startswith("dfp/") and b["start"] == 0x08000000
            and b["size"] == kib * 1024 and b["ram"] and b["ram"]["start"] == 0x20000000
            and b["ram"]["size"] >= 4096)


def candidates(profiles, ids):
    seen = set()
    for row in ids.decode().splitlines()[1:]:
        name, pid, size = row.split()
        code, kib = int(pid, 16), int(size)
        if name in seen or code in seen:
            raise ValueError(f"Duplicate PID or device {row}")
        seen.update([name, code])
        family, = [f for f in profiles if name.startswith(f)]
        p = profiles[family]
        if hex(code >> 16) not in p["series"]:
            raise ValueError(row)
        unit, = [int(u) for u, sizes in p["sectors"].items() if kib in sizes]
        yield family, name, code, kib, unit, int(p["tag"], 16) | (code & 4095)
    for family, p in profiles.items():
        if "sdid" in p:
            part = int(p["sdid"], 16)
            yield family, f'M{family}Z{p["kib"]}xxx4', part << 16, p["kib"], 1024, part


def verify_table(profiles, ids):
    # A partial PDF extraction must not silently drop previously reviewed SKUs.
    for family, p in profiles.items():
        if "series" in p:
            table = b"".join(row for row in ids.splitlines(True) if row.startswith(family.encode()))
            digest = hashlib.sha256(table).hexdigest()
            if not table or digest != p.get("pidSha256"):
                raise ValueError(f"Review PID table for {family} before updating pidSha256: {digest}")


def generate(profiles, ids):
    verify_table(profiles, ids)
    entries = list(catalog())
    targets = dict(entries)
    counts = Counter(n for n, _ in entries)
    manifest = read_json(MANIFEST)
    result = {IDS: ids}
    rows, algorithms, bindings, guards = [], {}, [], []
    status = {n: ("-", "unreviewed controller or identity") for n in targets}
    for name, d in entries:
        match = re.fullmatch(r"MKL\d+Z(\d+)xxx\d+", name)
        if match and "size" in d and int(match[1])*1024 != d["size"]:
            status[name] = ("-", "model capacity differs from catalog")
        for bank in d.get("banks", []):
            match = re.match(r"MK_P(\d+)_", bank["name"])
            if match and int(match[1])*1024 != bank["size"]:
                status[name] = ("-", "loader capacity differs from bank")
    admitted = []
    for family, name, code, kib, unit, tag in candidates(profiles, ids):
        p = profiles[family]
        offset = p.get("ramOffset", 0)
        if counts[name] != 1 or not eligible(targets[name], family, kib, offset):
            status[name] = ("-", "missing, ambiguous or incompatible catalog entry")
            continue
        admitted.append((family, name, code, kib, unit, tag))

    for family, name, code, kib, unit, tag in admitted:
        p = profiles[family]
        offset = p.get("ramOffset", 0)
        if offset:
            alg, label, ctrl = family.lower(), f"{family}-{kib}", "ftfa"
            params = dict(SIM_ID=code, SIM_DENSITY={128: 7, 256: 9}[kib] << 24)
        else:
            sizes = p["sectors"][str(unit)]
            if (unit not in (1024, 2048) or not p["series"]
                    or not set(sizes) <= {16, 32, 64, 128, 256}
                    or sizes != [1 << i for i in range(min(sizes).bit_length()-1, max(sizes).bit_length())]):
                raise ValueError(f"Invalid sector geometry {family}")
            alg = f"at{family[5:]}-{unit // 1024}"
            label = f"{family}-{unit // 1024}K"
            ctrl = "slib-lpm" if p["lpm"] else "slib-page"
            # Guard the RAM driver independently of the host registry.
            pairs = [f"(pid == {pid:#x}u && kib == {size}u)"
                     for f, _, pid, size, sector, _ in admitted if (f, sector) == (family, unit)]
            params = dict(AT32_PAGE="(" + " || ".join(pairs) + ")", SECTOR=unit,
                          PRESERVE=131072 if p["lpm"] else 0)
        if alg not in algorithms:
            path = ASSETS / "page-debug" / f"ProbeX-{label}.FLM"
            data = build_native_loader("arm-none-eabi-gcc", "cortex-m0plus" if offset else "cortex-m4",
                                       "ftfa-debug" if offset else "stm32f0-debug", {
                "FLASH_NAME": f'"ProbeX-{label}"', "FLASH_SIZE": (kib if offset else max(sizes))*1024,
                **params}, ["-Wall", "-Wextra", "-Werror"])
            result[path] = data
            bindings.append(f'        "{alg}" => include_bytes!("../../../desktop/assets/page-debug/{path.name}"),')
            algorithms[alg] = dict(name=alg, controller=ctrl, core="M0Plus" if offset else "M4",
                regions=[[0, unit]], substitute="Ftfa" if offset else "SlibPage",
                loaderPrefix=targets[name]["source"] if offset else "dfp/",
                **({"ramBase": hex(0x20000000-offset)} if offset else {}),
                workspace=[offset, 4096, 1024], fingerprint=fingerprint(data, 256))
        status[name] = (alg, hex(tag))
        guards.append(f'        ("{alg}", "{ctrl}", ("{name}", {tag:#x}, {code:#x}), {kib}, {unit}, {str(p.get("lpm",False)).lower()})')
        rows.append(dict(part=hex(tag), algorithm=alg, code=hex(code),
                         mask="0xffff0070" if offset else "0xffffffff",
                         variants=[dict(prefixes=[name], kib=[[kib, 0]])],
                         identity="sim-kl" if offset else "at-main", source="pyocd" if offset else "inventory"))
    existing = {int(d["part"], 16) for d in manifest["devices"]
                if d["source"] not in ("inventory", "pyocd")}
    tags = {int(r["part"], 16) for r in rows}
    if len(tags) != len(rows) or not tags or tags & existing or min(tags) <= 0 or max(tags) > 65535:
        raise ValueError("Missing or ambiguous page identities")
    referenced = {r["algorithm"] for r in rows}
    if len(referenced) != sum(len(p.get("sectors", [1])) for p in profiles.values()):
        raise ValueError("A reviewed algorithm has no matching catalog entry")
    header = "// SPDX-License-Identifier: BSD-3-Clause\n"
    result[CRATE/"src/debug_page_assets.rs"] = (header +
        "fn page_asset(name: &str) -> Option<&'static [u8]> {\n    Some(match name {\n" +
        "\n".join(bindings) + "\n        _ => return None,\n    })\n}\n").encode()
    result[CRATE/"src/debug_page_ids.rs"] = (header +
        "fn page_identity(name: &str, controller: &str, device: (&str, u16, u32), kib: u16, unit: u32, lpm: bool) -> bool {\n" +
        "    matches!((name, controller, device, kib, unit, lpm),\n" + "\n        | ".join(g.strip() for g in guards) +
        "\n    )\n}\n").encode()
    for path, data in result.items():
        if path.suffix == ".rs":
            result[path] = subprocess.run(["rustfmt", "--emit", "stdout"], input=data,
                                          stdout=subprocess.PIPE, check=True).stdout
    owned = {a["name"] for a in manifest["algorithms"] if a["controller"] in ("ftfa","slib-page","slib-lpm")}
    for key, field, new in [("algorithms","name",list(algorithms.values())), ("devices","algorithm",rows)]:
        old = manifest[key]
        index = next(i for i, a in enumerate(old) if a[field] in owned)
        manifest[key] = old[:index] + new + [a for a in old[index:] if a[field] not in owned]
    result[MANIFEST] = encode_manifest(manifest)
    result[TOOLS/"page-debug-review.tsv"] = ("device\talgorithm\tpart_or_reason\n" +
        "".join(f"{n}\t{status[n][0]}\t{status[n][1]}\n" for n in sorted(status))).encode()
    print("Page profiles", dict(Counter(r["algorithm"] for r in rows)))
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--manual-dir", type=Path)
    args = parser.parse_args()
    profiles = read_json(PROFILES)
    for path, data in generate(profiles, manual_rows(profiles, args.manual_dir)).items():
        if args.check:
            if not path.exists() or path.read_bytes() != data:
                raise ValueError(f"Stale {path}")
        else:
            path.write_bytes(data)
