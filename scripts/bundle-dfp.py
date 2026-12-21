# SPDX-License-Identifier: BSD-3-Clause
"""Install a reviewed script-free DFP using Desktop's parser and existing inventory."""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import subprocess
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "src-tauri/vendor/probex-host-tools/desktop/assets"
BUNDLE = ASSETS / "programmer-catalog.zip"
# Only add packs after reviewing all algorithms, memory mappings and license scope.
STM32G5 = "01c2ef9c1080e9cb2e50f10e18335899a4d874e3bf62567491e03e0ecae1d2c9"
PACKS = {
    STM32G5: (
        "https://developer.st.com/st-pack-server/api/v1/pack/STMicroelectronics.stm32g5xx_dfp.2.0.0.pack",
        401, "LICENSE.md",
    ),
    "a09d5338ffa205319d7fe5e4e037d9efa4526fcf9e637e3d4504cb5e9330b497": (
        "https://developer.st.com/st-pack-server/api/v1/pack/STMicroelectronics.stm32h7pxx_dfp.2.0.0.pack",
        58, "LICENSE.md",
    ),
}


def key(device):
    return tuple(device[k] for k in ("vendor", "name", "core", "processor", "ap"))


def stm32g5_views(device):
    normal, secure = sorted(device["banks"], key=lambda bank: bank["start"])
    size = normal["size"]
    if (device["core"] != "Cortex-M33" or device["ap"] != 1
            or normal["loader"] != secure["loader"]
            or device["flash_aliases"] != [[{"start": 0x0C000000, "size": size}, 0x08000000]]
            or normal["ram"]["size"] != secure["ram"]["size"]):
        raise ValueError(f"Unexpected STM32G5 alias mapping for {key(device)}")
    for bank, start, ram, owner in (
        (normal, 0x08000000, 0x20000000, "disabled-or-non-secure"),
        (secure, 0x0C000000, 0x30000000, "secure"),
    ):
        region = {"start": start, "size": size}
        flash, = (f for f in device["dfp_flash"] if f["region"] == region)
        if (bank["start"] != start or bank["size"] != size or bank["ram"]["start"] != ram
                or bank["ram"] not in device["ram_regions"]):
            raise ValueError(f"Unexpected STM32G5 work area for {key(device)}")
        bank["ownership"] = flash["ownership"] = owner


def install(path):
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest not in PACKS:
        raise ValueError(f"Unreviewed DFP SHA-256 {digest}")
    url, count, license_path = PACKS[digest]
    devices = json.loads(subprocess.check_output([
        "cargo", "run", "--locked", "--manifest-path", "src-tauri/Cargo.toml",
        "--example", "dfp_devices", "--", path.resolve(),
    ], cwd=ROOT))
    pending = {key(d): d for d in devices}
    if len(devices) != count or len(pending) != count:
        raise ValueError("DFP device set changed")
    name = url.rsplit("/", 1)[1]
    with ZipFile(path) as pack:
        license_text = pack.read(license_path)
        additions = {f"licenses/{name}/{license_path}": license_text}
        for device in devices:
            if digest == STM32G5:
                stm32g5_views(device)
            elif len(device["banks"]) != 1:
                raise ValueError(f"Unexpected banks for {key(device)}")
            for bank in device["banks"]:
                image = pack.read(bank["loader"])
                loader = "dfp/" + hashlib.sha256(image).hexdigest() + Path(bank["loader"]).suffix
                additions["algorithms/Inventory/" + loader] = image
                bank.update(loader=loader, origin={"Bundled": "Inventory"})
            device["pack_url"] = url

    with ZipFile(BUNDLE) as src:
        records = json.loads(src.read("devices.json"))
        for record in records:
            old = record["device"]
            if old.get("pack_url") != url:
                continue
            device = pending.pop(key(old))
            if record["script"] or (old["banks"] and old != device):
                raise ValueError(f"Conflicting inventory for {key(old)}")
            record["device"] = device
        if pending:
            raise ValueError(f"Unmatched device keys {list(pending)}")
    write_bundle(records, additions)
    notice = ROOT / "public" / (name + ".LICENSE.md")
    notice.write_bytes(url.encode() + b"\n\n" + license_text)


def write_bundle(records, additions):
    with ZipFile(BUNDLE) as src:
        temp = BUNDLE.with_suffix(".zip.tmp")
        with ZipFile(temp, "w") as dst:
            for entry in src.infolist():
                data = src.read(entry)
                if entry.filename == "devices.json":
                    data = json.dumps(records, ensure_ascii=False, separators=(",", ":")).encode()
                elif (entry.filename == "licenses/dfp-review/NOTICE.txt" and entry.filename in additions
                      and hashlib.sha256(data).hexdigest() == "947b641e40bc61913794f31a0bd4d902401553913ae022174be97789c9fdd417"):
                    data = additions.pop(entry.filename)
                elif entry.filename in additions and additions.pop(entry.filename) != data:
                    raise ValueError(f"Conflicting asset {entry.filename}")
                dst.writestr(entry, data)
            for filename, data in additions.items():
                dst.writestr(ZipInfo(filename), data, compress_type=ZIP_DEFLATED)
    temp.replace(BUNDLE)


def reviewed(name):
    path = ROOT / "scripts/dfp-review" / name
    with path.open(encoding="utf-8") as stream:
        return list(csv.DictReader(stream, delimiter="\t"))


def build_reader():
    output = subprocess.check_output([
        "cargo", "build", "--locked", "--manifest-path", "src-tauri/Cargo.toml",
        "--example", "dfp_devices", "--message-format=json",
    ], cwd=ROOT)
    return next(msg["executable"] for line in output.splitlines()
                if (msg := json.loads(line)).get("executable")
                and msg["target"]["name"] == "dfp_devices")


def bind_pack(reader, folder, pack, loaders, records, src, additions):
    url = pack["url"]
    path = folder / url.rsplit("/", 1)[1]
    if not path.exists():
        path = folder / (pack["id"] + ".pack")
    if hashlib.sha256(path.read_bytes()).hexdigest() != pack["sha256"]:
        raise ValueError(f"Unreviewed pack {path}")
    devices = json.loads(subprocess.check_output([
        reader, path.resolve(), *(Path(f).name for f in loaders),
    ]))
    urls = {url}
    if pack["batch"] == "09":
        urls.add("https://www.arterychip.com/download/PACK/Keil5_AT32MCU_AddOn_V2.5.6.zip")
    targets = {key(r["device"]): r for r in records if r["device"].get("pack_url") in urls}
    bindings = []
    with ZipFile(path) as archive:
        for device in devices:
            if pack["batch"] == "09":
                # Exclude user system data, boot, and external memory loaders.
                bank, = (b for b in device["banks"] if b["default"] and b["start"] == 0x08000000)
                loader = bank["loader"].strip()
                # PDSC 2.2.9 points this 448 KiB part at the 256 KiB FLM.
                if device["name"] == "AT32F437ZDT7" and loader == "Flash/AT32F437_256.FLM":
                    loader = "Flash/AT32F437_448.FLM"
                if (device["vendor"] != "ArteryTek" or device["ap"] != 0
                        or bank["ram"] not in device["ram_regions"]
                        or {"start": bank["start"], "size": bank["size"]} not in device["flash_regions"]
                        or not loader.endswith(f"_{bank['size'] // 1024}.FLM")):
                    raise ValueError(f"Unexpected internal Flash layout for {key(device)}")
                # The same RAM is declared at both family and device level.
                regions = device["ram_regions"]
                device["ram_regions"] = [r for i, r in enumerate(regions) if r not in regions[:i]]
                bank.update(loader=loader, name=Path(loader).name)
                device["banks"] = [bank]
            banks = [b for b in device["banks"] if b["loader"] in loaders]
            if not banks or key(device) not in targets:
                continue
            bank, = banks
            row = loaders[bank["loader"]]
            asset = row["asset"]
            if row["source"] == pack["id"]:
                image = archive.read(bank["loader"])
                additions.setdefault(asset, image)
            else:
                # Reuse only an independently approved binary from the named batch.
                image = additions[asset] if asset in additions else src.read(asset)
                if image != archive.read(bank["loader"]):
                    raise ValueError(f"Non-identical loader in {path}")
            if hashlib.sha256(image).hexdigest() != row["sha256"]:
                raise ValueError(f"Changed algorithm {asset}")
            if bank["setup"] or bank["board_profile"] or bank["ownership"] != "unknown":
                raise ValueError(f"Unexpected board or security settings for {key(device)}")
            bindings.append([
                device["vendor"], device["name"], device["core"], device["processor"] or "",
                str(device["ap"]), bank["name"], row["sha256"], bank["start"], bank["size"],
                bank["ram"]["start"], bank["ram"]["size"],
            ])
            _, source, loader = asset.split("/", 2)
            bank.update(loader=loader, origin={"Bundled": source})
            device.update(banks=banks, pack_url=url)
            record = targets.pop(key(device))
            old = record["device"]
            if record["script"] or (old["banks"] and old != device):
                raise ValueError(f"Conflicting target {key(device)}")
            record["device"] = device
    encoded = json.dumps(sorted(bindings), separators=(",", ":")).encode()
    if len(bindings) != int(pack["count"]) or hashlib.sha256(encoded).hexdigest() != pack["bindings_sha256"]:
        raise ValueError(f"Target, algorithm, Flash or RAM mapping changed in {path}")


def validate_notice(notice, algorithms):
    # Pin the complete terms, not just the list of algorithm digests.
    if hashlib.sha256(notice).hexdigest() != "e5c47671c8d983a3ce4a2cb393a7013c29042ec95d439f2a19d378f0974dcbb0":
        raise ValueError("Review the Flash algorithm licenses before changing NOTICE")
    lines = set(notice.splitlines())
    if any("\t".join(row.values()).encode() not in lines for row in algorithms):
        raise ValueError("Flash algorithm source or license evidence differs from NOTICE")


def install_reviewed(folder, batch):
    packs = reviewed("packs.tsv")
    algorithms = reviewed("loaders.tsv")
    reader = build_reader()
    notice = (ROOT / "public/dfp-flash-NOTICE.txt").read_bytes()
    validate_notice(notice, algorithms)
    additions = {"licenses/dfp-review/NOTICE.txt": notice}
    with ZipFile(BUNDLE) as src:
        records = json.loads(src.read("devices.json"))
        for pack in packs:
            if batch != "all" and batch != pack["batch"]:
                continue
            loaders = {a["loader"]: a for a in algorithms if a["id"] == pack["id"]}
            bind_pack(reader, folder, pack, loaders, records, src, additions)
            print(pack["batch"], pack["id"], pack["count"])
    write_bundle(records, additions)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path, help="single ST pack or directory of reviewed packs")
    parser.add_argument("--batch", choices=["05", "06", "07", "08", "09", "all"])
    args = parser.parse_args()
    if args.batch:
        install_reviewed(args.path, args.batch)
    else:
        install(args.path)
