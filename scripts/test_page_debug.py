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
                page.manual_rows({"AT32F421": {"series": [], "sha256": "wrong"}}, directory)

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
                list(page.candidates(profiles, b"header\n" + row + bad))

    def test_wrong_bank_and_workspace(self):
        devices = dict(page.catalog())
        kl = devices["MKL46Z256xxx4"]
        self.assertTrue(page.eligible(kl, "KL46", 256, 8192))
        for change in [dict(size=131072), dict(regions=[[0, 2048]]), dict(ram_size=8192),
                       dict(source="target_MKL25Z128xxx4.py")]:
            self.assertFalse(page.eligible({**kl, **change}, "KL46", 256, 8192))
        at = devices["AT32F421C8T7"]
        self.assertTrue(page.eligible(at, "AT32F421", 64, 0))
        for change in [dict(ap=1), dict(banks=at["banks"]*2), dict(core="Cortex-M0")]:
            self.assertFalse(page.eligible({**at, **change}, "AT32F421", 64, 0))


if __name__ == "__main__":
    unittest.main()
