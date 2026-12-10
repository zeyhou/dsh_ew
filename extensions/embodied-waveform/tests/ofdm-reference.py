"""Run the small reference matrix against an explicitly supplied original source tree."""

import json
import sys
from pathlib import Path

source, fixture_path, output = map(Path, sys.argv[1:4])
engine = sys.argv[4]
sys.path.insert(0, str(source))

from gr_autopilot.ofdm.manifest import OfdmMCPServer
from gr_autopilot.ofdm.service import OfdmService
from gr_autopilot.tools.mcp_stdio import InProcessClient


def exercise(case, fixture):
    kind = case["objective"]["kind"]
    service = OfdmService(engine=engine, runs_dir=output / kind)
    client = InProcessClient(OfdmMCPServer(service))
    binding = client.call("start_experiment", name="reference", goal=case["goal"])["experiment_binding"]

    def call(name, **arguments):
        return client.call(name, experiment_binding=binding, **arguments)

    page = call("evaluate_link_candidates", objective=case["objective"],
                space=fixture["space"], n_info_bits=fixture["screenBits"], limit=fixture["pageSize"])
    ber_queue = []
    while True:
        state = call("get_status")
        offset = state["next_screen_offset"]
        if offset is not None:
            page = call("evaluate_link_candidates", objective=case["objective"],
                        space=fixture["space"], n_info_bits=fixture["screenBits"],
                        limit=fixture["pageSize"], offset=offset)
            continue
        if kind == "min_ber":
            ber_queue = [row["config"] for row in page["top_candidates"][:3]]
        else:
            proof = state["power_confirmation"] if kind == "min_power" else state["efficiency_confirmation"]
            ber_queue = [proof["next_config"]] if proof and proof["next_config"] else []
        if not ber_queue:
            break
        for candidate in ber_queue:
            call("confirm_link_config", config=candidate, n_info_bits=fixture["confirmationBits"],
                 repeats=fixture["repeats"])
        if kind == "min_ber":
            break
    call("finish_experiment")
    ticket = call("prepare_report")
    delivered = call("deliver_report", report_id=ticket["report_id"])
    assert delivered["valid"]
    evidence = json.loads((service.experiment_dir / delivered["artifact"]["json"]).read_text(encoding="utf-8"))["facts"]
    summary = {key: evidence[key] for key in ("selected_config", "selection_status", "totals")}
    summary["ledger"] = [
        {"phase": row["params"]["phase"], "seed": row["params"]["seed"], "config": row["params"]["config_hash"],
         "metrics": row["metrics"]}
        for row in service.ledger.read() if row.get("metrics", {}).get("n_bits")
    ]
    return summary


if __name__ == "__main__":
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    results = {case["objective"]["kind"]: exercise(case, fixture) for case in fixture["experiments"]}
    (output / "reference-results.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
