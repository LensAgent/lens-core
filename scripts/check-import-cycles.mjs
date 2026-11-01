import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { ESLint } from 'eslint'

const directory = await mkdtemp(join(process.cwd(), 'scripts', '.cycle-fixture-'))
try {
  const files = {
    'runtime-a.ts': "import { b } from './runtime-b.js'\nexport const a = () => b()\n",
    'runtime-b.ts': "import { a } from './runtime-a.js'\nexport const b = () => a()\n",
    'type-a.ts': "import type { B } from './type-b.js'\nexport interface A { child?: B }\n",
    'type-b.ts': "import type { A } from './type-a.js'\nexport interface B { child?: A }\n",
    'missing.ts': "import { missing } from './missing-target.js'\nexport const value = missing\n"
  }
  await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(directory, name), content)))
  const eslint = new ESLint()
  const results = await eslint.lintFiles(Object.keys(files).map(name => relative(process.cwd(), join(directory, name))))
  const messages = name => results.find(result => result.filePath.endsWith(name))?.messages ?? []
  for (const name of ['runtime-a.ts', 'runtime-b.ts']) {
    assert.ok(messages(name).some(message => message.ruleId === 'import/no-cycle'), `${name}: runtime cycle was not detected`)
    assert.ok(!messages(name).some(message => message.ruleId === 'import/no-unresolved'), `${name}: NodeNext import did not resolve`)
  }
  for (const name of ['type-a.ts', 'type-b.ts']) assert.equal(messages(name).length, 0, `${name}: type-only cycle was rejected`)
  assert.ok(messages('missing.ts').some(message => message.ruleId === 'import/no-unresolved'), 'missing import was not detected')
  console.log('Import-cycle and resolution calibration passed.')
} finally {
  await rm(directory, { recursive: true, force: true })
}
