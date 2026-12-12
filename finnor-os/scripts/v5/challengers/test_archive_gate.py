"""Regression checks against the retained registered component archive, not a synthetic happy path."""
import argparse
import hashlib
import json
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from verify import audit

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('evidence', type=Path)
parser.add_argument('registered_runner', type=Path)
parser.add_argument('joined_archive', type=Path)

def store(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + '\n')

def replace_once(path, old, new):
    data = path.read_text()
    assert data.count(old) == 1, 'wrong source for negative control'
    path.write_text(data.replace(old, new))

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

class ArchiveGate(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.data = Path(work.name)
        for filename in ('freeze.json', 'cases-traces.json', 'components.json', 'durability.json',
                         'exact-scip.json', 'incremental.json', 'candidate.json', 'fixture-public.pem',
                         'extra-freeze.json', 'dataflow-cases.json'):
            shutil.copyfile(args.evidence / filename, self.data / filename)
        for ext in ('log', 'lp'):
            for src in args.evidence.glob('scip-*.' + ext):
                shutil.copyfile(src, self.data / src.name)

    def update(self, name, edit):
        path = self.data / name
        obj = json.loads(path.read_bytes())
        edit(obj)
        store(path, obj)

    def verify(self, **kwargs):
        return audit(self.data, registered_runner=args.registered_runner, **kwargs)

    def test_genuine_originals_not_field_results(self):
        report = self.verify(joined_archive=args.joined_archive)
        self.assertEqual((report['sourceEvidence'], report['componentCapabilities'],
                          report['qualifiedEndToEndComparisons'], report['absoluteFieldProfit']),
                         ('ORIGINAL_FIXTURE_BYTES_MATCHED', [1, 5, 6, 7, 8, 9, 12, 13], 0, None))

    def test_checker_cannot_replace_signed_original(self):
        self.update('cases-traces.json', lambda traces: traces[-1].update(other=traces[0]['other']))
        recomputed = hashlib.sha256((self.data/'cases-traces.json').read_bytes()
                                    + (args.registered_runner/'cases.json').read_bytes()).hexdigest()
        self.update('freeze.json', lambda freeze: freeze.update(workloadSha256=recomputed))
        with self.assertRaisesRegex(ValueError, 'original FINNOR comparison facts'):
            self.verify(joined_archive=args.joined_archive)

    def test_wrong_solver_bound_with_matching_digest(self):
        path = self.data/'scip-ordinary-post-hold.log'
        replace_once(path, 'Exact Dual Bound   : 0', 'Exact Dual Bound   : 1')
        self.update('exact-scip.json', lambda rows: rows[0].update(logSha256=digest(path)))
        with self.assertRaisesRegex(ValueError, 'solver raw Exact Dual Bound'):
            self.verify()

    def test_solver_log_for_another_profile_has_identical_optimum(self):
        ordinary = self.data/'scip-ordinary-post-hold.log'
        shutil.copyfile(self.data/'scip-adverse-post-hold.log', ordinary)
        self.update('exact-scip.json', lambda rows: rows[0].update(logSha256=digest(ordinary)))
        with self.assertRaisesRegex(ValueError, 'solver ran a different registered case'):
            self.verify()

    def test_jointly_rehashed_packet_and_original_cannot_self_attest(self):
        replaced = self.data/'substitute.zip'
        prefix = 'verified/ordinary/'
        name, verdict = prefix+'v5-ordinary.json', prefix+'verdict.json'
        with zipfile.ZipFile(args.joined_archive) as src, zipfile.ZipFile(replaced,'w') as dst:
            new_receipt = src.read(name) + b'\n'
            receipt_hash = hashlib.sha256(new_receipt).hexdigest()
            new_verdict = json.loads(src.read(verdict))
            original, = (row for row in new_verdict['receipts'] if row['name']=='v5-ordinary.json')
            original['sha256'] = receipt_hash
            new_verdict = json.dumps(new_verdict).encode()
            verdict_hash = hashlib.sha256(new_verdict).hexdigest()
            replacements = {name:new_receipt, verdict:new_verdict}
            for member in src.namelist():
                if member.startswith('verified/'):
                    dst.writestr(member,replacements.get(member,src.read(member)))
        self.update('cases-traces.json', lambda t: t[0].update(inputReceiptSha256=receipt_hash,verdictSha256=verdict_hash))
        def rewrite(f):
            f['traces'][0][1] = receipt_hash
            f['workloadSha256'] = hashlib.sha256((self.data/'cases-traces.json').read_bytes()
                                                 + (args.registered_runner/'cases.json').read_bytes()).hexdigest()
        self.update('freeze.json', rewrite)
        with self.assertRaisesRegex(ValueError, 'original signed fixture digest'):
            self.verify(joined_archive=replaced)

    def test_solver_received_wrong_problem(self):
        replace_once(self.data/'scip-ordinary-post-hold.lp', 'bound0: new_slot <= 0',
                     'bound0: new_slot <= 4')
        with self.assertRaisesRegex(ValueError, 'registered LP'):
            self.verify()

    def test_solver_wrong_feasible_set(self):
        self.update('exact-scip.json', lambda rows: rows[1].update(independentFeasibleSets=[0]))
        with self.assertRaisesRegex(ValueError, 'solver feasible set'):
            self.verify()

    def test_duplicate_actual_source_version_under_new_digest(self):
        def repeat(rows):
            versions = rows[-1]['unrelated']['versions']
            versions[48] = versions[47]
        self.update('dataflow-cases.json', repeat)
        self.update('extra-freeze.json', lambda f: f.update(input=digest(self.data/'dataflow-cases.json')))
        with self.assertRaisesRegex(ValueError, 'distinct source versions'):
            self.verify()

    def test_unchanged_work_was_emitted(self):
        self.update('incremental.json', lambda r: r[-1]['history'][9].update(visibleDeltas=2))
        with self.assertRaisesRegex(ValueError, 'incremental readback sequence'):
            self.verify()

    def test_stale_watermark(self):
        self.update('incremental.json', lambda r: r[-1]['history'][9].update(watermark=1))
        with self.assertRaisesRegex(ValueError, 'incremental readback sequence'):
            self.verify()

    def test_overdue_comparator_mislabeled_on_time(self):
        self.update('durability.json', lambda d: d['durability'][0].update(elapsedMsIncludingHarness=29000))
        with self.assertRaisesRegex(ValueError, 'missed original deadline'):
            self.verify()

    def test_check_bytes_even_when_json_decodes_to_same_facts(self):
        with (self.data/'cases-traces.json').open('ab') as f:
            f.write(b'\n')
        with self.assertRaisesRegex(ValueError, 'registered input bytes'):
            self.verify()

    def test_old_signature_result_is_not_reused_for_new_key(self):
        self.verify()
        key = Ed25519PrivateKey.generate().public_key()
        (self.data/'fixture-public.pem').write_bytes(key.public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
        with self.assertRaises(InvalidSignature):
            self.verify()

if __name__ == '__main__':
    args = parser.parse_args()
    unittest.main(argv=['test_archive_gate.py'], verbosity=2)
