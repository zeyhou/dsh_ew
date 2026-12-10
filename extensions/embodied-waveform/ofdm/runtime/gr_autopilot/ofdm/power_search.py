"""Evidence-derived power-tier planner shared by manual and backend execution.

No persisted cursor can declare a tier finished. SQL-restored screening and
complete equal-budget confirmation attempts determine every transition.
"""
from gr_autopilot.ofdm.config import OfdmConfig

POLICY = 'power-tiered-v1'


def catalog(service):
    job = service._full_search
    if job is not None and job.manifest.get('search_policy') == POLICY:
        return job.manifest['catalog']
    scope = service._screen_manifest or {}
    if scope.get('search_policy') == POLICY:
        return scope['configs']
    return None


def plan(service):
    configs = catalog(service)
    if configs is None or not service._objective or service._objective['kind'] != 'min_power':
        return None
    cap = service._objective['power_cap_db']
    allowed = {OfdmConfig.from_dict(c).config_hash: c for c in configs if c['tx_power_db'] <= cap}
    tiers = sorted({c['tx_power_db'] for c in allowed.values()})
    phase, power, stop = 'ready', None, 'candidates_exhausted'
    required, missing, pending = set(), set(), []
    for power in tiers:
        tier = {h for h, c in allowed.items() if c['tx_power_db'] == power}
        required |= tier
        missing = tier - service._screens.keys()
        if missing:
            phase, stop = 'screening', None
            break
        pending = sorted((service._screens[h] for h in tier
                          if not service._confirmation_attempts.get(h, {}).get('complete')), key=service._rank)
        if pending:
            phase, stop = 'confirming', None
            break
        if any(h in service._confirmed for h in tier):
            stop = 'lowest_feasible_tier_complete'
            break
    else:
        power = tiers[-1] if tiers else None
    future = set(allowed) - required
    return {'policy': POLICY, 'phase': phase, 'complete': phase == 'ready',
            'current_power_db': power, 'stop_reason': stop,
            'required_hashes': required, 'missing_hashes': missing,
            'future_hashes': future, 'pending_rows': pending,
            'allowed': allowed}


def coverage(service):
    p = plan(service)
    if p is None:
        return None
    measured = set(service._screens) & p['allowed'].keys()
    future = p['future_hashes'] - measured
    missing = p['required_hashes'] - measured
    return {'search_policy': POLICY, 'search_phase': p['phase'],
            'current_power_db': p['current_power_db'], 'search_complete': p['complete'],
            'stop_reason': p['stop_reason'],
            'screen_missing_or_failed': len(missing),
            'screen_deferred': len(future) if not p['complete'] else 0,
            'screen_not_required': len(future) if p['complete'] else 0,
            'not_required_reason': 'higher_power_dominated' if p['complete'] and future else None}
