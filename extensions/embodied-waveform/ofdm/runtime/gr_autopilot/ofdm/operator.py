"""Experiment-bound operator controls. Hidden SNR/taps never leave this adapter."""
from __future__ import annotations
from dataclasses import replace
import json
import math
import sqlite3

from gr_autopilot.ofdm.identity import binding, require_binding
from gr_autopilot.ofdm.phy import ChannelScenario
from gr_autopilot.ofdm.manual_state import write_json
from gr_autopilot.tools.service import ToolError

SCENARIO_FILE = 'operator_scenario.json'
SNR_RANGE = (-10, 40)


def save_scenario(service):
    scenario = service._scenario
    value = {
        'version': 1, 'experiment_binding': binding(service),
        'scenario_id': scenario.identity, 'label': scenario.label,
        'taps': [[t.real, t.imag] for t in scenario.taps],
        'noise_power': scenario.noise_power,
    }
    if scenario.tap_l_min or scenario.rt_snapshot_json:
        value.update(version=2,tap_l_min=scenario.tap_l_min,
                     rt_snapshot_json=scenario.rt_snapshot_json)
    write_json(service.experiment_dir / SCENARIO_FILE, value)


def select_scenario(service, *, fresh=False):
    """Load private per-experiment settings; never migrate historical records."""
    service._scenario = service._default_scenario
    service._scenario_error = False
    if service.experiment_dir is None:
        return
    path = service.experiment_dir / SCENARIO_FILE
    if path.is_file():
        try:
            value = json.loads(path.read_text(encoding='utf8'))
            if value['version'] not in (1,2) or value['experiment_binding'] != binding(service):
                raise ValueError('experiment identity differs')
            extra = ({'tap_l_min':value['tap_l_min'],'rt_snapshot_json':value['rt_snapshot_json']}
                     if value['version']==2 else {})
            scenario = ChannelScenario(taps=tuple(complex(*t) for t in value['taps']),
                                       noise_power=value['noise_power'], label=value['label'],**extra)
            if scenario.identity != value['scenario_id']:
                raise ValueError('scenario digest differs')
            service._scenario = scenario
        except (ValueError, TypeError, KeyError, OSError) as exc:
            service._scenario_error = True
            raise ToolError('scenario_evidence_mismatch', 'Private scenario identity is invalid; original evidence preserved') from exc
    elif fresh:
        save_scenario(service)


def scenario_editable(service,*,allow_generation=False):
    from gr_autopilot.ofdm.channel_control import generation_active
    if generation_active(service) and not allow_generation:
        return False
    if service.ledger is None or service._scenario_error:
        return False
    current = service.current_experiment()
    return (current.get('ended_at') is None and len(service.ledger) == 0
            and not any((service.experiment_dir / name).exists() for name in
                        ('screen_scope.json', 'manual_operations.json', 'full_search.sqlite')))


def require_scenario(service):
    from gr_autopilot.ofdm.channel_control import generation_active
    if generation_active(service):
        raise ToolError('channel_busy','RT channel generation is running; measurements are blocked')
    if service._scenario_error:
        raise ToolError('scenario_evidence_mismatch', 'Invalid private scenario; measurement and resume blocked')


def job_state(service):
    """Read persisted progress without reconciling, measuring, or auto-resuming."""
    job = service._full_search
    path = service.experiment_dir / 'full_search.sqlite' if service.experiment_dir else None
    if path is None or not path.is_file():
        return None
    from gr_autopilot.ofdm.full_search import implementation_hash
    from gr_autopilot.ofdm.native_fec import _lib, SOURCE_HASH
    from gr_autopilot.ofdm.config import PROTOCOL
    with sqlite3.connect('file:' + path.resolve().as_posix() + '?mode=ro', uri=True, timeout=5) as db:
        manifest = json.loads(db.execute("select value from metadata where key='manifest'").fetchone()[0])
        counts = {phase + ':' + state: count for phase, state, count in
                  db.execute('select phase,status,count(*) from tasks group by phase,status')}
    active = bool(job and job.thread_alive)
    pause_requested = bool(active and job.pause.is_set())
    compatible = (manifest['implementation_sha256'] == implementation_hash(service.engine)
                  and manifest['scenario_id'] == service._scenario.identity
                  and manifest['engine'] == service.engine and manifest['protocol'] == PROTOCOL
                  and manifest['native_fec_sha256'] == (SOURCE_HASH if _lib is not None else None))
    ended = service.current_experiment().get('ended_at') is not None
    state = manifest['state']
    return {'job_id': manifest['job_id'], 'state': state, 'worker_active': active,
            'pause_requested': pause_requested, 'identity_compatible': compatible,
            'can_pause': active and not pause_requested,
            'can_resume': not active and compatible and not ended and state != 'ready',
            'screen_measured': counts.get('screen:done', 0),
            'confirmation_trials_done': counts.get('confirmation:done', 0),
            'catalog_count': manifest['catalog_count'],
            'failed_tasks': counts.get('screen:failed', 0) + counts.get('confirmation:failed', 0),
            'note': ('代码、引擎、协议或场景指纹已变化，原作业保留，不允许混入新测量。' if not compatible else
                     '作业已完成。' if state == 'ready' else
                     '正在等待在飞任务落盘。' if pause_requested else
                     '进程重启后作业不会自动运行，可显式续跑。' if not active and state != 'paused' else '')}


class OfdmOperatorControl:
    def __init__(self, service):
        self.service = service

    def get(self):
        s = self.service
        with s._ofdm_lock:
            job = job_state(s)
            current = s.current_experiment()
            editable = scenario_editable(s)
            from gr_autopilot.ofdm.channel_control import control_view,generation_active
            return {'supported': True, 'kind': 'ofdm', 'running': bool(job and job['worker_active']),
                    'engine': s.engine, 'channel_mode':s._scenario.mode, 'experiment_binding': binding(s),
                    'scenario_id': s._scenario.identity, 'snr_editable': editable,
                    'snr_db_range': list(SNR_RANGE), 'snr_value_hidden': True,
                    'channel_control':control_view(s,editable),
                    'scenario_lock_reason': (None if editable else 'RT 信道正在生成，完成前不能修改设置或开始测量。' if generation_active(s) else '先创建新实验。' if not current.get('selected') else
                        '实验已有筛选计划、测量或后台作业，或已结束；修改信道请创建新实验。'),
                    'job': job, 'actions': ['set_snr', 'set_channel', 'pause_search', 'resume_search']}

    def apply(self, cmd):
        s = self.service
        with s._ofdm_lock:
            if not cmd:
                return self.get()
            if not isinstance(cmd, dict):
                raise ToolError('invalid_control', 'Expected a command object')
            action = cmd.get('action')
            fields={'set_snr':{'snr_db'},'set_channel':{'channel_mode','rt'},
                    'pause_search':{'job_id'},'resume_search':{'job_id'}}
            allowed = {'action', 'experiment_binding'} | fields.get(action,set())
            if action not in fields or set(cmd) - allowed:
                raise ToolError('invalid_control', 'Use exactly one supported OFDM action')
            require_binding(s, cmd.get('experiment_binding'))
            s._require_experiment()
            if action == 'set_channel':
                from gr_autopilot.ofdm.channel_control import apply_channel
                apply_channel(s,cmd)
            elif action == 'set_snr':
                value = cmd.get('snr_db')
                if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not SNR_RANGE[0] <= value <= SNR_RANGE[1]:
                    raise ToolError('invalid_snr', 'snr_db must be finite in [-10,40] dB')
                if not scenario_editable(s):
                    raise ToolError('scenario_locked', 'Channel is locked once planning or measurement starts; create a new experiment')
                previous = s._scenario
                s._scenario = replace(previous, noise_power=10 ** (-float(value) / 10))
                try:
                    save_scenario(s)
                except Exception:
                    s._scenario = previous
                    raise
                s._report_revision += 1
                s._report_tickets.clear()
            else:
                job = job_state(s)
                if not job:
                    raise ToolError('no_search', 'No backend automatic job; Agent paging is not a background job')
                if cmd.get('job_id') != job['job_id']:
                    raise ToolError('search_identity_mismatch', 'Job identity changed; refresh before controlling it')
                if action == 'pause_search':
                    if s._full_search and s._full_search.thread_alive:
                        s.pause_full_search()
                    # Already drained or a restarted process: no worker to pause.
                else:
                    if not job['identity_compatible']:
                        raise ToolError('search_identity_changed', 'Source/engine/scenario/protocol changed; preserve this job')
                    if s.current_experiment().get('ended_at') is not None:
                        raise ToolError('experiment_finished', 'Finished experiments are read-only')
                    if not (s._full_search and s._full_search.thread_alive):
                        s.resume_full_search()
            return self.get()
