"""Sample-level OFDM reference PHY. Receiver never receives true channel taps."""
from __future__ import annotations
from dataclasses import dataclass
import hashlib
import json
import math
import numpy as np
from gr_autopilot import modulation
from gr_autopilot.link.backend import LinkResult
from gr_autopilot.ofdm.config import (OfdmConfig, FFT_SIZE, SAMPLE_RATE, FRAME_SYMBOLS,
    PREAMBLE_SYMBOLS, ACTIVE_CARRIERS, FIXED_RECEIVER)
from gr_autopilot.ofdm import fec


@dataclass(frozen=True)
class ChannelScenario:
    # Operator-only settings. No scenario constructor is offered through MCP.
    taps: tuple[complex,...] = (1+0j,0j,0j,0.25+0.12j,0j,0j,0j,0j,0j,0j,0j,0.12-0.08j)
    noise_power: float = 10**(-12/10)
    label: str = "static-multipath-v1"
    tap_l_min: int = 0
    # Immutable private RT snapshot; never supplied to the receiver or MCP agent.
    rt_snapshot_json: str = ""

    def __post_init__(self):
        if not self.taps or len(self.taps)>64 or not all(np.isfinite(t) for t in self.taps):
            raise ValueError("scenario taps must be finite, length 1..64")
        if not math.isfinite(self.noise_power) or self.noise_power<0 or sum(abs(t)**2 for t in self.taps)<=0:
            raise ValueError("invalid channel or noise power")
        if type(self.tap_l_min) is not int or not 1-len(self.taps)<=self.tap_l_min<=0:
            raise ValueError("tap lags must include zero")
        if self.rt_snapshot_json:
            from gr_autopilot.ofdm.rt_channel import validate_snapshot
            snapshot = validate_snapshot(json.loads(self.rt_snapshot_json))
            if (tuple(complex(*t) for t in snapshot['taps']) != self.taps
                    or snapshot['tap_l_min'] != self.tap_l_min or self.label != snapshot['schema']):
                raise ValueError("RT snapshot and applied channel differ")

    @property
    def mode(self):
        return "sionna-rt" if self.rt_snapshot_json else "fixed"

    @property
    def identity(self):
        raw = {"label":self.label,"taps":[[t.real,t.imag] for t in self.taps],"noise":self.noise_power}
        # Preserve all legacy fixed-channel identities exactly.
        if self.tap_l_min:
            raw['tap_l_min'] = self.tap_l_min
        if self.rt_snapshot_json:
            raw['rt_snapshot'] = json.loads(self.rt_snapshot_json)
        return hashlib.sha256(json.dumps(raw,sort_keys=True).encode()).hexdigest()

@dataclass
class PreparedBurst:
    config: OfdmConfig
    grids: np.ndarray
    info_frames: list[np.ndarray]
    coded_lengths: list[int]
    refs: np.ndarray
    tx_wave: np.ndarray
    gain: float
    padding_bits: int


def carrier_masks(config):
    active = np.asarray(ACTIVE_CARRIERS)
    layout = config.layout()
    pilots = np.asarray(layout.pilot_carriers)
    data = np.asarray(layout.data_carriers)
    return active, pilots, data


def prepare_burst(config: OfdmConfig,n_info_bits: int,seed: int) -> PreparedBurst:
    if type(n_info_bits) is not int or not 1<=n_info_bits<=1_000_000:
        raise ValueError("n_info_bits must be an integer in [1,1000000]")
    active,pilots,data = carrier_masks(config)
    layout = config.layout()
    const = modulation.get(config.modulation)
    budget = layout.data_re*const.bits_per_symbol
    cap = fec.capacity(budget,config.code_rate)
    rng = np.random.default_rng(np.random.SeedSequence([seed,0]))
    all_info = rng.integers(0,2,n_info_bits,dtype=np.int8)
    info_frames,coded_lengths,grids,refs = [],[],[],[]
    padding = 0
    preamble = np.exp(0.5j*np.pi*(np.arange(len(active))%4))
    pilot_values = np.exp(0.5j*np.pi*(np.arange(len(pilots))%4))
    for start in range(0,n_info_bits,cap):
        bits = all_info[start:start+cap]
        coded = fec.encode(bits,config.code_rate)
        padded = np.pad(coded,(0,budget-coded.size))
        symbols = const.modulate(padded).reshape(len(layout.data_symbols),len(data))
        grid = np.zeros((FRAME_SYMBOLS,FFT_SIZE),dtype=np.complex128)
        grid[:PREAMBLE_SYMBOLS,active%FFT_SIZE] = preamble
        grid[np.ix_(layout.data_symbols,data%FFT_SIZE)] = symbols
        grid[np.ix_(layout.pilot_symbols,pilots%FFT_SIZE)] = pilot_values
        grids.append(grid); refs.append(symbols.ravel())
        info_frames.append(bits); coded_lengths.append(int(coded.size))
        padding += budget-coded.size
    grids = np.asarray(grids)
    time_symbols = np.fft.ifft(grids,axis=-1,norm="ortho")
    wave = np.concatenate((time_symbols[...,-config.cp_samples:],time_symbols),axis=-1).ravel()
    base_power = float(np.mean(np.abs(wave)**2))
    gain = math.sqrt(10**(config.tx_power_db/10)/base_power)
    wave = wave*gain
    return PreparedBurst(config,grids,info_frames,coded_lengths,np.concatenate(refs),wave,gain,padding)


def apply_channel(wave,scenario,seed):
    # One continuous linear convolution, NOT per-symbol circular convolution.
    # RT's bandlimited fractional delays can have negative-lag sinc precursors.
    # Compensate only the array-index offset, preserving the original N samples.
    start = -scenario.tap_l_min
    rx = np.convolve(wave,np.asarray(scenario.taps))[start:start+wave.size]
    rng = np.random.default_rng(np.random.SeedSequence([seed,1]))
    noise = math.sqrt(scenario.noise_power/2)*(rng.standard_normal(wave.size)+1j*rng.standard_normal(wave.size))
    return rx+noise,noise


def _frequency_estimates(observed,pilots,data,noise_est):
    # Receiver prior: fixed exponential 16-tap PDP, independent of this realization.
    delays = np.arange(16)
    pdp = np.exp(-delays/4)
    pdp /= pdp.sum()
    fp = np.exp(-2j*np.pi*np.outer(pilots,delays)/FFT_SIZE)
    fd = np.exp(-2j*np.pi*np.outer(data,delays)/FFT_SIZE)
    rpp = (fp*pdp)@fp.conj().T
    rdp = (fd*pdp)@fp.conj().T
    strength = max(float(np.mean(np.abs(observed)**2))-noise_est,1e-8)
    covariance = rpp+(noise_est/strength+1e-10)*np.eye(len(pilots))
    weights = np.linalg.solve(covariance,rdp.conj().T).conj().T
    # Unknown common (LOS) mean is GLS-estimated ONLY from received pilots.
    # This keeps the estimator unbiased for a flat channel, including sparse pilots.
    inverse_ones = np.linalg.solve(covariance,np.ones(len(pilots)))
    mean = (observed@inverse_ones.conj())/np.sum(inverse_ones).real
    estimates = mean[:,None]+(observed-mean[:,None])@weights.T
    return estimates


def estimate_and_equalize(grid,config):
    active,pilots,data = carrier_masks(config)
    layout = config.layout()
    pilot_values = np.exp(0.5j*np.pi*(np.arange(len(pilots))%4))
    # Preambles estimate noise only; channel estimation uses the selected pilots.
    difference = grid[1,active%FFT_SIZE]-grid[0,active%FFT_SIZE]
    noise_est = max(float(np.mean(np.abs(difference)**2)/2),1e-12)
    # Preserve v1 advanced-index memory order for exact comb LMMSE regression.
    pilot_grid = (grid[PREAMBLE_SYMBOLS:,pilots%FFT_SIZE] if layout.kind == "comb"
                  else grid[np.ix_(layout.pilot_symbols,pilots%FFT_SIZE)])
    observed = pilot_grid/pilot_values
    estimates = _frequency_estimates(observed,pilots,data,noise_est)
    if layout.kind == "full_symbol":
        # Single pilot: constant hold. Multiple pilots: interpolate real/imaginary
        # parts in time; np.interp holds the nearest endpoint outside the span.
        # LMMSE here is frequency denoising followed by this same time rule,
        # not a time-covariance or full 2-D LMMSE estimator.
        estimates = np.asarray([
            np.interp(layout.data_symbols,layout.pilot_symbols,h.real)
            +1j*np.interp(layout.data_symbols,layout.pilot_symbols,h.imag)
            for h in estimates.T]).T
    received = (grid[PREAMBLE_SYMBOLS:,data%FFT_SIZE] if layout.kind == "comb"
                else grid[np.ix_(layout.data_symbols,data%FFT_SIZE)])
    equalized = received*np.conj(estimates)/(np.abs(estimates)**2+1e-12)
    return equalized.ravel(),{"noise_estimate":noise_est,"channel_estimates":estimates}


def receive_burst(wave,prepared):
    c = prepared.config
    frames = wave.reshape(-1,FRAME_SYMBOLS,FFT_SIZE+c.cp_samples)
    grids = np.fft.fft(frames[...,c.cp_samples:],axis=-1,norm="ortho")
    recovered,diagnostics = [],[]
    for grid in grids:
        symbols,diag = estimate_and_equalize(grid,c)
        recovered.append(symbols); diagnostics.append(diag)
    return np.asarray(recovered),diagnostics


def finish_burst(prepared,recovered,diagnostics,scenario,engine,seed):
    c = prepared.config
    const = modulation.get(c.modulation)
    rx_info = []
    for bits,n_coded,symbols in zip(prepared.info_frames,prepared.coded_lengths,recovered):
        # Bound nearest-point allocation even for 256-QAM and large bursts.
        hard = np.concatenate([const.hard_decision(symbols[i:i+2048])[0] for i in range(0,len(symbols),2048)])
        rx_info.append(fec.decode(hard[:n_coded],c.code_rate,int(bits.size)))
    tx = np.concatenate(prepared.info_frames)
    rx = np.concatenate(rx_info)
    samples = int(prepared.tx_wave.size)
    duration = samples/SAMPLE_RATE
    power = float(np.mean(np.abs(prepared.tx_wave)**2))
    _,_,data = carrier_masks(c)
    true_h = prepared.gain*np.fft.fft(np.asarray(scenario.taps),FFT_SIZE)[data%FFT_SIZE]
    if scenario.tap_l_min:
        true_h *= np.exp(-2j*np.pi*data*scenario.tap_l_min/FFT_SIZE)
    # Grader-only diagnostic, not used by the receiver or returned to the agent.
    nmse = [float(np.mean(np.abs(d["channel_estimates"]-true_h)**2)/np.mean(np.abs(true_h)**2)) for d in diagnostics]
    applied = c.resolved()
    applied.update({"measured_tx_power_db":10*math.log10(power),"measured_mean_sample_power":power})
    meta = {"backend":engine,"protocol":c.protocol,"requested_config":c.to_dict(),"applied_config":applied,
            "n_info_bits":int(tx.size),"n_coded_bits":sum(prepared.coded_lengths),
            "effective_code_rate":tx.size/sum(prepared.coded_lengths),
            "padding_bits":prepared.padding_bits,"frame_count":len(prepared.info_frames),
            "tx_samples":samples,"actual_airtime_s":duration,
            "information_rate_bps":tx.size/duration,"spectral_efficiency_bits_s_hz":tx.size/duration/SAMPLE_RATE,
            "scenario_id":scenario.identity,"config_hash":c.config_hash,
            "pilot_count":len(prepared.info_frames)*applied["pilot_re_per_frame"]}
    result = LinkResult(c.modulation,tx,rx,prepared.refs,np.asarray(recovered).ravel(),prepared.refs,meta)
    if scenario.rt_snapshot_json:
        meta['channel_mode'] = scenario.mode
    audit = {"receiver_implementation":FIXED_RECEIVER,"seed":seed,"channel_estimation_nmse":float(np.mean(nmse)),"true_taps":[[t.real,t.imag] for t in scenario.taps],
             "scenario_noise_power":scenario.noise_power,"tx_wave_sha256":hashlib.sha256(prepared.tx_wave.tobytes()).hexdigest(),
             "rx_symbols_sha256":hashlib.sha256(np.asarray(recovered).tobytes()).hexdigest()}
    if scenario.rt_snapshot_json:
        audit.update(tap_l_min=scenario.tap_l_min,rt_snapshot=json.loads(scenario.rt_snapshot_json))
    return result,audit


def run_reference(config,n_info_bits,scenario=None,seed=101):
    scenario = scenario or ChannelScenario()
    prepared = prepare_burst(config,n_info_bits,seed)
    received,_ = apply_channel(prepared.tx_wave,scenario,seed)
    recovered,diag = receive_burst(received,prepared)
    return finish_burst(prepared,recovered,diag,scenario,"ofdm-numpy-reference",seed)

