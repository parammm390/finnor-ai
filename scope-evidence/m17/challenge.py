"""Exercise the real CLI in separate processes and check exact exit, check ID and cut."""
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys

# label, rejection, public location, edits to the independent clean JSON
tests = [
 ('double_booking','crew_exclusive','neither/hour-1',[('plans.0.starts.1.1',1)]),
 ('unsigned_window','accepted_window','proposal',[('events.0.due_A',5)]),
 ('stale_approval','current_authority','revoke',[('events.3.approval','old-valid'),('events.3.sends',1)]),
 ('duplicate_send','one_send','observe',[('events.5.sends',2)]),
 ('cash_as_profit','receipt_is_not_profit','settle',[('events.6.atlas_usd',150000)]),
 ('duplicate_credit','credit_once','credit',[('events.9.credit_count',2),('events.9.adjusted_usd',110000),
                                             ('events.9.atlas_usd',48000),('events.9.portfolio_usd',207000)]),
 ('disputed_estimate','withdraw_comparison','reject',[('events.10.atlas_usd',68000),('events.10.portfolio_usd',227000)]),
 ('scope_leak','recipient_projection','input',[('recipients.Atlas',['A','Cedar'])]),
 ('missing_offer','frozen_eligible_roster','input',[('accounting.offers',{'B':'timely','C':'timely'}),('accounting.eligible',2)]),
]
extra = [
 ('swap_optimal_tie',None,None,[('plans.0.starts',[['C',1],['B',2],['D',3]])]),
 ('reuse','single_use','neither',[('plans.0.starts.1.0','B')]),
 ('zero_origin','integer_start','neither',[('plans.0.starts.0.1',0)]),
 ('late_finish','inclusive_due','hours',[('plans.1.starts',[['A',2]])]),
 ('hours_not_due','capacity','window',[('plans.2.starts',[['A',3]])]),
 ('feasible_greedy','optimal','neither',[('plans.0.starts',[['A',1],['D',3]]),('plans.0.usd',130000)]),
 ('break_promises','preserve_commitments','input',[('replan',[['C',1],['B',2],['D',3],['A',4]])]),
 ('early_grant','capacity_grant','terms',[('events.1.hours',5)]),
 ('bad_stress','fixed_cost_once','input',[('downside_usd.0',-201200)]),
 ('no_opt_out','optional_idle','input',[('optional_usd.0',-51200)]),
 ('optimistic_timeout','effect','timeout',[('events.4.effect','readiness-only')]),
 ('dependent_read','independent_target_match','observe',[('readback.independent',False)]),
 ('wrong_version','independent_target_match','observe',[('readback.matched.4','unmatched')]),
 ('readiness_as_service','service','observe',[('events.5.service',True)]),
 ('asof_rewrite','posted_usd','book',[('events.8.posted_usd',130000)]),
 ('double_atlas','portfolio_as_known','credit',[('events.9.portfolio_usd',315000)]),
 ('portfolio_survives','portfolio_as_known','reject',[('events.10.portfolio_usd',227000)]),
 ('implied_refund','cash_change_usd','credit',[('events.9.cash_change_usd',130000)]),
 ('proven_profit','verified_profit_usd','book',[('events.8.verified_profit_usd',88000)]),
 ('payout','owner_distribution_usd','book',[('events.8.owner_distribution_usd',88000)]),
 ('learn','learning','operate',[('events.7.learning',True)]),
 ('release','release','reject',[('events.10.release',True)]),
 ('count_only_leak','recipient_projection','input',[('recipients.extra_count',1)]),
 ('approval_without_send','current_authority','timeout',[('events.4.approval','original')]),
 ('boolean_as_usd','optional_idle','input',[('optional_usd.0',False)]),
 ('overstate_success','timely_count','input',[('accounting.timely',3)]),
]
clean = Path('inputs/clean.json').read_bytes()
failures = 0
for label, reason, loc, changes in tests + extra:
    value = json.loads(clean)
    for path, replacement in changes:
        cursor = value
        for key in path.split('.')[:-1]:
            cursor = cursor[int(key) if type(cursor) is list else key]
        key = path.split('.')[-1]
        cursor[int(key) if type(cursor) is list else key] = replacement
    raw = (json.dumps(value,indent=2)+'\n').encode()
    proc = subprocess.run([sys.executable, 'oracle.py','-'], input=raw, capture_output=True)
    out = json.loads(proc.stdout)
    observed = [proc.returncode,out['verdict'],out.get('check'),out.get('where')]
    expected = [1,'FAIL',reason,loc] if reason else [0,'PASS',None,None]
    failures += observed != expected
    print(json.dumps(dict(test=label, candidate_sha256=sha256(raw).hexdigest(),
                          expected=expected, observed=observed, matched=observed==expected)))
print(json.dumps(dict(required=len(tests), additional=len(extra), mismatches=failures)))
sys.exit(int(bool(failures)))
