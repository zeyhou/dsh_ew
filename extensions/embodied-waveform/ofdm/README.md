# Local waveform simulation

English | [中文](README.zh.md)

Embodied Waveform starts a local worker with the configured Python interpreter. The worker reads experiment requests from standard input and writes progress and results to standard output. GNU Radio diagnostics go to standard error. Each experiment has its own SQLite ledger and writer lease. The [usage guide](../USAGE.md#运行-ofdm-仿真实验) covers experiment objectives and startup.

## Runtime source

`runtime/SOURCE.lock.json` records SHA-256 hashes for the OFDM implementation and its source dependencies from the `gr-autopilot-1116` working tree. The sampling, coding, metrics, screening, confirmation and reporting source files retain their original bytes. `runtime/gr_autopilot/tools/service.py` supplies the simulation ledger lifecycle. `runtime/gr_autopilot/telemetry/__init__.py` enables file telemetry. The distribution omits the workbench launcher, original MCP server and radio hardware controls. The source lock records attribution. See [COPYING](runtime/COPYING) for the license.

The acceptance matrix is in `tests/ofdm-fixtures.json`. The reference program `tests/ofdm-reference.py` loads the original source from an explicit directory and uses an in-process tool client. Set its output directory inside the Embodied Waveform workspace and run it with `python -I -B` to keep the upstream source directory read-only. The reference file records configurations, seeds and per-trial metrics for comparison with the Embodied Waveform ledger.

## State and failure handling

Experiment state lives in the DSH data directory, organized by local workspace and experiment ID. Resuming requires the original Python runtime and measurement budgets. Stopping a job asks the worker to save progress at a batch boundary before exiting. If the worker exits before it pauses, the status tool shows the last checkpoint and resuming rereads the committed SQL ledger.

`ofdm_report` rechecks a completed experiment and writes the report to the workspace. If the destination contains different content, the tool preserves that file and returns an error. Use `present` to deliver verified files.

## Transmit I/Q export

`ofdm_export_iq` accepts an explicit five-parameter configuration or retrieves a confirmed configuration from a completed experiment in the current workspace. It generates a new, deterministic reference PHY burst for the supplied information-bit count and seed. The recording contains transmit baseband before the channel at 1 MS/s with normalized amplitude. The tool publishes the SigMF metadata only after checking the binary samples and their SHA-256. Pass the metadata path to `waveform_inspect` or `waveform_analyze`.

## Single-carrier runtime

The [single-carrier lab](../USAGE.md#运行单载波实验) uses the same host-configured worker as OFDM. The DSP catalog is backed by the pinned module registry. NumPy runs the symbol-rate AWGN reference. GNU Radio builds the requested chain and scores the recovered symbols against the seeded payload. Failed synchronization produces an error before the tool publishes plots.

The Companion converter accepts UTF-8 GNU Radio 3.10 YAML with a supported linear transmitter, AWGN channel and receiver. It reads parameters without evaluating Python expressions. The converter rebuilds the flowgraph from packaged blocks and uses the simulation request for payload, noise and seed. Diagnostics record the actual scoring count, constellation samples and normalized recovered-symbol spectrum.
