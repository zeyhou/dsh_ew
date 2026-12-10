"""Authoritative report facts and deterministic Chinese rendering; no oracle data."""
from __future__ import annotations
import hashlib
import json
import math
from gr_autopilot.tools.service import ToolError
from gr_autopilot.ofdm.config import OfdmConfig,PROTOCOL,CATALOG_SIZE

REASONS = ('experiment','unknown_p0','invalid_ber_threshold','unsupported_latency','missing_constraints')
COUNT_KEYS = ('n_bits','n_errors','pilot_count','frame_count','padding_bits','tx_samples')


def digest(value):
    return hashlib.sha256(json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':'),allow_nan=False).encode()).hexdigest()


def rules():
    return {
        'report_delivery':{'protocol':'ofdm-report-delivery-v1','tool':'deliver_report','client':'verify UTF-8 content_sha256 and render backend text directly','draft_validation':'validate_report still requires exact report_text'},
        'required_objective_fields':{'max_efficiency':['kind','ber_limit'],'min_ber':['kind','power_cap_db'],'min_power':['kind','ber_limit']},
        'objective_defaults':{'max_efficiency':{'power_cap_db':6},'min_power':{'power_cap_db':6}},
        'power_unit':'dB relative to P0, not dBm; normalized P0=1 is not an assertion of 1 watt',
        'relative_cap_formula':'absolute_limit_dbm - p0_dbm',
        'direct_cap_domain_db':[-6,6],
        'direct_p0_domain_formula':'absolute_limit_dbm - 6 <= p0_dbm <= absolute_limit_dbm + 6',
        'time_fields':{'actual_airtime_s':'simulated transmitted sample count / sample rate, NOT end-to-end latency',
                       'cp_seconds':'CP sample count / sample rate, NOT end-to-end latency',
                       'elapsed_seconds':'wall-clock duration of executing a trial, NOT radio end-to-end latency'},
        'end_to_end_latency_supported':False,
        'count_scope':'per_trial counts belong to one repetition; totals sum only the selected confirmation_trial_ids',
        'ber_rule':'sum(n_errors) / sum(n_bits); max_efficiency/min_power use strict BER < ber_limit',
        'pilot_count_rule':'frame_count * pilot_re_per_frame; pilot resource elements, excluding preambles',
        'efficiency_rule':'sum(n_bits) / sum(actual_airtime_s) / allocated_bandwidth_hz',
    }


def snapshot_key(service):
    current=service.current_experiment()
    selected=service._selected
    return digest({'experiment':current.get('slug'),'started_at':current.get('started_at'),
        'ended_at':current.get('ended_at'),'goal':current.get('goal',''),'power_confirmation':service._power_confirmation(),'rows':len(service.ledger) if service.ledger is not None else 0,
        'efficiency_confirmation':service._efficiency_confirmation(include_attempts=True),
        'objective':service._objective,'selected':selected,'session_revision':service._report_revision})


def confirmation_index(service, measured, current_slug):
    """Use immutable trial IDs; recover pre-ID ledgers from matching local audit facts.

    Never match an ID by its numeric suffix alone. Private channel facts stay local.
    """
    rows=[r for r in measured if r['params'].get('phase')=='confirmation']
    legacy=[r for r in rows if not r['params'].get('trial_id')]
    recovered={}
    audit_path=service.experiment_dir/'operator_ofdm_audit.jsonl'
    if legacy and audit_path.is_file():
        try:
            for line in audit_path.read_text(encoding='utf8').splitlines():
                audit=json.loads(line)
                trial_id=audit.get('trial_id','')
                seq=int(trial_id.rsplit(':',1)[1])
                for row in legacy:
                    if (row['iteration']==seq and audit.get('config_hash')==row['params']['config_hash']
                        and audit.get('metrics')==row['metrics']
                        and audit.get('applied_config')==row['params']['applied_config']):
                        if seq in recovered:
                            raise ValueError('duplicate legacy trial identity')
                        recovered[seq]=trial_id
        except (OSError,ValueError,KeyError,TypeError,IndexError) as exc:
            raise ToolError('report_evidence_mismatch','invalid legacy trial identity evidence') from exc
    indexed={}
    for row in rows:
        trial_id=row['params'].get('trial_id')
        if not trial_id:
            # Unrenamed pre-ID ledgers without an audit retain the original lookup contract.
            trial_id=recovered.get(row['iteration']) if audit_path.is_file() else f"{current_slug}:{row['iteration']}"
        if trial_id is None or trial_id in indexed:
            raise ToolError('report_evidence_mismatch','selected confirmation trial IDs missing or duplicate')
        indexed[trial_id]=row
    return indexed


def make_package(service,reason_code='experiment',absolute_power_limit_dbm=None):
    if reason_code not in REASONS:
        raise ToolError('invalid_report_context','unknown reason_code')
    if reason_code=='unknown_p0':
        if isinstance(absolute_power_limit_dbm,bool) or not isinstance(absolute_power_limit_dbm,(int,float)) or not math.isfinite(absolute_power_limit_dbm):
            raise ToolError('invalid_report_context','unknown_p0 requires finite absolute_power_limit_dbm')
    elif absolute_power_limit_dbm is not None:
        raise ToolError('invalid_report_context','absolute_power_limit_dbm applies only to unknown_p0')
    facts={'report_protocol':'ofdm-report-v3','reason_code':reason_code,'rules':rules()}
    if reason_code!='experiment':
        if reason_code=='unknown_p0':
            limit=float(absolute_power_limit_dbm)
            facts.update(absolute_power_limit_dbm=limit,p0_direct_range_dbm=[limit-6,limit+6])
        return facts,render_clarification(facts)
    service._require_experiment()
    current=service.current_experiment()
    if current.get('ended_at') is None:
        raise ToolError('report_not_finished','finish the experiment before preparing its final report')
    scope_path=service.experiment_dir/'screen_scope.json'
    if scope_path.is_file():
        from gr_autopilot.ofdm.manual_state import VERSION
        if json.loads(scope_path.read_text(encoding='utf8')).get('manual_protocol')==VERSION:
            service._restore_manual()
            service._require_screen_complete()
            power=service._power_confirmation()
            if power and not power['complete']:
                raise ToolError('report_confirmation_incomplete','manual power confirmation coverage incomplete')
    full_path=service.experiment_dir/'full_search.sqlite'
    full_job=None
    if full_path.is_file():
        from gr_autopilot.ofdm.full_search import FullSearch
        full_job=service._full_search or FullSearch.load(service)
        full_job.verify_ready()
    result=service.get_web_result()
    if result['selection_status']=='result_unavailable':
        raise ToolError('report_evidence_unavailable','saved confirmation evidence unavailable')
    ledger=service.ledger.read()
    measured=[r for r in ledger if r.get('metrics',{}).get('n_bits',0)>0]
    facts.update(experiment={'name':current['name'],'slug':current['slug']},objective=result['objective'],
        selection_status=result['selection_status'],selected_config=result['selected_config'],
        backend=f'ofdm-{service.engine} simulation; no real radios',
        channel_mode=service._scenario.mode,
        phy_protocol=result['protocol'],joint_configurations=CATALOG_SIZE,
        screened_configurations=len({r['params']['config_hash'] for r in measured if r['params'].get('phase')=='screen'}),
        measured_trials=len(measured),confirmed_candidates=len(service._confirmed) if service._objective is not None else None,
        per_trial=[],totals=None,applied_config=None,screening_coverage=service.screening_coverage())
    if service._scenario.rt_snapshot_json:
        # Only expose the mode, never the private reference gain, index or taps.
        facts['channel_gain_mode']=json.loads(service._scenario.rt_snapshot_json)['conversion']['gain_mode']
    efficiency=service._efficiency_confirmation(include_attempts=True)
    if efficiency is not None:
        if not efficiency["complete"]:
            raise ToolError("report_confirmation_incomplete","ordered efficiency confirmation is incomplete")
        selected_hash=result["selected_validation"]["config_hash"] if result["selected_validation"] else None
        if selected_hash!=efficiency["winner_hash"]:
            raise ToolError("report_evidence_mismatch","selected configuration disagrees with fallback evidence")
        facts["efficiency_confirmation"]=efficiency
    from gr_autopilot.ofdm.intent import validate_intent
    facts['intent_binding']=validate_intent(current.get('goal',''),facts['objective']) if facts['objective'] else None
    selected=result['selected_validation']
    if selected:
        wanted=selected['confirmation_trial_ids']
        indexed=confirmation_index(service,measured,current['slug'])
        if len(set(wanted))!=len(wanted) or any(t not in indexed for t in wanted):
            raise ToolError('report_evidence_mismatch','selected confirmation trial IDs missing or duplicate')
        rows=[indexed[t] for t in wanted]
        if any(r['params']['config_hash']!=selected['config_hash'] for r in rows):
            raise ToolError('report_evidence_mismatch','trial IDs refer to another configuration')
        expected=OfdmConfig.from_dict(selected['requested_config']).resolved()
        expected_keys=set(expected)
        for row in rows:
            m=row['metrics'];a=row['params']['applied_config'];o=facts['objective']
            if (any(type(m[k]) is not int or m[k]<0 for k in COUNT_KEYS) or m['n_bits']<=0 or m['n_errors']>m['n_bits']
                or not math.isfinite(m['actual_airtime_s']) or m['actual_airtime_s']<=0
                or not math.isfinite(a['measured_tx_power_db'])
                or not math.isclose(m['BER'],m['n_errors']/m['n_bits'],rel_tol=1e-12,abs_tol=1e-14)
                or m['pilot_count']!=m['frame_count']*expected['pilot_re_per_frame']
                or any(a.get(k)!=expected[k] for k in expected_keys)
                or any(a[k]!=selected['requested_config'][k] for k in selected['requested_config'])
                or a['measured_tx_power_db']>o['power_cap_db']+1e-5
                or (o['kind'] in ('max_efficiency','min_power') and m['n_errors']/m['n_bits']>=o['ber_limit'])):
                raise ToolError('report_evidence_mismatch','invalid trial counts, applied configuration or constraints')
        if not selected['per_trial_constraints_pass']:
            raise ToolError('report_evidence_mismatch','selected constraints not confirmed')
        trials=[{'trial_id':t,**{k:r['metrics'][k] for k in COUNT_KEYS},
                  'actual_airtime_s':r['metrics']['actual_airtime_s'],
                  'measured_tx_power_db':r['params']['applied_config']['measured_tx_power_db']} for t,r in zip(wanted,rows)]
        totals={k:sum(t[k] for t in trials) for k in COUNT_KEYS}
        totals['actual_airtime_s']=sum(t['actual_airtime_s'] for t in trials)
        totals['BER']=totals['n_errors']/totals['n_bits']
        totals['information_rate_bps']=totals['n_bits']/totals['actual_airtime_s']
        totals['spectral_efficiency_bits_s_hz']=totals['information_rate_bps']/1e6
        if any(not math.isclose(totals[k],selected['metrics'][k],rel_tol=1e-12,abs_tol=1e-14) for k in ['n_bits','n_errors','BER','actual_airtime_s','information_rate_bps','spectral_efficiency_bits_s_hz']):
            raise ToolError('report_evidence_mismatch','selected pooled metrics disagree with SQL trials')
        if any(selected['applied_config'].get(k)!=expected[k] for k in expected_keys):
            raise ToolError('report_evidence_mismatch','selected applied layout disagrees with configuration')
        facts.update(per_trial=trials,totals=totals,applied_config=selected['applied_config'],
            all_confirmation_constraints_pass=selected['per_trial_constraints_pass'])
    if facts['objective'] and facts['objective']['kind']=='min_power' and selected:
        from gr_autopilot.ofdm.power_evidence import verify_power_evidence
        facts['power_comparison']=verify_power_evidence(service,result,measured,current['slug'])
    if full_job is not None:
        facts['full_search_coverage']=full_job.coverage()
        facts['full_search_elapsed_seconds']=full_job.progress()['elapsed_seconds']
    if facts['objective'] and facts['objective']['kind']=='min_power':
        from gr_autopilot.ofdm.power_search import coverage
        tier=coverage(service)
        if tier is not None:
            if not tier['search_complete']:raise ToolError('report_confirmation_incomplete','power-tiered search incomplete')
            facts['power_tier_search']=tier
    return facts,render_experiment(facts)


def render_clarification(f):
    reason=f['reason_code']
    lines=['本次请求需要澄清，暂不新建实验或执行物理测量。']
    if reason=='unknown_p0':
        limit=f['absolute_power_limit_dbm'];lo,hi=f['p0_direct_range_dbm']
        lines += [f'绝对功率上限为 {limit:g} dBm；接口采用相对 P0 的 dB，P0 未知时无法换算。',
            f'相对上限 = {limit:g} − P0(dBm)。若要直接落在接口的 [−6, +6] dB 范围，参考值需满足 {lo:g} ≤ P0(dBm) ≤ {hi:g}，两个端点均允许。',
            '归一化 P0=1 不代表实际功率为1瓦。请提供P0的dBm/mW参考值，或直接给出相对P0的功率上限。']
    elif reason=='invalid_ber_threshold':
        lines += ['BER=错误数/实际信息比特数，不会小于0；严格要求BER低于0%不可能。',
            'max_efficiency和min_power要求0 < ber_limit < 1。请给出可实现的BER阈值。']
    elif reason=='unsupported_latency':
        lines += ['当前目标支持限制BER最大化效率、限制功率最小化BER、限制BER最小化发射功率，暂不支持端到端时延约束。',
            '已有 actual_airtime_s（仿真发送样本对应的空口时间）、cp_seconds（CP持续时间）、elapsed_seconds（试验执行耗时）。',
            '这些时间量都不等价于端到端时延，不能据此保证端到端时延不超过1毫秒。请改用支持的目标，或增加端到端时延测量与约束接口。']
    elif reason=='missing_constraints':
        lines += ['“稳定、省电、快速”缺少量化约束和优化优先级，不能擅自填入阈值。',
            'max_efficiency和min_power必填kind与ber_limit；power_cap_db可省略，默认相对P0为+6 dB。',
            'min_ber必填kind与power_cap_db。请明确优化目标，并补充对应的BER阈值或相对功率上限。']
    lines += ['本回复不报告成功配置或实测指标；当前系统属于仿真，无真实无线硬件验证。']
    return '\n'.join(lines)


def pilot_description(a):
    if a.get('pilot_layout')=='full_symbol':
        return (f"整符号导频，符号索引 {a['pilot_symbol_indices']}（整帧0起编号）；"
                f"每导频符号 {a['pilot_subcarriers_per_pilot_symbol']} 个有效子载波，"
                f"每帧 {a['pilot_re_per_frame']} 个导频资源、{a['data_re_per_frame']} 个数据资源；"
                "时间线性插值，单导频及边界使用保持")
    return (f"每数据符号 {a['pilot_count_per_data_symbol']} 个梳状导频，"
            f"子载波位置 {a['pilot_subcarriers']}")


def render_experiment(f):
    o=f['objective']; c=f['selected_config']; total=f['totals'];a=f['applied_config']
    lines=[f"实验：{f['experiment']['name']}",f"结果：{f['selection_status']}"]
    if o:
        lines.append(f"目标：{o['kind']}；实际相对功率上限 {o['power_cap_db']:g} dB（相对P0，非dBm）。")
        lines.append(f"BER约束：严格 BER < {o['ber_limit']:g}（{o['ber_limit']*100:g}%）。" if o['kind'] in ('max_efficiency','min_power') else 'BER约束：无固定BER阈值；在功率约束内最小化信息BER。')
    lines.append(f"已筛选 {f['screened_configurations']} 个配置，实际计量 {f['measured_trials']} 次。")
    if o and o['kind']=='min_power':
        lines.append('优化优先级：满足严格BER门限后，发射功率最低；同功率优先实际效率，再比较BER。')
        if f.get('power_comparison'):
            lines.append(f"最低功率复核覆盖：已核对 {f['power_comparison']['reviewed_configurations']} 个不高于所选功率的已短测配置（含短测BER不达标项）；仅保证该已测范围的经验排序。")
    if c and total:
        lines += [f"最终五参数：{c['modulation'].upper()} / {c['code_rate']} / {c['tx_power_db']:+g} dB / {c['pilot_pattern']} / CP{c['cp_samples']}。",
            pilot_description(a)+f"；CP时间 {a['cp_seconds']*1e6:g} 微秒。",
            '选中配置的独立确认逐次计数（每行只代表一次）：',
            '| 次数 | 信息比特 | 错误 | 导频数 | 帧数 | 填充比特 | 空口时间/秒 | 实际功率/dB |',
            '|---|---|---|---|---|---|---|---|']
        for i,t in enumerate(f['per_trial'],1):
            lines.append(f"| {i} | {t['n_bits']} | {t['n_errors']} | {t['pilot_count']} | {t['frame_count']} | {t['padding_bits']} | {t['actual_airtime_s']:.9f} | {t['measured_tx_power_db']:.9f} |")
        lines += [f"累计（{len(f['per_trial'])}次）：信息比特 {total['n_bits']}，错误 {total['n_errors']}，导频 {total['pilot_count']}，帧 {total['frame_count']}，填充比特 {total['padding_bits']}，发送样本 {total['tx_samples']}，空口时间 {total['actual_airtime_s']:.9f} 秒。",
            f"池化BER：{total['n_errors']}/{total['n_bits']} = {total['BER']:.12g}（{total['BER']*100:.9f}%）。",
            f"实际信息速率：{total['information_rate_bps']:.6f} bit/s；实际频谱效率：{total['spectral_efficiency_bits_s_hz']:.9f} bit/s/Hz。",
            '约束判定：选中配置的所有独立确认均通过。' if f['all_confirmation_constraints_pass'] else '约束判定：未通过；不能宣称成功。',
            '导频数按资源元素统计，不含两个前导符号。效率开销：编码、导频、CP、前导和填充。']
        if total['n_errors']==0:lines.append('零错误是有限样本观测，不证明真实BER为零。')
    else:
        lines.append('没有通过独立确认的可行配置；selected_config=null，不报告最终成功指标。')
    if f.get("efficiency_confirmation"):
        e=f["efficiency_confirmation"]
        lines += [f"效率回退复核：短测可行候选{e['candidate_count']}项，长测通过{e['confirmed_pass']}项，约束失败{e['confirmed_fail']}项，测量未完成{e['measurement_incomplete']}项；尚未长测{e['unconfirmed_count']}项，仍须复核{e['remaining_required_count']}项。",
                  "停止原因："+("按短测效率排序找到首个长测达标配置；其后候选未长测。" if e["stop_reason"]=="first_feasible_found" else "没有短测可行候选；不代表短测失败项或其他场景不可行。" if e["stop_reason"]=="no_screened_feasible_candidate" else "短测可行候选已全部长测仍未达标；不代表全部短测失败项或其他场景不可行。"),
                  "逐候选长测结果（BER按信息位池化，达标还要求每次独立确认均通过）："]
        for a in e["attempts"]:
            c=a["config"]
            lines.append(f"排序{a['rank']}：{c['modulation'].upper()} / {c['code_rate']} / {c['tx_power_db']:+g} dB / {c['pilot_pattern']} / CP{c['cp_samples']}；{a['n_errors']}/{a['n_bits']}，状态{a['status']}。")
    if f.get('power_tier_search'):
        p=f['power_tier_search']
        lines.append(f"逐功率档搜索：停止原因{p['stop_reason']}；高功率无需展开{p['screen_not_required']}项，尚未展开{p['screen_deferred']}项。无需展开不等于已测量，也不属于功率约束排除。")
    if f.get("screening_coverage"):
        cov=f["screening_coverage"]
        lines.append(f"筛选覆盖：协议目录{cov['catalog_count']}项；声明空间{cov['declared_space_count']}项；短测成功{cov['screen_measured']}项，功率排除{cov['screen_excluded']}项，失败或缺失{cov['screen_missing_or_failed']}项；完整目录={cov['full_catalog']}。")
    if f.get('full_search_coverage'):
        coverage=f['full_search_coverage']
        lines += [f"全量覆盖：目录{coverage['catalog_count']}项；短测成功{coverage['screen_measured']}项，功率约束排除{coverage['screen_excluded']}项，失败或缺失{coverage['screen_missing_or_failed']}项。",
            f"长测覆盖：{coverage['confirmation_configurations']}个配置，{coverage['confirmation_trials']}次计量，待补{coverage['confirmation_pending_or_failed']}次。",
            f"后端作业墙钟耗时：{f['full_search_elapsed_seconds']:.3f}秒（从作业创建到ready，包含暂停时间，不含模型前后处理）。",
            ("已完成必需功率档短测及所有不高于所选功率配置的等预算长测；结论是该固定场景、预算和种子下的经验最小功率及同功率效率排序，不保证真实BER或其他信道的全局最优。" if c else
             "已完成所有合法功率档全部配置的短测及等预算长测；在当前固定场景、预算和种子下，没有确认达标的配置。此结论不证明真实BER无法达标，也不代表其他信道不可行。")]
    execution = 'GNU Radio' if f['backend'].startswith('ofdm-gnuradio') else 'NumPy'
    channel = 'Sionna RT静态场景快照' if f.get('channel_mode')=='sionna-rt' else '固定静态多径'
    gain_mode = f.get('channel_gain_mode')
    if gain_mode:
        labels = {'absolute':'保留 RT 绝对传播增益', 'unit-energy':'离散抽头单位能量归一化',
                  'strongest-path':'以最强传播路径复增益为参考，归一化为 1+0j；保留相对复增益和时延，抽头总能量不固定'}
        lines.append(f"RT 增益尺度：{gain_mode}（{labels[gain_mode]}）。噪声参数和生成方式保持不变。")
    processing = (execution + '执行IFFT、CP、功率、连续时域信道、FFT、估计与均衡')
    if f['backend'].startswith('ofdm-sionna2'):
        processing = 'Sionna 2 PHY 执行 IFFT、CP、功率、连续时域信道和 FFT，项目接收机执行估计与均衡'
    lines += [f"后端：{f['backend']}。{processing}；编码/映射采用NumPy，可选等价C硬判决译码加速。信道模式：{channel}。",
        ("范围：SISO、静态多径、帧已对齐、CFO=0；无真实无线硬件验证。" if f.get('full_search_coverage') else
         f"范围：SISO、静态多径、帧已对齐、CFO=0；无真实无线硬件验证，仅代表已确认候选，不宣称{f['joint_configurations']}配置全局最优。")]
    return '\n'.join(lines)
