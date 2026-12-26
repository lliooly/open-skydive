import { createRequire } from 'node:module'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import electron from 'electron'
import { fileURLToPath } from 'node:url'
import { createNativeApproval } from '../../../desktop/native-approval.mjs'
import { createMacBackgroundRunner, macBackgroundApi } from '../../../desktop/mac-background.mjs'
import { launchPassiveMacTarget, draftWorkflow, stableForeground } from './launch.mjs'

const { app, BrowserWindow, dialog, ipcMain } = electron
app.setActivationPolicy('accessory')

// Only traverse the alert sheet attached to this test's private window.
function sheetDriver(win) {
  const koffi = createRequire(import.meta.url)('koffi')
  const objc = koffi.load('/usr/lib/libobjc.A.dylib')
  const sel = objc.func('void *sel_registerName(const char *)')
  const msg = (ret, ...extra) => objc.func('objc_msgSend', ret, ['void *', 'void *', ...extra])
  const get = msg('void *')
  const at = msg('void *', 'unsigned long')
  const count = msg('unsigned long')
  const classFor = objc.func('void *objc_getClass(const char *)')
  const isKind = msg('bool', 'void *')
  const utf8 = msg('str')
  const click = msg('void', 'void *', 'void *', 'double')
  const window = get(win.getNativeWindowHandle().readBigUInt64LE(), sel('window'))
  const sheet = () => get(window, sel('attachedSheet'))
  function buttons(view, found) {
    if (isKind(view, sel('isKindOfClass:'), classFor('NSButton'))) {
      const title = utf8(get(view, sel('title')), sel('UTF8String'))
      if (title) found.set(title, view)
    }
    const views = get(view, sel('subviews'))
    for (let i = 0; i < count(views, sel('count')); i++) buttons(at(views, sel('objectAtIndex:'), i), found)
  }
  return async (action) => {
    for (let i = 0; i < 100; i++) {
      await wait(30)
      const alert = sheet()
      if (action === 'closed' && !alert) return
      if (!alert || action === 'closed') continue
      const found = new Map()
      buttons(get(alert, sel('contentView')), found)
      if (!found.has('取消') || !found.has('允许一次')) continue
      // Schedule the click on the next AppKit turn. Closing a sheet from
      // inside a synchronous JS-to-native call can re-enter Electron.
      if (action !== 'pending')
        click(found.get(action), sel('performSelector:withObject:afterDelay:'), sel('performClick:'), null, 0.05)
      return
    }
    throw Error('Approval sheet timeout: ' + action)
  }
}

async function run() {
  const win = new BrowserWindow({
    show: false,
    opacity: 0,
    width: 600,
    height: 400,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: fileURLToPath(new URL('../../../desktop/preload.cjs', import.meta.url)),
    },
  })
  win.setIgnoreMouseEvents(true)
  await win.loadURL('data:text/html,<title>Workflow test</title>')
  const sheet = sheetDriver(win)
  const fixture = await launchPassiveMacTarget()
  const { target, ready } = fixture
  const api = macBackgroundApi()
  try {
    assert.ok(api.isTrusted(), 'Electron needs Accessibility access')
    const area = api.onScreenWindows().find((w) => w.pid === ready.pid && w.id === ready.windowId)?.rect
    assert.ok(area)
    const front = await stableForeground(api, ready.pid)
    assert.ok(front && front !== process.pid && front !== ready.pid)
    const request = draftWorkflow(ready)
    let waiting = false
    let interrupt = false
    let stopped
    const invoke = (action) =>
      win.webContents.executeJavaScript(
        'window.sky.call("macBackground",' +
          JSON.stringify(action === 'workflow' ? { action, request } : { action }) +
          ')',
      )
    const owner = {
      area,
      abortController: new AbortController(),
      focusToken: () => front,
      driver: {
        foreground() {
          if (!waiting) return api.frontmostPid()
          waiting = false
          stopped = invoke('stopWorkflow')
          return null
        },
      },
      assertDisplay() {
        assert.ok(area)
      },
      assertUnlocked() {
        assert.equal(api.screenLocked(), false)
      },
    }
    let prompts = 0
    let revision = 1
    const approval = createNativeApproval({
      getControl: () => owner,
      getConfig: () => ({ desktop: true }),
      getPrivacyGate: () => ({ getRevision: () => revision, getPolicy: () => ({ corrupted: false }) }),
      captureBlocked: () => false,
      getWindow: () => win,
      dialog: {
        showMessageBox(parent, options) {
          prompts++
          assert.equal(parent, win)
          assert.equal(options.defaultId, 0)
          assert.equal(options.cancelId, 0)
          const { action, ...plan } = JSON.parse(options.detail)
          assert.deepEqual(plan, request)
          return dialog.showMessageBox(parent, options)
        },
      },
    })
    const runner = createMacBackgroundRunner({
      policy: { getRevision: () => revision, matchAppPolicy: () => 'allow' },
      apiFactory() {
        const native = macBackgroundApi()
        return {
          ...native,
          setTextValue(ref, text) {
            const ok = native.setTextValue(ref, text)
            if (interrupt) stopped = invoke('stopWorkflow')
            return ok
          },
        }
      },
    })
    const flow = approval.workflow({ runner, ready: () => true })
    ipcMain.handle('control', async (event, op, data) => {
      assert.equal(event.sender, win.webContents)
      assert.equal(op, 'macBackground')
      assert.equal(event.senderFrame, win.webContents.mainFrame)
      try {
        return await flow.handle(data)
      } catch (error) {
        return { error: error.message }
      }
    })
    async function exercise(mode) {
      waiting = mode === 'stop-waiting'
      interrupt = mode === 'stop-after-fill'
      stopped = null
      await target.send('arm')
      const previous = prompts
      const running = invoke('workflow')
      await sheet('pending')
      assert.equal(flow.active, true)
      const before = await target.send('snapshot')
      assert.equal(before.targetTextEmpty, true)
      assert.equal(before.checkbox, 0)
      assert.equal(before.pressCount, 0)
      if (mode === 'stop-pending') {
        const busy = await invoke('workflow')
        assert.match(busy.error, /请先开启/)
        assert.equal(await invoke('stopWorkflow'), undefined)
      } else {
        if (mode === 'revoke') revision++
        await sheet(mode === 'reject' ? '取消' : '允许一次')
      }
      const result = await running
      await sheet('closed')
      if (interrupt || mode === 'stop-waiting') {
        assert.ok(stopped)
        assert.equal(await stopped, undefined)
      }
      assert.equal(flow.active, false)
      assert.equal(prompts, previous + 1)
      // A late action must not slip past the stop reply.
      if (mode !== 'approve') await wait(200)
      const audit = await target.send('audit')
      console.log(mode, JSON.stringify({ result, audit }))
      assert.deepEqual(audit.events, [])
      assert.equal(api.frontmostPid(), front)
      if (mode === 'approve') {
        assert.equal(result.outcome, 'verified')
        assert.equal(result.completed, 3)
        assert.equal(audit.pressCount, 1)
        assert.equal(audit.checkbox, 1)
        assert.equal(audit.targetTextEmpty, false)
      } else {
        assert.equal(audit.pressCount, 0)
        assert.equal(audit.checkbox, 0)
        if (mode === 'stop-after-fill') {
          assert.equal(result.outcome, 'unknown')
          assert.equal(result.reason, 'stopped')
          assert.equal(result.attempts, 1)
          assert.equal(audit.targetTextEmpty, false)
          assert.ok((await target.send('clear-test-field')).empty)
        } else {
          const expected =
            mode === 'revoke' ? /真实桌面控制授权/ : mode === 'stop-waiting' ? /aborted/i : /已取消原生操作/
          assert.match(result.error, expected)
          assert.equal(audit.targetTextEmpty, true)
        }
      }
    }
    const cases = ['reject', 'stop-pending', 'revoke', 'stop-waiting', 'stop-after-fill', 'approve']
    for (const mode of cases) await exercise(mode)
    console.log('MAC_APPROVAL_PASS', cases.join(','))
  } finally {
    ipcMain.removeHandler('control')
    fixture.cleanup()
    api.close()
    win.destroy()
  }
}
app
  .whenReady()
  .then(run)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error)
      app.exit(1)
    },
  )
