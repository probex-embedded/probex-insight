# SPDX-License-Identifier: BSD-3-Clause
"""Extract facts only. The separate ISP build consumes verified inputs."""
import hashlib
import json
import re
import sys
from pathlib import Path
from urllib.request import urlopen

folder = Path(__file__).resolve().parents[1] / 'catalog/wch'
lock = folder / 'evt.json'
cache = Path(sys.argv[1])
cache.mkdir(parents=True, exist_ok=True)
result = {}
sources = json.loads(lock.read_text())
for item in sources['files']:
    repo, rev, path, sha = item
    local = cache / (repo + '.' + path.split('/')[-1])
    if not local.exists():
        origin = sources.get('mirrors',{}).get(repo, 'openwch/'+repo)
        raw = urlopen(f'https://raw.githubusercontent.com/{origin}/{rev}/{path}', timeout=30).read()
        local.write_bytes(raw)
    raw = local.read_bytes()
    if hashlib.sha1(b'blob %d\0' % len(raw) + raw).hexdigest() != sha:
        raise ValueError(path)
    if path.endswith('.a') or path == 'LICENSE':
        continue
    text = raw.decode(errors='replace').replace('\r','\n')
    data = result.setdefault(repo, {})
    if path.endswith('SFR.h'):
        reg = re.search(r'#define\s+R8_CHIP_ID\s+.*?(0x[0-9a-fA-F]{8})',text)
        if reg:
            data['chipRegister'] = int(reg[1],16)
            data['chipIds'] = {k:int(v,16) for k,v in re.findall(r'#define\s+ID_(CH\w+)\s+(0x\w+)',text)}
    for k,v in re.findall(r'#define[ \t]+(FLASH_ROM_MAX_SIZE|EEPROM_BLOCK_SIZE|FLASH_BLOCK_SIZE)[ \t]+(0x[0-9a-fA-F]+|\d+)',text):
        data[k] = int(v,0)
    if path.endswith('.ld'):
        clean = re.sub(r'/\*.*?\*/|//[^\n]*', '', text, flags=re.S)
        data[path.split('/')[-1]] = {n:[a.strip(),b.strip()] for n,a,b in re.findall(
            r'(\w+)\s*\([rxw]+\)\s*:\s*ORIGIN\s*=\s*([^,]+),\s*LENGTH\s*=\s*([^\n}]+)', clean, re.I)}
    for key, value in re.findall(r'#define\s+(FLASH_BASE|FLASH_R_BASE|FLASH_PAGE_SIZE|FLASH_SECTOR_SIZE)[ \t]+([^\n/]+)', text):
        data[key] = value.strip()
    chip_base = re.search(r'#define\s+CHIPID_BASE\s+.*?(0x[0-9a-fA-F]{8})', text)
    if chip_base:
        data['chipBase'] = chip_base[1]
    if path.endswith('_dbgmcu.c'):
        ids = {}
        for part, codes in re.findall(r'(CH\w+)\s*-\s*(0x[0-9a-fA-FxX]{8}(?:-0x[0-9a-fA-FxX]{8})*)', text):
            ids[part] = [v[2:].lower() for v in codes.split('-')]
        addresses = set(re.findall(r'0x1[Ff]{3}[0-9a-fA-F]{4}', text))
        if 'return( CHIPID );' in text and 'chipBase' in data:
            addresses.add(data['chipBase'])
        if ids and len(addresses) == 1:
            data.update(ids=ids, idAddress=int(addresses.pop(), 16))
    if path.endswith('_flash.c'):
        if 'CR_BUF_LOAD' in text and 'FLASH_ROM_WRITE' in text:
            constants = dict(re.findall(r'#define\s+(CR_(?:PAGE_PG|PAGE_ER|BUF_LOAD|BUF_RST|FLOCK_Set|STRT_Set)|FLASH_KEY[12])\s+\(\(uint32_t\)(0x\w+)\)', text))
            data['buffered'] = dict(bits={k:int(v,16) for k,v in constants.items()},
                                    stride=sorted(set(map(int,re.findall(r'StartAddr\s*\+=\s*([48])\s*;',text)))),
                                    sync='0x40022034' in text and '0x00000100' in text)
        unit = re.search(r'Erases a specified FLASH page\((?:page size )?(\d+)KB\)', text)
        if 'if(Erase_Size == Size_1KB)' in text and '0x40022034' in text and '0x00001000' in text:
            data.update(eraseBytes=1024, syncXor=4096)
        if unit:
            data['eraseBytes'] = int(unit[1])*1024
        data['operations'] = sorted(set(re.findall(r'\b(FLASH_(?:Erase|Program)\w*)\s*\(',text)))
        data['pageBytes'] = sorted(set(map(int,re.findall(r'1\s*page\s*=\s*(\d+)\s*byte',text,re.I))))
# The newer mirrored EVT adds the KEU package. Reject disagreements with upstream.
extra = result.pop('v4x7_ids')
primary = result['ch32v407_ch32v467']
if extra['idAddress'] != primary['idAddress'] or any(extra['ids'].get(k)!=v for k,v in primary['ids'].items()):
    raise ValueError('Conflicting V4x7 identity tables')
primary['ids'].update(extra['ids'])
for name,item in json.loads((folder/'archives.json').read_text()).items():
    if 'facts' in item:
        if name.lower() in result:
            raise ValueError(name)
        result[name.lower()] = item['facts']
out = json.dumps(result,indent=2,sort_keys=True)+'\n'
facts = folder / 'evt-facts.json'
if '--check' in sys.argv:
    if facts.read_text() != out:
        raise SystemExit('EVT facts changed')
else:
    facts.write_text(out)
print(len(result), 'EVT repositories')
