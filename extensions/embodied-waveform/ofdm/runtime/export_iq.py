"""Generate a deterministic SigMF recording from the sample-level transmit PHY."""

import hashlib
import json
from pathlib import Path

import numpy as np

from gr_autopilot.ofdm.config import OfdmConfig, SAMPLE_RATE
from gr_autopilot.ofdm.phy import prepare_burst
from gr_autopilot.tools.service import ToolError


def export_iq(directory, config, information_bits, seed):
    """Write the little-endian complex samples to the worker's staging directory."""
    if type(information_bits) is not int or not 1 <= information_bits <= 1_000_000:
        raise ToolError("invalid_export", "Use 1 to 1,000,000 information bits.")
    if type(seed) is not int or not 0 <= seed <= 0xFFFFFFFF:
        raise ToolError("invalid_export", "Use an unsigned 32-bit seed.")
    try:
        spec = OfdmConfig.from_dict(config)
    except ValueError as error:
        raise ToolError("invalid_export_configuration", str(error)) from error
    burst = prepare_burst(spec, information_bits, seed)
    samples = np.asarray(burst.tx_wave, dtype="<c8")
    if not np.isfinite(samples).all():
        raise ToolError("invalid_samples", "The OFDM generator produced non-finite samples.")
    view = memoryview(samples).cast("B")
    data_hash = hashlib.sha256(view).hexdigest()
    recipe = {"config": spec.to_dict(), "information_bits": information_bits, "seed": seed}
    metadata = {
        "global": {
            "core:datatype": "cf32_le",
            "core:sample_rate": SAMPLE_RATE,
            "core:version": "1.2.6",
            "core:sha512": hashlib.sha512(view).hexdigest(),
            "core:description": "OFDM reference transmit baseband, normalized amplitude. "
                                + json.dumps(recipe, sort_keys=True, separators=(",", ":")),
        },
        "captures": [{"core:sample_start": 0}],
        "annotations": [],
    }
    with (Path(directory) / "waveform.sigmf-data").open("xb") as stream:
        stream.write(view)
    return {"metadata": metadata, "dataSha256": data_hash, "sampleRateHz": SAMPLE_RATE,
            "samples": int(samples.size), "bytes": view.nbytes, "config": recipe["config"],
            "informationBits": information_bits, "seed": seed}
