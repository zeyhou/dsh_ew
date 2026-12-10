"""Optional explicitly built, source-addressed hard Viterbi accelerator.
No compiler is invoked by the server. Missing library uses Python FEC.
"""
import ctypes
import hashlib
from pathlib import Path
import numpy as np
SOURCE=Path(__file__).with_name('viterbi.c')
SOURCE_HASH=hashlib.sha256(SOURCE.read_bytes()).hexdigest()
LIBRARY=SOURCE.parent/'_native'/('viterbi_'+SOURCE_HASH[:16]+'.so')
_lib=None
if LIBRARY.is_file():
    _lib=ctypes.CDLL(str(LIBRARY))
    _lib.ofdm_viterbi.argtypes=[ctypes.c_void_p,ctypes.c_int,ctypes.c_int,ctypes.c_void_p]
    _lib.ofdm_viterbi.restype=ctypes.c_int

def decode(raw,n_info,generators):
    if _lib is None:return None
    raw=np.ascontiguousarray(raw,dtype=np.int8)
    out=np.empty(n_info+2,dtype=np.int8)
    if _lib.ofdm_viterbi(raw.ctypes.data,n_info+2,len(generators),out.ctypes.data):
        raise MemoryError('native Viterbi traceback allocation failed')
    return out[:n_info]
