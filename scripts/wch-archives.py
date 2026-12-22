# SPDX-License-Identifier: BSD-3-Clause
"""Review browser downloads without extracting or running vendor files."""
import hashlib, json, re, sys, zipfile
from pathlib import Path

folder = Path(__file__).resolve().parents[1]/'catalog/wch'
out = folder/'archives.json'
downloads = Path(sys.argv[1])
result = {}
for name, file_id in [('CH32V006',477),('CH32V103',326),('CH32V20x',385),('CH587',582),('CH595',557)]:
    file = downloads/(name+'EVT.ZIP')
    item = result[name] = dict(url='https://file.wch.cn/download/file?id='+str(file_id),
                               sha256=hashlib.sha256(file.read_bytes()).hexdigest())
    with zipfile.ZipFile(file) as z:
        if z.testzip():
            raise ValueError(name)
        def read(suffix):
            path, = [s for s in z.namelist() if s.startswith('EVT/EXAM/SRC/') and s.endswith(suffix)]
            return z.read(path).decode(errors='replace')
        if name.startswith('CH32'):
            text = read('_dbgmcu.c')
            item['parts'] = sorted(set(re.findall(r'(CH\w+)\s*-\s*0x[\da-fA-FxX]{8}',text)))
            continue
        sfr, ld, flash = read('SFR.h'), read('/Link.ld'), read('_flash.c')
        ids = {k:int(v,16) for k,v in re.findall(r'#define\s+ID_(CH\w+)\s+(0x\w+)',sfr)}
        layout = {k:[a,b] for k,a,b in re.findall(r'(FLASH|RAM)\s*\(\w+\)\s*:\s*ORIGIN\s*=\s*(0x\w+),\s*LENGTH\s*=\s*(\d+K)',ld)}
        register = int(re.search(r'#define\s+R8_CHIP_ID\s+.*?(0x\w+)',sfr)[1],16)
        if 'FLASH_SECTOR_ERASE' in flash:
            sector = int(re.search(r'#define\s+FLASH_SECTOR_SIZE\s+(0x\w+)',read('_flash.h'))[1],16)
        elif 'FLASH_ROM_ERASE_SECTOR' in flash and '4096-byte aligned' in flash:
            sector = 4096
        else:
            raise ValueError(name)
        if '0x0C' not in re.search(r'#define\s+R8_SAFE_ACCESS_ID.*',sfr)[0]:
            raise ValueError('Unexpected safe access ID')
        item['facts'] = {'Link.ld':layout,'chipIds':ids,'chipRegister':register,
                         'FLASH_ROM_MAX_SIZE':int(layout['FLASH'][1][:-1])*1024,'FLASH_BLOCK_SIZE':sector}
body = json.dumps(result,indent=2,sort_keys=True)+'\n'
if '--update' in sys.argv:
    out.write_text(body)
elif out.read_text()!=body:
    raise SystemExit('Review changed WCH archives')
print(len(result),'WCH archives verified')
