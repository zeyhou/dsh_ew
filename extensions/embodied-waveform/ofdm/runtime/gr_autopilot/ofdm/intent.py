"""Deterministic guard for explicit BER-constrained minimum-power requests.

The external LLM still parses general language. This guard checks the submitted
experiment goal, not the original desktop message or arbitrary natural language.
"""
import math
import re
from decimal import Decimal
from gr_autopilot.tools.service import ToolError

NUMBER = r'[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?'


def goal_ber_integrity(text):
    """Read-only diagnosis, including historical goals; never rewrite evidence."""
    if not isinstance(text, str):
        raise ToolError('invalid_intent', 'experiment goal must be text')
    strict = re.findall(r'(?:BER|误码率)\s*(?:严格\s*)?(?:低于|小于|<)\s*('
                        + NUMBER + r')\s*([%％]?)', text, re.I)
    annotations = re.findall(r'[\"\']?\bber_limit[\"\']?\s*[:=：]\s*('
                             + NUMBER + r')\s*([%％]?)', text, re.I)
    values = [Decimal(v)/(100 if unit else 1) for v, unit in strict]
    derived = [Decimal(v)/(100 if unit else 1) for v, unit in annotations]
    all_values = set(values + derived)
    return {'consistent':len(all_values)<=1,
            'strict_ber_limits':sorted({float(v) for v in values}),
            'numeric_annotations':sorted({float(v) for v in derived}),
            'scope':'submitted goal text; original record is never rewritten'}


def validate_goal_text(text):
    integrity = goal_ber_integrity(text)
    if len(integrity['strict_ber_limits'])>1:
        raise ToolError('ambiguous_intent','conflicting BER thresholds in submitted goal')
    if not integrity['consistent']:
        raise ToolError('conflicting_ber_annotation',
            'Conflicting BER constraints/annotations in goal. Preserve the original user text; '
            'remove incorrect derived annotations. 1%=0.01, 0.1%=0.001, 0.01%=0.0001.')
    return integrity


def min_power_intent(text):
    if not isinstance(text, str):
        raise ToolError('invalid_intent', 'experiment goal must be text')
    validate_goal_text(text)
    power = r'(?:发射功率|发送功率)'
    explicit = re.search(
        r'(?:最小化|降低|减小|最低|最小)\s*(?:(?:实际|平均|相对|所需|的)\s*)*' + power
        + r'|' + power + r'\s*(?:(?:应|要|尽量|达到|为|取|值|的)\s*)*(?:最低|最小)'
        + r'|\bmin(?:imize|imise|imum)?[ _-]*(?:tx[ _-]*)?power\b', text, re.I)
    if not explicit:
        return None
    matches = re.findall(r'(?:BER|误码率)\s*(?:严格\s*)?(?:低于|小于|<)\s*(' + NUMBER + r')\s*([%％]?)', text, re.I)
    if not matches:
        raise ToolError('missing_constraints', 'minimum TX power requires an explicit strict BER threshold')
    limits = {float(Decimal(v) / (100 if unit else 1)) for v, unit in matches}
    if len(limits) != 1:
        raise ToolError('ambiguous_intent', 'conflicting BER thresholds in submitted minimum-power goal')
    limit = limits.pop()
    if not math.isfinite(limit) or not 0 < limit < 1:
        raise ToolError('invalid_ber_threshold', 'minimum-power BER limit must be in (0,1)')
    return {'kind': 'min_power', 'ber_limit': limit}


def validate_intent(goal, objective):
    expected = min_power_intent(goal)
    if expected and (objective['kind'] != expected['kind']
                     or objective.get('ber_limit') != expected['ber_limit']):
        raise ToolError('intent_objective_mismatch', 'submitted goal requires min_power with its original strict BER threshold')
    return {'submitted_goal': goal, 'recognized_intent': expected,
            'scope': 'explicit minimum-power wording in submitted goal; not desktop-message authentication'}
