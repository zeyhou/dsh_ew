"""SQL-derived ordered confirmation evidence for the max-efficiency fallback policy."""
from __future__ import annotations
import json
import math
from pathlib import Path
from gr_autopilot.ofdm.config import OfdmConfig
from gr_autopilot.tools.service import ToolError

POLICY = "efficiency-fallback-v1"

def evidence(service,include_attempts=False):
    path=service.experiment_dir/"screen_scope.json" if service.experiment_dir else None
    if path is None or not path.is_file():return None
    scope=json.loads(path.read_text(encoding="utf8"))
    if scope.get("confirmation_policy")!=POLICY:return None
    objective=scope["objective"]
    if objective["kind"]!="max_efficiency":return None
    rows=service.ledger.read()
    def valid(row):
        m=row.get("metrics",{});p=row.get("params",{})
        if not m.get("n_bits",0):return False
        if type(m["n_bits"]) is not int or m["n_bits"]<1:
            raise ToolError("efficiency_evidence_mismatch","invalid information-bit budget")
        c=OfdmConfig.from_dict(p["requested_config"])
        a=p["applied_config"]
        if p["config_hash"]!=c.config_hash or any(a.get(k)!=v for k,v in c.to_dict().items()):
            raise ToolError("efficiency_evidence_mismatch","configuration identity disagrees with SQL evidence")
        if (type(m["n_errors"]) is not int or not 0<=m["n_errors"]<=m["n_bits"] or
            not math.isclose(m["BER"],m["n_errors"]/m["n_bits"],abs_tol=1e-14,rel_tol=1e-12)):
            raise ToolError("efficiency_evidence_mismatch","invalid information-bit counts")
        return True
    def feasible(row):
        return (row["metrics"]["BER"]<objective["ber_limit"] and
                row["params"]["applied_config"]["measured_tx_power_db"]<=objective["power_cap_db"]+1e-5)
    screens={}
    for r in rows:
        if r["params"].get("phase")=="screen" and valid(r):
            if r["metrics"]["n_bits"]!=scope["n_info_bits"]:
                raise ToolError("efficiency_evidence_mismatch","screening budget differs from scope")
            screens[r["params"]["config_hash"]]=r
    def rank(r):
        p,m=r["params"],r["metrics"]
        return (-m["spectral_efficiency_bits_s_hz"],p["requested_config"]["tx_power_db"],m["BER"],p["config_hash"])
    queue=sorted((r for r in screens.values() if feasible(r)),key=rank)
    groups={}
    for r in rows:
        if r["params"].get("phase")!="confirmation":continue
        p=r["params"];a=p.get("confirmation_attempt")
        if not a:
            raise ToolError("efficiency_evidence_mismatch","ordered confirmation attempt identity missing")
        groups.setdefault(a["id"],[]).append(r)
    latest={};index=0;budget=None;winner=None;trial_ids=set();seeds=set()
    for group in groups.values():
        p=group[0]["params"];h=p["config_hash"];a=p["confirmation_attempt"]
        current_budget={"n_info_bits":a["n_info_bits"],"repeats":a["repeats"]}
        if type(a["repeats"]) is not int or not 3<=a["repeats"]<=5:
            raise ToolError("efficiency_evidence_mismatch","invalid repetition budget")
        if budget is None:budget=current_budget
        if current_budget!=budget or budget["n_info_bits"]<=scope["n_info_bits"]:
            raise ToolError("efficiency_evidence_mismatch","confirmation budgets differ")
        if winner is not None or index>=len(queue) or h!=queue[index]["params"]["config_hash"]:
            raise ToolError("efficiency_confirmation_order","confirmation must follow the screening efficiency order")
        if any(r["params"].get("confirmation_attempt")!=a or r["params"].get("config_hash")!=h for r in group):
            raise ToolError("efficiency_evidence_mismatch","mixed confirmation attempt")
        measured=[r for r in group if valid(r)]
        if len(measured)>a["repeats"]:
            raise ToolError("efficiency_evidence_mismatch","extra successful confirmation rows")
        for r in measured:
            t=r["params"]["trial_id"];seed=r["params"]["seed"]
            if r["metrics"]["n_bits"]!=a["n_info_bits"] or t in trial_ids or seed in seeds:
                raise ToolError("efficiency_evidence_mismatch","reused confirmation or information budget mismatch")
            trial_ids.add(t);seeds.add(seed)
        complete=len(measured)==a["repeats"]
        passes=complete and all(feasible(r) for r in measured)
        n=sum(r["metrics"]["n_bits"] for r in measured);errors=sum(r["metrics"]["n_errors"] for r in measured)
        summary={"rank":index+1,"config":p["requested_config"],"config_hash":h,
            "status":"passed" if passes else "failed_constraints" if complete else "measurement_incomplete",
            "n_bits":n,"n_errors":errors,"BER":errors/n if n else None,
            "trial_ids":[r["params"]["trial_id"] for r in measured]}
        latest[h]=summary
        if passes:winner=h
        elif complete:index+=1
    import hashlib
    order=[r["params"]["config_hash"] for r in queue]
    complete=winner is not None or index==len(queue)
    result={"policy":POLICY,"candidate_count":len(queue),"screened_configurations":len(screens),
        "confirmed_pass":sum(v["status"]=="passed" for v in latest.values()),
        "confirmed_fail":sum(v["status"]=="failed_constraints" for v in latest.values()),
        "measurement_incomplete":sum(v["status"]=="measurement_incomplete" for v in latest.values()),
        "unconfirmed_count":len(queue)-sum(v["status"]!="measurement_incomplete" for v in latest.values()),
        "remaining_required_count":0 if complete else len(queue)-index,
        "complete":complete,"stop_reason":"first_feasible_found" if winner else "candidates_exhausted" if queue and complete else "no_screened_feasible_candidate" if complete else "confirmation_pending",
        "next_config":None if complete else queue[index]["params"]["requested_config"],
        "winner_hash":winner,"confirmation_budget":budget,
        "order_sha256":hashlib.sha256(json.dumps(order,separators=(",",":")).encode()).hexdigest(),
        "scope":"short-test feasible configurations ordered by short-test actual efficiency, then power, BER and hash; first long-test feasible candidate"}

    if include_attempts:result["attempts"]=list(latest.values())
    return result
