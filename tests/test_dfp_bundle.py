# SPDX-License-Identifier: BSD-3-Clause
"""Audit the shipped resource archive without a network or vendor pack cache."""
import csv
import hashlib
import json
from pathlib import Path
import runpy
import unittest
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
REVIEW = ROOT / "scripts/dfp-review"
BUNDLE = ROOT / "src-tauri/vendor/probex-host-tools/desktop/assets/programmer-catalog.zip"


def rows(name):
    with (REVIEW / name).open(encoding="utf-8") as source:
        return list(csv.DictReader(source, delimiter="\t"))


class ReviewedFlashTests(unittest.TestCase):
    def test_license_and_source_substitution(self):
        check = runpy.run_path(str(ROOT / "scripts/bundle-dfp.py"))["validate_notice"]
        notice = (ROOT / "public/dfp-flash-NOTICE.txt").read_bytes()
        assets = rows("loaders.tsv")
        check(notice, assets)
        with self.assertRaisesRegex(ValueError, "licenses"):
            check(notice.split(b"023 ADuCM410.FLM |")[0], assets)
        assets[0]["source"] = "NXP"
        with self.assertRaisesRegex(ValueError, "source"):
            check(notice, assets)

    def test_reviewed_assets_and_sources(self):
        packs = {p["id"]: p for p in rows("packs.tsv")}
        assets = rows("loaders.tsv")
        sources = {(a["id"], a["sha256"]) for a in assets if a["source"] == a["id"]}
        with ZipFile(BUNDLE) as archive:
            self.assertEqual(len(archive.namelist()), len(set(archive.namelist())))
            notice = archive.read("licenses/dfp-review/NOTICE.txt")
            self.assertEqual(notice, (ROOT / "public/dfp-flash-NOTICE.txt").read_bytes())
            for a in assets:
                self.assertIn(a["id"], packs)
                self.assertIn(a["sha256"].encode(), notice)
                self.assertEqual(hashlib.sha256(archive.read(a["asset"])).hexdigest(), a["sha256"])
                if a["source"] == "NXP":
                    self.assertTrue(a["asset"].startswith("algorithms/Nxp/mcux-devices-kinetis/"))
                else:
                    self.assertIn((a["source"], a["sha256"]), sources)
            self.assertEqual(
                {n for n in archive.namelist() if n.startswith("algorithms/Inventory/dfp/") and n.endswith(".flm")},
                {a["asset"] for a in assets if a["source"] != "NXP"},
            )

    def test_exact_bindings_and_work_ram(self):
        packs = {p["url"]: p for p in rows("packs.tsv")}
        assets = {(a["id"], a["asset"]): a["sha256"] for a in rows("loaders.tsv")}
        groups = {p["id"]: [] for p in packs.values()}
        with ZipFile(BUNDLE) as archive:
            for record in json.loads(archive.read("devices.json")):
                device = record["device"]
                pack = packs.get(device.get("pack_url"))
                if not pack or not device["banks"]:
                    continue
                bank, = device["banks"]
                self.assertIsNone(record["script"])
                asset = "algorithms/" + bank["origin"]["Bundled"] + "/" + bank["loader"]
                digest = assets[pack["id"], asset]
                groups[pack["id"]].append([
                    device["vendor"], device["name"], device["core"], device["processor"] or "",
                    str(device["ap"]), bank["name"], digest, bank["start"], bank["size"],
                    bank["ram"]["start"], bank["ram"]["size"],
                ])
        for pack in packs.values():
            bindings = groups[pack["id"]]
            self.assertEqual(len(bindings), int(pack["count"]), pack["id"])
            encoded = json.dumps(sorted(bindings), separators=(",", ":")).encode()
            self.assertEqual(hashlib.sha256(encoded).hexdigest(), pack["bindings_sha256"], pack["id"])


if __name__ == "__main__":
    unittest.main()
