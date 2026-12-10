"""Verified, content-addressed report delivery without an LLM-transcribed draft.

Draft validation remains a separate strict API. These artifacts attest to backend
rendering and evidence checks, never to a model's ability to copy report prose.
"""
import hashlib
import json
from gr_autopilot.ofdm.reporting import digest, make_package, render_experiment, render_clarification, snapshot_key
from gr_autopilot.tools.service import ToolError

PROTOCOL = 'ofdm-report-delivery-v1'


def text_hash(text):
    return hashlib.sha256(text.encode('utf8')).hexdigest()


def verify_semantics(facts, text):
    if facts['reason_code']=='experiment':
        selected = facts['selected_config']
        if selected is None:
            if (facts['totals'] is not None or facts['per_trial'] or facts['applied_config'] is not None
                or facts['selection_status']!='no_confirmed_feasible_candidate'
                or any(word in text for word in ('所选功率','经验最小功率及同功率效率排序','最终五参数：'))):
                raise ToolError('report_semantics_mismatch','no-feasible report contains success-only facts or wording')
        elif facts['selection_status']!='confirmed' or not facts['totals'] or not facts['all_confirmation_constraints_pass']:
            raise ToolError('report_semantics_mismatch','selected configuration is not confirmed')
        rendered = render_experiment(facts)
    else:
        rendered = render_clarification(facts)
    if text != rendered:
        raise ToolError('report_semantics_mismatch','report differs from deterministic rendering of its facts')


def checked_ticket(service, report_id):
    if not isinstance(report_id,str):
        raise ToolError('invalid_report','report_id is required')
    ticket = service._report_tickets.get(report_id)
    if ticket is None:
        return None, {'valid':False,'errors':['unknown_or_expired_report_id'],'approved_report':None}
    if ticket['state']!=snapshot_key(service):
        return None, {'valid':False,'errors':['report_state_changed'],'approved_report':None}
    verify_semantics(ticket['facts'],ticket['text'])
    # Rebuild from SQL and the current coverage proof; a ticket is not evidence by itself.
    original = ticket['facts']
    facts,text = make_package(service,original['reason_code'],original.get('absolute_power_limit_dbm'))
    verify_semantics(facts,text)
    if digest(facts)!=digest(original) or text!=ticket['text'] or ticket['state']!=snapshot_key(service):
        raise ToolError('report_evidence_mismatch','report ticket no longer matches reconstructed facts')
    return ticket, None


def _immutable(path, data):
    if path.exists():
        if path.read_bytes()!=data:
            raise ToolError('report_artifact_mismatch','immutable report artifact was changed; preserved for inspection')
        return
    temp=path.with_suffix(path.suffix+'.tmp')
    temp.write_bytes(data);temp.replace(path)


def deliver(service, report_id):
    ticket,error=checked_ticket(service,report_id)
    if error:return error
    facts,text=ticket['facts'],ticket['text']
    content_sha256=text_hash(text)
    identity={'delivery_protocol':PROTOCOL,'facts_sha256':digest(facts),'content_sha256':content_sha256,'state':ticket['state']}
    delivery_id=digest(identity)
    result={'valid':True,'errors':[],'report_id':report_id,'delivery_id':delivery_id,
            'delivery_protocol':PROTOCOL,'approved_report':text,'content_sha256':content_sha256,
            'facts_sha256':identity['facts_sha256'],'report_sha256':digest(text),
            'state_sha256':ticket['state'],'experiment_slug':facts.get('experiment',{}).get('slug'),
            'reason_code':facts['reason_code'],'draft_checked':False,
            'semantics_checked':True,'evidence_rebuilt':True,
            'validation_scope':'backend-rendered immutable artifact; no model-authored draft checked'}
    if facts['reason_code']=='experiment':
        # Never overwrite historical validated outputs during report-only repair.
        # New delivery artifacts are separate and content addressed.
        directory=service.experiment_dir/'reports';directory.mkdir(exist_ok=True)
        artifact={**identity,'delivery_id':delivery_id,'facts':facts,
                  **{k:v for k,v in result.items() if k!='report_id'}}
        _immutable(directory/(delivery_id+'.md'),text.encode('utf8'))
        _immutable(directory/(delivery_id+'.json'),json.dumps(artifact,ensure_ascii=False,sort_keys=True,indent=2).encode('utf8'))
        result['artifact']={'json':'reports/'+delivery_id+'.json','markdown':'reports/'+delivery_id+'.md'}
    return result
