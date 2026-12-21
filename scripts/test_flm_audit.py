# SPDX-License-Identifier: BSD-3-Clause
"""Run with python3 -B scripts/test_flm_audit.py after generating the inventory."""
import csv
import json
import unittest
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

from audit_flm import CONFIG, ROOT, classify, key_for, matching_rules
from flm_probe import emulate, static_scan

OUT = ROOT / "docs/flm-audit"


def table(path):
    with path.open() as stream:
        return list(csv.DictReader(stream, delimiter="\t"))


class ProbeTests(unittest.TestCase):
    def setUp(self):
        self.image = dict(entries=dict(init=0, uninit=8, erase=8, program=8, check=None),
                          static=0, header=None, fixed=False, pinned=False, page=64, alignment=4,
                          regions=[[0, 1024]], fingerprint="example",
                          layout=dict(code=0x20000100, sp=0x20000100, buffer=0x20000200,
                                      ram=dict(start=0x20000000, size=1024)))

    def test_thumb_literal_store_and_cleanup_share_state(self):
        # ldr r1,[pc,#8]; movs r0,#1; str r0,[r1]; movs r0,#0; movs r0,#0; bx lr
        code = bytes.fromhex("0249 0120 0860 0020 0020 7047 00000040")
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "sample"
            path.write_bytes(code)
            self.assertIn("0x40000000", static_scan(path)["possibleMmio"])
        trace = emulate(code, self.image, "Cortex-M3", 0x08000000)
        self.assertEqual(trace["calls"]["initCleanup"], "return-0")
        self.assertEqual(trace["nonzeroAfterCleanup"]["initCleanup"], ["0x40000000"])
        self.assertIn(["init", "0x1"], trace["stores"]["0x40000000"])

    def test_loop_fault_and_unknown_cpu_do_not_pass(self):
        code = bytes.fromhex("fee7 0000 0000 0000 00de")
        trace = emulate(code, self.image, "Cortex-M23", 0x08000000, budget=32)
        self.assertEqual(trace["calls"]["init"], "budget")
        self.assertTrue(trace["calls"]["program"].startswith("fault-"))
        self.assertTrue(trace["approximate"])
        self.assertEqual(emulate(code, self.image, "unknown", 0)["skip"], "cpu")

    def test_geometry_and_core_split_samples(self):
        row = {"core": "Cortex-M3", "base": 0x08000000}
        key = key_for(row, self.image)
        self.assertNotEqual(key, key_for(dict(row, core="Cortex-M0"), self.image))
        self.assertNotEqual(key, key_for(row, dict(self.image, regions=[[0, 2048]])))

    def test_rule_requires_all_writes_in_one_call_and_vendor(self):
        rules = [{"vendor": "test", "name": "risk", "calls": ["init"], "writes": {"a": "1", "b": "2"}}]
        trace = {"stores": {"a": [["init", "1"]], "b": [["erase", "2"]]}}
        self.assertFalse(list(matching_rules("test", trace, rules)))
        trace["stores"]["b"].append(["init", "2"])
        self.assertFalse(list(matching_rules("other", trace, rules)))
        self.assertEqual(list(matching_rules("test", trace, rules)), ["risk"])

    def test_clean_emulation_cannot_authorize_a_binding(self):
        row = dict(vendor="test", core="Cortex-M3", debug=None, board=False, ap=0, processor=None,
                   ownership="unspecified", physical=0x08000000, base=0x08000000, script=False, setup=False)
        image = dict(self.image, external=False, erased=255)
        def status():
            return classify(row, image, {"calls": {"init": "return-0"}}, {"possibleInstructions": []}, [])[0]
        self.assertEqual(status(), "guard")
        row["ap"] = 1
        self.assertEqual(status(), "unsupported")
        image["entries"]["uninit"] = None
        self.assertEqual(status(), "replace")


class InventoryTests(unittest.TestCase):
    def test_all_catalog_bindings_and_approvals_match(self):
        baseline = table(ROOT / "docs/cortex-debug-flash.tsv")
        rows = table(OUT / "banks.tsv")
        evidence = json.loads((OUT / "candidates.json").read_text())
        algorithms = table(OUT / "algorithms.tsv")
        approved = {a["name"]: a["fingerprint"] for a in json.loads(CONFIG.read_text())["algorithms"]}
        profiles = {str(p["id"]): p for p in evidence["profiles"]}
        actual, expected = Counter(), Counter()
        for row in baseline:
            expected[row["vendor"], row["device"], row["bank"], row["start"], row["bytes"], row["code_sha256"]] += 1
        for row in rows:
            p = profiles[row["download"]]
            actual[row["vendor"], row["device"], row["name"], row["base"], row["size"], p["sha"]] += 1
            self.assertEqual(p["fingerprint"], row["fingerprint"])
            self.assertIn(p["sha"], evidence["static"])
            self.assertTrue(p["observation"]["calls"])
            self.assertIsNone(p["candidate"]["controller"])
            if row["debug"]:
                debug = profiles[row["debug"]]
                self.assertEqual(approved[row["approved"]], debug["fingerprint"])
                self.assertEqual(row["class"] == "direct", p["fingerprint"] == debug["fingerprint"])
            else:
                self.assertNotEqual(row["class"], "direct")
        self.assertEqual(expected, actual)
        self.assertEqual({a["fingerprint"] for a in algorithms}, {r["fingerprint"] for r in rows})
        self.assertEqual(len({r["index"] for r in rows}), 7192)
        pages = {r["device"] for r in table(ROOT / "src-tauri/vendor/probex-host-tools/desktop/tools/page-debug-review.tsv")
                 if r["algorithm"] != "-"}
        self.assertEqual(pages, {r["device"] for r in rows if r["path"] == "substitute"
                                 and r["vendor"] in ("NXP", "ArteryTek")})
        self.assertEqual(Counter(r["path"] for r in rows if r["path"] != "-"),
                         {"flm": 221, "substitute": 791 + len(pages), "nvmc": 4})
        self.assertEqual(len({r["index"] for r in rows if r["path"] != "-"}), 1016 + len(pages))
        self.assertEqual({r["class"] for r in rows}, {"direct", "guard", "replace", "unsupported"})


if __name__ == "__main__":
    unittest.main()
