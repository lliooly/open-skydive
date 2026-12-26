import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const FIXTURE_SOURCE = join(HERE, 'fixture.swift')
export const TARGET_BUNDLE_ID = 'org.valenteam.open-skydive.mac-bg-target'
export const FOREGROUND_BUNDLE_ID = 'org.valenteam.open-skydive.mac-bg-typing'

function makeAppBundle(rootDir, appName, bundleId, binaryPath) {
  const macOsDir = join(rootDir, `${appName}.app`, 'Contents', 'MacOS')
  mkdirSync(macOsDir, { recursive: true })
  const execPath = join(macOsDir, appName)
  copyFileSync(binaryPath, execPath)
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${bundleId}</string>
  <key>CFBundleExecutable</key><string>${appName}</string>
  <key>CFBundleName</key><string>${appName}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
</dict></plist>
`
  writeFileSync(join(rootDir, `${appName}.app`, 'Contents', 'Info.plist'), plist)
  return execPath
}

function spawnFixtureProcess(execPath, args) {
  const child = spawn(execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  const rl = createInterface({ input: child.stdout })
  const queue = []
  const waiters = []
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })
  rl.on('line', (line) => {
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (waiters.length) waiters.shift()(parsed)
    else queue.push(parsed)
  })
  const nextMessage = (timeoutMs = 8000) =>
    new Promise((resolve, reject) => {
      if (queue.length) return resolve(queue.shift())
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(Error(`Fixture timeout (${timeoutMs}ms): ${stderr}`))
      }, timeoutMs)
      const onMsg = (msg) => {
        clearTimeout(timer)
        resolve(msg)
      }
      waiters.push(onMsg)
    })
  const send = async (cmd) => {
    child.stdin.write(cmd + '\n')
    return await nextMessage()
  }
  const close = () => {
    try {
      child.stdin.write('quit\n')
    } catch {}
    try {
      child.kill('SIGTERM')
    } catch {}
    rl.close()
  }
  return { child, nextMessage, send, close, execPath }
}

export async function launchMacBgFixturePair() {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-mac-bg-'))
  const rawBin = join(dir, 'fixture-bin')
  try {
    execFileSync('swiftc', [FIXTURE_SOURCE, '-o', rawBin], { stdio: 'pipe', timeout: 30000 })
    const fgExec = makeAppBundle(dir, 'TypingFixture', FOREGROUND_BUNDLE_ID, rawBin)
    const targetExec = makeAppBundle(dir, 'TargetFixture', TARGET_BUNDLE_ID, rawBin)
    const fg = spawnFixtureProcess(fgExec, ['--role', 'foreground'])
    const fgReady = await fg.nextMessage(10000)
    const target = spawnFixtureProcess(targetExec, ['--role', 'target', '--fg-pid', String(fgReady.pid)])
    const targetReady = await target.nextMessage(10000)
    // Ensure foreground stays frontmost after target window appears.
    await fg.send('focus')
    return {
      fg,
      target,
      fgInfo: { ...fgReady, bundleId: FOREGROUND_BUNDLE_ID, executablePath: fgExec },
      targetInfo: { ...targetReady, bundleId: TARGET_BUNDLE_ID, executablePath: targetExec },
      cleanup() {
        fg.close()
        target.close()
        rmSync(dir, { recursive: true, force: true })
      },
    }
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
}

export async function launchPassiveMacTarget() {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-mac-workflow-'))
  let target
  try {
    const raw = join(dir, 'fixture-bin')
    execFileSync('swiftc', [FIXTURE_SOURCE, '-o', raw], { stdio: 'pipe', timeout: 30000 })
    const exec = makeAppBundle(dir, 'TargetFixture', TARGET_BUNDLE_ID, raw)
    target = spawnFixtureProcess(exec, ['--role', 'target', '--passive'])
    const ready = await target.nextMessage()
    return { target, ready, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
  function cleanup() {
    target?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

export function draftWorkflow(ready) {
  return {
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
  }
}

// Allow window creation and foreground transitions to settle before arming.
// Once armed, a stop or loss of focus fails the trial without a retry.
export async function stableForeground(api, targetPid) {
  let front
  let consecutive = 0
  for (let i = 0; i < 60; i++) {
    const sample = api.sampleIsolation()
    if (
      !sample.frontPid ||
      sample.frontPid === targetPid ||
      sample.frontPid === process.pid ||
      sample.screenLocked ||
      sample.esc ||
      sample.frontPid !== front
    ) {
      consecutive = 0
    } else if (++consecutive === 6) {
      return front
    }
    front = sample.frontPid
    await new Promise((resolve) => setTimeout(resolve, 75))
  }
  throw Error('Need a stable foreground application with Esc released before the test starts')
}
