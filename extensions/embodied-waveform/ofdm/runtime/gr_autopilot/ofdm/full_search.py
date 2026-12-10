"""Durable backend-owned exhaustive min-power search.

SQLite records immutable candidate/task identities and computed results before ledger
import. Restart reconciles by job_task, so a crash between the two commits cannot
duplicate a graded trial. Only pure PHY work is parallel; ledger writes are serialized.
"""
from __future__ import annotations
from concurrent.futures import ProcessPoolExecutor,wait,FIRST_COMPLETED
from dataclasses import asdict
import hashlib
import json
import multiprocessing
from pathlib import Path
import sqlite3
import threading
import time
import uuid

from gr_autopilot.ofdm.config import AXES,CATALOG_SIZE,PROTOCOL,OfdmConfig,enumerate_configs
from gr_autopilot.ofdm.reporting import digest
from gr_autopilot.tools.service import ToolError


def implementation_hash(engine='gnuradio'):
    root=Path(__file__).parent
    paths=sorted(root.glob('*.py'))+[root/'viterbi.c',root.parent/'coding.py',
        root.parent/'scoring'/'metrics.py']
    value = digest({str(p.relative_to(root.parent)):hashlib.sha256(p.read_bytes()).hexdigest() for p in paths})

    from gr_autopilot.ofdm_compat import legacy_identity
    return legacy_identity(engine, value)


def compute_trial(config,n,scenario,seed,engine):
    """Executed in a warm isolated process; no ledger, experiment or MCP state."""
    began=time.monotonic()
    try:
        c=OfdmConfig.from_dict(config)
        if engine=='gnuradio':
            from gr_autopilot.ofdm.gnuradio_backend import _run_gr
            result,audit=_run_gr(c,n,scenario,seed)
        elif engine in ('sionna2', 'sionna2-cuda'):
            from gr_autopilot.ofdm.sionna_backend import trial_runner
            result,audit=trial_runner(engine)(c,n,scenario,seed)
        elif engine == 'numpy':
            from gr_autopilot.ofdm.phy import run_reference
            result,audit=run_reference(c,n,scenario,seed)
        else:
            raise ValueError(f'Unknown OFDM engine {engine}')
        from gr_autopilot.scoring.metrics import compute_metrics
        m=compute_metrics(result.tx_bits,result.rx_bits,result.rx_syms,result.ref_syms)
        return {'ok':True,'meta':result.meta,'audit':audit,'metrics':asdict(m),
                'compute_seconds':time.monotonic()-began}
    except Exception as exc:
        return {'ok':False,'error':type(exc).__name__+': '+str(exc)[:400]}


class FullSearch:
    def __init__(self,service,path):
        self.service=service
        self.path=Path(path)
        self.pause=threading.Event()
        self.thread=None
        with self.db() as db:
            self.manifest=json.loads(db.execute("select value from metadata where key='manifest'").fetchone()[0])
        self.state=self.manifest['state']
        self._imported={}

    def db(self):
        db=sqlite3.connect(self.path,timeout=30)
        db.execute('pragma journal_mode=WAL')
        db.execute('pragma synchronous=FULL')
        return db

    @classmethod
    def create(cls,service,short,long,repeats,workers,*,catalog=None):
        path=service.experiment_dir/'full_search.sqlite'
        if path.exists():raise ToolError('search_exists','resume the existing search')
        candidates=list(catalog) if catalog is not None else enumerate_configs({k:list(v) for k,v in AXES.items()})
        if len({c.config_hash for c in candidates})!=len(candidates):raise ValueError('duplicate catalog')
        from gr_autopilot.ofdm.native_fec import _lib,SOURCE_HASH
        manifest={'version':1,'job_id':str(uuid.uuid4()),'protocol':PROTOCOL,
            'experiment_slug':service.experiment_dir.name,'objective':service._objective,
            'engine':service.engine,'scenario_id':service._scenario.identity,
            'implementation_sha256':implementation_hash(service.engine),'native_fec_sha256':SOURCE_HASH if _lib is not None else None,
            'search_policy':'power-tiered-v1',
            'catalog_sha256':digest([c.config_hash for c in candidates]),
            'catalog':[c.to_dict() for c in candidates],'catalog_count':len(candidates),
            'full_catalog':catalog is None,'screen_bits':short,'confirmation_bits':long,
            'repeats':repeats,'workers':workers,'state':'screening','created_at':time.time(),
            'updated_at':time.time(),'completed_at':None,'error':None}
        with sqlite3.connect(path) as db:
            db.execute('pragma journal_mode=WAL')
            db.execute('create table metadata(key text primary key,value text not null)')
            db.execute('create table tasks(task_id text primary key,phase text not null,config_hash text not null,config text not null,n integer not null,seed integer not null,status text not null,attempts integer not null default 0,result text,error text)')
            db.execute('insert into metadata values (?,?)',('manifest',json.dumps(manifest)))
            for i,c in enumerate(candidates):
                status='pending' if c.tx_power_db<=service._objective['power_cap_db'] else 'excluded'
                db.execute('insert into tasks(task_id,phase,config_hash,config,n,seed,status) values(?,?,?,?,?,?,?)',
                    ('s:'+c.config_hash,'screen',c.config_hash,json.dumps(c.to_dict()),short,101,status))
        return cls(service,path)

    @classmethod
    def load(cls,service):
        path=service.experiment_dir/'full_search.sqlite'
        if not path.is_file():raise ToolError('no_search','selected experiment has no durable search')
        job=cls(service,path)
        m=job.manifest
        from gr_autopilot.ofdm.native_fec import _lib,SOURCE_HASH
        if (m['protocol']!=PROTOCOL or m['engine']!=service.engine or m['scenario_id']!=service._scenario.identity
            or m['implementation_sha256']!=implementation_hash(service.engine)
            or m['native_fec_sha256']!=(SOURCE_HASH if _lib is not None else None)):
            raise ToolError('search_identity_changed','engine/scenario/protocol/implementation differs; preserve evidence and start a new experiment')
        catalog=[OfdmConfig.from_dict(c) for c in m['catalog']]
        if digest([c.config_hash for c in catalog])!=m['catalog_sha256']:
            raise ToolError('coverage_mismatch','manifest catalog identity changed')
        if m['full_catalog'] and {c.config_hash for c in catalog}!={c.config_hash for c in enumerate_configs({k:list(v) for k,v in AXES.items()})}:
            raise ToolError('coverage_mismatch','manifest does not cover the current full catalog')
        service._objective=service._bind_objective(m['objective'])
        job.reconcile()
        return job

    @property
    def thread_alive(self):
        return self.thread is not None and self.thread.is_alive()

    def save(self,**changes):
        self.manifest.update(changes,updated_at=time.time())
        self.state=self.manifest['state']
        with self.db() as db:
            db.execute("update metadata set value=? where key='manifest'",(json.dumps(self.manifest),))

    def tasks(self,where='1=1',params=()):
        with self.db() as db:
            db.row_factory=sqlite3.Row
            return [dict(r) for r in db.execute('select * from tasks where '+where,params)]

    def reconcile(self):
        ledger=self.service.ledger.read()
        self._imported={r['params']['job_task']:r for r in ledger if r['params'].get('job_task')}
        for t in self.tasks("status='computed'"):
            self.commit(t,json.loads(t['result']))
        with self.db() as db:
            db.execute("update tasks set status='pending' where status in ('running','failed')")
        self.restore()

    def restore(self):
        s=self.service
        s._screens={};s._confirmed={};s._confirmation_attempts={};s._selected=None
        s._confirm_budget=(self.manifest['confirmation_bits'],self.manifest['repeats'])
        groups={}
        for t in self.tasks("status='done'"):
            row=json.loads(t['result'])
            if t['phase']=='screen':s._screens[t['config_hash']]=row
            else:groups.setdefault(t['config_hash'],[]).append((t['seed'],row))
        for h,values in groups.items():
            rows=[r for _,r in sorted(values)]
            complete=len(rows)==self.manifest['repeats']
            s._confirmation_attempts[h]={'complete':complete,'trial_ids':[r['trial_id'] for r in rows]}
            if not complete:continue
            bits=sum(r['metrics']['n_bits'] for r in rows)
            errors=sum(r['metrics']['n_errors'] for r in rows)
            airtime=sum(r['metrics']['actual_airtime_s'] for r in rows)
            final={**rows[-1],'metrics':{'n_bits':bits,'n_errors':errors,'BER':errors/bits,
                'actual_airtime_s':airtime,'information_rate_bps':bits/airtime,
                'spectral_efficiency_bits_s_hz':bits/airtime/1e6},
                'confirmation_trial_ids':[r['trial_id'] for r in rows],
                'per_trial_constraints_pass':all(s._admissible(r) for r in rows),
                'scope':'full catalog power-tiered search; complete screening and equal-budget confirmation of all lower/equal tiers; empirical BER'}
            if final['per_trial_constraints_pass'] and s._admissible(final):s._confirmed[h]=final
        s._selected=min(s._confirmed.values(),key=s._rank,default=None)
        if s._selected:s._spec=OfdmConfig.from_dict(s._selected['requested_config'])

    def start(self):
        if self.state=='ready':
            self.reconcile();return
        self.pause.clear()
        self.thread=threading.Thread(target=self.run,name='ofdm-full-search',daemon=True)
        self.thread.start()

    def commit(self,t,payload):
        s=self.service
        with s._ofdm_lock:
            previous=self._imported.get(t['task_id'])
            if previous:
                row={'status':'measured','trial_id':previous['params']['trial_id'],'phase':t['phase'],
                     'config_hash':t['config_hash'],'requested_config':previous['params']['requested_config'],
                     'applied_config':previous['params']['applied_config'],'scenario_id':s._scenario.identity,
                     'backend':'ofdm-'+s.engine,'metrics':previous['metrics'],'elapsed_seconds':0}
            else:
                row=s._trial(OfdmConfig.from_dict(json.loads(t['config'])),t['n'],t['seed'],t['phase'],
                             computed=payload,job_task=t['task_id'])
            if row['status']!='measured':
                with self.db() as db:
                    db.execute("update tasks set status='failed',error=?,result=null where task_id=?",
                               (row.get('error','grading rejected'),t['task_id']))
                return False
            with self.db() as db:
                db.execute("update tasks set status='done',result=?,error=null where task_id=?",
                           (json.dumps(row),t['task_id']))
            # Progress and tier transitions must use committed task evidence even
            # while a phase is in flight, rather than the previous phase snapshot.
            self.restore()
            return True

    def phase(self,pool,phase,power=None):
        # At most workers payloads are in flight; each task has a deterministic seed.
        tier_hashes={OfdmConfig.from_dict(c).config_hash for c in self.manifest["catalog"] if c["tx_power_db"]==power} if power is not None else None
        def tasks(where):
            return [t for t in self.tasks(where,(phase,)) if tier_hashes is None or t["config_hash"] in tier_hashes]
        pending=iter(tasks("phase=? and status='pending'"))
        active={}
        exhausted=False
        while active or not exhausted:
            while not self.pause.is_set() and not exhausted and len(active)<self.manifest['workers']:
                t=next(pending,None)
                if t is None:exhausted=True;break
                with self.db() as db:
                    db.execute("update tasks set status='running',attempts=attempts+1 where task_id=?",(t['task_id'],))
                f=pool.submit(compute_trial,json.loads(t['config']),t['n'],self.service._scenario,t['seed'],self.service.engine)
                t['_started']=time.monotonic()
                active[f]=t
            if not active:break
            done,_=wait(active,timeout=1,return_when=FIRST_COMPLETED)
            if any(time.monotonic()-t['_started']>120 for t in active.values()):
                # Python 3.10 has no public terminate_workers API. Stop bounded
                # pure workers before executor shutdown; unfinished tasks resume.
                for process in tuple(pool._processes.values()):process.terminate()
                raise TimeoutError('PHY worker exceeded 120 seconds; resume unfinished tasks')
            for f in done:
                t=active.pop(f)
                try:payload=f.result()
                except Exception as exc:payload={'ok':False,'error':str(exc)[:400]}
                # Commit the compact computed result before importing into the experiment ledger.
                with self.db() as db:
                    db.execute("update tasks set status='computed',result=? where task_id=?",(json.dumps(payload),t['task_id']))
                self.commit(t,payload)
        if self.pause.is_set():return False
        # Retry missing failures at most three times per explicit execution/resume.
        for _ in range(2):
            failed=tasks("phase=? and status='failed'")
            if not failed:break
            for t in failed:
                if self.pause.is_set():return False
                payload=pool.submit(compute_trial,json.loads(t['config']),t['n'],self.service._scenario,t['seed'],self.service.engine).result()
                with self.db() as db:
                    db.execute("update tasks set status='computed',attempts=attempts+1,result=? where task_id=?",(json.dumps(payload),t['task_id']))
                self.commit(t,payload)
        return not tasks("phase=? and status not in ('done','excluded','not_required')")

    def add_tier(self,power):
        with self.db() as db:
            for i,cfg in enumerate(self.manifest['catalog']):
                c=OfdmConfig.from_dict(cfg)
                if c.tx_power_db!=power or c.tx_power_db>self.service._objective['power_cap_db']:continue
                for repetition in range(self.manifest['repeats']):
                    db.execute('insert or ignore into tasks(task_id,phase,config_hash,config,n,seed,status) values(?,?,?,?,?,?,?)',
                        (f'c:{c.config_hash}:{repetition}','confirmation',c.config_hash,json.dumps(cfg),
                         self.manifest['confirmation_bits'],1001+i*self.manifest['repeats']+repetition,'pending'))

    def run(self):
        try:
            with self.service._ofdm_lock:self.reconcile()
            self.save(state='screening',error=None)
            with ProcessPoolExecutor(max_workers=self.manifest['workers'],mp_context=multiprocessing.get_context('spawn')) as pool:
                for power in sorted({c['tx_power_db'] for c in self.manifest['catalog'] if c['tx_power_db']<=self.service._objective['power_cap_db']}):
                    self.save(state='screening',confirmation_power_db=power)
                    if not self.phase(pool,'screen',power):
                        self.save(state='paused',error='paused by operator or unresolved screening failures');return
                    self.verify_screen(power=power)
                    with self.service._ofdm_lock:self.restore()
                    self.save(state='confirming',confirmation_power_db=power)
                    self.add_tier(power)
                    if not self.phase(pool,'confirmation'):
                        self.save(state='paused',error='paused by operator or unresolved confirmation failures');return
                    with self.service._ofdm_lock:self.restore()
                    if self.service._selected is not None:
                        with self.db() as db:
                            for t in self.tasks("phase='screen' and status='pending'"):
                                if json.loads(t['config'])['tx_power_db']>power:
                                    db.execute("update tasks set status='not_required' where task_id=?",(t['task_id'],))
                        break
            self.save(state='ready',completed_at=time.time(),error=None)
            self.verify_ready()
            with self.service._ofdm_lock:
                (self.service.experiment_dir/'full_search_coverage.json').write_text(json.dumps(self.coverage(),indent=2),encoding='utf8')
        except BaseException as exc:
            self.save(state='paused',error=type(exc).__name__+': '+str(exc)[:500])

    def verify_screen(self,power=None):
        catalog={OfdmConfig.from_dict(c).config_hash:c for c in self.manifest['catalog']}
        tasks=self.tasks("phase='screen'")
        if len(tasks)!=len(catalog) or {t['config_hash'] for t in tasks}!=set(catalog):
            raise ToolError('coverage_mismatch','missing or extra manifest screen tasks')
        for t in tasks:
            c=catalog[t['config_hash']]
            if power is not None and c['tx_power_db']>power:continue
            excluded=c['tx_power_db']>self.service._objective['power_cap_db']
            if excluded:
                if t['status']!='excluded':raise ToolError('coverage_mismatch','invalid power exclusion')
            elif t['status']=='not_required':
                from gr_autopilot.ofdm.power_search import plan
                proof=plan(self.service)
                if not proof or not proof['complete'] or t['config_hash'] not in proof['future_hashes']:
                    raise ToolError('coverage_mismatch','higher power omission lacks complete lower-tier confirmation')
            elif t['status']!='done':
                raise ToolError('screen_incomplete','missing or failed candidate')
            else:
                row=json.loads(t['result'])
                if (row['requested_config']!=c or row['metrics']['n_bits']!=self.manifest['screen_bits']
                    or t['n']!=self.manifest['screen_bits'] or t['seed']!=101
                    or t['task_id']!='s:'+t['config_hash'] or row['phase']!='screen'
                    or row['config_hash']!=t['config_hash']
                    or row['scenario_id']!=self.manifest['scenario_id']):
                    raise ToolError('coverage_mismatch','screen task identity or budget changed')

    def verify_ready(self):
        if self.state!='ready':raise ToolError('search_incomplete','backend job is not ready; inspect compact progress')
        self.verify_screen()
        if self.manifest['implementation_sha256']!=implementation_hash(self.service.engine):
            raise ToolError('search_identity_changed','source changed since job creation')
        s=self.service
        power=s._selected['requested_config']['tx_power_db'] if s._selected else self.service._objective['power_cap_db']
        required={OfdmConfig.from_dict(c).config_hash for c in self.manifest['catalog']
                  if c['tx_power_db']<=power and c['tx_power_db']<=self.service._objective['power_cap_db']}
        done={}
        for t in self.tasks("phase='confirmation' and status='done'"):
            done.setdefault(t['config_hash'],[]).append(t)
        if set(done)!=required or any(len(done.get(h,[]))!=self.manifest['repeats'] for h in required):
            raise ToolError('confirmation_incomplete','all lower/equal power configurations require every repetition')
        # Cross-check both durable task store and independently persisted experiment SQL.
        imported=[r for r in s.ledger.read() if r['params'].get('job_task')]
        ledger={r['params']['job_task']:r for r in imported}
        if len(ledger)!=len(imported):raise ToolError('coverage_mismatch','duplicate ledger task identity')
        catalog_index={OfdmConfig.from_dict(c).config_hash:i for i,c in enumerate(self.manifest['catalog'])}
        for t in self.tasks("status='done'"):
            row=json.loads(t['result']);saved=ledger.get(t['task_id'])
            expected=OfdmConfig.from_dict(json.loads(t['config']))
            if t['phase']=='confirmation':
                try:repetition=int(t['task_id'].rsplit(':',1)[1])
                except ValueError:raise ToolError('coverage_mismatch','invalid repetition identity')
                if (not 0<=repetition<self.manifest['repeats']
                    or t['task_id']!=f"c:{expected.config_hash}:{repetition}"
                    or t['seed']!=1001+catalog_index[expected.config_hash]*self.manifest['repeats']+repetition
                    or t['n']!=self.manifest['confirmation_bits']):
                    raise ToolError('coverage_mismatch','confirmation task seed or budget mismatch')
            if (not saved or saved['params'].get('config_hash')!=expected.config_hash
                or saved['params'].get('scenario_id')!=self.manifest['scenario_id']
                or saved['params'].get('seed')!=t['seed']
                or saved['params'].get('phase')!=t['phase']
                or saved['metrics']!=row['metrics'] or saved['params'].get('applied_config')!=row['applied_config']
                or row['metrics']['n_bits']!=t['n'] or row['requested_config']!=expected.to_dict()
                or any(row['applied_config'].get(k)!=v for k,v in expected.resolved().items())):
                raise ToolError('coverage_mismatch','task/ledger/applied configuration/budget identity mismatch')
        if len(ledger)!=len(self.tasks("status='done'")):
            raise ToolError('coverage_mismatch','duplicate or unexpected graded tasks')

    def coverage(self):
        screens=self.tasks("phase='screen'")
        confirms=self.tasks("phase='confirmation'")
        measured=sum(t['status']=='done' for t in screens)
        excluded=sum(t['status']=='excluded' for t in screens)
        count=len({t['config_hash'] for t in confirms if t['status']=='done'})
        from gr_autopilot.ofdm.power_search import coverage
        tier=coverage(self.service) or {}
        return {'catalog_count':self.manifest['catalog_count'],'declared_space_count':self.manifest['catalog_count'],'catalog_sha256':self.manifest['catalog_sha256'],
            'full_catalog':self.manifest['full_catalog'],'screen_measured':measured,'screen_excluded':excluded,
            'screen_missing_or_failed':len(screens)-measured-excluded,
            'confirmation_configurations':count,'confirmation_trials':sum(t['status']=='done' for t in confirms),
            'confirmation_pending_or_failed':sum(t['status']!='done' for t in confirms),**tier}

    def progress(self):
        s=self.service
        with self.db() as db:
            counts={f'{p}:{status}':n for p,status,n in db.execute('select phase,status,count(*) from tasks group by phase,status')}
        short=counts.get('screen:done',0)
        return {'job_id':self.manifest['job_id'],'experiment_slug':self.manifest['experiment_slug'],
            'state':self.state,'worker_active':self.thread_alive,'objective':self.manifest['objective'],
            'catalog_count':self.manifest['catalog_count'],'screen_measured':short,
            'screen_excluded':counts.get('screen:excluded',0),
            'screen_pending':self.coverage()['screen_missing_or_failed'],
            'screen_deferred':self.coverage().get('screen_deferred',0),
            'screen_not_required':self.coverage().get('screen_not_required',0),
            'confirmation_power_db':self.manifest.get('confirmation_power_db'),
            'confirmation_trials_done':counts.get('confirmation:done',0),
            'confirmation_trials_pending':sum(v for k,v in counts.items() if k.startswith('confirmation:') and k!='confirmation:done'),
            'failed_tasks':counts.get('screen:failed',0)+counts.get('confirmation:failed',0),
            'screen_bits':self.manifest['screen_bits'],'confirmation_bits':self.manifest['confirmation_bits'],'repeats':self.manifest['repeats'],
            'elapsed_seconds':round((self.manifest.get('completed_at') or time.time())-self.manifest['created_at'],3),
            'selected_config':s._selected['requested_config'] if self.state=='ready' and s._selected else None,
            'error':self.manifest.get('error'),
            'next':'finish_experiment then prepare_report/validate_report' if self.state=='ready' else 'get_search_progress; resume_full_search after pause/restart',
            'progress_scope':'compact counts; complete task evidence retained in backend SQLite; provisional until ready'}
