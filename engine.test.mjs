import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { outboundSnapshot, transfer } from './index.js'

const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url)))
test('DSH engine and peer ranges agree', () => {
  assert.equal(manifest.engines.dsh, manifest.peerDependencies['@deepseek-ai/dsh'])
})

// Point DSH_TEST_ROOT at a separate npm installation of @deepseek-ai/dsh.
test('DSH accepts the bundle and persists replicated titles', {skip: !process.env.DSH_TEST_ROOT}, async t => {
  const require = createRequire(path.resolve(process.env.DSH_TEST_ROOT, 'package.json'))
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)))
  const { evaluatePluginCompatibility } = await load('dsh-app-boot')
  const { Context } = await load('cordis')
  const { JsonlSessionPersistence } = await load('dsh-session-persistence-jsonl')
  const { SESSION_FORMAT_VERSION } = await load('dsh-session')
  assert.equal(evaluatePluginCompatibility(manifest), undefined)
  for (const v of ['0.2.2-rc.1', '0.3.0-rc.2', '0.3.0-rc.4', '0.3.0'])
    assert.equal(evaluatePluginCompatibility(manifest, {}, v), undefined)
  assert.ok(evaluatePluginCompatibility(manifest, {}, '0.4.0-rc.1'))
  const root = await mkdtemp(path.join(tmpdir(), 'peer-engine-'))
  t.after(() => rm(root, {recursive:true, force:true}))
  const store = new JsonlSessionPersistence(new Context(), {root})
  const ctx = {sessionPersistence: store}
  const id = 'session-' + crypto.randomUUID()
  const header = {id, version: SESSION_FORMAT_VERSION, createdAt: Date.now(), isSeeded: false}
  const workspace = {attachSession: async key => assert.equal(key, id)}
  const events = ['原始标题', '新标题'].map((title, i) => ({
    seq: i, time: Date.now(), type: 'session/title',
    data: {title, messageSeqs: [], source: {kind:'user'}}
  }))
  const sync = rows => transfer(ctx, workspace, root, outboundSnapshot(header, 0, rows))
  assert.equal(await sync(events.slice(0,1)), true)
  assert.equal(await sync(events), true)
  assert.equal(await sync(events), false)
  const handle = await store.open(id, 'read')
  try { assert.deepEqual((await handle.read()).events, events) }
  finally { await handle.close() }
})
