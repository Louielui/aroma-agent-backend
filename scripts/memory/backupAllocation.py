import contextlib, ctypes as c
import time
from backupProtection import checked_path, NAME
from pathlib import Path
kernel = c.WinDLL("kernel32", use_last_error=True)
kernel.CreateFileW.argtypes = [c.c_wchar_p, c.c_uint32, c.c_uint32, c.c_void_p, c.c_uint32, c.c_uint32, c.c_void_p]
kernel.CreateFileW.restype = c.c_void_p
kernel.CloseHandle.argtypes = [c.c_void_p]
kernel.GetFileInformationByHandleEx.argtypes = [c.c_void_p, c.c_int, c.c_void_p, c.c_uint32]
kernel.SetFileInformationByHandle.argtypes = [c.c_void_p, c.c_int, c.c_void_p, c.c_uint32]
kernel.GetFinalPathNameByHandleW.argtypes = [c.c_void_p, c.c_wchar_p, c.c_uint32, c.c_uint32]
class Standard(c.Structure):
    _fields_ = [("allocated", c.c_int64), ("length", c.c_int64), ("links", c.c_uint32), ("pending", c.c_ubyte), ("directory", c.c_ubyte)]


def identity(path):
    import os, msvcrt, _winapi
    with opened(path, 0x80, 1) as handle:
        info = metadata(handle)
        basic = (c.c_longlong * 5)()
        if not kernel.GetFileInformationByHandleEx(handle, 0, c.byref(basic), c.sizeof(basic)):
            raise c.WinError(c.get_last_error())
        proc = _winapi.GetCurrentProcess()
        copy = _winapi.DuplicateHandle(proc, handle, proc, 0, False, 2)
        with os.fdopen(msvcrt.open_osfhandle(copy, os.O_RDONLY | os.O_BINARY), "rb") as stream:
            st = os.fstat(stream.fileno())
        return [str(st.st_dev), str(st.st_ino), info.length, basic[2], basic[3]]


@contextlib.contextmanager
def opened(path, access, sharing, directory=False):
    flags = 0x00200000 | (0x02000000 if directory else 0)  # open the reparse point itself
    handle = kernel.CreateFileW(str(path), access, sharing, None, 3, flags, None)
    if handle == c.c_void_p(-1).value:
        raise c.WinError(c.get_last_error())
    try:
        checked_path(path)
        buf = c.create_unicode_buffer(32768)
        length = kernel.GetFinalPathNameByHandleW(handle, buf, len(buf), 0)
        if not 0 < length < len(buf) or Path(buf.value[4:]) != path:
            raise ValueError("handle_path_changed")
        yield handle
    finally:
        kernel.CloseHandle(handle)


def metadata(handle):
    info = Standard()
    if not kernel.GetFileInformationByHandleEx(handle, 1, c.byref(info), c.sizeof(info)):
        raise c.WinError(c.get_last_error())
    if info.directory or info.pending or info.links != 1:
        raise ValueError("unstable_or_shared")
    return info


def job_paths(root, job):
    base = "memory-" + job + ".json"
    if not NAME.fullmatch(base):
        raise ValueError("invalid_job")
    return root / (base + ".recovery"), root / (base + ".recovery.restore")


def account_failed(db, root, job):
    bundle, restored = job_paths(root, job)
    size = count = 0
    for path in [bundle / "snapshot.json", bundle / "manifest.json", bundle / "canonical.json", restored / "canonical.json"]:
        try:
            with opened(path, 0, 7) as handle:
                size += metadata(handle).allocated
                count += 1
        except FileNotFoundError:
            continue
    db.execute("INSERT OR REPLACE INTO artifact_usage VALUES(?,?,?,?)", (job, time.time(), size, count))
    return size, count


