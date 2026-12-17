/**
 * Dev Server 后台守护管理：支持 `pot-dev dev --daemon` / `dev start` / `dev stop` / `dev status`。
 * 让 AI 工具与脚本无需前台阻塞即可拉起并复用 Dev Server，避免会话卡死或管道误杀。
 */
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

function pidFileOf(port) {
  return path.join(os.tmpdir(), `pot-dev-${port}.pid`)
}

function logFileOf(port) {
  return path.join(os.tmpdir(), `pot-dev-${port}.log`)
}

function httpRequest(port, method, urlPath, body, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
      timeout: timeoutMs,
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { text += c })
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(text) }) }
        catch { resolve({ status: res.statusCode, data: text }) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

async function probeServer(port, timeoutMs = 800) {
  try {
    const res = await httpRequest(port, 'GET', '/status', null, timeoutMs)
    if (res.status === 200 && res.data && typeof res.data === 'object' && 'runner' in res.data) {
      return res.data
    }
    return null
  } catch {
    return null
  }
}

function readPidMeta(port) {
  const file = pidFileOf(port)
  if (!fs.existsSync(file)) return null
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function removePidMeta(port) {
  try { fs.unlinkSync(pidFileOf(port)) } catch {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function startDaemon({ cliPath, port = 7788, root = process.cwd(), timeoutMs = 8000 }) {
  const absRoot = path.resolve(root)
  const existing = await probeServer(port)
  if (existing) {
    const meta = readPidMeta(port)
    return {
      ok: true,
      alreadyRunning: true,
      daemon: true,
      pid: existing.pid ?? meta?.pid ?? null,
      port,
      root: existing.root ?? absRoot,
      url: `http://127.0.0.1:${port}`,
      runnerUrl: `ws://127.0.0.1:${port}/runner`,
      status: existing,
    }
  }

  const logFile = logFileOf(port)
  const fd = fs.openSync(logFile, 'w')
  let child
  let exited = null
  try {
    child = spawn(process.execPath, [cliPath, 'dev', '--port', String(port), '--root', absRoot], {
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      env: { ...process.env, POT_DEV_DAEMON_CHILD: '1' },
    })
  } finally {
    fs.closeSync(fd)
  }

  child.on('exit', (code, signal) => {
    exited = { code, signal }
  })
  child.unref()

  fs.writeFileSync(pidFileOf(port), JSON.stringify({
    pid: child.pid,
    port,
    root: absRoot,
    logFile,
    startedAt: Date.now(),
  }) + '\n', 'utf8')

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const status = await probeServer(port, 500)
    if (status) {
      return {
        ok: true,
        daemon: true,
        pid: child.pid,
        port,
        root: status.root ?? absRoot,
        url: `http://127.0.0.1:${port}`,
        runnerUrl: `ws://127.0.0.1:${port}/runner`,
        logFile,
      }
    }
    if (exited) break
    await sleep(100)
  }

  removePidMeta(port)
  let tail = ''
  try { tail = fs.readFileSync(logFile, 'utf8').trim().slice(-500) } catch {}
  return {
    ok: false,
    error: `后台启动 Dev Server（端口 ${port}）失败${exited ? `（退出码 ${exited.code}）` : '（等待就绪超时）'}${tail ? `：\n${tail}` : ''}`,
    logFile,
  }
}

async function stopDaemon(port = 7788) {
  const existing = await probeServer(port)
  const meta = readPidMeta(port)
  const targetPid = existing?.pid ?? meta?.pid ?? null

  if (existing) {
    try {
      await httpRequest(port, 'POST', '/shutdown', {}, 2000)
    } catch {}
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      if (!(await probeServer(port, 300))) {
        removePidMeta(port)
        return { ok: true, stopped: true, port, pid: targetPid }
      }
      await sleep(100)
    }
  }

  if (targetPid) {
    let killed = false
    try {
      process.kill(targetPid)
      killed = true
    } catch {}
    if (killed) {
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        if (!(await probeServer(port, 300))) {
          removePidMeta(port)
          return { ok: true, stopped: true, port, pid: targetPid }
        }
        await sleep(100)
      }
    }
  }

  if (await probeServer(port, 300)) {
    removePidMeta(port)
    return {
      ok: false,
      stopped: false,
      stillRunning: true,
      port,
      pid: targetPid,
      error: `端口 ${port} 上的 Dev Server 仍在运行且无法自动停止（可能为旧版或前台进程），请手动结束占用进程`,
    }
  }

  removePidMeta(port)
  return { ok: true, stopped: false, port, message: `端口 ${port} 上没有运行中的 Dev Server` }
}

async function daemonStatus(port = 7788) {
  const status = await probeServer(port)
  const meta = readPidMeta(port)
  if (!status) return { ok: true, running: false, port }
  return { ok: true, running: true, pid: status.pid ?? meta?.pid ?? null, logFile: meta?.logFile ?? null, ...status }
}

module.exports = { startDaemon, stopDaemon, daemonStatus, probeServer, pidFileOf, logFileOf }
