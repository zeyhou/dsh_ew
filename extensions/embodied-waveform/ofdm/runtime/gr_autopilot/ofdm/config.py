"""Five selectable OFDM parameters; channel estimation is fixed internally."""
from __future__ import annotations
import hashlib
import itertools
import json
import math
from dataclasses import asdict, dataclass

MODULATIONS = ("bpsk", "qpsk", "16qam", "64qam")
RATES = ("1/3", "1/2", "2/3", "3/4", "4/5")
POWERS = (-6, -3, 0, 3, 6)
FIXED_RECEIVER = "lmmse-frequency-time-linear-v1"
SYMBOL_PILOTS = {"symbol_2": (2,), "symbol_2_11": (2, 11), "symbol_2_7_11": (2, 7, 11)}
PILOTS = tuple(SYMBOL_PILOTS)
CPS = (8, 10, 16)
AXES = {"modulation": MODULATIONS, "code_rate": RATES, "tx_power_db": POWERS,
        "pilot_pattern": PILOTS, "cp_samples": CPS}
PROTOCOL = "ofdm-five-v3"
CATALOG_SIZE = math.prod(len(v) for v in AXES.values())
FFT_SIZE = 64
SAMPLE_RATE = 1_000_000
DATA_SYMBOLS = 12
PREAMBLE_SYMBOLS = 2
FRAME_SYMBOLS = PREAMBLE_SYMBOLS + DATA_SYMBOLS
ACTIVE_CARRIERS = tuple(range(-24, 0)) + tuple(range(1, 25))

@dataclass(frozen=True)
class ResourceLayout:
    kind: str
    pilot_symbols: tuple[int, ...]
    data_symbols: tuple[int, ...]
    pilot_carriers: tuple[int, ...]
    data_carriers: tuple[int, ...]

    @property
    def pilot_re(self):
        return len(self.pilot_symbols) * len(self.pilot_carriers)

    @property
    def data_re(self):
        return len(self.data_symbols) * len(self.data_carriers)

    def masks(self):
        import numpy as np
        preamble, pilot, data = [np.zeros((FRAME_SYMBOLS, FFT_SIZE), dtype=bool) for _ in range(3)]
        preamble[np.ix_(range(PREAMBLE_SYMBOLS), np.asarray(ACTIVE_CARRIERS) % FFT_SIZE)] = True
        pilot[np.ix_(self.pilot_symbols, np.asarray(self.pilot_carriers) % FFT_SIZE)] = True
        data[np.ix_(self.data_symbols, np.asarray(self.data_carriers) % FFT_SIZE)] = True
        return preamble, pilot, data

@dataclass(frozen=True)
class OfdmConfig:
    modulation: str
    code_rate: str
    tx_power_db: float
    pilot_pattern: str
    cp_samples: int
    protocol: str = PROTOCOL

    def __post_init__(self):
        if self.protocol != PROTOCOL:
            raise ValueError(f"this service requires {PROTOCOL}; old spaces are not accepted")
        for key, choices in AXES.items():
            value = getattr(self, key)
            if key == "tx_power_db" and (isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value)):
                raise ValueError("tx_power_db must be finite relative dB")
            if key == "cp_samples" and type(value) is not int:
                raise ValueError("cp_samples must be an integer")
            if value not in choices:
                raise ValueError(f"{key} must be one of {list(choices)}, got {value!r}")

    @classmethod
    def from_dict(cls, data):
        if not isinstance(data, dict):
            raise ValueError("config must be an object")
        required = set(AXES) | {"protocol"}
        if set(data) != required:
            raise ValueError(f"five-parameter config: missing={sorted(required-set(data))}; unknown={sorted(set(data)-required)}")
        return cls(**data)

    def to_dict(self):
        return asdict(self)

    @property
    def config_hash(self):
        canonical = {**self.to_dict(), "tx_power_db": float(self.tx_power_db)}
        return hashlib.sha256(json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    @property
    def structure_id(self):
        return "ofdm-" + self.config_hash[:16]

    def layout(self):
        pilots = SYMBOL_PILOTS[self.pilot_pattern]
        slots = tuple(range(PREAMBLE_SYMBOLS, FRAME_SYMBOLS))
        return ResourceLayout("full_symbol", pilots, tuple(s for s in slots if s not in pilots),
                              ACTIVE_CARRIERS, ACTIVE_CARRIERS)

    def resolved(self):
        from gr_autopilot.ofdm.fec import description
        layout = self.layout()
        _, pilot_mask, _ = layout.masks()
        return {**self.to_dict(), **description(self.code_rate), "config_hash": self.config_hash,
                "coding_scheme": "convolutional_K3", "nominal_code_rate": _rate(self.code_rate),
                "tx_power_unit": "dB relative to P0", "p0_normalized_mean_power": 1.0,
                "fft_size": FFT_SIZE, "sample_rate_hz": SAMPLE_RATE,
                "allocated_bandwidth_hz": SAMPLE_RATE, "cp_seconds": self.cp_samples/SAMPLE_RATE,
                "pilot_layout": "full_symbol", "pilot_symbol_indices": list(layout.pilot_symbols),
                "data_symbol_indices": list(layout.data_symbols), "symbol_index_origin": 0,
                "symbol_index_scope": "full_frame", "pilot_subcarriers": list(layout.pilot_carriers),
                "pilot_count_per_data_symbol": 0, "pilot_subcarriers_per_pilot_symbol": 48,
                "pilot_ofdm_symbols_per_frame": len(layout.pilot_symbols),
                "pilot_re_per_frame": layout.pilot_re, "data_re_per_frame": layout.data_re,
                "pilot_mask_hash": hashlib.sha256(pilot_mask.tobytes()).hexdigest(),
                "data_subcarriers_per_symbol": 48, "data_ofdm_symbols_per_frame": len(layout.data_symbols),
                "ofdm_symbols_per_frame": FRAME_SYMBOLS, "preamble_ofdm_symbols_per_frame": PREAMBLE_SYMBOLS,
                "channel_interpolation": "frequency_lmmse_then_time_linear_endpoint_hold",
                "receiver_timing": "aligned frames; CFO=0", "equalizer": "regularized_zf", "decoder": "hard_viterbi"}

def _rate(rate):
    a, b = rate.split("/")
    return int(a)/int(b)

def enumerate_configs(space=None):
    space = AXES if space is None else space
    if not isinstance(space, dict) or set(space) != set(AXES):
        raise ValueError("space must specify exactly five axes; receiver is fixed internally")
    for key, choices in space.items():
        if not isinstance(choices, (list, tuple)) or not choices or len(choices) != len(set(choices)):
            raise ValueError(f"{key}: expected nonempty unique choices")
        for value in choices:
            OfdmConfig(**{k: value if k == key else v[0] for k, v in AXES.items()})
    return [OfdmConfig(**dict(zip(AXES, values))) for values in itertools.product(*(space[k] for k in AXES))]
