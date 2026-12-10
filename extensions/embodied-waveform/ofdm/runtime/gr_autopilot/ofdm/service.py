"""MCP-facing OFDM lifecycle with atomic configurations and framework-owned grading."""
from __future__ import annotations
from functools import wraps
import json
import math
from pathlib import Path
import threading
import time
import uuid
from gr_autopilot.link.backend import LinkBackend
from gr_autopilot.ofdm.config import AXES,OfdmConfig,enumerate_configs,PROTOCOL,CATALOG_SIZE,FIXED_RECEIVER
from gr_autopilot.ofdm.phy import ChannelScenario,run_reference
from gr_autopilot.scoring.metrics import compute_metrics
from gr_autopilot.tools.service import AutopilotService,ToolError
from gr_autopilot.ledger import LedgerEntry


def locked(method):
    @wraps(method)
    def wrapper(self,*args,**kwargs):
        with self._ofdm_lock:
            return method(self,*args,**kwargs)
    return wrapper


class _OfdmOnlyBackend(LinkBackend):
    name="ofdm-config-only"
    def run_link(self,params):
        raise ValueError("OFDM requires evaluate_link_candidates, not legacy FlowgraphSpec")


def integer(value,name,lo,hi):
    if type(value) is not int or not lo<=value<=hi:
        raise ToolError("invalid_parameter",f"{name} must be an integer in [{lo},{hi}]")
    return value


def objective_contract(value):
    if not isinstance(value,dict):
        raise ToolError("invalid_objective","objective must be an object")
    kind=value.get("kind")
    constrained_ber=kind in ("max_efficiency","min_power")
    allowed={"kind","power_cap_db"}|({"ber_limit"} if constrained_ber else set())
    required={"kind"}|({"ber_limit"} if constrained_ber else {"power_cap_db"})
    if kind not in ("max_efficiency","min_ber","min_power") or set(value)-allowed or required-set(value):
        raise ToolError("invalid_objective","max_efficiency/min_power require ber_limit; min_ber requires power_cap_db")
    limit=value.get("ber_limit")
    cap=value.get("power_cap_db",6.0)
    if isinstance(cap,bool) or not isinstance(cap,(int,float)) or not math.isfinite(cap) or not -6<=cap<=6:
        raise ToolError("invalid_objective","power_cap_db must be finite in [-6,6], relative to P0")
    if constrained_ber and (isinstance(limit,bool) or not isinstance(limit,(int,float)) or not math.isfinite(limit) or not 0<limit<1):
        raise ToolError("invalid_objective","ber_limit must be finite in (0,1), strictly BER < limit")
    return {"kind":kind,"power_cap_db":float(cap),**({"ber_limit":float(limit)} if limit is not None else {})}


class OfdmService(AutopilotService):
    def __init__(self,*,engine="gnuradio",scenario=None,runs_dir=None,experiment=None,rt_command=()):
        if engine not in ("gnuradio","numpy","sionna2","sionna2-cuda"):
            raise ValueError("engine must be gnuradio, numpy, sionna2 or sionna2-cuda")
        self._ofdm_lock=threading.RLock()
        self._full_search=None
        self._channel_job=None
        self._rt_command=tuple(rt_command)
        self.engine=engine
        self._scenario=scenario or ChannelScenario()
        self._default_scenario=self._scenario
        self._objective=None
        self._screens={}
        self._selected=None
        self._confirmed={}
        self._confirmation_attempts={}
        self._screen_manifest=None
        self._confirm_budget=None
        self._confirm_index=0
        self._report_revision=0
        self._report_tickets={}
        super().__init__(backend=_OfdmOnlyBackend(),runs_dir=runs_dir,experiment=experiment,
            experiment_backend="ofdm-"+engine+" (sample-level simulation; no radios)")
        from gr_autopilot.ofdm.operator import select_scenario
        select_scenario(self)

    @locked
    def current_experiment(self):
        current=super().current_experiment()
        if current.get('selected'):
            from gr_autopilot.ofdm.intent import goal_ber_integrity
            current['goal_integrity']=goal_ber_integrity(current.get('goal',''))
        from gr_autopilot.ofdm.identity import binding
        current['experiment_binding']=binding(self)
        return current

    @locked
    def start_experiment(self,name,goal=""):
        self._guard_full_search()
        from gr_autopilot.ofdm.intent import min_power_intent
        min_power_intent(goal)
        result=super().start_experiment(name,goal)
        from gr_autopilot.ofdm.operator import select_scenario
        select_scenario(self,fresh=True)
        return result

    @locked
    def switch_experiment(self,name):
        self._guard_full_search()
        result=super().switch_experiment(name)
        from gr_autopilot.ofdm.operator import select_scenario
        select_scenario(self)
        return result

    @locked
    def rename_experiment(self,name,goal=None):
        self._guard_full_search()
        if goal is not None:
            from gr_autopilot.ofdm.intent import min_power_intent
            min_power_intent(goal)
        result=super().rename_experiment(name,goal)
        from gr_autopilot.ofdm.operator import save_scenario,require_scenario
        require_scenario(self)
        if (self.experiment_dir/'operator_scenario.json').is_file():
            save_scenario(self)
        return result

    def _reset_session(self,reason):
        self._full_search=None
        self._report_revision+=1;self._report_tickets={}
        self._objective=None;self._screens={};self._selected=None;self._confirmed={};self._confirm_budget=None;self._confirm_index=0
        self._confirmation_attempts={}
        self._screen_manifest=None
        return super()._reset_session(reason)

    def _restore_manual(self):
        from gr_autopilot.ofdm.manual_state import restore
        try:
            restore(self)
        except ToolError:
            raise
        except (ValueError,KeyError,TypeError,OSError) as exc:
            raise ToolError("manual_evidence_mismatch","Cannot reconstruct persisted manual evidence; records preserved") from exc

    def _manual_write_guard(self):
        self._require_experiment()
        from gr_autopilot.ofdm.operator import require_scenario
        require_scenario(self)
        if self.current_experiment().get("ended_at") is not None:
            raise ToolError("experiment_finished", "Finished records are read-only; start a new experiment")
        if (self.experiment_dir / "full_search.sqlite").exists():
            raise ToolError("automatic_search_exists", "Use resume_full_search for this backend-owned experiment")
        self._restore_manual()
        if not self._screen_manifest and self.ledger.read():
            raise ToolError("manual_legacy_read_only", "Historical evidence without a durable scope is read-only")

    @locked
    def get_link_capabilities(self):
        from gr_autopilot.ofdm.reporting import rules
        from gr_autopilot.ofdm.identity import PROTOCOL as BINDING_PROTOCOL
        return {"protocol":PROTOCOL,"reporting_rules":rules(),"report_delivery":{"tool":"deliver_report","protocol":"ofdm-report-delivery-v1","pi_extension":"scripts/pi/ofdm-report-delivery.mjs","model_transcription_required":False},"axes":{k:list(v) for k,v in AXES.items()},"joint_configurations":CATALOG_SIZE,
            "pilot_patterns":{p:{k:v for k,v in OfdmConfig("bpsk","1/2",0,p,16).resolved().items()
                if k in ("pilot_layout","pilot_symbol_indices","data_symbol_indices","pilot_subcarriers",
                         "pilot_re_per_frame","data_re_per_frame","symbol_index_origin","symbol_index_scope")} for p in AXES["pilot_pattern"]},
            "pilot_count_unit":"pilot resource elements; preambles excluded",
            "historical_protocols":[],"fixed_receiver":FIXED_RECEIVER,
            "engine":self.engine,"power_unit":"dB relative to P0 (not dBm)",
            "experiment_binding_contract":{"protocol":BINDING_PROTOCOL,"required_for_scoped_mcp_calls":True,
                "fields":["name","slug","started_at","identity_sha256"],"mismatch":"experiment_identity_mismatch; no measurement or delivery"},
            "objectives":["max_efficiency","min_ber","min_power"],"max_candidates_per_call":16,
            "default_execution":"agent_paged", "manual_search":{"durable":True,"idempotent":True,
                "resume":"switch_experiment then get_status; continue next_screen_offset or next_config",
                "progress_detail":"summary by default; detail=full for explicit evidence arrays",
                "min_power_policy":"power-tiered-v1: screen current tier, confirm ALL its configurations, then stop or ascend; full catalog retained; higher tiers not_required after success"},
            "full_search":{"tool":"start_full_search","objectives":["min_power"],"catalog_count":CATALOG_SIZE,
                "backend_owned":True,"explicit_only":True,"durable":True,"progress_tool":"get_search_progress",
                "resume_tool":"resume_full_search","confirmation_policy":"all configurations in ascending power tiers, including short BER failures and same-power ties"},
            "n_info_bits_range":[100,1000000],"confirmation_repeats_range":[3,5],
            "scope":"SISO OFDM, static frequency-selective multipath, aligned frames, CFO=0; no hardware",
            "channel_mode":self._scenario.mode,
            "receiver_prior":"LMMSE uses a fixed 16-tap exponential PDP and pilot-estimated GLS common mean; noise estimated from repeated preamble; full-symbol pilots: frequency LMMSE estimation then time linear interpolation with endpoint hold",
            "efficiency":"actual information bits / actual airtime / fixed allocated bandwidth (1 MHz)",
            "ber":"post-decode information-bit errors / actual information bits; empirical only",
            "scenario_id":self._scenario.identity}

    def _bind_objective(self,objective):
        value=objective_contract(objective)
        from gr_autopilot.ofdm.intent import validate_intent
        validate_intent(self.current_experiment().get('goal',''),value)
        if self._objective is not None and value!=self._objective:
            raise ToolError("objective_changed","start a new experiment to change the objective")
        return value

    def _admissible(self,row):
        if row.get("status")!="measured":
            return False
        if row["applied_config"]["measured_tx_power_db"]>self._objective["power_cap_db"]+1e-5:
            return False
        return self._objective["kind"]=="min_ber" or row["metrics"]["BER"]<self._objective["ber_limit"]

    def _rank(self,row):
        m=row["metrics"]
        power=row["requested_config"]["tx_power_db"]
        if self._objective["kind"]=="max_efficiency":
            return (-m["spectral_efficiency_bits_s_hz"],power,m["BER"],row["config_hash"])
        if self._objective["kind"]=="min_power":
            return (power,-m["spectral_efficiency_bits_s_hz"],m["BER"],row["config_hash"])
        return (m["BER"],-m["spectral_efficiency_bits_s_hz"],power,row["config_hash"])

    def _bind_screen_scope(self, configs, n, objective, mode):
        from gr_autopilot.ofdm.reporting import digest
        previous=self._screen_manifest
        if previous is not None:
            if previous["n_info_bits"]!=n:
                raise ToolError("screen_budget_changed","all screening pages require the same bit budget")
            if previous["objective"]!=objective or previous["mode"]!=mode:
                raise ToolError("screen_scope_changed","cannot mix search objectives or space/configs modes")
            if mode=="space" and previous["configs"]!=configs:
                raise ToolError("screen_scope_changed","all pages must use exactly the same Cartesian space")
        catalog={OfdmConfig.from_dict(c).config_hash:c for c in ((previous or {}).get("configs",[])+configs)}
        if previous and self._confirmation_attempts and len(catalog)!=len(previous["configs"]):
            raise ToolError("screen_scope_changed","catalog is frozen after confirmation starts")
        from gr_autopilot.ofdm.manual_state import VERSION,identity
        manifest={"manual_protocol":VERSION,"execution_identity":identity(self),"confirmation_policy":"efficiency-fallback-v1" if objective["kind"]=="max_efficiency" else None,
                  "search_policy":"power-tiered-v1" if objective["kind"]=="min_power" else None,
                  "protocol":PROTOCOL,"objective":objective,"mode":mode,"n_info_bits":n,
                  "configs":list(catalog.values()),"catalog_sha256":digest(sorted(catalog))}
        self._screen_manifest=manifest
        path=self.experiment_dir/"screen_scope.json"
        temp=path.with_suffix(".tmp")
        temp.write_text(json.dumps(manifest,ensure_ascii=False),encoding="utf-8")
        temp.replace(path)

    def screening_coverage(self):
        manifest=self._screen_manifest
        path=self.experiment_dir/"screen_scope.json" if self.experiment_dir else None
        if manifest is None and path and path.is_file():
            manifest=json.loads(path.read_text(encoding="utf-8"))
        if manifest is None:
            return None
        configs={OfdmConfig.from_dict(c).config_hash:c for c in manifest["configs"]}
        allowed={h for h,c in configs.items() if c["tx_power_db"]<=manifest["objective"]["power_cap_db"]}
        rows=self.ledger.read()
        measured={r["params"]["config_hash"] for r in rows
                  if r["params"].get("phase")=="screen" and r.get("metrics",{}).get("n_bits")==manifest["n_info_bits"]}
        missing=allowed-measured
        failed=set()
        for row in rows:
            if row.get("verdict")=="aborted:ofdm":
                try:failed.add(OfdmConfig.from_dict(row["params"]["requested_config"]).config_hash)
                except (KeyError,ValueError,TypeError):pass
        full={c.config_hash for c in enumerate_configs()}
        from gr_autopilot.ofdm.power_search import coverage as tier_coverage
        tier=tier_coverage(self) or {}
        return {"catalog_count":CATALOG_SIZE,"declared_space_count":len(configs),
                "full_catalog":set(configs)==full,"screen_measured":len(allowed&measured),
                "screen_excluded":len(configs)-len(allowed),"screen_missing_or_failed":len(missing),
                "failed_configurations":len(failed&missing),"catalog_sha256":manifest["catalog_sha256"],
                "screen_bits":manifest["n_info_bits"],**tier}

    def _require_screen_complete(self):
        coverage=self.screening_coverage()
        if coverage and coverage["screen_missing_or_failed"]:
            raise ToolError("screen_incomplete","complete every required screening configuration in the current power tier before confirmation")
        return coverage

    def _efficiency_confirmation(self,include_attempts=False):
        from gr_autopilot.ofdm.efficiency_evidence import evidence
        return evidence(self,include_attempts=include_attempts)

    def _power_confirmation(self,include_configs=True):
        if not self._objective or self._objective['kind']!='min_power':
            return None
        from gr_autopilot.ofdm.power_search import plan
        tier=plan(self)
        if tier is not None:
            required=sorted((self._screens[h] for h in tier['required_hashes'] if h in self._screens),key=self._rank)
            pending=tier['pending_rows']
            result={'complete':tier['complete'],'search_phase':tier['phase'],'stop_reason':tier['stop_reason'],
                    'required_count':len(tier['required_hashes']),
                    'pending_count':sum(not self._confirmation_attempts.get(h,{}).get('complete') for h in tier['required_hashes']),
                    'confirmed_count':sum(self._confirmation_attempts.get(h,{}).get('complete',False) for h in tier['required_hashes']),
                    'current_power_db':tier['current_power_db'],'tier_pending_count':len(pending),
                    'next_config':pending[0]['requested_config'] if tier['phase']=='confirming' and pending else None,
                    'confirmation_budget':({'n_info_bits':self._confirm_budget[0],'repeats':self._confirm_budget[1]} if self._confirm_budget else None),
                    'scope':'power-tiered full catalog; complete screening and equal-budget confirmation of all lower/equal tiers including short BER failures'}
            if include_configs:
                result.update(required_configs=[r['requested_config'] for r in required],
                              pending_configs=[r['requested_config'] for r in pending],
                              trial_ids_by_config={r['config_hash']:self._confirmation_attempts.get(r['config_hash'],{}).get('trial_ids',[]) for r in required})
            return result
        power=self._selected['requested_config']['tx_power_db'] if self._selected else self._objective['power_cap_db']
        required=sorted((r for r in self._screens.values() if r['requested_config']['tx_power_db']<=power),key=self._rank)
        pending=[r['requested_config'] for r in required
                 if not self._confirmation_attempts.get(r['config_hash'],{}).get('complete')]
        current_power=min((c['tx_power_db'] for c in pending),default=None)
        coverage=self.screening_coverage()
        complete=not pending and not (coverage or {}).get('screen_missing_or_failed',0)
        result={'complete':complete,'required_count':len(required),'pending_count':len(pending),
                'confirmed_count':len(required)-len(pending),'current_power_db':current_power,
                'tier_pending_count':sum(c['tx_power_db']==current_power for c in pending),
                'next_config':pending[0] if pending and not (coverage or {}).get('screen_missing_or_failed',0) else None,
                'confirmation_budget':({'n_info_bits':self._confirm_budget[0],'repeats':self._confirm_budget[1]} if self._confirm_budget else None),
                'scope':'all successfully screened configurations at or below selected power, including short-test BER failures'}
        if include_configs:
            result.update(required_configs=[r['requested_config'] for r in required],pending_configs=pending,
                          trial_ids_by_config={r['config_hash']:self._confirmation_attempts.get(r['config_hash'],{}).get('trial_ids',[]) for r in required})
        return result

    def _trial(self,c,n_info,seed,phase,computed=None,job_task=None,confirmation_attempt=None):
        iteration=self.ledger.next_iteration()
        began=time.monotonic()
        try:
            if c.tx_power_db>self._objective["power_cap_db"]:
                return {"status":"constraint_rejected","requested_config":c.to_dict(),"config_hash":c.config_hash}
            if computed is not None:
                from types import SimpleNamespace
                if not computed['ok']:raise RuntimeError(computed['error'])
                result=SimpleNamespace(meta=computed['meta'],modulation=c.modulation)
                audit=computed['audit']
                metrics=SimpleNamespace(**computed['metrics'])
            elif self.engine=="gnuradio":
                from gr_autopilot.ofdm.gnuradio_backend import run_gnuradio
                result,audit=run_gnuradio(c,n_info,self._scenario,seed)
            elif self.engine in ('sionna2', 'sionna2-cuda'):
                from gr_autopilot.ofdm.gnuradio_backend import run_isolated
                from gr_autopilot.ofdm.sionna_backend import trial_runner
                result,audit=run_isolated(trial_runner(self.engine), 'Sionna 2', c, n_info, self._scenario, seed)
            else:
                result,audit=run_reference(c,n_info,self._scenario,seed)
            if computed is None:
                metrics=compute_metrics(result.tx_bits,result.rx_bits,result.rx_syms,result.ref_syms)
            if metrics.n_bits!=n_info or not math.isfinite(metrics.ber) or not math.isfinite(metrics.evm_pct):
                raise ValueError("invalid or incomplete information-bit grading")
            if abs(result.meta["applied_config"]["measured_tx_power_db"]-c.tx_power_db)>1e-5:
                raise ValueError("requested and measured TX power disagree")
            if result.meta["applied_config"]["measured_tx_power_db"]>self._objective["power_cap_db"]+1e-5:
                raise ValueError("actual measured TX power exceeds constraint")
        except Exception as exc:
            self._last_result=self._last_metrics=self._last_diagnosis=None
            self.ledger.append(LedgerEntry(iteration,c.structure_id,"OFDM "+phase,metrics={},
                verdict="aborted:ofdm",params={"requested_config":c.to_dict(),"config_hash":c.config_hash,"phase":phase,
                    "confirmation_attempt":confirmation_attempt,"seed":seed},note=str(exc)[:400]))
            return {"status":"failed","config_hash":c.config_hash,"requested_config":c.to_dict(),
                    "error":str(exc)[:400],"metrics":None}
        measured={"BER":metrics.ber,"n_bits":metrics.n_bits,"n_errors":metrics.n_errors,
            "EVM":metrics.evm_pct,"SNR_est":metrics.snr_db if math.isfinite(metrics.snr_db) else None,
            **{k:result.meta[k] for k in ("n_coded_bits","effective_code_rate","padding_bits","frame_count",
                "tx_samples","actual_airtime_s","information_rate_bps","spectral_efficiency_bits_s_hz","pilot_count")}}
        row={"status":"measured","trial_id":f"{self.ledger.path.parent.name}:{iteration}","phase":phase,
             "requested_config":c.to_dict(),"applied_config":result.meta["applied_config"],
             "config_hash":c.config_hash,"scenario_id":self._scenario.identity,
             "backend":result.meta["backend"],"metrics":measured,"elapsed_seconds":time.monotonic()-began}
        self.ledger.append(LedgerEntry(iteration,c.structure_id,"OFDM "+phase,metrics=measured,
            params={"requested_config":c.to_dict(),"applied_config":row["applied_config"],
                    "config_hash":c.config_hash,"scenario_id":self._scenario.identity,"phase":phase,
                    "trial_id":row["trial_id"],"job_task":job_task,"seed":seed,
                    "confirmation_attempt":confirmation_attempt},verdict="run"))
        self._spec=c
        self._last_result=result if computed is None else None;self._last_metrics=metrics;self._last_diagnosis=None
        d=self.artifacts_dir
        d.mkdir(parents=True,exist_ok=True)
        path=d/(c.structure_id+".json")
        path.write_text(json.dumps(c.to_dict(),ensure_ascii=False,indent=2),encoding="utf8")
        self.ledger.store.add_artifact(self.ledger.experiment_id,kind="ofdm.config",path=path,
            iteration_seq=iteration,meta={"config_hash":c.config_hash,"protocol":PROTOCOL})
        # Operator-side evidence. Deliberately never returned over MCP or /data.
        audit.update({"trial_id":row["trial_id"],"config_hash":c.config_hash,
            "requested_config":c.to_dict(),"applied_config":row["applied_config"],"metrics":measured})
        with (self.experiment_dir/"operator_ofdm_audit.jsonl").open("a",encoding="utf8") as handle:
            handle.write(json.dumps(audit,ensure_ascii=False)+"\n")
        if computed is None:self._write_snapshot(row,result,metrics)
        return row

    def _write_snapshot(self,row,result,metrics):
        from gr_autopilot.telemetry import TelemetryWriter
        writer=TelemetryWriter(self.snapshot_path)
        writer.write(result=result,metrics=metrics,target_ber=self._objective.get("ber_limit",1),
            structure={**row["applied_config"],"modcod":result.modulation+":"+row["requested_config"]["code_rate"]},
            goal=self.current_experiment().get("goal",""),active_loop={"loop":"outer","detail":row["phase"]})
        data=json.loads(self.snapshot_path.read_text())
        data["metrics"]["feasible"]=self._admissible(row)
        data["metrics"].update(row["metrics"])
        data["objective"]=self._objective
        data["applied_config"]=row["applied_config"]
        data["scenario_id"]=self._scenario.identity
        temp=self.snapshot_path.with_suffix(".ofdm.tmp")
        temp.write_text(json.dumps(data),encoding="utf8")
        temp.replace(self.snapshot_path)

    @locked
    def evaluate_link_candidates(self,objective,n_info_bits=12000,configs=None,space=None,offset=0,limit=16,detail='summary'):
        self._guard_full_search()
        self._manual_write_guard()
        n=integer(n_info_bits,"n_info_bits",100,1000000)
        if detail not in ("summary","full"):raise ToolError("invalid_parameter","detail must be summary or full")
        count=integer(limit,"limit",1,16)
        start=integer(offset,"offset",0,CATALOG_SIZE)
        bound=self._bind_objective(objective)
        try:
            if (configs is None)==(space is None):
                raise ValueError("provide either configs or a five-axis space, never both")
            if configs is not None:
                if not isinstance(configs,list) or not 1<=len(configs)<=16 or start!=0:
                    raise ValueError("configs must contain 1..16 objects; offset must be zero")
                selected=[OfdmConfig.from_dict(c) for c in configs];total=len(selected)
            else:
                catalog=enumerate_configs(space)
                if bound["kind"]=="min_power":catalog=sorted(catalog,key=lambda c:c.tx_power_db)
                total=len(catalog)
                if start>=total:
                    raise ValueError("offset exceeds candidate space")
                selected=catalog[start:start+count]
            if len({c.config_hash for c in selected})!=len(selected):
                raise ValueError("duplicate candidates in batch")
        except (ValueError,TypeError) as exc:
            raise ToolError("invalid_configuration",str(exc)) from exc
        for candidate in selected:
            previous=self._screens.get(candidate.config_hash)
            if previous is not None and previous['metrics']['n_bits']!=n:
                raise ToolError('screen_budget_changed','repeat screen requires the same information-bit budget')
        if self._confirmation_attempts and bound['kind']!='min_power' and any(c.tx_power_db<=bound['power_cap_db'] and c.config_hash not in self._screens for c in selected):
            raise ToolError("screening_closed","cannot add screening measurements after confirmation starts")
        self._bind_screen_scope([c.to_dict() for c in (catalog if space is not None else selected)],n,bound,"space" if space is not None else "configs")
        self._objective=bound
        from gr_autopilot.ofdm.power_search import plan
        tier=plan(self)
        if tier is not None:
            # A page ends at its power boundary; offsets refer to the stable power-sorted full space.
            if space is not None:
                selected=[c for c in selected if c.tx_power_db==selected[0].tx_power_db]
            else:
                selected=[c for c in selected if c.tx_power_db==tier['current_power_db']]
            fresh=[c for c in selected if c.tx_power_db<=bound['power_cap_db'] and c.config_hash not in self._screens]
            if any(tier['phase']!='screening' or c.tx_power_db!=tier['current_power_db'] for c in fresh):
                raise ToolError('power_screen_order','screen only the current power tier; follow get_status.next_screen_offset')
        computed={}
        pending=[c for c in selected if c.config_hash not in self._screens]
        if self.engine in ("gnuradio", "sionna2", "sionna2-cuda") and pending:
            from concurrent.futures import ProcessPoolExecutor
            import multiprocessing
            from gr_autopilot.ofdm.full_search import compute_trial
            with ProcessPoolExecutor(max_workers=min(3,len(pending)),mp_context=multiprocessing.get_context("spawn")) as pool:
                futures={c.config_hash:pool.submit(compute_trial,c.to_dict(),n,self._scenario,101,self.engine)
                         for c in pending if c.tx_power_db<=bound["power_cap_db"]}
                computed={h:f.result() for h,f in futures.items()}
        rows=[]
        for c in selected:
            previous=self._screens.get(c.config_hash)
            if previous is not None:
                if previous["metrics"]["n_bits"]!=n:
                    raise ToolError("screen_budget_changed","repeat screen requires the same information-bit budget")
                rows.append({**previous,"cached":True});continue
            row=self._trial(c,n,101,"screen",computed=computed.get(c.config_hash))
            rows.append(row)
            if row["status"]=="measured":self._screens[c.config_hash]=row
        eligible=[r for r in self._screens.values() if self._admissible(r)]
        best=min(eligible,key=self._rank,default=None)
        top=sorted(eligible,key=self._rank)[:3]
        output={"objective":bound,"space_size":total,
            "next_offset":start+len(selected) if space is not None and start+len(selected)<total else None,
            "measured_unique_configs":len(self._screens),"selected_config":best["requested_config"] if best else None,
            "status":"screened" if best else "no_screened_feasible_candidate","needs_confirmation":best is not None,
            "coverage":self.screening_coverage(),
            "page_measured":sum(r["status"]=="measured" for r in rows),
            "page_config_hashes":[r["config_hash"] for r in rows],
            "top_candidates":[{"config":r["requested_config"],"metrics":{k:r["metrics"][k] for k in
                ("BER","n_bits","n_errors","spectral_efficiency_bits_s_hz")}} for r in top],
            "results":rows if detail=="full" else [r for r in rows if r["status"]!="measured"],
            "detail":detail}
        from gr_autopilot.ofdm.manual_state import next_screen_offset
        output['next_screen_offset']=next_screen_offset(self)
        if tier is not None:output['next_offset']=output['next_screen_offset']
        output['power_confirmation']=self._power_confirmation(include_configs=detail=='full')
        if output["coverage"]["screen_missing_or_failed"]==0:
            output["efficiency_confirmation"]=self._efficiency_confirmation()
        return output

    @locked
    def confirm_link_config(self,config,n_info_bits=60000,repeats=3,detail="summary"):
        from gr_autopilot.ofdm.manual_state import operations,write_json,next_screen_offset
        self._guard_full_search()
        self._require_experiment()
        self._restore_manual()
        if detail not in ("summary","full"):
            raise ToolError("invalid_parameter","detail must be summary or full")
        n=integer(n_info_bits,"n_info_bits",100,1000000)
        repeats=integer(repeats,"repeats",3,5)
        try:c=OfdmConfig.from_dict(config)
        except (ValueError,TypeError) as exc:raise ToolError("invalid_configuration",str(exc)) from exc
        if self._objective is None or c.config_hash not in self._screens:
            raise ToolError("not_screened","confirmation requires a successfully screened configuration")
        if n<=self._screens[c.config_hash]['metrics']['n_bits']:
            raise ToolError('confirmation_too_short','confirmation must use more information bits than screening')
        if self._confirm_budget is not None and self._confirm_budget!=(n,repeats):
            raise ToolError('confirmation_budget_changed','all finalists need the same confirmation budget')
        journal=operations(self)
        a=journal.get(c.config_hash)
        cached=bool(self._confirmation_attempts.get(c.config_hash,{}).get('complete'))
        if not cached:
            self._require_screen_complete()
            self._manual_write_guard()
            proof=self._efficiency_confirmation()
            if proof is not None:
                if proof['complete']:
                    raise ToolError('efficiency_confirmation_complete','first feasible candidate found or candidate queue exhausted')
                if proof['next_config']!=c.to_dict():
                    raise ToolError('efficiency_confirmation_order','confirm next_config from efficiency_confirmation')
            if self._objective['kind']=='min_power':
                power=self._power_confirmation(include_configs=False)
                if power['next_config']!=c.to_dict():
                    raise ToolError('power_confirmation_order','confirm power_confirmation.next_config in ascending power tiers')
            if a is None:
                a={'id':str(uuid.uuid4()),'n_info_bits':n,'repeats':repeats,
                   'seeds':[1001+self._confirm_index+i for i in range(repeats)]}
                journal[c.config_hash]=a
                write_json(self.experiment_dir/'manual_operations.json',journal)
                self._confirm_index+=repeats
        attempt={k:a[k] for k in ('id','n_info_bits','repeats')}
        def committed():
            return {r['params']['seed']:r for r in self.ledger.read()
                    if r['params'].get('confirmation_attempt')==attempt and r.get('metrics',{}).get('n_bits')}
        saved=committed();new_rows=[]
        if not cached:
            for seed in a['seeds']:
                if seed not in saved:
                    new_rows.append(self._trial(c,n,seed,'confirmation',confirmation_attempt=attempt))
            self._restore_manual()
            saved=committed()
        rows=[{'status':'measured','trial_id':saved[seed]['params']['trial_id'],
               'metrics':saved[seed]['metrics'],'requested_config':c.to_dict(),
               'applied_config':saved[seed]['params']['applied_config']} for seed in a['seeds'] if seed in saved]
        bits=sum(r['metrics']['n_bits'] for r in rows);errors=sum(r['metrics']['n_errors'] for r in rows)
        airtime=sum(r['metrics']['actual_airtime_s'] for r in rows)
        pooled=({'n_bits':bits,'n_errors':errors,'BER':errors/bits,'actual_airtime_s':airtime,
                 'information_rate_bps':bits/airtime,'spectral_efficiency_bits_s_hz':bits/airtime/1e6} if bits else None)
        status=('confirmation_failed' if len(rows)!=repeats else
                'confirmed' if c.config_hash in self._confirmed else 'confirmation_not_feasible')
        return {'status':status,'cached':cached,'new_measurements':len(new_rows),
                'confirmed_candidate_config':c.to_dict(),'pooled':pooled,
                'confirmation_trial_ids':[r['trial_id'] for r in rows],
                'selected_config':self._selected['requested_config'] if self._selected else None,
                'applied_config':self._selected['applied_config'] if self._selected else None,
                'selected_pooled':self._selected['metrics'] if self._selected else None,
                'confirmed_candidates':len(self._confirmed),
                'results':rows+ [r for r in new_rows if r['status']!='measured'] if detail=='full' else [r for r in new_rows if r['status']!='measured'],
                'efficiency_confirmation':self._efficiency_confirmation(),
                'power_confirmation':self._power_confirmation(include_configs=detail=='full'),
                'screening_coverage':self.screening_coverage(),
                'next_screen_offset':next_screen_offset(self)}

    @locked
    def annotate_ledger(self,iteration,note):
        self._require_experiment()
        if self.current_experiment().get("ended_at") is not None:
            raise ToolError("experiment_finished","a finished OFDM experiment cannot receive late annotations")
        if type(iteration) is not int or iteration<1 or not any(r['iteration']==iteration for r in self.ledger.read()):
            raise ToolError("invalid_annotation","annotation must refer to an existing measured iteration")
        return super().annotate_ledger(iteration,note)

    @locked
    def get_status(self,detail="summary"):
        if detail not in ("summary","full"):
            raise ToolError("invalid_parameter","detail must be summary or full")
        if self._full_search is not None:
            return self._full_search.progress()
        self._require_experiment()
        try:
            self._restore_manual()
            efficiency=self._efficiency_confirmation()
        except ToolError as exc:
            return {"status":"resume_blocked","resume_error":{"code":exc.code,"message":str(exc)},
                    "protocol":PROTOCOL,"screening_coverage":self.screening_coverage()}
        from gr_autopilot.ofdm.manual_state import next_screen_offset
        coverage=self.screening_coverage()
        power=self._power_confirmation(include_configs=detail=='full')
        ready=bool(coverage and not coverage['screen_missing_or_failed'] and
                   (power['complete'] if power else efficiency['complete'] if efficiency else
                    sum(a['complete'] for a in self._confirmation_attempts.values())>=min(3,len(self._screens))))
        return {"protocol":PROTOCOL,"engine":self.engine,"objective":self._objective,
            "execution_mode":"agent_paged","status":"ready" if ready else (power.get("search_phase") if power else None) or ("screening" if not coverage or coverage['screen_missing_or_failed'] else "confirming"),
            "next_screen_offset":next_screen_offset(self),
            "screen_budget":self._screen_manifest['n_info_bits'] if self._screen_manifest else None,
            "measured_unique_configs":len(self._screens),"selected_config":self._selected["requested_config"] if self._selected else None,
            "efficiency_confirmation":efficiency,"power_confirmation":power,"screening_coverage":coverage}

    @locked
    def get_web_result(self):
        """Display evidence only; opening history never restores MCP admission state."""
        current=self.manager.info(self.ledger.path.parent.name) if self.ledger is not None else None
        objective=self._objective
        result_protocol=PROTOCOL
        selected=self._selected
        saved_coverage=None
        power_confirmation=self._power_confirmation()
        ended=bool(current and current.ended_at is not None)
        status="confirmed" if selected else ("no_confirmed_feasible_candidate" if ended else "awaiting_confirmation" if self._screens else "not_measured")
        if ended and objective is None and current:
            # A selected historical experiment has a reset optimization session.
            # Read its immutable exported result without treating it as fresh confirmation.
            path=self.experiment_dir/"selected_ofdm_config.json"
            try:
                saved=json.loads(path.read_text(encoding="utf8"))
                result_protocol=saved.get("protocol",PROTOCOL)
                objective=saved.get("objective")
                if objective is None and self.snapshot_path.is_file():
                    objective=json.loads(self.snapshot_path.read_text()).get("objective")
                selected=saved.get("selected_validation")
                saved_coverage=saved.get("screening_coverage")
                power_confirmation=saved.get('power_confirmation')
                if selected:
                    config=OfdmConfig.from_dict(selected["requested_config"])
                    result_protocol=config.protocol
                    if config.config_hash!=selected["config_hash"] or not selected.get("per_trial_constraints_pass"):
                        raise ValueError("invalid saved confirmation")
                status=saved["selection_status"]
            except (OSError,ValueError,KeyError,TypeError):
                selected=None;status="result_unavailable"
        if selected and objective and objective['kind']=='min_power' and not (power_confirmation or {}).get('complete'):
            status='awaiting_power_confirmation'
        result={"protocol":result_protocol,"objective":objective,"selection_status":status,
                "channel_mode":self._scenario.mode,
                "power_confirmation":power_confirmation,"screening_coverage":saved_coverage or self.screening_coverage(),
                "selected_config":selected["requested_config"] if selected else None,
                "selected_validation":selected,"finished":ended,
                "source":"saved_confirmation" if ended and self._objective is None else "active_confirmation",
                "scope":"best among independently confirmed candidates; empirical simulation only",
                "experiment":({"name":current.name,"slug":current.slug,"started_at":current.started_at,
                               "ended_at":current.ended_at} if current else None)}
        backend = (current.backend or '') if current else 'ofdm-' + self.engine
        if backend.startswith('ofdm-sionna2'):
            result['engine'] = 'sionna2-cuda' if backend.startswith('ofdm-sionna2-cuda') else 'sionna2'
        if self._scenario.rt_snapshot_json:
            result['channel_gain_mode']=json.loads(self._scenario.rt_snapshot_json)['conversion']['gain_mode']
        from gr_autopilot.ofdm.reporting import digest
        result['result_sha256']=digest(result)
        result['download_url']=("/ofdm-result.json?download=1&result_sha256="+result['result_sha256']
                                if current and selected and status=='confirmed' else None)
        result['download_filename']=f"{current.slug}-ofdm-result.json" if result['download_url'] else None
        return result

    @locked
    def prepare_report(self,reason_code="experiment",absolute_power_limit_dbm=None):
        from gr_autopilot.ofdm.reporting import make_package,snapshot_key,digest
        facts,text=make_package(self,reason_code,absolute_power_limit_dbm)
        ticket=str(uuid.uuid4())
        state=snapshot_key(self)
        self._report_tickets[ticket]={"state":state,"facts":facts,"text":text}
        if len(self._report_tickets)>64:self._report_tickets.pop(next(iter(self._report_tickets)))
        return {"report_id":ticket,"facts":facts,"canonical_report":text,"facts_sha256":digest(facts),
            "delivery_protocol":"ofdm-report-delivery-v1","state_sha256":state,
            "content_sha256":__import__("hashlib").sha256(text.encode("utf8")).hexdigest(),
            "next":"For deterministic client delivery call deliver_report(report_id). The Pi delivery extension renders its hash-verified artifact. validate_report(report_id, report_text) remains strict for model-authored drafts; do not repeatedly transcribe canonical prose."}

    @locked
    def validate_report(self,report_id,report_text=None):
        from gr_autopilot.ofdm.reporting import snapshot_key,digest
        if not isinstance(report_id,str) or not isinstance(report_text,str):
            raise ToolError("invalid_report","report_id and exact report_text are required strings")
        ticket=self._report_tickets.get(report_id)
        if ticket is None:return {"valid":False,"errors":["unknown_or_expired_report_id"],"approved_report":None}
        if ticket["state"]!=snapshot_key(self):return {"valid":False,"errors":["report_state_changed"],"approved_report":None}
        from gr_autopilot.ofdm.delivery import checked_ticket
        ticket,error=checked_ticket(self,report_id)
        if error:return error
        # Exact controlled rendering, not a regex claiming arbitrary prose is mathematically true.
        normalize=lambda text:text.replace("\r\n","\n").strip()
        if report_text is not None and normalize(report_text)!=normalize(ticket["text"]):
            return {"valid":False,"errors":["report_text_differs_from_verified_facts"],"approved_report":None,
                    "canonical_report":ticket["text"]}
        result={"valid":True,"errors":[],"approved_report":ticket["text"],"report_id":report_id,
                "facts_sha256":digest(ticket["facts"]),"report_sha256":digest(ticket["text"]),
                "draft_checked":report_text is not None,"validation_scope":"backend canonical report; optional draft must exactly match; final client output needs postflight equality check"}
        if ticket["facts"]["reason_code"]=="experiment":
            path=self.experiment_dir/"validated_report.json"
            temp=path.with_suffix(".tmp")
            temp.write_text(json.dumps({"facts":ticket["facts"],**result},ensure_ascii=False,indent=2),encoding="utf8")
            temp.replace(path)
            (self.experiment_dir/"validated_report_cn.md").write_text(ticket["text"]+"\n",encoding="utf8")
        return result

    @locked
    def deliver_report(self,report_id):
        """Deliver a revalidated immutable backend report; never claim a draft was checked."""
        from gr_autopilot.ofdm.delivery import deliver
        return deliver(self,report_id)

    def _run_outcome(self):
        return {**super()._run_outcome(),"objective":self._objective,
            "selected_config":self._selected["requested_config"] if self._selected else None,
            "selected_validation":self._selected,
            "selection_status":"confirmed" if self._selected else "no_confirmed_feasible_candidate"}

    @locked
    def finish_experiment(self,summary=""):
        self._require_experiment()
        from gr_autopilot.ofdm.operator import require_scenario
        require_scenario(self)
        current=self.manager.info(self.ledger.path.parent.name)
        if self._full_search is None:
            self._restore_manual()
        if current and current.ended_at is not None:
            return {"ok":True,"action":"already_finished",**self._run_outcome(),"experiment":current.to_dict()}
        if self._full_search is not None:
            self._full_search.verify_ready()
        else:
            self._require_screen_complete()
            power=self._power_confirmation(include_configs=False)
            if power and not power['complete']:
                raise ToolError('power_confirmation_incomplete','complete current power tier and follow next_screen_offset/next_config before finish')
            required=min(3,len(self._screens)) if self._objective and self._objective["kind"]=="min_ber" else int(any(self._admissible(r) for r in self._screens.values()))
            if sum(v.get("complete",False) for v in self._confirmation_attempts.values())<required:
                raise ToolError("confirmation_incomplete","complete the objective's independent confirmation budget")
        efficiency=self._efficiency_confirmation()
        if efficiency is not None:
            if not efficiency["complete"]:
                raise ToolError("efficiency_confirmation_incomplete","continue next_config until first feasible candidate or queue exhaustion")
            actual=self._selected["config_hash"] if self._selected else None
            if actual!=efficiency["winner_hash"]:
                raise ToolError("efficiency_evidence_mismatch","selected configuration disagrees with ordered SQL evidence")
        proof=self._power_confirmation()
        if proof and not proof['complete']:
            raise ToolError('power_confirmation_incomplete','confirm all successfully screened configurations at or below selected power, including short BER failures; inspect get_status.power_confirmation.pending_configs')
        d=self.experiment_dir/"selected_ofdm_config.json"
        d.write_text(json.dumps({"protocol":PROTOCOL,"objective":self._objective,"selection_status":"confirmed" if self._selected else "no_confirmed_feasible_candidate","selected_validation":self._selected,"power_confirmation":proof,
            "screening_coverage":self._full_search.coverage() if self._full_search else self.screening_coverage()},ensure_ascii=False,indent=2),encoding="utf8")
        return super().finish_experiment(summary)







    def _guard_full_search(self):
        from gr_autopilot.ofdm.channel_control import generation_active
        if generation_active(self):
            raise ToolError('channel_busy','RT channel generation is running; wait for completion')
        if self._full_search is not None and self._full_search.thread_alive:
            raise ToolError('search_busy','backend search owns this experiment; use get_search_progress or pause_full_search')

    @locked
    def start_full_search(self,objective,screen_bits=12000,confirmation_bits=60000,repeats=3,workers=3):
        from gr_autopilot.ofdm.full_search import FullSearch
        self._guard_full_search()
        self._require_experiment()
        from gr_autopilot.ofdm.operator import require_scenario
        require_scenario(self)
        if self.ledger.read():
            raise ToolError('fresh_experiment_required','start a new experiment; existing unfinished records are preserved')
        bound=self._bind_objective(objective)
        if bound['kind']!='min_power':
            raise ToolError('invalid_objective','full search currently implements min_power only')
        short=integer(screen_bits,'screen_bits',100,1000000)
        long=integer(confirmation_bits,'confirmation_bits',short+1,1000000)
        count=integer(repeats,'repeats',3,5)
        worker_count=integer(workers,'workers',1,4)
        self._objective=bound
        self._full_search=FullSearch.create(self,short,long,count,worker_count)
        self._full_search.start()
        return self._full_search.progress()

    @locked
    def get_search_progress(self):
        if self._full_search is None:
            raise ToolError('no_search','use start_full_search or resume_full_search')
        return self._full_search.progress()

    @locked
    def pause_full_search(self):
        if self._full_search is None:raise ToolError('no_search','no active search')
        self._full_search.pause.set()
        return self._full_search.progress()

    @locked
    def resume_full_search(self):
        from gr_autopilot.ofdm.full_search import FullSearch
        self._guard_full_search()
        self._require_experiment()
        from gr_autopilot.ofdm.operator import require_scenario
        require_scenario(self)
        self._full_search=FullSearch.load(self)
        self._full_search.start()
        return self._full_search.progress()
