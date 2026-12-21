# SPDX-License-Identifier: BSD-3-Clause
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src-tauri/vendor/probex-host-tools/desktop/tools"))
import build_page_debug as page


class PageTests(unittest.TestCase):
    def test_manual(self):
        self.assertEqual(page.extract("0x5009_2106 AT32F425C8T7 64 KB", "AT32F425"),
                         [("AT32F425C8T7", 0x50092106, 64)])
        with self.assertRaises(ValueError):
            page.extract("0x50092106 AT32F425C8T7 64KB", "AT32F421")
        with TemporaryDirectory() as work:
            directory = Path(work)
            (directory / "AT32F421.pdf").write_bytes(b"wrong revision")
            with self.assertRaises(ValueError):
                page.manual_rows({"AT32F421": {"classes": {}, "sha256": "wrong"}}, directory)

    def test_incomplete_or_modified_offline_table(self):
        profiles = page.read_json(page.PROFILES)
        ids = page.IDS.read_bytes()
        page.verify_table(profiles, ids)
        for changed in (ids[:ids.rfind(b"\n", 0, -1)], ids.replace(b"50020100", b"50020150")):
            with self.assertRaises(ValueError):
                page.verify_table(profiles, changed)

    def test_invalid_pid(self):
        profiles = page.read_json(page.PROFILES)
        row = b"AT32F425C8T7\t0x50092106\t64\n"
        for bad in [row, row.replace(b"C8", b"K8"), row.replace(b"5009", b"5002"),
                    row.replace(b"64", b"128")]:
            with self.assertRaises(ValueError):
                page.verify_samples(profiles, b"header\n" + row + bad)

    def test_layouts_are_independent_of_package_inventory(self):
        profiles = page.read_json(page.PROFILES)
        profiles.update({k: v for k, v in page.KINETIS.items() if "sdid" in v})
        layouts = list(page.layouts(profiles))
        self.assertEqual(sum(f == "AT32F415" for f, *_ in layouts), 2)
        self.assertEqual(sum(f == "K32L2B11" for f, *_ in layouts), 1)
        self.assertTrue(all(prefix == family or prefix == "M" + family + "Z"
                            for family, prefix, *_ in layouts))
        # An extra manual example has no effect on the controller definition.
        page.verify_samples(profiles, b"header\nAT32F425NEW\t0x500921fa\t64\n")
        self.assertEqual(layouts, list(page.layouts(profiles)))

    def test_unmapped_capacity_or_unmasked_class(self):
        for bad in ({"64": "0x50092000"}, {"64": "0x50092123", "32": "0x50092000"}):
            profiles = page.read_json(page.PROFILES)
            profiles["AT32F425"]["classes"] = bad
            with self.assertRaises(ValueError):
                list(page.layouts(profiles))


if __name__ == "__main__":
    unittest.main()
