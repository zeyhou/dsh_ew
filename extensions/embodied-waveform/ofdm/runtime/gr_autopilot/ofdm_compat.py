"""Execution identity compatibility for the verified GNU Radio/NumPy release pair."""


def legacy_identity(engine, current):
    # Adding CUDA does not change the CPU PHY's operations or its stored records.
    if current == "a68d3217dcb87814313b3bcc3e2870ec63c48ba4791fb8bd1d05dedc04be61ef" and engine in ("gnuradio", "numpy", "sionna2"):
        current = "10ef0b7c2d9b25759438640518c29ed381899c2647eb2296ecf6a7994d27c90f"
    # Only these exact source trees share the original engines' execution semantics.
    if engine in ("gnuradio", "numpy") and current == "10ef0b7c2d9b25759438640518c29ed381899c2647eb2296ecf6a7994d27c90f":
        return "63afe21e4eacc090923e1d7da7013a11975196d824714fedc908e46ac557d1c1"
    return current
