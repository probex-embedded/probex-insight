# SPDX-License-Identifier: BSD-3-Clause
"""Build locked ISP libraries in a temporary directory. CH569, CH571 and CH573 are local-only."""
import hashlib, json, subprocess, sys, tempfile, shutil
from pathlib import Path

root = Path(__file__).resolve().parents[1]
data = root/'catalog/wch'
cache, prefix = Path(sys.argv[1]).resolve(), sys.argv[2]
subprocess.run([sys.executable, str(root/'scripts/wch-evt.py'), cache, '--check'],check=True)
layout = root/'src-tauri/vendor/probex-host-tools/flashloader/rv32-code-flash'
src = root/'scripts/wch-isp'
facts = json.loads((data/'evt-facts.json').read_text())
out = root/'public/loaders'
hashes = {}
with tempfile.TemporaryDirectory() as tmp:
    d = Path(tmp)
    for repo,rule in json.loads((data/'isp.json').read_text()).items():
        source = rule.get('source',repo)
        evt = facts[source]
        ids = [evt['chipIds'][key] for key in rule['ids']]
        path = cache/(source+'.'+rule['library'])
        flags = ['-march=rv32imac_zicsr_zifencei','-mabi=ilp32','-Os','-ffreestanding','-fno-pic',
                 '-msmall-data-limit=0','-mno-relax','-nostdlib','-Wl,--build-id=none,--no-warn-rwx-segments',
                 '-DID_ADDR='+str(evt['chipRegister']),'-DCHIP='+str(ids[0]),'-DALT='+str(ids[-1]),
                 '-DCAPACITY='+str(rule.get('codeKB',evt['FLASH_ROM_MAX_SIZE']//1024)*1024)]
        origin = int(evt['Link.ld']['RAM'][0],0)
        flags.append('-DBUFFER='+hex(origin+4096)+'u')
        if rule['library']=='libISPEM569.a':
            flags.append('-DROMA')
        internal = rule['library'] in ('latch','serial')
        if internal:
            path = src/'internal.c'
            flags.append('-DSECTOR='+str(evt['FLASH_BLOCK_SIZE']))
            if rule['library']=='latch':
                flags.append('-DLATCH')
            else:
                flags.append('-DID_BIT='+str(rule['idBit']))
        elif not rule.get('local'):
            license_text = (cache/(source+'.LICENSE')).read_bytes()
            assert hashlib.sha256(license_text).hexdigest() == '43070e2d4e532684de521b885f385d0841030efa2b1a20bafb76133a5e1379c1'
            (out/'wch-isp-LICENSE.txt').write_bytes(license_text)
        if not internal and path.suffix == '.c':
            raw = path.read_text(encoding='gb18030',errors='replace')
            macros = raw[raw.index('#define RB_FLASH_EN'):raw.index('#define RESET_Enable')]
            routines = raw[raw.index('VOID FLASH_ROM_BEG_FF'):raw.index('uint32_t FLASH_CMD_ROM_VERIFY')]
            path = d/'driver.c'
            path.write_text((src/'ch570.h').read_text()+macros+routines.replace('__attribute__((section(".highcode")))','')+
                            (src/'ch570.inc').read_text())
        elf = d/'image.elf'
        (d/'linker.ld').write_text((layout/'linker.ld').read_text().replace('0x20000000',hex(origin)).replace('*(.text ', '*(.highcode .highcode.* .text '))
        subprocess.run([prefix+'-gcc',*flags,'-T',d/'linker.ld',layout/'entry.S',src/'code_flash.c',path,'-o',elf],check=True)
        target = d/('wch-'+repo+'.bin')
        subprocess.run([prefix+'-objcopy','-j','.loader','-O','binary',elf,target],check=True)
        hashes[repo] = hashlib.sha256(target.read_bytes()).hexdigest()
        if not (128 if internal else 1024) <= target.stat().st_size <= 4096:
            raise ValueError(repo)
        if '--update' not in sys.argv and hashes[repo] != json.loads((data/'isp-hashes.json').read_text())[repo]:
            raise SystemExit('ISP build hash mismatch: '+repo)
        dest = cache if rule.get('local') and '--local' not in sys.argv else out
        shutil.copyfile(target, dest/target.name)
        print(dest/target.name,target.stat().st_size)
manifest = data/'isp-hashes.json'
if '--update' in sys.argv:
    manifest.write_text(json.dumps(hashes,indent=2)+'\n')
elif hashes != json.loads(manifest.read_text()):
    raise SystemExit('ISP build hash mismatch')
