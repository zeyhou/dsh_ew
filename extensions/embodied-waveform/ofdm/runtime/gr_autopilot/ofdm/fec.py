"""Terminated K=3 codes with real puncturing; finite-frame rate is measured."""
from __future__ import annotations
import numpy as np
from gr_autopilot.coding import conv_encode, coding_encode, coding_decode

# Serialized mother output: (g0(t),g1(t)), generators (7,5) octal.
MASKS = {"2/3": (1,1,1,0), "4/5": (1,1,1,0,1,0,1,0)}

def coded_length(n_info: int, rate: str) -> int:
    if type(n_info) is not int or n_info < 1:
        raise ValueError("n_info must be a positive integer")
    if rate == "uncoded":
        return n_info
    if rate == "1/3":
        return 3*(n_info+2)
    if rate == "1/2":
        return 2*(n_info+2)
    if rate == "3/4":
        mask = (1,1,1,0,0,1)  # exact existing project's r3/4 layout
    elif rate in MASKS:
        mask = MASKS[rate]
    else:
        raise ValueError(f"unsupported code rate {rate!r}")
    length = 2*(n_info+2)
    return (length//len(mask))*sum(mask) + sum(mask[:length % len(mask)])

def capacity(channel_bits: int, rate: str) -> int:
    lo, hi = 0, channel_bits
    while lo < hi:
        mid = (lo+hi+1)//2
        if coded_length(mid, rate) <= channel_bits:
            lo = mid
        else:
            hi = mid-1
    if lo < 1:
        raise ValueError("frame too small for this code")
    return lo

def encode(bits, rate):
    bits = np.asarray(bits, dtype=np.int8).ravel()
    coded_length(int(bits.size), rate)
    if np.any((bits != 0) & (bits != 1)):
        raise ValueError("information bits must be binary")
    if rate == "uncoded":
        return bits.copy()
    if rate == "1/2":
        return conv_encode(bits)
    if rate == "3/4":
        return coding_encode(bits, "conv_k3_r34")
    if rate == "1/3":
        state = 0
        out = []
        for bit in np.r_[bits, [0,0]]:
            window = (int(bit) << 2) | state
            out.extend((window & g).bit_count() & 1 for g in (7,5,3))
            state = (int(bit) << 1) | (state >> 1)
        return np.asarray(out, dtype=np.int8)
    raw = conv_encode(bits)
    keep = np.resize(np.asarray(MASKS[rate], dtype=bool), raw.size)
    return raw[keep]

def _decode_general(raw, n_info, generators):
    """4-state full traceback; -1 denotes punctured, unobserved bits."""
    raw = np.asarray(raw).reshape(n_info+2, len(generators))
    states = np.arange(4)
    bits = states >> 1
    p0 = (states & 1) << 1
    p1 = p0 + 1
    expected = []
    for prev in (p0,p1):
        window = (bits << 2) | prev
        expected.append(np.asarray([[(int(w)&g).bit_count()&1 for g in generators] for w in window]))
    costs = np.full(4,1e12)
    costs[0] = 0
    trace = np.zeros((n_info+2,4),dtype=np.int8)
    for t, observation in enumerate(raw):
        observed = observation >= 0
        c0 = costs[p0] + np.sum((expected[0]!=observation)&observed,axis=1)
        c1 = costs[p1] + np.sum((expected[1]!=observation)&observed,axis=1)
        take1 = c1 < c0
        costs = np.where(take1,c1,c0)
        trace[t] = np.where(take1,p1,p0)
    state = 0
    decoded = np.empty(n_info+2,dtype=np.int8)
    for t in range(n_info+1,-1,-1):
        decoded[t] = state >> 1
        state = int(trace[t,state])
    return decoded[:n_info]

def decode(received,rate,n_info):
    received = np.asarray(received,dtype=np.int8).ravel()
    if received.size != coded_length(n_info,rate):
        raise ValueError("received length does not match information length")
    if np.any((received!=0)&(received!=1)):
        raise ValueError("received bits must be binary")
    if rate == "uncoded":
        return received.copy()
    from gr_autopilot.ofdm import native_fec
    if native_fec._lib is not None:
        if rate in ('1/2','1/3'):
            raw=received
        else:
            mask=(1,1,1,0,0,1) if rate=='3/4' else MASKS[rate]
            raw=np.full(2*(n_info+2),-1,dtype=np.int8)
            raw[np.resize(np.asarray(mask,dtype=bool),raw.size)]=received
        return native_fec.decode(raw,n_info,(7,5,3) if rate=='1/3' else (7,5))
    if rate == "1/2":
        return coding_decode(received,"conv_k3_r12",n_info)
    if rate == "3/4":
        return coding_decode(received,"conv_k3_r34",n_info)
    if rate == "1/3":
        return _decode_general(received,n_info,(7,5,3))
    raw = np.full(2*(n_info+2),-1,dtype=np.int8)
    keep = np.resize(np.asarray(MASKS[rate],dtype=bool),raw.size)
    raw[keep] = received
    return _decode_general(raw,n_info,(7,5))

def description(rate):
    """Public code definition, including actual serialized puncture positions."""
    coded_length(1,rate)
    if rate=="uncoded":return {"generators_octal":[],"puncture_mask":[],"termination_bits":0}
    mask={"1/3":(1,1,1),"1/2":(1,1),"3/4":(1,1,1,0,0,1),**MASKS}[rate]
    return {"generators_octal":[7,5,3] if rate=="1/3" else [7,5],
        "puncture_mask":list(mask),"termination_bits":2}
