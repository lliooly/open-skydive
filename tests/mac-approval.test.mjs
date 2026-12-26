import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createNativeApproval } from '../desktop/native-approval.mjs'

const request = {
  pid: process.pid + 10,
  windowId: 7,
  bundleId: 'org.example.Test',
  steps: [{ operation: 'fill', nativeId: 'title', text: 'hello' }],
}

function setup() {
  const owner = {
    abortController: new AbortController(),
    assertDisplay() {},
    assertUnlocked() {},
    focusToken: () => 42,
    driver: { foreground: () => 42 },
  }
  const config = { desktop: true }
  const dialog = Promise.withResolvers()
  let prompt
  let executed = 0
  const approval = createNativeApproval({
    getControl: () => owner,
    getConfig: () => config,
    getWindow: () => ({ isFocused: () => false }),
    getPrivacyGate: () => ({ getPolicy: () => ({}), getRevision: () => 1 }),
    captureBlocked: () => false,
    dialog: {
      showMessageBox(_, options) {
        prompt = options
        return dialog.promise
      },
    },
  })
  const flow = approval.workflow({
    ready: () => true,
    runner: {
      workflow(plan) {
        executed++
        return plan
      },
    },
  })
  return {
    owner,
    config,
    dialog,
    flow,
    get prompt() {
      return prompt
    },
    get executed() {
      return executed
    },
  }
}

test('pending stop and revoked control invalidate even a late Allow response', async () => {
  for (const cancel of [(f) => f.flow.stop(), (f) => f.owner.abortController.abort()]) {
    const f = setup()
    const result = f.flow.handle({ action: 'workflow', request })
    assert.equal(f.prompt.signal.aborted, false)
    cancel(f)
    assert.equal(f.prompt.signal.aborted, true)
    f.dialog.resolve({ response: 1 })
    await assert.rejects(result, /已取消/)
    assert.equal(f.executed, 0)
    assert.equal(f.flow.active, false)
  }
})

test('approval is bound to the preview and detaches the dialog signal after Allow', async () => {
  const f = setup()
  const copy = structuredClone(request)
  const result = f.flow.handle({ action: 'workflow', request: copy })
  copy.steps[0].text = 'replacement'
  f.dialog.resolve({ response: 1 })
  assert.deepEqual(await result, request)
  f.owner.abortController.abort()
  assert.equal(f.prompt.signal.aborted, false)
  assert.equal(f.executed, 1)
})

test('guide and dry-run modes cannot open the prompt or reuse pending approval', async () => {
  for (const flag of ['guide', 'dryRun']) {
    const f = setup()
    f.config[flag] = true
    await assert.rejects(f.flow.handle({ action: 'workflow', request }))
    assert.equal(f.prompt, undefined)
    f.config[flag] = false
    const result = f.flow.handle({ action: 'workflow', request })
    f.config[flag] = true
    f.dialog.resolve({ response: 1 })
    await assert.rejects(result, /真实桌面控制授权/)
    assert.equal(f.executed, 0)
  }
})

test(
  'macOS native approval and cancellation through Electron preload and IPC',
  {
    skip: process.platform !== 'darwin' || process.env.SKYDIVE_MAC_APPROVAL_LIVE !== '1',
    timeout: 70000,
  },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skydive-approval-'))
    try {
      const electron = createRequire(import.meta.url)('electron')
      const runner = fileURLToPath(new URL('./fixtures/mac-bg/approval.mjs', import.meta.url))
      const { stdout, stderr } = await promisify(execFile)(
        electron,
        ['--user-data-dir=' + dir, '--disable-gpu', '--use-mock-keychain', runner],
        { timeout: 60000 },
      )
      assert.match(stdout, /MAC_APPROVAL_PASS reject,stop-pending,revoke,stop-waiting,stop-after-fill,approve/)
      assert.doesNotMatch(stderr, /CloseMessageBox called with nonexistent ID/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)
