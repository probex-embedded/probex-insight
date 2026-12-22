# SPDX-License-Identifier: BSD-3-Clause
"""Recheck WCH release metadata. A matching title is not a verified loader."""
import json
from pathlib import Path
from urllib.request import urlopen

data = json.loads((Path(__file__).resolve().parents[1]/'catalog/wch/supplement.json').read_text())
mismatches = []
for key, expected in data['documents'].items():
    url = data['metadata'].format(key=key)
    with urlopen(url, timeout=20) as response:
        record = json.load(response)['data'] or {}
    if any(record.get(k) != v for k,v in expected.items()):
        mismatches.append(key)
    else:
        print(expected['name'],expected['version'])
if mismatches:
    raise SystemExit('Recheck WCH documents: '+', '.join(mismatches))
