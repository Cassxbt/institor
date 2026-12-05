// Posts the sha256 of docs/SPEC.md at HEAD to the parent's ledger, so each revision is timestamped by consensus.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { append } from '../src/ledger.mjs'
import { fleet } from '../src/config.mjs'

const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim()
if (git('status', '--porcelain', 'docs/SPEC.md')) throw new Error('commit docs/SPEC.md before anchoring it')
const spec = git('show', 'HEAD:docs/SPEC.md')
const entry = { type: 'spec', file: 'docs/SPEC.md', sha256: createHash('sha256').update(spec).digest('hex'), commit: git('rev-parse', 'HEAD') }
console.log(entry, await append({ key: fleet.parent.key, label: 'parent' }, entry))
