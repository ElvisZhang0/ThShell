import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { Duplex, PassThrough } from 'node:stream'
import path from 'node:path'
import fs from 'node:fs'
import type { ClientChannel } from 'ssh2'
import type { ExecResult } from '../types'

/**
 * 本地命令执行通道 —— 让「本地终端」的 Docker 页签复用远端那一整套命令。
 *
 * docker.ts 里的命令全是 POSIX shell 语法（export / command -v / 2>\/dev\/null /
 * $() / || true / ; 串联），PowerShell / cmd 解释不了。所以本地也必须找一个 POSIX
 * shell 来跑，而不是用本地终端自己那个 pwsh —— 那是为了交互观感，跟命令解释是两回事。
 *
 * 三个入口对齐 ssh-manager 的三个方法，这样 dock() 只要按 sessionId 分流，
 * docker.ts / image-stream.ts 一行都不用改：
 *   execLocal        ↔ ssh.exec         一次性聚合
 *   execLocalFollow  ↔ ssh.execFollow   长连接输出（docker logs -f）
 *   openLocalExec    ↔ ssh.openExec     双向字节流（镜像导入导出 / registry push）
 */

let cachedShell: string | undefined

/**
 * 找一个能解释 POSIX 命令的 shell。
 *
 * Windows 上不能抓 System32 / WindowsApps 里的 bash.exe —— 那是 WSL 的入口，
 * 会把命令丢进 WSL，而 Docker Desktop 的 docker.exe 在 Windows 侧，行为跟预期不符。
 * 真正在 PATH 里的 Git Bash 才能直接调到 docker.exe（本机验证过）。
 *
 * 查找顺序（越靠前越准）：
 *   1. PATH 里的 bash.exe（排除 WSL 入口）
 *   2. 从 PATH 里的 git.exe 反推 —— 很多人把 Git 装在 D 盘等非默认位置，
 *      where bash 只剩 WSL 入口，但装了 Git 就一定有 git.exe 在 PATH，
 *      从它的目录往上找 bin/bash.exe 最稳（真机踩过：D:\Program Files\Git）
 *   3. 注册表 GitForWindows\InstallPath
 *   4. 所有盘符的默认安装路径（前面都没命中时的兜底）
 */
function findPosixShell(): string {
  if (cachedShell !== undefined) return cachedShell
  if (process.platform !== 'win32') {
    cachedShell = '/bin/sh'
    return cachedShell
  }

  const isWslStub = (p: string) =>
    /\\Windows\\System32\\/i.test(p) || /\\WindowsApps\\/i.test(p)

  // 1. PATH 里直接的 bash.exe
  try {
    const out = execFileSync('where.exe', ['bash.exe'], {
      encoding: 'utf8',
      windowsHide: true
    })
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim()
      if (!p || isWslStub(p)) continue
      if (fs.existsSync(p)) return (cachedShell = p)
    }
  } catch {
    // PATH 里只有 WSL bash 或干脆没有，继续往下找
  }

  // 2. 从 git.exe 反推（覆盖自定义安装盘符）
  try {
    const out = execFileSync('where.exe', ['git.exe'], {
      encoding: 'utf8',
      windowsHide: true
    })
    for (const line of out.split(/\r?\n/)) {
      const git = line.trim()
      if (!git || !fs.existsSync(git)) continue
      const dir = path.dirname(git)
      const candidates = [
        path.join(dir, '..', 'bin', 'bash.exe'),       // <Git>\cmd\git.exe
        path.join(dir, 'bash.exe'),                    // <Git>\bin\git.exe
        path.join(dir, '..', 'usr', 'bin', 'bash.exe') // msys 布局兜底
      ]
      for (const c of candidates) {
        const p = path.resolve(c)
        if (fs.existsSync(p)) return (cachedShell = p)
      }
    }
  } catch {
    // git.exe 也不在 PATH，继续注册表 / 盘符扫描
  }

  // 3. 注册表（Git 官方安装器会写 InstallPath）
  for (const hive of ['HKLM', 'HKCU']) {
    for (const suffix of ['', '/reg:64']) {
      try {
        const out = execFileSync(
          'reg.exe',
          ['query', `${hive}\\SOFTWARE\\GitForWindows`, '/v', 'InstallPath', ...(suffix ? [suffix] : [])],
          { encoding: 'utf8', windowsHide: true }
        )
        const m = out.match(/InstallPath\s+REG_SZ\s+(.+)/i)
        if (m) {
          const p = path.join(m[1].trim(), 'bin', 'bash.exe')
          if (fs.existsSync(p)) return (cachedShell = p)
        }
      } catch {
        // 这个 hive/视图没写注册表，正常
      }
    }
  }

  // 4. 全盘符默认路径兜底
  const fixed = [
    path.join(process.env.ProgramFiles || '', 'Git', 'bin', 'bash.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Git', 'bin', 'bash.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe')
  ]
  for (let code = 65; code <= 90; code++) {
    const drive = String.fromCharCode(code)
    fixed.push(path.join(`${drive}:\\`, 'Program Files', 'Git', 'bin', 'bash.exe'))
    fixed.push(path.join(`${drive}:\\`, 'Program Files (x86)', 'Git', 'bin', 'bash.exe'))
  }
  for (const p of fixed) {
    if (p && fs.existsSync(p)) return (cachedShell = p)
  }

  throw new Error(
    '本地 Docker 管理需要 Git Bash 来解释命令，但没有找到。如果已经装了 Git，请重启应用再试；否则请先安装 Git for Windows。'
  )
}

/** DockerPanel 首屏用：本地有没有 POSIX shell，决定要不要给安装 Git 的引导 */
export function hasLocalShellSupport(): boolean {
  try {
    findPosixShell()
    return true
  } catch {
    return false
  }
}

/** 一次性执行，返回值和 ssh.exec 的 ExecResult 完全一致 */
export function execLocal(command: string, signal?: AbortSignal): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('已取消'))
      return
    }
    let shell: string
    try {
      shell = findPosixShell()
    } catch (e) {
      reject(e)
      return
    }
    const child = spawn(shell, ['-c', command], { windowsHide: true })
    let stdout = ''
    let stderr = ''
    const outDec = new StringDecoder('utf8')
    const errDec = new StringDecoder('utf8')
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += outDec.write(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += errDec.write(chunk)
    })
    let settled = false
    const aborted = () => {
      if (!settled) {
        settled = true
        child.kill()
      }
    }
    signal?.addEventListener('abort', aborted, { once: true })
    child.on('error', (e) => {
      if (!settled) {
        settled = true
        reject(e)
      }
    })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', aborted)
      if (settled) {
        if (signal?.aborted) reject(new Error('已取消'))
        return
      }
      settled = true
      resolve({
        code: code ?? 0,
        stdout: stdout + outDec.end(),
        stderr: stderr + errDec.end()
      })
    })
  })
}

/**
 * 长连接输出（docker logs -f）。数据一块一块推，退出时 flush 解码器残行。
 * 返回 stop() 主动掐断，语义对齐 ssh.execFollow。
 */
export function execLocalFollow(
  command: string,
  onData: (text: string) => void,
  onEnd: (info: { code: number; error?: string }) => void
): { stop: () => void } {
  let closed = false
  let child: ChildProcess
  try {
    child = spawn(findPosixShell(), ['-c', command], { windowsHide: true })
  } catch (e) {
    onEnd({ code: -1, error: e instanceof Error ? e.message : String(e) })
    return { stop: () => {} }
  }
  const dec = new StringDecoder('utf8')
  let code = 0
  child.stdout.on('data', (chunk: Buffer) => {
    if (closed) return
    const text = dec.write(chunk)
    if (text) onData(text)
  })
  child.stderr.on('data', (chunk: Buffer) => {
    if (closed) return
    const text = dec.write(chunk)
    if (text) onData(text)
  })
  child.on('exit', (c) => {
    code = c ?? 0
  })
  const finish = (error?: string) => {
    if (closed) return
    closed = true
    const tail = dec.end()
    if (tail) onData(tail)
    onEnd({ code, error })
  }
  child.on('close', () => finish())
  child.on('error', (e) => finish(e.message))
  return {
    stop: () => {
      if (closed) return
      closed = true
      child.kill()
    }
  }
}

/**
 * 流式执行（安装器解析 curl 进度条用）：边收边回调，结束时返回聚合结果。
 * 对齐 ssh.execStream 的行为，让 installDocker 的 execStream 在本地也能画出进度。
 */
export function execLocalStream(
  command: string,
  onChunk: (chunk: string) => void,
  signal?: AbortSignal
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('已取消'))
      return
    }
    let shell: string
    try {
      shell = findPosixShell()
    } catch (e) {
      reject(e)
      return
    }
    const child = spawn(shell, ['-c', command], { windowsHide: true })
    let stdout = ''
    let stderr = ''
    const outDec = new StringDecoder('utf8')
    const errDec = new StringDecoder('utf8')
    child.stdout.on('data', (chunk: Buffer) => {
      const text = outDec.write(chunk)
      stdout += text
      if (text) onChunk(text)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      const text = errDec.write(chunk)
      stderr += text
      if (text) onChunk(text)
    })
    let settled = false
    const aborted = () => {
      if (!settled) {
        settled = true
        child.kill()
      }
    }
    signal?.addEventListener('abort', aborted, { once: true })
    child.on('error', (e) => {
      if (!settled) {
        settled = true
        reject(e)
      }
    })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', aborted)
      if (settled) {
        if (signal?.aborted) reject(new Error('已取消'))
        return
      }
      settled = true
      const tailOut = outDec.end()
      const tailErr = errDec.end()
      if (tailOut) onChunk(tailOut)
      if (tailErr) onChunk(tailErr)
      resolve({
        code: code ?? 0,
        stdout: stdout + tailOut,
        stderr: stderr + tailErr
      })
    })
  })
}

/**
 * 把一个本机子进程包成 ssh2 ClientChannel 的样子给 image-stream 用。
 *
 * image-stream 依赖的契约：可读侧是 stdout（docker save 的 tar 字节）、可写侧进 stdin
 * （docker load）、stderr 单独一条流（不能混进 tar）、exit/close/error 事件、destroy()。
 * 用 Duplex 正好一一对应，字节流不经过任何解码。
 */
class LocalExecChannel extends Duplex {
  readonly stderr = new PassThrough()
  private child: ChildProcess

  constructor(command: string) {
    super()
    this.child = spawn(findPosixShell(), ['-c', command], { windowsHide: true })
    this.child.stdout.on('data', (chunk: Buffer) => {
      if (!this.push(chunk)) this.child.stdout.pause()
    })
    this.child.stdout.on('end', () => this.push(null))
    this.child.stderr.pipe(this.stderr)
    this.child.on('exit', (code) => this.emit('exit', code ?? 0))
    this.child.on('close', () => this.emit('close'))
    this.child.on('error', (e) => this.emit('error', e))
  }

  _read(): void {
    this.child.stdout.resume()
  }

  _write(
    chunk: Buffer,
    _enc: BufferEncoding,
    cb: (error?: Error | null) => void
  ): void {
    if (this.child.stdin.write(chunk)) cb()
    else this.child.stdin.once('drain', () => cb())
  }

  _final(cb: (error?: Error | null) => void): void {
    this.child.stdin.end()
    cb()
  }

  _destroy(err: Error | null, cb: (error?: Error | null) => void): void {
    if (!this.child.killed) this.child.kill()
    cb(err)
  }
}

/** 双向字节流，返回值和 ssh.openExec 的 ClientChannel 一致 */
export function openLocalExec(command: string): Promise<ClientChannel> {
  // 构造即 spawn；findPosixShell 抛错时转成 Promise rejection，交给 register 统一提示
  try {
    return Promise.resolve(new LocalExecChannel(command) as unknown as ClientChannel)
  } catch (e) {
    return Promise.reject(e)
  }
}
