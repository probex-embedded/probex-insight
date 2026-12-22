# SPDX-License-Identifier: BSD-3-Clause
import json
import runpy
import unittest
from pathlib import Path

catalog = runpy.run_path(str(Path(__file__).with_name('wch-catalog.py')))
generate = catalog['generate']


class CatalogTest(unittest.TestCase):
    def setUp(self):
        self.data = json.loads((catalog['DATA'] / 'sources.json').read_text())
        self.profiles = json.loads((catalog['DATA'] / 'profiles.json').read_text())

    def test_order(self):
        rows = generate(self.data, self.profiles)
        self.data['tables'].reverse()
        for table in self.data['tables']:
            table['rows'].reverse()
        self.assertEqual(rows, generate(self.data, self.profiles))

    def test_buffered_evidence(self):
        rows = generate(self.data, self.profiles)
        profiles = [r for r in rows if 'buffered' in r]
        self.assertEqual(len(profiles), 36)
        rules = json.loads((catalog['DATA']/'buffered.json').read_text())
        facts = json.loads((catalog['DATA']/'evt-facts.json').read_text())
        for r in profiles:
            p = r['buffered']
            self.assertEqual(p['gprs'], 16 if r['core']=='V2C' else 32)
            evt = facts[r['evt']]
            rule = rules[r['evt']]
            self.assertIsNone(catalog['page_profile'](r, rule, evt, []))
            for invalid in [dict(pageBytes=[64]), dict(idAddress=0),
                            dict(buffered=dict(evt['buffered'],sync=not evt['buffered']['sync']))]:
                with self.assertRaises(ValueError):
                    catalog['page_profile'](r, rule, dict(evt, **invalid), p['patterns'])

    def test_missing_table(self):
        self.data['tables'].pop()
        with self.assertRaises(ValueError):
            generate(self.data, self.profiles)

    def test_conflicting_capacity(self):
        general, wireless, _ = self.data['tables']
        names = {r[0] for r in general['rows']}
        duplicate = next(r for r in wireless['rows'] if r[0] in names)
        duplicate[2] = '1K'
        with self.assertRaisesRegex(ValueError, 'Conflicting profiles'):
            generate(self.data, self.profiles)

    def test_supplement(self):
        rows = {r['name']:r for r in generate(self.data,self.profiles) if 'gap' in r}
        self.assertEqual(len(rows),6)
        for name,row in rows.items():
            self.assertFalse({'shared','fast','isp','halfword','buffered'} & row.keys())
        all_rows = {r['name']:r for r in generate(self.data,self.profiles)}
        self.assertEqual(rows['CH32M006']['wire'],'both')
        for name in ('CH595','CH596'):
            self.assertEqual(all_rows[name]['isp']['sector'],2048)
        for name in ('CH586','CH587'):
            self.assertEqual(all_rows[name]['isp']['codeKB'],448)
        self.profiles['wires']['RVSWD'].append('CH32M006')
        with self.assertRaisesRegex(ValueError,'link conflict'):
            generate(self.data,self.profiles)

    def test_unknown_index_product(self):
        self.data['overview']['labels'].append('CH999')
        with self.assertRaisesRegex(ValueError, 'Unmatched overview'):
            generate(self.data, self.profiles)


if __name__ == '__main__':
    unittest.main()
