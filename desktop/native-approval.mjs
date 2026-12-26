import { delay } from '../src/actions.mjs'
import { macWorkflowPreview } from './mac-background.mjs'

export function createNativeApproval({ getControl, getConfig, getPrivacyGate, captureBlocked, getWindow, dialog }) {
  function authorized(owner, revision) {
    const config = getConfig()
    const gate = getPrivacyGate()
    return (
      owner &&
      owner === getControl() &&
      !owner.closed &&
      !owner.abortController.signal.aborted &&
      config.desktop &&
      !config.guide &&
      !config.dryRun &&
      !captureBlocked() &&
      !gate.getPolicy().corrupted &&
      gate.getRevision() === revision
    )
  }

  async function confirm(data, cancellation) {
    const owner = getControl()
    const revision = getPrivacyGate().getRevision()
    const assertAuthorized = () => {
      if (!authorized(owner, revision)) throw Error('需要有效的真实桌面控制授权')
      owner.assertUnlocked()
      owner.assertDisplay()
    }
    assertAuthorized()
    const detail = JSON.stringify(data, null, 2)
    if (!detail || detail.length > 4096) throw Error('无法完整预览原生操作')
    const signal = cancellation
      ? AbortSignal.any([owner.abortController.signal, cancellation])
      : owner.abortController.signal
    // Electron keeps the dialog signal listener after the sheet closes.
    // Detach the task's cancellation as soon as this particular prompt settles.
    const prompt = new AbortController()
    const close = () => prompt.abort()
    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
    try {
      const { response } = await dialog.showMessageBox(getWindow(), {
        signal: prompt.signal,
        buttons: ['取消', '允许一次'],
        defaultId: 0,
        cancelId: 0,
        message: '允许这次原生桌面操作？请核对操作、应用和文件。',
        detail,
      })
      if (response !== 1 || signal.aborted) throw Error('已取消原生操作')
    } finally {
      signal.removeEventListener('abort', close)
    }
    assertAuthorized()
    return owner
  }

  function workflow({ runner, ready }) {
    let pending
    function stop() {
      pending?.abort()
    }
    async function handle({ action, request }) {
      if (action === 'stopWorkflow') return stop()
      if (action !== 'workflow') throw Error('未知后台工作流操作')
      const preview = macWorkflowPreview(request)
      const owner = getControl()
      const revision = getPrivacyGate().getRevision()
      const available = () => authorized(owner, revision) && ready()
      if (pending || !available()) throw Error('请先开启 macOS 整屏控制和本地辅助功能读取，并结束当前任务')
      const front = owner.focusToken()
      if (!front || front === preview.pid) throw Error('请先将目标应用放到后台')
      pending = new AbortController()
      const signal = AbortSignal.any([pending.signal, owner.abortController.signal])
      try {
        await confirm({ action: '后台工作流 · 允许后请在 10 秒内返回原应用', ...preview }, pending.signal)
        for (let i = 0; i < 100; i++) {
          await delay(100, signal)
          if (!available() || signal.aborted) throw Error('桌面授权已变化')
          if (getWindow().isFocused() || owner.driver.foreground() !== front) continue
          return await runner.workflow(preview, {
            signal,
            scope() {
              if (!available() || signal.aborted) throw Error('桌面授权已变化')
              owner.assertDisplay()
              if (owner.driver.foreground() !== front) throw Error('前台应用已变化')
              return { area: owner.area, front, panelFocused: getWindow().isFocused() }
            },
          })
        }
        throw Error('未回到原应用，已取消后台工作流')
      } finally {
        pending = null
      }
    }
    return {
      handle,
      stop,
      get active() {
        return Boolean(pending)
      },
    }
  }

  return { confirm, workflow }
}
