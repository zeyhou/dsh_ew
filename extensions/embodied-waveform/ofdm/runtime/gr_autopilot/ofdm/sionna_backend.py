"""Sample-domain Sionna PHY 2 execution, using the protocol's own receiver."""
from importlib.metadata import version

import numpy as np
import torch
from sionna.phy.channel import ApplyTimeChannel
from sionna.phy.ofdm import OFDMDemodulator, OFDMModulator

from .config import FFT_SIZE
from .phy import apply_channel, estimate_and_equalize, finish_burst, prepare_burst

if version("sionna").split(".")[0] != "2":
    raise ImportError("The sionna2 engine requires Sionna PHY 2.x")


def _filter(wave, scenario):
    # Overlap-save bounds Sionna's time-by-tap index matrix for long confirmations.
    taps = torch.tensor(scenario.taps, dtype=wave.dtype, device=wave.device).reshape(1, 1, 1, 1, 1, 1, -1)
    length = taps.numel()
    offset = -scenario.tap_l_min
    padded = torch.nn.functional.pad(wave, (length - 1 - offset, offset))
    output = torch.empty_like(wave)
    channel = None
    previous_size = 0
    for start in range(0, wave.numel(), 16384):
        stop = min(start + 16384, wave.numel())
        window = padded[start:stop + length - 1]
        if window.numel() != previous_size:
            channel = ApplyTimeChannel(window.numel(), length, precision="single", device=str(wave.device))
            previous_size = window.numel()
        filtered = channel(window.reshape(1, 1, 1, -1), taps).flatten()
        output[start:stop] = filtered[length - 1:length - 1 + stop - start]
    return output


@torch.inference_mode()
def run_sionna(config, n_info_bits, scenario, seed, *, device="cpu"):
    burst = prepare_burst(config, n_info_bits, seed)
    grid = torch.as_tensor(burst.grids, dtype=torch.complex64, device=device)
    mod = OFDMModulator(config.cp_samples, precision="single", device=device)
    demod = OFDMDemodulator(FFT_SIZE, 0, config.cp_samples, precision="single", device=device)
    # Sionna centers DC. The project grid stores DC at bin zero.
    tx = (mod(torch.fft.fftshift(grid, dim=-1)) * burst.gain).flatten()
    _, noise = apply_channel(burst.tx_wave, scenario, seed)
    received = _filter(tx, scenario) + torch.as_tensor(noise, dtype=tx.dtype, device=device)
    frames = torch.fft.ifftshift(demod(received), dim=-1).cpu().numpy().reshape(grid.shape)
    recovered, diagnostics = [], []
    for frame in frames:
        symbols, diag = estimate_and_equalize(frame.astype(np.complex128), config)
        recovered.append(symbols.astype(np.complex64))
        diagnostics.append(diag)
    burst.tx_wave = tx.cpu().numpy().astype(np.complex128)
    backend = "ofdm-sionna2-cuda" if tx.is_cuda else "ofdm-sionna2"
    return finish_burst(burst, np.asarray(recovered, dtype=np.complex128), diagnostics,
                        scenario, backend, seed)


def cuda_trial(config, n_info_bits, scenario, seed):
    return run_sionna(config, n_info_bits, scenario, seed, device="cuda:0")


def trial_runner(engine):
    if engine == "sionna2":
        return run_sionna
    if engine != "sionna2-cuda":
        raise ValueError(f"Unknown Sionna engine {engine}")
    if not torch.cuda.is_available():
        raise RuntimeError("sionna2-cuda requires an available CUDA GPU")
    return cuda_trial
