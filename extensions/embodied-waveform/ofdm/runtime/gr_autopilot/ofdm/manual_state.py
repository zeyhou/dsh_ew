"""Durable identity and SQL recovery for Agent-driven, paged experiments.

The ledger is the measurement authority. The small journal reserves confirmation
identities/seeds before measuring; it never substitutes cached numbers for SQL.
"""
from __future__ import annotations
import json
import math
from gr_autopilot.ofdm.config import PROTOCOL, OfdmConfig
from gr_autopilot.tools.service import ToolError

VERSION = "agent-paged-v1"


def write_json(path, value):
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False), encoding="utf8")
    temp.replace(path)


def identity(service):
    from gr_autopilot.ofdm.full_search import implementation_hash
    from gr_autopilot.ofdm.native_fec import _lib, SOURCE_HASH
    return {"protocol": PROTOCOL, "engine": service.engine,
            "scenario_id": service._scenario.identity,
            "implementation_sha256": implementation_hash(service.engine),
            "native_fec_sha256": SOURCE_HASH if _lib is not None else None}


def operations(service):
    path = service.experiment_dir / "manual_operations.json"
    return json.loads(path.read_text(encoding="utf8")) if path.is_file() else {}


def restore(service):
    """Read only. Legacy histories are never silently stamped with new identities."""
    if service.experiment_dir is None:
        return
    path = service.experiment_dir / "screen_scope.json"
    if not path.is_file() or (service.experiment_dir / "full_search.sqlite").is_file():
        return
    scope = json.loads(path.read_text(encoding="utf8"))
    if scope.get("manual_protocol") != VERSION:
        raise ToolError("manual_legacy_read_only", "Historical manual evidence is preserved read-only; start a new experiment")
    if scope.get("execution_identity") != identity(service):
        raise ToolError("manual_identity_changed", "Protocol/source/engine/scenario changed; preserve this experiment and start a new one")
    from gr_autopilot.ofdm.reporting import digest
    configs = {OfdmConfig.from_dict(c).config_hash: c for c in scope["configs"]}
    if digest(sorted(configs)) != scope["catalog_sha256"]:
        raise ToolError("manual_evidence_mismatch", "Screening catalog identity changed")
    objective = service._bind_objective(scope["objective"])
    screens, groups, seen = {}, {}, set()
    journal = operations(service)
    seeds = [seed for a in journal.values() for seed in a["seeds"]]
    for row in service.ledger.read():
        p, m = row["params"], row.get("metrics", {})
        if p.get("phase") not in ("screen", "confirmation"):
            continue
        if p.get("seed", 0) >= 1001:
            seeds.append(p["seed"])
        if not m.get("n_bits"):
            continue
        c = OfdmConfig.from_dict(p["requested_config"])
        if (p.get("config_hash") != c.config_hash or c.config_hash not in configs
                or p.get("scenario_id") != service._scenario.identity
                or any(p["applied_config"].get(k) != v for k, v in c.to_dict().items())
                or abs(p["applied_config"]["measured_tx_power_db"] - c.tx_power_db) > 1e-5
                or c.tx_power_db > objective["power_cap_db"]
                or type(m["n_bits"]) is not int or type(m["n_errors"]) is not int
                or not 0 <= m["n_errors"] <= m["n_bits"]
                or not math.isclose(m["BER"], m["n_errors"] / m["n_bits"], rel_tol=1e-12, abs_tol=1e-14)
                or not math.isfinite(m["actual_airtime_s"]) or m["actual_airtime_s"] <= 0):
            raise ToolError("manual_evidence_mismatch", "Configuration, scenario, power or measurement counts disagree")
        trial_id = p.get("trial_id")
        if not trial_id or trial_id in seen:
            raise ToolError("manual_evidence_mismatch", "Missing or duplicate trial identity")
        seen.add(trial_id)
        trial = {"status": "measured", "trial_id": trial_id, "phase": p["phase"],
                 "config_hash": c.config_hash, "requested_config": c.to_dict(),
                 "applied_config": p["applied_config"], "scenario_id": p["scenario_id"],
                 "backend": "ofdm-" + service.engine, "metrics": m, "elapsed_seconds": 0}
        if p["phase"] == "screen":
            if c.config_hash in screens or m["n_bits"] != scope["n_info_bits"] or p["seed"] != 101:
                raise ToolError("manual_evidence_mismatch", "Duplicate screening or changed screening budget/seed")
            screens[c.config_hash] = trial
        else:
            a = journal.get(c.config_hash)
            if (not a or p.get("confirmation_attempt") != {k: a[k] for k in ("id", "n_info_bits", "repeats")}
                    or p["seed"] not in a["seeds"] or m["n_bits"] != a["n_info_bits"]):
                raise ToolError("manual_evidence_mismatch", "Confirmation journal identity or budget differs")
            groups.setdefault(c.config_hash, []).append((p["seed"], trial))
    budgets = {(a["n_info_bits"], a["repeats"]) for a in journal.values()}
    if len(budgets) > 1:
        raise ToolError("manual_evidence_mismatch", "Confirmation budgets differ")
    confirmed, attempts = {}, {}
    service._objective = objective
    for h, a in journal.items():
        values = sorted(groups.get(h, []))
        if h not in screens or len({seed for seed, _ in values}) != len(values):
            raise ToolError("manual_evidence_mismatch", "Unscreened or duplicate confirmation")
        rows = [r for _, r in values]
        complete = len(rows) == a["repeats"]
        attempts[h] = {"complete": complete, "trial_ids": [r["trial_id"] for r in rows]}
        if not complete:
            continue
        bits = sum(r["metrics"]["n_bits"] for r in rows)
        errors = sum(r["metrics"]["n_errors"] for r in rows)
        airtime = sum(r["metrics"]["actual_airtime_s"] for r in rows)
        final = {**rows[-1], "confirmation_trial_ids": attempts[h]["trial_ids"],
                 "per_trial_constraints_pass": all(service._admissible(r) for r in rows),
                 "scope": "selected from independently confirmed finalists; empirical BER only",
                 "metrics": {"n_bits": bits, "n_errors": errors, "BER": errors / bits,
                             "actual_airtime_s": airtime, "information_rate_bps": bits / airtime,
                             "spectral_efficiency_bits_s_hz": bits / airtime / 1e6}}
        if final["per_trial_constraints_pass"] and service._admissible(final):
            confirmed[h] = final
    service._screens, service._confirmed, service._confirmation_attempts = screens, confirmed, attempts
    service._selected = min(confirmed.values(), key=service._rank, default=None)
    if service._selected is not None:
        service._spec = OfdmConfig.from_dict(service._selected['requested_config'])
    service._confirm_budget = next(iter(budgets), None)
    service._confirm_index = max(seeds, default=1000) - 1000
    service._screen_manifest = scope


def next_screen_offset(service):
    scope = service._screen_manifest
    if not scope or scope["mode"] != "space":
        return None
    from gr_autopilot.ofdm.power_search import plan
    tier=plan(service)
    if tier is not None and tier["phase"]!="screening":return None
    for i, config in enumerate(scope["configs"]):
        c = OfdmConfig.from_dict(config)
        if (c.tx_power_db <= service._objective["power_cap_db"] and c.config_hash not in service._screens
                and (tier is None or c.tx_power_db==tier["current_power_db"])):
            return i
    return None
