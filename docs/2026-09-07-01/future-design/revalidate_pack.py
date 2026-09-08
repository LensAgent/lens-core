"""Revalidate the imported research pack in a separate local copy; no model calls."""
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parents[2]
INTAKE = ROOT.parent / 'expansion/data/research-roadmap-6a9f4985'
ORIGINAL = INTAKE / 'lens-research-2026-09-08'
WORK = ROOT / 'data/pack-node24'
OUT = ROOT / 'evidence'
OUT.mkdir(parents=True, exist_ok=True)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


checks = []
for line in (ORIGINAL / 'checksums.sha256').read_text().splitlines():
    digest, name = line.split(maxsplit=1)
    target = (ORIGINAL / name.lstrip('*')).resolve()
    assert target.is_relative_to(ORIGINAL.resolve()), name
    assert sha(target.read_bytes()) == digest, name
    checks.append(name)
manifest = json.loads((ORIGINAL / 'baseline.json').read_text())
probes = json.loads((ORIGINAL / 'evidence/module-probes.json').read_text())
for item in probes['sourceManifest']:
    original_bytes = (ORIGINAL / 'sources' / item['name']).read_bytes()
    baseline_bytes = subprocess.check_output(
        ['git', 'show', f"{probes['baseline']}:{item['path']}"], cwd=REPO)
    current_bytes = subprocess.check_output(['git', 'show', f"HEAD:{item['path']}"], cwd=REPO)
    assert original_bytes == baseline_bytes == current_bytes, item['name']
for name in ['module-probes.json', 'cancellation-ablation.json', 'context-complexity.json']:
    assert json.loads((INTAKE / name).read_text(encoding='utf-8')) == json.loads(
        (ORIGINAL / 'evidence' / name).read_text(encoding='utf-8')), name
if WORK.exists():
    raise RuntimeError('Revalidation copy already exists; preserve earlier runs in a new directory.')
shutil.copytree(ORIGINAL, WORK)
env = dict(os.environ, NODE_PATH=str(REPO / 'node_modules'), PYTHONUTF8='1')
runs = []
commands = [
    ['node', 'probes/run.cjs'],
    ['node', 'probes/cancellation-ablation.cjs'],
    ['node', 'probes/measure-context.cjs'],
    [sys.executable, 'evals/analyze_pairs.py', '--self-test'],
]
for index, command in enumerate(commands):
    done = subprocess.run(command, cwd=WORK, env=env, capture_output=True, timeout=60)
    (WORK / f'revalidation-{index}.log').write_bytes(done.stdout + done.stderr)
    runs.append({'command': command[1:], 'exitCode': done.returncode})
    assert done.returncode == 0, (command, done.stderr.decode(errors='replace'))
for name in ['module-probes.json', 'cancellation-ablation.json', 'context-complexity.json']:
    shutil.copyfile(WORK / 'evidence' / name, OUT / ('node24-' + name))
current_probes = json.loads((WORK / 'evidence/module-probes.json').read_text())
ablation = json.loads((WORK / 'evidence/cancellation-ablation.json').read_text())
assert current_probes['caseCount'] == 21
assert current_probes['contractViolations'] == probes['contractViolations'] == 13
assert current_probes['evidence'] == probes['evidence']
assert current_probes['parallelToolMatrix'] == probes['parallelToolMatrix']
assert [c['toolExecutions'] for c in ablation['cells']] == [1, 1, 1, 0]
receipt = {
    'recordedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    'zipSha256': sha((INTAKE / 'lens-research-2026-09-08.zip').read_bytes()),
    'zipBytes': (INTAKE / 'lens-research-2026-09-08.zip').stat().st_size,
    'packFileCount': len(list(p for p in ORIGINAL.rglob('*') if p.is_file())),
    'verifiedChecksumEntries': len(checks), 'verifiedSourceFiles': 5,
    'baseline': probes['baseline'],
    'currentHead': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=REPO).decode().strip(),
    'environment': {k: current_probes['environment'][k] for k in ['node', 'platform', 'arch', 'typescript']},
    'commands': runs, 'same21ProbeFindings': True, 'same36ProtocolCases': True,
    'toolExecutionsInFourArms': [1, 1, 1, 0], 'modelCalls': 0,
    'limits': [
        'External Store/Adapter/Registry fixtures remain; not complete supported-runtime E2E.',
        'Copied probe warning text still says Node22; actual environment fields and this receipt are authoritative.',
        'No production patches applied; prototype outcomes do not validate the production state machine.',
        'No model-quality or competitor performance benchmark; no fixture.py full corpus rerun.',
    ],
}
(OUT / 'import-and-revalidation.json').write_text(json.dumps(receipt, indent=2) + '\n')
print(json.dumps(receipt, indent=2))
