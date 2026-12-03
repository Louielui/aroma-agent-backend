"""Independent native counters. Keep the initial witness and every sample across items."""
import ctypes as c, json, time, struct, os
from pathlib import Path
from datetime import datetime,timezone
HERE=Path(__file__).resolve().parent
def utc():return datetime.now(timezone.utc).isoformat()
class Perf(c.Structure):
    _fields_=[('size',c.c_ulong)]+[(k,c.c_size_t) for k in ('commit','limit','peak','total','available','cache','kernel','paged','nonpaged','pageSize')]+[(k,c.c_ulong) for k in ('handles','process','threads')]
def measure():
    perf=Perf()
    if not c.windll.psapi.GetPerformanceInfo(c.byref(perf),c.sizeof(perf)):raise OSError('perf_unavailable')
    buf=c.create_string_buffer(2**20);used=c.c_ulong()
    if c.windll.ntdll.NtQuerySystemInformation(22,buf,len(buf),c.byref(used))!=0:raise OSError('tags_unavailable')
    count=struct.unpack_from('<I',buf)[0]
    if not (0<count and 8+40*count<=used.value<=len(buf)):raise ValueError('tag_layout')
    tags=[struct.unpack_from('<QIIQ',buf,8+i*40+16) for i in range(count) if buf[8+i*40:12+i*40]==b'FMsc']
    if len(tags)!=1:raise ValueError('fmsc_unavailable')
    bootbuf=c.create_string_buffer(48)
    if c.windll.ntdll.NtQuerySystemInformation(3,bootbuf,len(bootbuf),c.byref(used))!=0:raise OSError('boot_unavailable')
    stamp=struct.unpack_from('<q',bootbuf)[0]/1e7-11644473600
    return dict(utc=utc(),boot=stamp,availableMiB=perf.available*perf.pageSize//1048576,pagedBytes=perf.paged*perf.pageSize,nonpagedBytes=perf.nonpaged*perf.pageSize,fmscPagedBytes=tags[0][0],fmscNonpagedBytes=tags[0][3])
def require(base,r):
    if abs(r['boot']-datetime.fromisoformat(base['boot'].replace('Z','+00:00')).timestamp())>2:raise ValueError('boot_changed')
    if r['availableMiB']<66560:raise ValueError('available_ram_below_floor')
    if r['pagedBytes']+r['nonpagedBytes']-base['pagedBytes']-base['nonpagedBytes']>=2**31:raise ValueError('combined_pool_growth_limit')
    if r['fmscPagedBytes']+r['fmscNonpagedBytes']-base['fmscPagedBytes']-base['fmscNonpagedBytes']>=2**30:raise ValueError('fmsc_growth_limit')
