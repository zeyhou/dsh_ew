"""Reconstruct min-power comparison from immutable ledger trial IDs."""
import math
from gr_autopilot.ofdm.config import OfdmConfig
from gr_autopilot.tools.service import ToolError


def verify_power_evidence(service, result, measured, slug):
    from gr_autopilot.ofdm.reporting import confirmation_index
    def require(condition, message):
        if not condition:
            raise ToolError('report_evidence_mismatch', 'minimum-power evidence: '+message)
    selected = result['selected_validation']
    objective = result['objective']
    proof = result.get('power_confirmation') or {}
    require(proof.get('complete') is True, 'confirmation coverage incomplete')
    screens = {r['params']['config_hash']: r for r in measured if r['params'].get('phase') == 'screen'}
    required = {h: r for h, r in screens.items()
                if r['params']['requested_config']['tx_power_db'] <= selected['requested_config']['tx_power_db']}
    claimed = {OfdmConfig.from_dict(c).config_hash for c in proof.get('required_configs', [])}
    require(claimed == set(required) and bool(required), 'screened comparison set differs from saved proof')
    indexed = confirmation_index(service, measured, slug)
    selected_ids = selected['confirmation_trial_ids']
    require(3 <= len(selected_ids) <= 5, 'invalid repetition count')
    selected_n = indexed[selected_ids[0]]['metrics']['n_bits']
    feasible = []
    for config_hash, screen in required.items():
        ids = proof.get('trial_ids_by_config', {}).get(config_hash, [])
        require(len(ids) == len(selected_ids) and len(set(ids)) == len(ids), 'missing independent repetitions')
        require(all(t in indexed for t in ids), 'unknown trial identity')
        rows = [indexed[t] for t in ids]
        cfg = screen['params']['requested_config']
        require(all(r['params']['config_hash'] == config_hash and r['params']['requested_config'] == cfg for r in rows), 'cross-config trial identity')
        require(all(r['params'].get('scenario_id') == selected['scenario_id'] for r in rows), 'scenario changed')
        require(all(r['metrics']['n_bits'] == selected_n > screen['metrics']['n_bits'] for r in rows), 'unequal or short confirmation budget')
        require(all(type(r['metrics']['n_errors']) is int and 0 <= r['metrics']['n_errors'] <= selected_n
                    and math.isclose(r['metrics']['BER'], r['metrics']['n_errors']/selected_n, rel_tol=1e-12, abs_tol=1e-14)
                    and math.isfinite(r['metrics']['actual_airtime_s']) and r['metrics']['actual_airtime_s'] > 0
                    and math.isfinite(r['params']['applied_config']['measured_tx_power_db'])
                    and abs(r['params']['applied_config']['measured_tx_power_db'] - cfg['tx_power_db']) <= 1e-5
                    and r['params']['applied_config']['measured_tx_power_db'] <= objective['power_cap_db']+1e-5
                    for r in rows), 'invalid count, BER, time or power')
        errors = sum(r['metrics']['n_errors'] for r in rows)
        bits = selected_n*len(rows)
        ber = errors/bits
        eta = bits/sum(r['metrics']['actual_airtime_s'] for r in rows)/1e6
        if all(r['metrics']['BER'] < objective['ber_limit'] for r in rows) and ber < objective['ber_limit']:
            feasible.append((cfg['tx_power_db'], -eta, ber, config_hash))
    require(bool(feasible) and min(feasible)[-1] == selected['config_hash'], 'selected candidate is not lowest-power feasible winner')
    require(proof['trial_ids_by_config'][selected['config_hash']] == selected_ids, 'selected repetition set changed')
    return {'reviewed_configurations': len(required), 'feasible_configurations': len(feasible),
            'lowest_confirmed_power_db': selected['requested_config']['tx_power_db'],
            'scope': 'successfully screened configurations at or below selected power; empirical finite-sample comparison'}
