import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setupCenter } from './center.js'

const manifest = JSON.parse(await fs.readFile(new URL('./package.json', import.meta.url), 'utf8'))
const panels = manifest.dshGo.contributes.panels
const strip = manifest.dshGo.contributes['composer.strip']
const expectedPanels = ['peer-home', 'peer-pair', 'peer-chats', 'peer-settings']

function actionsIn(node, found = new Set()) {
  if (Array.isArray(node)) {
    for (const item of node) actionsIn(item, found)
    return found
  }
  if (!node || typeof node !== 'object') return found
  if (typeof node.action === 'string') found.add(node.action)
  else if (typeof node.action?.id === 'string') found.add(node.action.id)
  if (typeof node.submit === 'string') found.add(node.submit)
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') actionsIn(value, found)
  }
  return found
}

async function androidFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-peer-android-'))
  const registered = new Map()
  const cleanups = []
  const ctx = {
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
    effect(fn) {
      const stop = fn()
      if (typeof stop === 'function') cleanups.push(stop)
    },
    inject(names, callback) {
      if (!names.includes('dshGo')) return
      callback({
        dshGo: {
          panel(id, definition) {
            registered.set(id, definition)
            return () => {}
          },
        },
      })
    },
  }
  const defaults = async () => ({
    workspace: root,
    profileDirectory: path.join(root, 'profiles', 'web'),
    sharedDirectory: path.join(root, 'DSH-Shared'),
    syncAllPlugins: false,
    portablePlugins: [],
    autoInstallPlugins: [],
  })
  const center = setupCenter(ctx, root, defaults, () => {})
  await center.ready
  t.after(async () => {
    for (const stop of cleanups) await stop()
    await fs.rm(root, { recursive: true, force: true })
  })
  return registered
}

test('DSH Go manifest stays within the four-panel interface limit', () => {
  assert.equal(manifest.dshGo.v, 1)
  assert.ok(panels.length <= 4, `DSH Go allows at most 4 panels, found ${panels.length}`)
  assert.deepEqual(panels.map(panel => panel.id), expectedPanels)
  assert.equal(strip.length, 1)
  assert.equal(strip[0].panel, 'peer-home')

  const ids = new Set()
  for (const group of Object.values(manifest.dshGo.contributes)) {
    for (const item of group) {
      assert.ok(!ids.has(item.id), `duplicate contribution id ${item.id}`)
      ids.add(item.id)
    }
  }
})

test('DSH Go registers only the declared panels and their actions exist', async t => {
  const registered = await androidFixture(t)
  assert.deepEqual([...registered.keys()], expectedPanels)
  for (const [id, definition] of registered) {
    assert.equal(typeof definition.view, 'function', `${id} view`)
    assert.equal(typeof definition.data, 'function', `${id} data`)
    assert.equal(typeof definition.actions, 'object', `${id} actions`)
    for (const locale of ['zh-CN', 'en-US']) {
      const view = definition.view({ sessionId: 'session-android-test' }, { locale })
      assert.equal(view.type, 'stack')
      for (const action of actionsIn(view)) {
        assert.equal(typeof definition.actions[action], 'function', `${id} view references missing action ${action}`)
      }
    }
  }
})

test('peer-settings hosts plugin, direction and delete subpages', async t => {
  const registered = await androidFixture(t)
  const settings = registered.get('peer-settings')
  const home = registered.get('peer-home')
  const scope = { sessionId: 'session-android-test' }
  const event = (id, action, value = {}) => ({ surface: 'panels', id, action, locale: 'zh-CN', value })
  const read = () => {
    let data
    const stop = settings.data(scope, value => { data = value }, { locale: 'zh-CN' })
    assert.ok(data)
    stop?.()
    assert.ok(Array.isArray(data.settingsRows))
    return { data, actions: actionsIn(data.settingsRows) }
  }

  assert.deepEqual(home.actions.openPlugins(scope, event('peer-home', 'openPlugins')), { open: 'panel:peer-settings' })
  assert.deepEqual(home.actions.openRoles(scope, event('peer-home', 'openRoles')), { open: 'panel:peer-settings' })
  assert.deepEqual(home.actions.openDelete(scope, event('peer-home', 'openDelete')), { open: 'panel:peer-settings' })

  assert.deepEqual(settings.actions.openPlugins(scope, event('peer-settings', 'openPlugins')), { refresh: true })
  let page = read()
  for (const action of ['openSettings', 'pluginOff', 'pluginAll', 'pluginSelected', 'pluginClear']) {
    assert.ok(page.actions.has(action), `plugins subpage is missing ${action}`)
    assert.equal(typeof settings.actions[action], 'function')
  }

  assert.deepEqual(settings.actions.openRoles(scope, event('peer-settings', 'openRoles')), { refresh: true })
  page = read()
  for (const action of ['openSettings', 'both', 'local', 'peer']) {
    assert.ok(page.actions.has(action), `direction subpage is missing ${action}`)
  }

  assert.deepEqual(settings.actions.openDelete(scope, event('peer-settings', 'openDelete')), { refresh: true })
  page = read()
  for (const action of ['openSettings', 'prev', 'next']) {
    assert.ok(page.actions.has(action), `delete subpage is missing ${action}`)
  }

  assert.deepEqual(settings.actions.filterSettings(scope, event('peer-settings', 'filterSettings', {
    values: { 'data.form.filter': '插件' },
  })), { refresh: true })
  assert.equal(read().data.form.filter, '插件')
})
