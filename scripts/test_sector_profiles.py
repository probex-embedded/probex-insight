# SPDX-License-Identifier: BSD-3-Clause
"""Check sector generation independently of the compiler and target hardware."""
import csv
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ROOT / "src-tauri/vendor/probex-host-tools/desktop/tools"
sys.path.insert(0, str(TOOLS))
import build_stm32_sector_debug as builder

PROFILES = builder.read_json(TOOLS / "stm32-sector-debug/profiles.json")


class ProfileTests(unittest.TestCase):
    def test_duplicate_keys_rejected_at_any_depth(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "test.json"
            path.write_text('{"devices":{"0x411":{"205":[128],"205":[256]}}}')
            with self.assertRaisesRegex(ValueError, "Duplicate key"):
                builder.read_json(path)

    def test_bad_profiles_fail_before_compilation(self):
        with patch.object(builder, "build_native_loader") as compiler:
            for change in [
                {"unknown": 1}, {"loader": "STM32"}, {"core": "M4"}, {"unitKiB": 16.0},
                {"devices": {"0x411": {"407": [256]}}},
                {"devices": {"0x411": {"205": [True]}}},
                {"devices": {"0x411": {"205": [128, 128]}}},
                {"devices": {"0x411": {"205": [192]}}},
                {"devices": {"0x411": {"205": [1536]}}},
                {"devices": {"0x411": {"205": [128]}, "0x413": {"205": [128]}}},
                {"devices": {"0x410": {"205": [128]}}},  # reserved by a page driver
            ]:
                with self.subTest(change=change), self.assertRaises(ValueError):
                    builder.generate([{**PROFILES[0], **change}])
            compiler.assert_not_called()

    def test_capacity_must_end_on_an_erase_boundary(self):
        for model, sizes in [("745", [384]), ("722", [512])]:
            profile = deepcopy(next(p for p in PROFILES if p["name"] == "f7"))
            profile["devices"] = {"0x449": {model: sizes}}
            with self.assertRaises(ValueError):
                builder.validate([profile], [])

    def test_managed_layouts_cannot_use_legacy_drivers_or_partial_banks(self):
        for name, model, kib in [
            ("f4", "429", 1024), ("f4", "469", 512), ("f7", "767", 1024),
            ("f42", "429", 1536), ("f76", "767", 512), ("f76", "767", 1536),
        ]:
            profile = deepcopy(next(p for p in PROFILES if p["name"] == name))
            profile["devices"] = {"0x419": {model: [kib]}}
            with self.subTest(name=name, model=model, kib=kib), self.assertRaises(ValueError):
                builder.validate([profile], [])

    def test_all_model_capacity_pairs_are_reviewed(self):
        # The manifest and FLM are generated together. Use the independently
        # checked catalog snapshot to detect a swapped ID or unused approval.
        builder.validate(PROFILES, [])
        selectors = {(model, kib): part for profile in PROFILES
                     for part, models in profile["devices"].items()
                     for model, sizes in models.items() for kib in sizes}
        with (ROOT / "docs/stm32-sector-admission.tsv").open() as stream:
            rows = list(csv.DictReader(stream, delimiter="\t"))
        self.assertEqual(len(rows), 602)
        observed = set()
        for row in rows:
            key = (row["device"][6:9], int(row["KiB"]))
            if row["decision"] == "admitted":
                self.assertEqual(selectors[key], row["part"], row["device"])
                observed.add(key)
            else:
                self.assertNotIn(key, selectors, row["device"])
        # Previously admitted F401 and F746 are outside the expansion snapshot.
        observed.update({("401", n) for n in (128, 256, 384, 512)})
        observed.update({("746", n) for n in (512, 1024)})
        self.assertEqual(observed, set(selectors))


if __name__ == "__main__":
    unittest.main()
