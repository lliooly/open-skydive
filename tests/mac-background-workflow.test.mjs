import test from 'node:test'
import assert from 'node:assert/strict'
import { macBackgroundApi, performMacBackgroundWorkflow } from '../desktop/mac-background.mjs'
import { launchPassiveMacTarget, TARGET_BUNDLE_ID } from './fixtures/mac-bg/launch.mjs'

for (const mode of ['normal', 'edit-draft', 'withhold-verify']) {
  test(
    'passive AppKit workflow: ' + mode,
    {
      skip: process.platform !== 'darwin' || process.env.SKYDIVE_MAC_WORKFLOW_LIVE !== '1',
    },
    async () => {
      const { target, ready, cleanup } = await launchPassiveMacTarget()
      const api = macBackgroundApi()
      const front = api.frontmostPid()
      try {
        const area = api.onScreenWindows().find((w) => w.pid === ready.pid && w.id === ready.windowId)?.rect
        assert.ok(area, 'fixture window must be on screen')
        await target.send('mode ' + mode)
        await target.send('arm')
        const result = await performMacBackgroundWorkflow(
          {
            pid: ready.pid,
            windowId: ready.windowId,
            bundleId: TARGET_BUNDLE_ID,
            steps: [
              { operation: 'fill', nativeId: 'bg.target.field', text: '周五计划 🚀' },
              { operation: 'toggle', nativeId: 'bg.sync.checkbox', title: 'Enable background sync', desired: true },
              {
                operation: 'press',
                nativeId: 'bg.increment.button',
                title: 'Increment counter',
                verifyId: 'bg.counter.label',
                expected: 'count=1',
              },
            ],
          },
          { scope: () => ({ front, area }), policy: { revision: 1, matchAppPolicy: () => 'allow' } },
          api,
        )
        const audit = await target.send('audit')
        const details = JSON.stringify({ result, audit })
        if (mode === 'edit-draft') {
          assert.equal(result.outcome, 'stopped', details)
          assert.equal(result.reason, 'control-changed')
          assert.equal(audit.manualEditPreserved, true)
          assert.equal(audit.pressCount, 0)
        } else {
          assert.equal(audit.pressCount, 1, details)
          assert.equal(result.attempts, 3)
          assert.equal(result.outcome, mode === 'normal' ? 'verified' : 'unknown', details)
          assert.equal(result.reason, mode === 'normal' ? 'workflow-complete' : 'verification-timeout')
        }
        assert.equal(audit.checkbox, 1)
        assert.equal(audit.targetTextEmpty, false)
        assert.deepEqual(audit.events, [])
        assert.equal(api.frontmostPid(), front)
      } finally {
        cleanup()
        api.close()
      }
    },
  )
}
