"""Single-carrier simulation and diagnostics using the packaged DSP library."""

import math
import re
from dataclasses import asdict

import numpy as np

from gr_autopilot.flowgraph.builder import build_and_run, validate_spec
from gr_autopilot.flowgraph.spec import FlowgraphSpec
from gr_autopilot.flowgraph.skills_registry import default_skills
from gr_autopilot.modulation import MODULATIONS
from gr_autopilot.perception.diagnose import diagnose_constellation
from gr_autopilot.scoring.metrics import compute_metrics
from gr_autopilot.tools.service import ToolError

from single_carrier_grc import BLOCKS, export_grc, import_grc


def invalid(message):
    raise ToolError("single_carrier_invalid_graph", message)


def number(value, minimum, maximum):
    return type(value) in (int, float) and math.isfinite(value) and minimum <= value <= maximum


def graph_for(request):
    if request.get("grc") is not None:
        spec, source = import_grc(request["grc"])
    else:
        source = None
        raw = request.get("spec") or {}
        modulation = raw.get("modulation", "qpsk")
        if modulation not in MODULATIONS:
            invalid("Use a modulation listed in single_carrier_catalog.")
        spec = FlowgraphSpec.link(modulation)
        spec.structure_id = raw.get("structure_id", spec.structure_id)
        if ("tx_chain" in raw) != ("rx_chain" in raw):
            invalid("Specify both tx_chain and rx_chain, or omit both for the default link.")
        explicit_chain = "tx_chain" in raw
        reference = request["action"] == "single_carrier_simulate" and request["engine"] == "numpy"
        if explicit_chain:
            spec.tx_chain, spec.rx_chain = raw["tx_chain"], raw["rx_chain"]
        elif reference:
            spec.tx_chain, spec.rx_chain = spec.tx_chain[:1], spec.rx_chain[-1:]
        pulse = "rrc_pulse_shape" in spec.tx_chain or "rrc_matched_filter" in spec.rx_chain
        spec.pulse_shape = {"type": "rrc", "sps": 4 if pulse else 1, "rolloff": 0.35, **raw.get("pulse_shape", {})}
        spec.sync = {"timing": "gardner", **raw.get("sync", {})}
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_-]{0,63}", spec.structure_id):
        invalid("Use up to 64 ASCII letters, digits, underscores or hyphens for structure_id.")
    if spec.pulse_shape.get("type", "rrc") != "rrc" or not number(spec.pulse_shape.get("rolloff"), 0, 1) \
            or type(spec.pulse_shape.get("sps")) is not int or not 1 <= spec.pulse_shape["sps"] <= 16:
        invalid("Use RRC pulse shaping with 1–16 samples per symbol and rolloff between 0 and 1.")
    if "loop_bw" in spec.sync and not number(spec.sync["loop_bw"], 0.0001, 0.5):
        invalid("Symbol-sync loop bandwidth must be between 0.0001 and 0.5.")
    if spec.sync.get("timing") != "gardner":
        invalid("Use Gardner for symbol timing recovery.")
    default = FlowgraphSpec.link(spec.modulation)
    if spec.tx_chain not in (default.tx_chain, default.tx_chain[:1]):
        invalid("The TX chain must start with the selected modulator and may include RRC pulse shaping.")
    available = {"rrc_matched_filter", "symbol_sync", "costas_carrier", "agc"}
    stages = spec.rx_chain[:-1]
    if spec.rx_chain[-1:] != default.rx_chain[-1:] or len(stages) != len(set(stages)) or not set(stages) <= available:
        invalid("Use distinct supported receiver stages followed by the matching demodulator.")
    if "costas_carrier" in stages and spec.modulation not in {"bpsk", "qpsk", "8psk"}:
        invalid("The packaged Costas loop supports BPSK, QPSK and 8-PSK.")
    if "loop_bw" in spec.sync and "symbol_sync" not in stages:
        invalid("Specifying loop_bw requires symbol_sync.")
    if "symbol_sync" in stages and ("rrc_pulse_shape" not in spec.tx_chain or spec.pulse_shape["sps"] < 2):
        invalid("The symbol synchronizer requires an oversampled TX chain.")
    if len(spec.tx_chain) == 1 and "rrc_matched_filter" not in stages and spec.pulse_shape["sps"] != 1:
        invalid("Set sps to 1 for a chain without pulse-shaping filters.")
    if "symbol_sync" in stages:
        spec.sync["loop_bw"] = round(spec.sync.get("loop_bw", math.tau * 0.01), 6)
    validity = validate_spec(spec)
    if not validity.ok:
        invalid("; ".join(validity.errors))
    return spec, source


def catalog(request):
    registry = default_skills()
    name = request.get("name")
    if name is not None and name not in registry:
        raise ToolError("single_carrier_unknown_module", "Use a DSP module name from single_carrier_catalog.")
    modules = registry.list_skills() if name is None else [registry.describe_skill(name)]
    if name == "symbol_sync":
        modules[0]["params"] = {"sync.timing": {"type": "enum", "options": ["gardner"]},
                                "sync.loop_bw": {"type": "float", "default": round(math.tau * 0.01, 6),
                                                 "bounds": [0.0001, 0.5]}}
    if name == "costas_carrier":
        modules[0]["params"] = {}
    if name == "awgn_channel":
        modules[0]["doc"] = "Software additive white Gaussian noise set by the experiment's Es/N0."
    return {"engine": request["engine"], "modulations": list(MODULATIONS), "modules": modules,
            "companionBlockIds": sorted(BLOCKS)}


def symbol_spectrum(symbols):
    count = min(1024, 1 << (len(symbols).bit_length() - 1))
    window = np.hanning(count)
    density = np.abs(np.fft.fftshift(np.fft.fft(symbols[:count] * window))) ** 2 / np.sum(window ** 2)
    power = 10 * np.log10(np.maximum(density, 1e-16))
    frequencies = np.fft.fftshift(np.fft.fftfreq(count))
    peak = int(np.argmax(power))
    return {"units": "cycles/symbol", "bins": count, "peakFrequency": float(frequencies[peak]),
            "peakDb": float(power[peak]), "medianBinDb": float(np.median(power)),
            "curve": [[float(x), float(y)] for x, y in zip(frequencies, power)]}


def simulate(request, spec):
    engine = request["engine"]
    nbits, seed, quality = request.get("bits", 4096), request.get("seed", 1), request.get("esN0Db", 14)
    if type(nbits) is not int or not 256 <= nbits <= 65536:
        invalid("Use 256–65,536 payload bits.")
    if type(seed) is not int or not 0 <= seed <= 0x7fffffff or not number(quality, -12, 50):
        invalid("Use a 31-bit non-negative seed and Es/N0 between −12 and +50 dB.")
    if engine == "numpy":
        if len(spec.tx_chain) != 1 or len(spec.rx_chain) != 1 or spec.pulse_shape["sps"] != 1:
            raise ToolError("single_carrier_gnuradio_required", "Use GNU Radio to execute an oversampled or customized DSP chain.")
        from gr_autopilot.link.numpy_sim import NumpySimBackend
        backend = NumpySimBackend()
    elif engine == "gnuradio":
        from gr_autopilot.link.gr_spec import GRSpecBackend
        backend = GRSpecBackend()
    else:
        invalid("Select numpy or gnuradio for the single-carrier engine.")
    try:
        result = build_and_run(spec, backend, n_payload_bits=nbits, es_n0_db=quality, seed=seed)
    except (RuntimeError, ValueError) as error:
        raise ToolError("single_carrier_simulation_failed", str(error)) from error
    if engine == "gnuradio" and result.meta.get("grading") != "aligned":
        raise ToolError("single_carrier_alignment_failed", result.meta["grading"])
    symbols = result.rx_syms
    if len(symbols) < 8 or not np.isfinite(symbols).all():
        raise ToolError("single_carrier_no_symbols", "The receiver did not recover enough valid symbols.")
    measured = asdict(compute_metrics(result.tx_bits, result.rx_bits, symbols, result.ref_syms))
    metrics = {key: value if math.isfinite(value) else None for key, value in measured.items()}
    stride = max(1, (len(symbols) + 767) // 768)
    return {"engine": engine, "backend": backend.name, "spec": spec.to_dict(), "seed": seed,
            "requestedBits": nbits, "esN0Db": quality, "metrics": metrics, "receivedSymbols": int(len(symbols)),
            "constellation": [[float(z.real), float(z.imag)] for z in symbols[::stride]],
            "diagnosis": diagnose_constellation(symbols, modulation=spec.modulation).to_dict(),
            "spectrum": symbol_spectrum(symbols)}


def run_single_carrier(request):
    action = request["action"]
    if action == "single_carrier_catalog":
        return catalog(request)
    spec, source = graph_for(request)
    if action == "single_carrier_import_grc":
        return {"spec": spec.to_dict(), "sourceSha256": source}
    if action == "single_carrier_export_grc":
        return {"spec": spec.to_dict(), "grc": export_grc(spec)}
    if action == "single_carrier_simulate":
        return {**simulate(request, spec), "sourceSha256": source}
    invalid("Unknown single-carrier operation.")
