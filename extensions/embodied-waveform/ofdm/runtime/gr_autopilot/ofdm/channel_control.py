"""Operator-only asynchronous RT generation, bound to an unmeasured experiment."""
from __future__ import annotations
import importlib.metadata
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import uuid

from gr_autopilot.ofdm.identity import binding
from gr_autopilot.ofdm.manual_state import write_json
from gr_autopilot.ofdm.phy import ChannelScenario
from gr_autopilot.ofdm.rt_channel import GAIN_MODES
from gr_autopilot.tools.service import ToolError

SCENES = [
    {'name':'simple_reflector','label':'单反射面 · simple_reflector',
     'tx':[-25,0.1,50],'rx':[25,0.1,50]},
    {'name':'simple_street_canyon','label':'街谷 · simple_street_canyon',
     'tx':[-20,0,10],'rx':[20,0,1.5]},
    {'name':'munich','label':'慕尼黑 · munich','tx':[8.5,21,27],'rx':[45,90,1.5]},
    {'name':'etoile','label':'星形广场 · etoile','tx':[-100,0,25],'rx':[0,0,1.5]},
]
JOB_FILE='operator_channel_job.json'


def configured_command(rt_python=None,rt_wsl_distro=None):
    """Trusted local runtime config; executable paths never come from HTTP/MCP."""
    root=Path(__file__).resolve().parents[2]
    path=root/'config'/'ofdm_rt_runtime.local.json'
    config=json.loads(path.read_text(encoding='utf8')) if path.is_file() else {}
    python=rt_python or os.environ.get('OFDM_RT_PYTHON') or config.get('python')
    distro=rt_wsl_distro or os.environ.get('OFDM_RT_WSL_DISTRO') or config.get('wsl_distro')
    if not python:
        try:
            if importlib.metadata.version('sionna-rt').startswith('2.'):
                python=sys.executable
        except importlib.metadata.PackageNotFoundError:
            pass
    if not python:
        return ()
    if not isinstance(python,str) or (distro is not None and not isinstance(distro,str)):
        raise ValueError('invalid private RT runtime configuration')
    if distro:
        wsl=shutil.which('wsl.exe') or '/mnt/c/Windows/System32/wsl.exe'
        if not Path(wsl).is_file():
            raise ValueError('WSL bridge unavailable for RT runtime')
        # The in-distro timeout also bounds the RT child if the bridge is killed.
        return (wsl,'-d',distro,'--cd',str(root),'--','/usr/bin/timeout','110s',python)
    return (python,)


def generation_active(service):
    job=getattr(service,'_channel_job',None)
    return bool(job and job.get('state')=='running')


def public_settings(scenario):
    if not scenario.rt_snapshot_json:
        return None
    c=json.loads(scenario.rt_snapshot_json)['config']
    conversion=json.loads(scenario.rt_snapshot_json)['conversion']
    if not all(k in c for k in ('scene','tx_position_m','rx_position_m','frequency_hz','max_depth')):
        return None  # Legacy/manual snapshots need not contain editable RT settings.
    return {k:c[k] for k in ('scene','tx_position_m','rx_position_m','frequency_hz','max_depth')} | {
        'gain_mode':conversion['gain_mode']}


def job_view(service):
    path=service.experiment_dir/JOB_FILE if service.experiment_dir else None
    job=service._channel_job
    if job is None or job['experiment_binding']!=binding(service):
        try:job=json.loads(path.read_text(encoding='utf8')) if path and path.is_file() else None
        except (ValueError,OSError):job=None
        if job and job.get('experiment_binding')!=binding(service):job=None
        if job and job['state']=='running':
            applied=(json.loads(service._scenario.rt_snapshot_json)['sha256']
                     if service._scenario.rt_snapshot_json else None)
            job={**job,'state':'applied' if applied and applied==job.get('snapshot_sha256') else 'interrupted',
                 'message':'服务已重启，请核对当前信道；未完成的生成任务不会自动续跑。'}
    if job is None:return None
    return {k:job[k] for k in ('job_id','state','message','path_count','tap_count','settings') if k in job}


def control_view(service,editable):
    return {'mode':service._scenario.mode,'editable':editable,'rt_available':bool(service._rt_command),
            'scenes':SCENES,'settings':public_settings(service._scenario),'job':job_view(service)}


def validate_rt_request(value):
    keys={'scene','tx_position_m','rx_position_m','frequency_hz','max_depth','gain_mode'}
    if not isinstance(value,dict) or set(value)!=keys:
        raise ToolError('invalid_rt_settings','RT settings must specify scene, TX/RX, frequency, depth and gain mode')
    if value['scene'] not in {s['name'] for s in SCENES}:
        raise ToolError('invalid_rt_settings','Choose a supported built-in RT scene')
    for name in ('tx_position_m','rx_position_m'):
        p=value[name]
        if (not isinstance(p,list) or len(p)!=3 or any(isinstance(x,bool) or not isinstance(x,(int,float))
                or not math.isfinite(x) or abs(x)>100000 for x in p)):
            raise ToolError('invalid_rt_settings','TX/RX coordinates must be finite metres in [-100000,100000]')
    if value['tx_position_m']==value['rx_position_m']:
        raise ToolError('invalid_rt_settings','TX and RX must be at different positions')
    f=value['frequency_hz'];d=value['max_depth']
    if (isinstance(f,bool) or not isinstance(f,(int,float)) or not math.isfinite(f) or not 1e8<=f<=1e11
            or type(d) is not int or not 0<=d<=5 or value['gain_mode'] not in GAIN_MODES):
        raise ToolError('invalid_rt_settings','Invalid frequency, reflection depth or gain mode')
    return json.loads(json.dumps(value,allow_nan=False))


def apply_channel(service,cmd):
    from gr_autopilot.ofdm.operator import scenario_editable,save_scenario
    if not scenario_editable(service):
        raise ToolError('scenario_locked','Channel is locked; create an unmeasured experiment')
    mode=cmd.get('channel_mode')
    previous=service._scenario
    if mode=='fixed':
        if 'rt' in cmd:raise ToolError('invalid_control','Fixed channel does not take RT settings')
        service._scenario=ChannelScenario(noise_power=previous.noise_power)
        try:save_scenario(service)
        except Exception:
            service._scenario=previous
            raise
        service._channel_job={'job_id':str(uuid.uuid4()),'state':'applied',
            'experiment_binding':binding(service),'message':'已应用固定三径，噪声设置保持不变。'}
        # Clear an earlier generation result without exposing private RT files.
        try:write_json(service.experiment_dir/JOB_FILE,service._channel_job)
        except OSError:service._channel_job['message']='固定三径已应用；任务状态日志保存失败，请核对当前信道。'
        service._report_revision+=1;service._report_tickets.clear()
        return
    if mode!='sionna-rt':raise ToolError('invalid_control','Choose fixed or sionna-rt')
    settings=validate_rt_request(cmd.get('rt'))
    if not service._rt_command:
        raise ToolError('rt_unavailable','RT runtime is not configured; current channel preserved')
    job={'job_id':str(uuid.uuid4()),'state':'running','experiment_binding':binding(service),
         'settings':settings,
         'message':'正在使用内置几何追踪路径并转换静态信道，原信道尚未更改。'}
    service._channel_job=job
    directory=service.experiment_dir
    try:write_json(directory/JOB_FILE,job)
    except Exception:
        service._channel_job=None
        raise
    worker=threading.Thread(target=_generate,args=(service,job,settings,previous,directory),daemon=True)
    worker.start()


def _generate(service,job,settings,previous,directory):
    from gr_autopilot.ofdm.operator import scenario_editable,save_scenario
    from gr_autopilot.ofdm.rt_channel import load_scenario
    output=directory/'operator_rt_channels'/(job['job_id']+'.json')
    command=[*service._rt_command,'-m','gr_autopilot.ofdm.rt_channel','--scene',settings['scene'],
        '--tx',*map(str,settings['tx_position_m']),'--rx',*map(str,settings['rx_position_m']),
        '--frequency-hz',str(settings['frequency_hz']),'--max-depth',str(settings['max_depth']),
        '--gain-mode',settings['gain_mode'],'--rt-backend','cpu','--output',str(output.resolve())]
    try:
        env=dict(os.environ,PYTHONDONTWRITEBYTECODE='1',OPENBLAS_NUM_THREADS='1',OMP_NUM_THREADS='1')
        root=Path(__file__).resolve().parents[2]
        env['PYTHONPATH']=str(root)
        completed=subprocess.run(command,cwd=root,env=env,capture_output=True,timeout=120)
        if completed.returncode:
            # Full diagnostics stay private; no paths, taps or noise enter /control.
            (directory/'operator_rt_channels').mkdir(exist_ok=True)
            output.with_suffix('.log').write_bytes(completed.stderr[-16000:])
            raise ValueError('RT 生成失败，请核对场景和 TX/RX 位置；原信道和噪声设置已保留。')
        scenario=load_scenario(output,noise_power=previous.noise_power)
        snapshot=json.loads(scenario.rt_snapshot_json)
        applied=public_settings(scenario)
        if applied!=settings:
            raise ValueError('RT 输出参数与请求不一致，未应用新信道。')
        with service._ofdm_lock:
            if (service._channel_job is not job or binding(service)!=job['experiment_binding']
                    or service._scenario.identity!=previous.identity
                    or not scenario_editable(service,allow_generation=True)):
                raise ValueError('实验或场景状态已变化，未应用生成结果。')
            job['snapshot_sha256']=snapshot['sha256']
            write_json(directory/JOB_FILE,job)
            service._scenario=scenario
            try:save_scenario(service)
            except Exception:
                service._scenario=previous
                raise
            job.update(state='applied',message='RT 静态信道已应用，噪声设置保持不变。',
                       path_count=len(snapshot['paths']),tap_count=len(snapshot['taps']))
            try:write_json(directory/JOB_FILE,job)
            except OSError:job['message']='RT 信道已应用；任务状态日志保存失败，请核对当前信道。'
            service._report_revision+=1;service._report_tickets.clear()
    except Exception as exc:
        with service._ofdm_lock:
            job.update(state='failed',message=(str(exc) if isinstance(exc,ValueError)
                else 'RT 运行或保存失败，请检查操作者日志；原信道与噪声设置已保留。'))
            try:write_json(directory/JOB_FILE,job)
            except OSError:pass
