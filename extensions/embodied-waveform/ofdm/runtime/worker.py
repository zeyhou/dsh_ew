"""Run the packaged OFDM engine over a local, newline-delimited process pipe."""

import json
import os
import sqlite3
import sys
import threading
from contextlib import contextmanager
from pathlib import Path

# Isolated Python omits the script directory from sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
protocol_output = sys.stdout


def emit(event, **fields):
    print(json.dumps({"protocol": 1, "event": event, **fields}, allow_nan=False), file=protocol_output, flush=True)


def runtime(engine):
    import numpy
    import scipy
    from gr_autopilot.ofdm.config import AXES, PROTOCOL
    from gr_autopilot.ofdm.full_search import implementation_hash
    from gr_autopilot.ofdm.native_fec import SOURCE_HASH, _lib

    versions = {"python": sys.version.split()[0], "numpy": numpy.__version__, "scipy": scipy.__version__}
    if engine == "gnuradio":
        from gnuradio import gr
        versions["gnuradio"] = gr.version()
    elif engine in ("sionna2", "sionna2-cuda"):
        from importlib.metadata import version
        from gr_autopilot.ofdm.sionna_backend import trial_runner
        trial_runner(engine)
        versions.update(sionna=version("sionna"), torch=version("torch"))
    elif engine != "numpy":
        raise ValueError("Unknown OFDM backend.")
    return {"engine": engine, "phy": PROTOCOL, "versions": versions, "axes": AXES,
            "implementation": implementation_hash(engine), "native_fec": SOURCE_HASH if _lib else None}


@contextmanager
def lease(directory):
    db = sqlite3.connect(directory / "writer.sqlite", timeout=0)
    try:
        try:
            db.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as error:
            if getattr(error, "sqlite_errorcode", None) == getattr(sqlite3, "SQLITE_BUSY", 5):
                from gr_autopilot.tools.service import ToolError
                raise ToolError("experiment_busy", "Wait for the active experiment job to release its writer.") from error
            raise
        yield
    finally:
        db.close()


def pause_on_input(cancel):
    line = os.read(sys.stdin.fileno(), 64)
    if not line or line.strip() == b"pause":
        cancel.set()


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def existing_directory(value):
    """Use Win32 extended paths for reports nested under the experiment directory."""
    path = Path(value).resolve(strict=True)
    absolute = str(path)
    if os.name != "nt" or absolute.startswith("\\\\?\\"):
        return path
    if absolute.startswith("\\\\"):
        return Path("\\\\?\\UNC\\" + absolute[2:])
    return Path("\\\\?\\" + absolute)


def checkpoint(directory, config, phase, status=None, **fields):
    from gr_autopilot.ofdm.manual_state import write_json
    status = status or {}
    summary = {"phase": phase, "objective": config["objective"], "engine": config["engine"],
               "screened": status.get("measured_unique_configs", 0),
               "coverage": status.get("screening_coverage"), **fields}
    write_json(directory / "progress.json", summary)
    emit("progress", value=summary)
    return summary


def experiment(directory, config, fingerprint, create):
    from gr_autopilot.ofdm.config import AXES, enumerate_configs
    from gr_autopilot.ofdm.intent import validate_intent
    from gr_autopilot.ofdm.manual_state import write_json
    from gr_autopilot.ofdm.service import OfdmService, objective_contract
    from gr_autopilot.tools.service import ToolError

    objective = objective_contract(config["objective"])
    validate_intent(config["goal"], objective)
    space = config.get("space", AXES)
    enumerate_configs(space)
    identity = directory / "runtime.json"
    if identity.exists():
        if read_json(identity) != json.loads(json.dumps(fingerprint)):
            raise ToolError("runtime_changed", "Reopen with the original Python environment and backend.")
    elif create:
        write_json(identity, fingerprint)
    else:
        raise ToolError("experiment_incomplete", "The experiment has not recorded its runtime yet.")
    service = OfdmService(engine=config["engine"], runs_dir=directory / "runs")
    if service.manager.info("experiment"):
        service.switch_experiment("experiment")
    elif create:
        service.start_experiment("experiment", config["goal"])
    else:
        raise ToolError("experiment_incomplete", "The experiment has not started yet.")
    return service, objective, space


def next_confirmation(service, status, objective):
    if objective["kind"] == "min_power":
        return (status["power_confirmation"] or {}).get("next_config")
    if objective["kind"] == "max_efficiency":
        return (status["efficiency_confirmation"] or {}).get("next_config")
    ranked = sorted(filter(service._admissible, service._screens.values()), key=service._rank)
    return next((row["requested_config"] for row in ranked[:3]
                 if not service._confirmation_attempts.get(row["config_hash"], {}).get("complete")), None)


def report(service):
    from gr_autopilot.tools.service import ToolError

    ticket = service.prepare_report()
    delivered = service.deliver_report(ticket["report_id"])
    if not delivered["valid"]:
        raise ToolError("report_verification_failed", "The report failed experiment evidence verification.")
    artifact = delivered["artifact"]
    data = read_json(service.experiment_dir / artifact["json"])
    return {"deliveryId": delivered["delivery_id"], "contentSha256": delivered["content_sha256"],
            "markdown": delivered["approved_report"], "evidence": data}


def run(directory, config, fingerprint, cancel):
    from gr_autopilot.tools.service import ToolError

    service, objective, space = experiment(directory, config, fingerprint, create=True)
    try:
        while service.current_experiment()["ended_at"] is None:
            status = service.get_status()
            if status["status"] == "resume_blocked":
                error = status["resume_error"]
                raise ToolError(error["code"], error["message"])
            if cancel.is_set():
                return checkpoint(directory, config, "paused", status)
            offset = status["next_screen_offset"]
            if not status["screening_coverage"]:
                offset = 0
            if offset is not None:
                checkpoint(directory, config, "screening", status)
                page = service.evaluate_link_candidates(objective, space=space, offset=offset,
                                                        n_info_bits=config["screenBits"], limit=config["pageSize"])
                if any(row["status"] == "failed" for row in page["results"]):
                    raise ToolError("screening_failed", "A screening trial failed. Committed trials are retained.")
                continue

            candidate = next_confirmation(service, status, objective)
            if candidate is not None:
                checkpoint(directory, config, "confirming", status)
                result = service.confirm_link_config(candidate, n_info_bits=config["confirmationBits"],
                                                     repeats=config["repeats"])
                if result["status"] == "confirmation_failed":
                    raise ToolError("confirmation_failed", "A confirmation trial failed. Committed repetitions are retained.")
                continue
            service.finish_experiment()

        delivered = report(service)
        facts = delivered["evidence"]["facts"]
        return checkpoint(directory, config, "completed", service.get_status(),
                          selection=facts["selection_status"], selectedConfig=facts["selected_config"],
                          totals=facts["totals"], deliveryId=delivered["deliveryId"])
    finally:
        service.ledger.store.close()


def main(request):
    if request["action"].startswith("single_carrier_"):
        from single_carrier import run_single_carrier
        return run_single_carrier(request)
    if request["action"] == "probe":
        return runtime(request["engine"])
    if request["action"] == "export_iq":
        output_directory = existing_directory(request["outputDirectory"])
    if request["action"] == "export_iq" and request["directory"] is None:
        from export_iq import export_iq
        return export_iq(output_directory, request["config"], request["informationBits"], request["seed"])
    directory = existing_directory(request["directory"])
    config = read_json(directory / "request.json")
    fingerprint = runtime(config["engine"])
    with lease(directory):
        if request["action"] == "run":
            cancel = threading.Event()
            threading.Thread(target=pause_on_input, args=(cancel,), daemon=True).start()
            try:
                return run(directory, config, fingerprint, cancel)
            except Exception as error:
                previous = directory / "progress.json"
                last = read_json(previous) if previous.exists() else {}
                checkpoint(directory, config, "failed", {"measured_unique_configs": last.get("screened", 0),
                           "screening_coverage": last.get("coverage")}, code=getattr(error, "code", "execution_failed"))
                raise
        if request["action"] in ("report", "export_iq"):
            service, _, _ = experiment(directory, config, fingerprint, create=False)
            try:
                delivered = report(service)
                if request["action"] == "report":
                    return delivered
                from export_iq import export_iq
                from gr_autopilot.tools.service import ToolError
                selected = delivered["evidence"]["facts"]["selected_config"]
                if selected is None:
                    raise ToolError("no_confirmed_configuration", "Export requires a confirmed configuration or an explicit configuration.")
                return export_iq(output_directory, selected, request["informationBits"], request["seed"])
            finally:
                service.ledger.store.close()
    raise ValueError("Unknown OFDM worker action.")


if __name__ == "__main__":
    # GNU Radio and its child processes can write native diagnostics to fd 1.
    protocol_output = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    try:
        request = json.loads(sys.stdin.buffer.raw.readline(512 * 1024))
        emit("result", value=main(request))
    except Exception as error:
        emit("error", code=getattr(error, "code", "runtime_unavailable" if isinstance(error, ImportError)
                                   else "execution_failed"), message=getattr(error, "message", str(error))[:400])
        sys.exit(1)
