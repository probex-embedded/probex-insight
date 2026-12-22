# SPDX-License-Identifier: BSD-3-Clause
"""Offline by default. Refresh only into a reviewable snapshot, never during a build."""
import argparse
import hashlib
import json
import re
from collections import Counter
from datetime import date
from pathlib import Path
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / 'catalog/wch'
OUTPUT = ROOT / 'src/engine/wchCatalog.json'
INDEX = 'https://special.wch.cn/zh_cn/RISCV_MCU_Index/'
API = 'https://www.wch.cn/api/official/website/productTables/product?categoryId='
TABLES = {'70': 'RISC-V通用系列', '74': 'RISC-V蓝牙无线系列', '75': 'RISC-V特色应用系列'}


def freeze(read):
    tables = []
    for key, title in TABLES.items():
        raw = read(key)
        table, = json.loads(raw)['data']['productTables']
        if table['title'] != title:
            raise ValueError('Review source scope: ' + title)
        rows = []
        for item in json.loads(table['value']):
            if item.get('Core', 'RISC-V') != 'RISC-V':
                raise ValueError(item)
            def field(*names):
                value = next(item[name] for name in names if name in item)
                return re.sub(r'<br\s*/?>', '/', value).strip()
            rows.append([field(item['head']), field('package', 'Package'),
                         field('flash', 'Flash'), field('sram', 'SRAM', 'RAM'),
                         field('url').split('/')[-1].rstrip('?')])
        tables.append(dict(category=key, title=title, url=API+key,
                           sha256=hashlib.sha256(raw).hexdigest(), rows=sorted(rows)))
    overview = read('index')
    labels = sorted(set(re.findall(r'title="(CH[0-9A-Z/]+)"', overview.decode())))
    return dict(date=date.today().isoformat(), tables=tables,
                overview=dict(url=INDEX, sha256=hashlib.sha256(overview).hexdigest(), labels=labels))


def page_profile(row, rule, evt, patterns):
    ld = evt['Link.ld']
    if not patterns or not row['wire'] or row['core'] != rule['core']:
        return None
    bits = dict(CR_BUF_LOAD=0x40000, CR_BUF_RST=0x80000, CR_FLOCK_Set=0x8000, CR_PAGE_ER=0x20000,
                CR_PAGE_PG=0x10000, CR_STRT_Set=64, FLASH_KEY1=0x45670123, FLASH_KEY2=0xcdef89ab)
    page, = evt['pageBytes']
    config = (page, evt['idAddress'], evt['buffered']['stride'], evt['buffered']['sync'])
    default = [int(ld[key][1].rstrip('K')) for key in ('FLASH','RAM')]
    code, ram = rule['layouts'][row['name'][-3]] if 'layouts' in rule and row['scope']=='part' else default
    if (config not in [(128,0x1ffff384,[8],True), (256,0x1ffff704,[4],False)]
            or evt['buffered']['bits'] != bits or ld['RAM'][0] != '0x20000000' or ld['FLASH'][0] != '0x00000000'
            or evt['FLASH_BASE'] != '((uint32_t)0x08000000)'
            or not {'FLASH_ErasePage_Fast','FLASH_ProgramPage_Fast'} <= set(evt['operations'])
            or not 1 <= code <= min(default[0],256,int(row['flash'].rstrip('K')))
            or not 2 <= ram <= min(default[1],int(row['ram'].rstrip('K')))
            or not all(re.fullmatch('[a-f0-9]{6}[a-f0-9x][a-f0-9]', s) for s in patterns)):
        raise ValueError(row['name'])
    return dict(patterns=patterns, idAddress=evt['idAddress'], sector=page, codeKB=code, ramKB=ram, gprs=rule['gprs'])


def generate(snapshot, profiles):
    parts = {}
    seen = set()
    if Counter(t['category'] for t in snapshot['tables']) != Counter(TABLES.keys()):
        raise ValueError('Missing or repeated category')
    for table in sorted(snapshot['tables'], key=lambda t: t['category']):
        key = table['category']
        if table['title'] != TABLES[key] or not table['rows']:
            raise ValueError(key)
        for name, package, flash, ram, page in table['rows']:
            if not all([name, package, flash, ram, page]) or (key, name) in seen:
                raise ValueError(name)
            seen.add((key, name))
            # Only the general-purpose table lists complete ordering codes.
            family = name[:-4] if key == '70' else name
            if key == '70' and not re.fullmatch(r'CH32[A-Z]\d{3}[A-Z0-9]{4}', name):
                raise ValueError(name)
            if not re.fullmatch(r'CH[A-Z0-9/]+', name) or not re.fullmatch(r'CH[A-Za-z0-9]+[.]html', page):
                raise ValueError('Review ordering code or product link: ' + name)
            if name in parts:
                old = parts[name]
                if (old['package'], old['flash'].rstrip('①'), old['ram']) != (package, flash.rstrip('①'), ram):
                    raise ValueError('Conflicting profiles: ' + name)
                old['sources'].append(key)
                continue
            parts[name] = dict(name=name, family=family, package=package, flash=flash, ram=ram,
                               page=page, sources=[key], scope='part' if key == '70' else 'group')
    links = {}
    for link, families in profiles['wires'].items():
        if link not in ('SDI', 'RVSWD', 'both'):
            raise ValueError(link)
        for family in families:
            if family in links:
                raise ValueError(family)
            links[family] = link
    families = {p['family'] for p in parts.values()}
    unused = (set(links) | set(profiles['cores']) | set(profiles['aliases'])) - families
    if unused:
        raise ValueError(unused)
    # The catalog of cores is shared with probex-host-tools. A core label
    # alone never supplies a writable memory profile.
    cores_by_family = {}
    source = ROOT / 'src-tauri/vendor/probex-host-tools/crates/probex-cortex/wch-cores.tsv'
    for line in source.read_text().splitlines()[1:]:
        label, names = line.split('\t')
        if 'QingKe ' in label:
            for family in names.split():
                cores_by_family[family] = label.split('QingKe ')[1].split(' + ')
    controllers = json.loads((DATA/'controllers.json').read_text())
    facts = json.loads((DATA/'evt-facts.json').read_text())
    evt_map = {}
    for repo, group in profiles['evtGroups'].items():
        if repo not in facts:
            raise ValueError(repo)
        for family in group:
            if family in evt_map:
                raise ValueError(family)
            evt_map[family] = repo
    for family, model in controllers.items():
        if family not in families or cores_by_family.get(family) != [model['core']]:
            raise ValueError(family)
        if evt_map[family] != model['evt']:
            raise ValueError(family)
        evt = facts[model['evt']]
        # A linker script can reserve only the zero-wait execution region.
        limit = int(evt['Link.ld']['FLASH'][1].rstrip('K')) * 1024
        if 'flashMap' in model:
            mapping = model['flashMap']
            if not mapping['reference'] or not re.fullmatch('[0-9a-f]{64}',mapping['sha256']):
                raise ValueError('Missing Flash reference: '+family)
            limit = mapping['pages'] * 256
        if (evt['pageBytes'] != [256] or 'FLASH_ProgramPage_Fast' not in evt['operations']
                or 'FLASH_ErasePage' not in evt['operations'] or evt['Link.ld']['FLASH'][0] != '0x00000000'
                or model['codeKB'] != model['loaderKB'] or model['codeKB'] <= 0
                or model['codeKB'] * 1024 > limit
                or model['codeKB'] % 4 or model['ramStart'] > 0x20000400
                or model['ramStart'] + model['ramKB'] * 1024 < 0x20002800):
            raise ValueError('Invalid WCH controller: ' + family)
        links[family] = 'both'
    entries = []
    for name, part in sorted(parts.items()):
        family = part['family']
        series = profiles['coreFamilies'].get(family, family)
        override = profiles['pageOverrides'].get(part['page'])
        cores = [override['core']] if override else profiles['cores'].get(family, cores_by_family.get(series, [None]))
        if not cores or len(set(cores)) != len(cores):
            raise ValueError(name)
        for core in cores:
            entries.append(dict(**part, core=core, evt=override['evt'] if override else evt_map.get(series), aliases=profiles['aliases'].get(family, []),
                                wire=override['wire'] if override else links.get(family), id='wch:' + name.lower() + (':' + core.lower() if len(cores) > 1 else '')))
    # Link.ld density codes. For configurable splits use the intersection of all layouts.
    shared = json.loads((DATA/'shared.json').read_text())
    isp = json.loads((DATA/'isp.json').read_text())
    hashes = json.loads((DATA/'isp-hashes.json').read_text())
    buffered = json.loads((DATA/"buffered.json").read_text())
    halfword = json.loads((DATA/'halfword.json').read_text())
    for row in entries:
        repo = row['evt']
        evt = facts.get(repo, {})
        ids = evt.get('ids', {})
        name = row['name']
        patterns = ids.get(name[:-1], [])
        if row['scope'] != 'part':
            patterns = [v for key, values in ids.items() if key.startswith(tuple([name]+row['aliases'])) for v in values]
        if repo == shared['source'] and patterns and row['core'] in shared['cores']:
            cfg = shared['cores'][row['core']]
            ld = evt['Link_'+row['core'].lower()+'.ld']
            sector = shared['eraseByKB'][row['flash'].rstrip('K')]
            size = str(cfg['kib'])+'K'
            if (ld['RAM_CODE'] != [hex(cfg['ram']).upper().replace('0X','0x'),size]
                    or ld['FLASH'] != ['0x%08X'%cfg['start'],size] or cfg['start']%sector
                    or evt['idAddress'] != 0x1ffff704 or 'FLASH_ProgramHalfWord' not in evt['operations']):
                raise ValueError(name)
            row['shared'] = dict(patterns=patterns,hart=cfg['hart'],flashStart=cfg['start'],
                                 ramStart=cfg['ram'],ramKB=cfg['kib'],codeKB=cfg['kib'],
                                 sector=sector,idAddress=evt['idAddress'],gprs=32)
            continue
        fast = next((v for v in controllers.values() if v['evt']==repo), None)
        if fast and patterns and row['wire']=='both' and row['core']==fast['core']:
            if not all(re.fullmatch('[a-f0-9]{6}x[a-f0-9]', x) for x in patterns):
                raise ValueError(name)
            if (fast['codeKB'] > int(row['flash'].rstrip('K')) or fast['ramStart'] + fast['ramKB']*1024
                    > 0x20000000 + int(row['ram'].rstrip('K'))*1024):
                raise ValueError('Fast window exceeds device: '+name)
            row['fast'] = dict(patterns=patterns, **{k:v for k,v in fast.items() if k!='flashMap'})
            continue
        driver = name.lower()
        if driver in isp and row['wire'] and row['core']:
            cfg = isp[driver]
            if cfg.get('source',driver) != repo:
                raise ValueError(name)
            ld = evt['Link.ld']
            size = evt['FLASH_ROM_MAX_SIZE']
            sector = evt.get('FLASH_BLOCK_SIZE', evt.get('EEPROM_BLOCK_SIZE'))
            ram = min(int(ld['RAM'][1].rstrip('K')),int(row['ram'].rstrip('K')))
            window = cfg.get('codeKB',size//1024)*1024
            if (sector != (2048 if cfg['library']=='latch' else 4096) or ld['FLASH'] != ['0x00000000',str(size//1024)+'K']
                    or window % sector or not 0 < window <= min(size,int(row['flash'].rstrip('K'))*1024)
                    or ld['RAM'][0] not in ('0x20000000','0x20003800') or not 6 <= ram <= int(row['ram'].rstrip('K'))
                    or evt['chipRegister'] not in (0x40001001,0x40001041)
                    or not all(key.startswith(name) or ('idBit' in cfg and key.lower()==repo) for key in cfg['ids'])):
                raise ValueError(name)
            row['isp'] = dict(driver=driver,ramStart=int(ld['RAM'][0],0),extended=cfg.get('extended',False), ids=[evt['chipIds'][k] for k in cfg['ids']],
                              idAddress=evt['chipRegister'], safe=cfg['safe'], checkCpbr=cfg.get('checkCpbr',False),
                              local=cfg.get('local',False), codeKB=window//1024, ramKB=ram, sector=sector,
                              digest=hashes[driver])
            if 'idBit' in cfg:
                if (cfg['idBit'] not in (0,1) or cfg['library']!='serial'
                        or any(r.get('isp',{}).get('idBit')==cfg['idBit'] and r['evt']==repo for r in entries)):
                    raise ValueError(name)
                row['isp']['idBit'] = cfg['idBit']
            continue
        if repo in buffered:
            profile = page_profile(row, buffered[repo], evt, patterns)
            if profile:
                row['buffered'] = profile
            continue
        rule = halfword.get(repo)
        if not rule or not patterns or row['core'] not in rule['cores'] or not row['wire']:
            continue
        layout = rule['layouts'].get(name[-3], rule['layouts'].get('*'))
        if not layout:
            continue
        code, ram = layout
        if ('FLASH_ProgramHalfWord' not in evt['operations'] or 'FLASH_ErasePage' not in evt['operations']
                or (evt['eraseBytes'], evt['idAddress']) not in ((1024,0x1ffff7c4),(1024,0x1ffff884),(4096,0x1ffff704))
                or evt['Link.ld']['RAM'][0] != '0x20000000'
                or evt['Link.ld']['FLASH'][0] != '0x00000000' or not 2 <= ram <= int(row['ram'].rstrip('K'))
                or not 0 < code <= int(row['flash'].rstrip('K')) or code*1024 % evt['eraseBytes']
                or not all(re.fullmatch('[a-f0-9]{6}[0-9a-fx][a-f0-9]', s) for s in patterns)):
            raise ValueError(name)
        row['halfword'] = dict(patterns=patterns, idAddress=evt['idAddress'], sector=evt['eraseBytes'],
                               codeKB=code, ramKB=ram, gprs=16 if row['core']=='V2A' else 32)
    if profiles['cores'].keys() != profiles['coreSources'].keys():
        raise ValueError('Missing core evidence')
    labels = snapshot['overview']['labels']
    if not labels:
        raise ValueError('Missing product overview')
    for label in labels:
        if label in profiles['unresolved']:
            if label not in profiles['aliases'].get(profiles['unresolved'][label], []):
                raise ValueError(label)
            continue
        base, *variants = label.split('/')
        for model in [base] + [base[:-len(v)] + v for v in variants]:
            if not any(f.startswith(model) for f in families):
                raise ValueError('Unmatched overview product: ' + model)
    supplement = json.loads((DATA/'supplement.json').read_text())
    reviewed = set()
    for group in supplement['groups']:
        for name in group['names']:
            if name in reviewed or name not in parts:
                raise ValueError('Invalid WCH supplement: '+name)
            reviewed.add(name)
            if 'document' in group and name not in supplement['documents'][group['document']]['scope']:
                raise ValueError('Document scope mismatch: '+name)
            row, = (r for r in entries if r['name']==name)
            if 'wire' in group:
                if row['wire'] not in (None,group['wire']) or not group.get('source'):
                    raise ValueError('WCH link conflict: '+name)
                row['wire'] = group['wire']
            if any(k in row for k in ('fast','buffered','halfword','shared','isp')):
                raise ValueError('Review superseded supplement: '+name)
            row['gap'] = group['gap']
            identity = group.get('identity')
            if identity:
                chip = int(identity['ids'][name],16)
                if (not 0 < chip < 255 or not row['wire'] or row['core']!=identity['core']
                        or len(set(identity['ids'].values()))!=len(group['names'])):
                    raise ValueError('Invalid debug identity: '+name)
                row['debugOnly'] = dict(idAddress=int(identity['address'],16),ids=[chip])
    for group in entries:
        if group['scope'] == 'group' and not group['core'] and '/' in group['name']:
            prefixes = (group['name'].split('/')[0], *group['aliases'])
            parts = [r['id'] for r in entries if r['scope']=='part' and r['name'].startswith(prefixes)]
            if parts:
                group['parts'] = parts
    return entries


def coverage(rows):
    facts = json.loads((DATA/'evt-facts.json').read_text())
    lines = ['target,core,wire,evt,result']
    counts = Counter()
    for r in rows:
        if r.get('shared'):
            status = 'experimental-shared'
        elif r.get('isp'):
            status = 'experimental-isp-local' if r['isp']['local'] else 'experimental-isp'
        elif r.get('buffered'):
            status = 'experimental-buffered'
        elif r.get('halfword'):
            status = 'experimental-halfword'
        elif r.get('fast'):
            status = 'experimental-fast'
        elif r.get('debugOnly'):
            status = 'experimental-debug-only'
        elif r.get('gap'):
            status = 'missing-'+r['gap']
        elif r.get('parts'):
            status = 'choose-part-and-core'
        elif not r['core']:
            status = 'missing-core'
        elif not r['wire']:
            status = 'missing-wire'
        elif not r['evt']:
            status = 'missing-evt'
        elif 'FLASH_ProgramHalfWord' not in facts[r['evt']].get('operations', []):
            status = 'needs-other-controller'
        else:
            status = 'missing-identity-or-layout'
        counts[status] += 1
        lines.append(','.join([r['id'], r['core'] or '', r['wire'] or '', r['evt'] or '', status]))
    print(counts)
    return '\n'.join(lines)+'\n'


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--refresh', action='store_true')
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    lock = DATA / 'sources.json'
    if args.refresh and args.check:
        parser.error('Choose refresh or offline check')
    if args.refresh:
        snapshot = freeze(lambda key: urlopen(INDEX if key == 'index' else API+key, timeout=20).read())
    else:
        snapshot = json.loads(lock.read_text())
    rows = generate(snapshot, json.loads((DATA/'profiles.json').read_text()))
    if args.refresh:
        lock.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2)+'\n')
    body = '[\n'+',\n'.join('  '+json.dumps(row, ensure_ascii=False) for row in rows)+'\n]\n'
    report = DATA/'coverage.csv'
    matrix = coverage(rows)
    if args.check:
        if matrix != report.read_text():
            raise SystemExit('Stale WCH coverage')
        if body != OUTPUT.read_text():
            raise SystemExit('Stale WCH catalog')
    else:
        OUTPUT.write_text(body)
        report.write_text(matrix)
    print(len(rows), 'picker entries', Counter(r['wire'] for r in rows))
    print(Counter(r['family'] for r in rows))
