"""Mandatory experiment identity checks at the external MCP boundary.

Bindings are not authentication. Check and dispatch share the lifecycle lock,
so another client's selection cannot redirect a checked measurement or report.
"""
from gr_autopilot.ofdm.reporting import digest
from gr_autopilot.tools.service import ToolError
from gr_autopilot.ledger.manager import slugify,ExperimentError

PROTOCOL='ofdm-experiment-binding-v1'
CONTEXT_TOOLS=frozenset({'evaluate_link_candidates','confirm_link_config','finish_experiment',
    'get_status','start_full_search','get_search_progress','pause_full_search','resume_full_search',
    'annotate_ledger','deliver_report','validate_report'})

def binding(service):
    if service.ledger is None:return None
    info=service.manager.info(service.ledger.path.parent.name)
    if info is None or not isinstance(info.started_at,(int,float)):
        raise ToolError('experiment_identity_unavailable','selected experiment metadata unavailable')
    fields={'name':info.name,'slug':info.slug,'started_at':format(info.started_at,'.9f')}
    return {**fields,'identity_sha256':digest(fields)}

def require_binding(service,expected):
    if not isinstance(expected,dict):
        raise ToolError('experiment_binding_required','Select the intended exact experiment name; carry its experiment_binding on every scoped call')
    actual=binding(service)
    if actual!=expected:
        raise ToolError('experiment_identity_mismatch',
            f"Expected experiment {expected.get('name')!r}; selected experiment {(actual or {}).get('name')!r}. Operation blocked before measurement or delivery; explicitly reselect the intended experiment and inspect its identity")
    return actual

def dispatch(service,name,args):
    with service._ofdm_lock:
        args=dict(args);expected=args.pop('experiment_binding',None)
        if name=='current_experiment':
            intended=args.pop('expected_experiment_name',None);actual=binding(service)
            if intended is not None and (not actual or actual['name']!=intended):
                raise ToolError('experiment_identity_mismatch',f"Expected experiment {intended!r}; selected experiment {(actual or {}).get('name')!r}")
        if name in ('start_experiment','switch_experiment'):
            requested=args.get('name')
            try:info=service.manager.info(slugify(requested))
            except (ExperimentError,TypeError):raise ToolError('bad_name','a valid exact experiment name is required')
            if info is not None and info.name!=requested:
                raise ToolError('experiment_identity_mismatch',f"Name {requested!r} resolves to existing experiment {info.name!r}; exact name required")
        clarification=(name=='prepare_report' and args.get('reason_code','experiment')!='experiment')
        if name in ('deliver_report','validate_report'):
            ticket=service._report_tickets.get(args.get('report_id'))
            clarification=bool(ticket and ticket['facts']['reason_code']!='experiment')
        if (name in CONTEXT_TOOLS or name=='prepare_report') and not clarification:
            require_binding(service,expected)
        elif clarification and expected is not None:
            raise ToolError('invalid_report_context','Clarification reports require experiment_binding=null')
        result=getattr(service,name)(**args)
        if isinstance(result,dict) and name!='get_link_capabilities':
            result={**result,'experiment_binding':None if clarification else binding(service)}
        return result
