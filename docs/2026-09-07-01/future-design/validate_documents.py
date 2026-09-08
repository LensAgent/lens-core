"""Check local report targets, evidence consistency and research-only change scope."""
import datetime
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parents[2]
errors = []
links = 0
documents = list(ROOT.glob('*.md')) + [ROOT.parent / 'README.md', ROOT.parent / 'expansion/README.md']
for path in documents:
    opened = False
    for number, line in enumerate(path.read_text(encoding='utf-8').splitlines(), 1):
        if line != line.rstrip():
            errors.append(f'{path.name}:{number}: trailing whitespace')
        if line.startswith('```'):
            opened = not opened
        if not opened:
            for link in re.findall(r'\]\(([^)]+)\)', line):
                parsed = urlsplit(link.strip('<>'))
                if parsed.scheme or not parsed.path:
                    continue
                target = re.sub(r':\d+$', '', unquote(parsed.path))
                links += 1
                if not (path.parent / target).is_file():
                    errors.append(f'{path.name}:{number}: missing file {target}')
    if opened:
        errors.append(f'{path.name}: unclosed fence')
for path in ROOT.glob('*.py'):
    compile(path.read_text(encoding='utf-8'), str(path), 'exec')
receipt = json.loads((ROOT / 'evidence/import-and-revalidation.json').read_text())
assert receipt['verifiedChecksumEntries'] == 32 and receipt['modelCalls'] == 0
probes = json.loads((ROOT / 'evidence/node24-module-probes.json').read_text())
assert len(probes['evidence']) == 21 and len(probes['parallelToolMatrix']) == 36
assert probes['environment']['node'].startswith('v24.')
assert receipt['toolExecutionsInFourArms'] == [1, 1, 1, 0]
assert not subprocess.check_output(['git', 'diff', '98e8763', '--', 'src', 'package.json', 'pnpm-lock.yaml'], cwd=REPO)
changed = set()
for args in [('diff', '--name-only', 'HEAD'), ('ls-files', '--others', '--exclude-standard')]:
    changed.update(subprocess.check_output(['git', *args], cwd=REPO).decode().splitlines())
if not all(name.startswith('docs/2026-09-07-01/') for name in changed):
    errors.append('Change outside research directory')
result = {'checkedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
          'documents': len(documents), 'localFileLinks': links,
          'pythonSyntax': 'passed', 'evidenceConsistency': 'passed',
          'productionUnchangedSince': '98e8763', 'errors': errors,
          'limitations': ['Remote URL availability and Markdown heading anchors not checked.',
                          'Model quality, Provider wire and full runtime not tested.']}
(ROOT / 'evidence/document-validation.json').write_text(json.dumps(result, indent=2) + '\n')
print(json.dumps(result, indent=2))
raise SystemExit(bool(errors))
