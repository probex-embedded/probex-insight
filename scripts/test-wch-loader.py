# SPDX-License-Identifier: BSD-3-Clause
"""Run the shipped RV32 image against modeled Code Flash registers (unicorn 2.1.4)."""
import json
import struct
from pathlib import Path
from unicorn import Uc, UC_ARCH_RISCV, UC_MODE_RISCV32, UC_HOOK_MEM_READ, UC_HOOK_MEM_WRITE
from unicorn.riscv_const import UC_RISCV_REG_A0, UC_RISCV_REG_PC, UC_RISCV_REG_RA, UC_RISCV_REG_SP

root = Path(__file__).resolve().parents[1]
base, regs = 0x08000000, 0x40022000


def exercise(model):
    unit = model.get('sector',4096)
    shared = 'hart' in model
    base = 0x08000000 + model.get('flashStart',0)
    compact = 'sector' in model
    buffered = unit in (128,256)
    load, buf = (0x20000000,0x20000400) if compact else (0x20000400,0x20001400)
    if shared:
        load = model['ramStart']
        buf = load+1024
    id_addr = model.get('idAddress',0x1ffff704)
    args = (id_addr,unit) if compact else ()
    image = (root/'public/loaders'/(f"wch-shared-{model['hart']}.bin" if shared else 'wch-buffered.bin' if buffered else 'wch-halfword.bin' if compact else 'wch-code.bin')).read_bytes()
    chip = int(model['chip'], 16)
    size = model['loaderKB'] * 1024
    cpu = Uc(UC_ARCH_RISCV, UC_MODE_RISCV32)
    for addr, length in [(base, (size+4095) & ~4095), (load if shared else 0x20000000, 65536), (regs, 4096), (0x1ffff000, 4096)]:
        cpu.mem_map(addr, length)
    cpu.mem_write(load, image)
    cpu.mem_write(id_addr, struct.pack('<I', chip))
    cpu.mem_write(regs+20, struct.pack('<I', 123))
    protected = False
    erases = []
    commands = []
    words = []
    sync = []
    if buffered:
        cpu.mem_write(regs+16, struct.pack('<I',0x8080))
        keys = []
        def unlock(uc, access, address, width, value, user):
            keys.append((address-regs,value))
        def read_control(uc, *_):
            if not keys:
                return
            current, = struct.unpack('<I',uc.mem_read(regs+16,4))
            offset, bit = (4,128) if current & 128 else (36,32768)
            assert keys == [(offset,v) for v in (0x45670123,0xcdef89ab)]
            keys.clear()
            uc.mem_write(regs+16,struct.pack('<I',current & ~bit))
        def store(uc, access, address, width, value, user):
            assert width == 4
            words.append(address)
        def synchronize(uc, access, address, width, value, user):
            sync.append(value)
        for addr in (regs+4,regs+36):
            cpu.hook_add(UC_HOOK_MEM_WRITE, unlock, begin=addr,end=addr+3)
        cpu.hook_add(UC_HOOK_MEM_READ, read_control, begin=regs+16,end=regs+19)
        cpu.hook_add(UC_HOOK_MEM_WRITE, store, begin=base,end=base+size-1)
        cpu.hook_add(UC_HOOK_MEM_WRITE, synchronize, begin=regs+52,end=regs+55)


    def read_status(uc, *_):
        uc.mem_write(regs+12, struct.pack('<I', 16 if protected else 0))

    def control(uc, access, address, width, value, user):
        if buffered and value == 0x90000:
            commands.append('reset')
        if buffered and value == 0x50000:
            assert len(words) == len(commands)*(2 if unit==128 else 1)
            commands.append('load')
        if value & 64 and not protected:
            dst, = struct.unpack('<I', uc.mem_read(regs+20, 4))
            if buffered and value == 0x10040:
                assert dst == base+unit
                commands.append('commit')
                return
            if buffered:
                assert value == 0x20040
            erases.append(dst)
            uc.mem_write(dst, b'\xff'*unit)

    cpu.hook_add(UC_HOOK_MEM_READ, read_status, begin=regs+12, end=regs+15)
    cpu.hook_add(UC_HOOK_MEM_WRITE, control, begin=regs+16, end=regs+19)

    def call(offset, *args):
        for i, arg in enumerate(args):
            cpu.reg_write(UC_RISCV_REG_A0+i, arg)
        cpu.reg_write(UC_RISCV_REG_SP, load+2048 if compact else 0x20002800)
        cpu.reg_write(UC_RISCV_REG_RA, load+24)
        cpu.emu_start(load+offset, load+24, count=150000)
        assert cpu.reg_read(UC_RISCV_REG_PC) == load+24
        return cpu.reg_read(UC_RISCV_REG_A0)

    if shared:
        # Unicorn exposes a read-only hart 0. Model only CSRRS rd,mhartid,x0.
        from unicorn import UC_HOOK_CODE
        from unicorn.riscv_const import UC_RISCV_REG_X0
        hart = model['hart']^1
        def read_hart(uc, pc, width, _):
            if width == 4:
                op, = struct.unpack('<I',uc.mem_read(pc,4))
                if op & ~0xf80 == 0xf1402073:
                    uc.reg_write(UC_RISCV_REG_X0+((op>>7)&31),hart)
                    uc.reg_write(UC_RISCV_REG_PC,pc+4)
        cpu.hook_add(UC_HOOK_CODE,read_hart)
        cpu.mem_write(regs+44,struct.pack('<I',int(unit==8192)<<28))
        assert call(0,base,size,chip,*args)==1
        hart = model['hart']
        assert call(0,base,size,chip,id_addr,unit^12288)==1
    assert image[24:28] == bytes.fromhex('73001000')
    assert call(0, base, size, chip ^ 16, *args) == 1
    if not compact:
        assert call(0,base,size+4096,chip)==1
    assert call(0, base, size, chip, *args) == 0
    if not compact:
        assert call(16,base,base)==1
        assert call(8,base,0,buf+4,256)==1
        assert call(8,base,0,buf,unit+256)==1
        assert call(4,base,size,unit)==1
    assert call(16, base, buf) == 0
    assert struct.unpack('<4I', cpu.mem_read(buf, 16)) == (size, unit if buffered else 2 if compact else 256, unit, unit)
    assert call(4, base, size, unit) == 1
    assert call(4, base, 1, unit) == 1
    protected = True
    assert call(4, base, 0, unit) == 3
    protected = False
    assert call(4, base, unit, unit) == 0 and erases == [base+unit]
    assert cpu.mem_read(base+unit, unit) == b'\xff'*unit
    data = bytes(range(unit)) if buffered else bytes(range(256))*(2 if compact else 16)
    cpu.mem_write(buf, data)
    assert call(8, base, unit, buf, 255) == 1
    assert call(8, base, unit, buf, len(data)) == 0
    assert cpu.mem_read(base+unit, len(data)) == data
    if buffered:
        assert commands == ['reset'] + ['load']*(16 if unit==128 else 64) + ['commit']
        assert words == list(range(base+unit,base+2*unit,4))
        assert len(sync) == (18 if unit==128 else 0)
        assert call(8, base, size, buf, unit) == 1
        assert call(8, base, unit, buf+4, unit) == 1
        assert call(8, base, 1, buf, unit) == 1
    if not compact:
        assert size == 480*1024
        for offset in (192*1024-unit,192*1024,size-unit):
            assert call(4,base,offset,unit)==0
            assert call(8,base,offset,buf,unit)==0
            assert cpu.mem_read(base+offset,unit)==data
        assert call(8,base,size-256,buf,512)==1
    assert call(20) == 0 and cpu.mem_read(regs+20,4) == struct.pack('<I',123)
    if buffered:
        assert cpu.mem_read(regs+16,4) == struct.pack('<I',0x8080)

for family, profile in json.loads((root/'catalog/wch/controllers.json').read_text()).items():
    exercise(profile)
    print(family, 'PASS')

rows = json.loads((root/'src/engine/wchCatalog.json').read_text())
for row in rows:
    if 'shared' in row:
        p = row['shared']
        exercise({**p,'chip':p['patterns'][0].replace('x','1'),'loaderKB':p['codeKB']})
        print(row['id'],'shared PASS')
    if 'fast' in row:
        for pattern in row['fast']['patterns']:
            exercise({**row['fast'],'chip':pattern.replace('x','2')})
for mode in ('halfword','buffered'):
    profiles = [r[mode] for r in rows if mode in r]
    for p in profiles:
        for pattern in p['patterns']:
            exercise(dict(**p, chip=pattern.replace('x','1'), loaderKB=p['codeKB']))
    print(len(profiles), mode, 'profiles PASS')

def exercise_isp(p, image, chip):
    import hashlib
    assert hashlib.sha256(image).hexdigest() == p['digest']
    cpu = Uc(UC_ARCH_RISCV, UC_MODE_RISCV32)
    ram = p['ramStart']
    size = p['codeKB']*1024
    addr = p['idAddress']
    for a,n in [(ram & ~4095,12288),(0,0x80000),(0x40000000,65536),(0xe0000000,65536)]:
        cpu.mem_map(a,n)
    cpu.mem_write(ram,image)
    cpu.mem_write(addr,bytes([chip]))
    buf = ram+4096
    def call(offset,*args):
        for i,arg in enumerate(args):
            cpu.reg_write(UC_RISCV_REG_A0+i,arg)
        cpu.reg_write(UC_RISCV_REG_SP,ram+6144)
        cpu.reg_write(UC_RISCV_REG_RA,ram+24)
        cpu.emu_start(ram+offset,ram+24,count=2000000)
        assert cpu.reg_read(UC_RISCV_REG_PC)==ram+24,hex(cpu.reg_read(UC_RISCV_REG_PC))
        return cpu.reg_read(UC_RISCV_REG_A0)
    unit = p['sector']
    if 'idBit' in p:
        cpu.mem_write(addr-1,bytes([(1-p['idBit'])<<7]))
        assert call(0,0,size,chip,addr,unit)==1
        cpu.mem_write(addr-1,bytes([p['idBit']<<7]))
    assert call(0,0,size,chip,addr,unit*2)==1
    assert call(0,0,size,chip^1,addr,unit)==1
    assert call(0,0,size,chip,addr,unit)==0
    assert call(16,0,buf)==0
    assert struct.unpack('<4I',cpu.mem_read(buf,16))==(size,256,unit,unit)
    assert call(4,0,size,unit)==1
    assert call(4,0,1,unit)==1
    assert call(8,0,0,buf,255)==1
    assert call(8,0,0,buf+4,256)==1
    cpu.mem_write(addr+3,b'\x10')
    assert call(4,0,0,unit)==1
    cpu.mem_write(addr+3,b'\x00')
    trace = []
    def status(uc,access,address,width,value,user):
        uc.mem_write(address,bytes(width))
    def record(uc,access,address,width,value,user):
        trace.append((address,value))
    datareg = 0x40001018 if addr==0x40001001 else 0x40001804
    cpu.hook_add(UC_HOOK_MEM_READ,status,begin=datareg,end=datareg)
    cpu.hook_add(UC_HOOK_MEM_WRITE,record,begin=0x40000000,end=0x4000ffff)
    if unit==2048:
        cpu.mem_write(0x40001820,struct.pack('<I',1<<19))
        assert call(4,0,size-unit,unit)==0
        assert [v for a,v in trace if a==0x4000180c]==[size-unit]
        assert [v for a,v in trace if a==0x40001800]==[2,18]
        assert [v for a,v in trace if a==0x40001802]==[17,0]
        trace.clear()
        cpu.mem_write(buf,bytes(range(256)))
        assert call(8,0,256,buf,256)==0
        assert [v for a,v in trace if a==0x4000180c]==[256,256]
        assert b''.join(v.to_bytes(4,'little') for a,v in trace if a==0x40001810)==bytes(range(256))
        assert [v for a,v in trace if a==0x40001803]==[1]
        trace.clear()
        cpu.mem_write(0x40001820,struct.pack('<I',1<<31))
        cpu.mem_write(0x40001016,b'\x00\x09')
        assert call(4,0,0,unit)==2
        assert not any(a==0x40001802 for a,_ in trace)
        assert cpu.mem_read(0x40001016,2)==b'\x00\x09'
        assert cpu.mem_read(addr+3,1)==b'\x00'
        assert call(20)==0
        print(p['driver'],'latch PASS')
        return
    def command(opcode, offset):
        if "idBit" in p:  # Writes to SAFE_ACCESS_SIG do not change its read-only ID bit.
            cpu.mem_write(addr-1,bytes([p["idBit"]<<7]))
        # ROMA takes a logical offset and accounts for the 32 KiB data area itself.
        bus = offset + (32768 if p['driver']=='ch569' else 0)
        seq = bytes(v for a,v in trace if a==datareg).lstrip(b'\xff')
        assert seq == bytes([6,opcode])+bus.to_bytes(3,'big')+bytes([5]), (p['driver'],seq)
        assert not cpu.mem_read(addr+3,1)[0] & (8 if p['driver']=='ch569' else 0xc0)
        trace.clear()
    for start in (0,size-4096):
        assert call(4,0,start,4096)==0
        command(0x20,start)
    cpu.mem_write(buf,bytes(range(256)))
    assert call(8,0,256,buf,256)==0
    assert b''.join(v.to_bytes(4,'little') for a,v in trace if a==datareg-4)==bytes(range(256))
    if 'idBit' in p:
        assert sum(a==0x40001806 and v==0x15 for a,v in trace)==256
    command(2,256)
    cpu.mem_write(addr,bytes([chip^1]))
    assert call(4,0,0,4096)==1 and not trace
    assert call(20)==0
    print(p['driver'],hex(chip),'ISP PASS')

for row in rows:
    if 'isp' not in row:
        continue
    p = row['isp']
    path = root/'public/loaders'/('wch-'+p['driver']+'.bin')
    if p['local'] and not path.exists():
        import os
        if p['driver']!='ch569' or not os.getenv('WCH_LOCAL_ISP'):
            continue
        path = Path(os.environ['WCH_LOCAL_ISP'])
    for chip in p['ids']:
        exercise_isp(p,path.read_bytes(),chip)
