import type { SFTPWrapper, FileEntry as SshFileEntry } from 'ssh2'
import fs from 'node:fs'
import path from 'node:path'
import type {
  DirDownloadResult,
  DirUploadResult,
  FileEntry,
  RemoteIdentity,
  TailContent,
  TransferProgress
} from '../types'
import { EDIT_MAX_BYTES } from '../types'
import { decodeText, encodeText, sniffEncoding, type DecodedText, type TextEncoding } from './text-guard'
import { clampLines, collectTail, emptyTail } from './log-tail'
import {
  dropPart,
  pipeFile,
  registerTask,
  TransferCanceled,
  TransferControl,
  unregisterTask
} from './transfer-task'

/** SFTP 路径永远用 /，不要用 node:path（Windows 上会给你拼出反斜杠） */
export function joinRemote(dir: string, name: string): string {
  if (dir === '/' || dir === '') return '/' + name
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`
}

export function parentRemote(remotePath: string): string {
  const normalized = remotePath.replace(/\/+$/, '')
  if (!normalized || normalized === '/') return '/'
  const idx = normalized.lastIndexOf('/')
  if (idx <= 0) return '/'
  return normalized.slice(0, idx)
}

/**
 * 权限位 → 9 位 rwx 串。
 *
 * setuid / setgid / sticky 落在三个 x 位上，ls 的写法是「有执行位用小写、没有用大写」
 * （`rwxr-xr-t`）。不能把它们当普通 x 抹平：`/tmp` 显示成 `rwxrwxrwx` 会让人以为
 * 谁都能删别人的文件，实际上有 sticky 挡着。
 */
export function permText(mode: number): string {
  const bits = mode & 0o7777
  const has = (v: number) => (bits & v) !== 0
  const trio = (r: number, w: number, x: number, special: number, ch: string) => {
    const ex = has(x)
    const xc = has(special) ? (ex ? ch : ch.toUpperCase()) : ex ? 'x' : '-'
    return (has(r) ? 'r' : '-') + (has(w) ? 'w' : '-') + xc
  }
  return (
    trio(0o400, 0o200, 0o100, 0o4000, 's') +
    trio(0o040, 0o020, 0o010, 0o2000, 's') +
    trio(0o004, 0o002, 0o001, 0o1000, 't')
  )
}

/**
 * 从 SFTP 的长格式里抠属主 / 属组名。
 *
 * `readdir` 会给一条 `-rw-r--r-- 1 root root 1234 Nov 10 12:00 name` 这样的串，
 * 前三列（类型+权限、链接数、属主、属组）里不会有空格，文件名里的空格从后面前才开始，
 * 所以按空白切前四个就够了 —— 不用自己去解析 `/etc/passwd`。
 * 有些服务器会回空长格式，那就退回数字 uid/gid。
 */
function splitLongname(longname?: string): { owner: string; group: string } {
  const t = (longname || '').trim().split(/\s+/)
  if (t.length >= 4 && /^[-dlcbsp]/i.test(t[0])) return { owner: t[2], group: t[3] }
  return { owner: '', group: '' }
}

/**
 * 这个条目对当前登录用户可写吗。
 *
 * 顺序不能反：other 位有写就是谁都能写，先判掉；root 不受权限位约束；
 * 剩下的按"属主 → 属组 → 其他"三档看对应的那一位。
 * 拿不到身份（老系统没有 `id`、exec 被禁）就返回 undefined，界面保持中性色 ——
 * 猜错方向比不标更糟：把能写的标红，人会以为要 sudo。
 */
function canWrite(
  mode: number,
  uid: number,
  gid: number,
  who?: RemoteIdentity
): boolean | undefined {
  if (!who) return undefined
  if (mode & 0o002) return true
  if (who.uid === 0) return true
  if (who.uid === uid) return (mode & 0o200) !== 0
  if (who.gids.includes(gid)) return (mode & 0o020) !== 0
  return false
}

function toEntry(dir: string, item: SshFileEntry, who?: RemoteIdentity): FileEntry {
  const name = item.filename
  const mode = item.attrs.mode ?? 0
  const uid = item.attrs.uid ?? -1
  const gid = item.attrs.gid ?? -1
  const names = splitLongname(item.longname)
  return {
    name,
    path: joinRemote(dir, name),
    isDir: item.attrs.isDirectory(),
    size: item.attrs.size,
    mtime: (item.attrs.mtime || 0) * 1000,
    mode,
    isSymlink: item.attrs.isSymbolicLink(),
    modeText: permText(mode),
    owner: names.owner || (uid >= 0 ? String(uid) : ''),
    group: names.group || (gid >= 0 ? String(gid) : ''),
    writable: canWrite(mode, uid, gid, who)
  }
}

export function listRemote(
  sftp: SFTPWrapper,
  remotePath: string,
  who?: RemoteIdentity
): Promise<FileEntry[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(remotePath, (err, list) => {
      if (err) return reject(new Error(translateSftpError(err, remotePath)))
      const entries = list.map((item) => toEntry(remotePath, item, who))
      entries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
        return a.name.localeCompare(b.name, 'zh-CN')
      })
      resolve(entries)
    })
  })
}

export function mkdirRemote(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(remotePath, (err) => (err ? reject(new Error(translateSftpError(err, remotePath))) : resolve()))
  })
}

export function renameRemote(sftp: SFTPWrapper, oldPath: string, newPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rename(oldPath, newPath, (err) =>
      err ? reject(new Error(translateSftpError(err, oldPath))) : resolve()
    )
  })
}

/** exec 回调用的最小形状，避免 sftp-service 反向依赖 ssh-manager */
type RemoteExec = (command: string) => Promise<{ code: number; stdout: string; stderr: string }>

/**
 * 有界并发闸门：SFTP 每条 unlink/rmdir 是一次网络往返，串行删大目录就是
 * 「文件数 × RTT」。8 路并发把往返重叠起来，又不至于把 SSH 通道压爆。
 * 只包住单条底层操作，不包递归调用 —— 否则子目录占着名额等子操作，会死锁。
 */
class Semaphore {
  private active = 0
  private waiters: Array<() => void> = []
  constructor(private readonly limit: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
    this.active++
    try {
      return await fn()
    } finally {
      this.active--
      this.waiters.shift()?.()
    }
  }
}

/**
 * 删除远端文件/目录，两条路径按可用性自动选：
 *   1. 目录：优先服务端 `rm -rf` —— 一条命令在服务器上本地跑完，几万文件也只是
 *      一次往返；exec 被禁、rm 被限或删到一半报权限错，都回退到路径 2。
 *      不先探测再删：探测也是一次往返，而且「能跑命令」不等于「能删这个路径」，
 *      直接试、失败就退更准也更省。
 *   2. 回退 SFTP 递归：rmdir 只删空目录，自己往下走一层，用闸门并发删叶子。
 *
 * 单文件不值得多一次 exec 往返，直接 unlink（本来就只是一次往返）。
 *
 * onProgress 是「被删掉的条目数」；回退路径按 80ms 节流上报，避免几千次 IPC
 * 把渲染进程冲垮。exec 路径一次完成，只报一次收尾计数。
 */
export async function removeRemote(
  sftp: SFTPWrapper,
  remotePath: string,
  isDir: boolean,
  onProgress?: (count: number) => void,
  exec?: RemoteExec
): Promise<void> {
  if (!isDir) {
    await unlinkOne(sftp, remotePath)
    onProgress?.(1)
    return
  }

  if (exec) {
    try {
      // -- 防路径以 - 开头被当参数；shellQuote 防空格/引号/$ 被 shell 展开
      const res = await exec(`rm -rf -- ${shellQuote(remotePath)}`)
      if (res.code === 0) {
        onProgress?.(1)
        return
      }
      // code 非 0：rm 被禁 / 权限不足 / 部分失败 —— 落到下面的并发递归接着删
    } catch {
      // exec 通道不可用（受限账号只开了 SFTP）—— 同样落到并发递归
    }
  }

  let removed = 0
  let lastReport = 0
  const tick = () => {
    removed++
    const now = Date.now()
    if (onProgress && now - lastReport >= 80) {
      lastReport = now
      onProgress(removed)
    }
  }
  await removeRemoteConcurrent(sftp, remotePath, tick, new Semaphore(8))
  // 收尾补一次，保证最终计数不是被节流丢掉的旧值
  if (onProgress) onProgress(removed)
}

function unlinkOne(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(remotePath, (err) =>
      err ? reject(new Error(translateSftpError(err, remotePath))) : resolve()
    )
  })
}

function rmdirOne(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rmdir(remotePath, (err) =>
      err ? reject(new Error(translateSftpError(err, remotePath))) : resolve()
    )
  })
}

async function removeRemoteConcurrent(
  sftp: SFTPWrapper,
  remotePath: string,
  tick: () => void,
  gate: Semaphore
): Promise<void> {
  const children = await gate.run(() => listRemote(sftp, remotePath))
  // 子树并发推进；每棵子目录内部再按自己的 children 并发，闸门管住全局在途数
  await Promise.all(
    children.map((child) =>
      (async () => {
        if (child.isDir && !child.isSymlink) {
          await removeRemoteConcurrent(sftp, child.path, tick, gate)
        } else {
          await gate.run(() => unlinkOne(sftp, child.path))
          tick()
        }
      })()
    )
  )
  await gate.run(() => rmdirOne(sftp, remotePath))
  tick()
}

export function readRemoteFile(
  sftp: SFTPWrapper,
  remotePath: string,
  maxBytes = EDIT_MAX_BYTES
): Promise<DecodedText> {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (statErr, stats) => {
      if (statErr) return reject(new Error(translateSftpError(statErr, remotePath)))
      if (stats.size > maxBytes) {
        return reject(new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)}MB，不支持内置编辑器打开`))
      }
      sftp.readFile(remotePath, (err, data) => {
        if (err) return reject(new Error(translateSftpError(err, remotePath)))
        // Buffer 解码前就判编码与二进制：转成字符串之后 NUL 就变成 U+FFFD，什么都看不出来了
        try {
          resolve(decodeText(data))
        } catch (decodeErr) {
          reject(decodeErr instanceof Error ? decodeErr : new Error(String(decodeErr)))
        }
      })
    })
  })
}

/** 按原编码写回：UTF-16 的配置文件被改成 UTF-8，读它的服务就整份乱码了 */
export function writeRemoteFile(
  sftp: SFTPWrapper,
  remotePath: string,
  content: string,
  encoding: TextEncoding = 'utf-8',
  bom = false
): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.writeFile(remotePath, encodeText(content, encoding, bom), (err) =>
      err ? reject(new Error(translateSftpError(err, remotePath))) : resolve()
    )
  })
}

/* ---------------- 日志尾部只读 ---------------- */

function sftpOpenRead(sftp: SFTPWrapper, remotePath: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    sftp.open(remotePath, 'r', (err, handle) => {
      if (err || !handle) {
        return reject(new Error(translateSftpError(err ?? new Error('无法打开文件'), remotePath)))
      }
      resolve(handle)
    })
  })
}

/**
 * 读 [start, start+length) 这一段。
 * 单次 `read` 返回的字节数可能少于请求（服务端分片返回），所以要循环读满；
 * 读到 0 字节说明文件比 stat 时短了（刚被轮转/截断），按实际读到的收工。
 */
async function sftpReadRange(
  sftp: SFTPWrapper,
  handle: Buffer,
  start: number,
  length: number
): Promise<Buffer> {
  const out = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const want = length - filled
    const got = await new Promise<number>((resolve, reject) => {
      sftp.read(handle, out, filled, want, start + filled, (err, bytesRead) => {
        if (err) return reject(err)
        resolve(bytesRead ?? 0)
      })
    })
    if (got <= 0) break
    filled += got
  }
  return filled === length ? out : out.subarray(0, filled)
}

/**
 * 只读远程文件末尾若干行 —— 日志在服务器上动辄几百 MB，
 * 整份读回来既慢又占内存，而运维要看的往往就是最后几十行。
 *
 * 不用 `createReadStream`：它的 end 是否含头含尾在实现里绕不清楚，
 * 用 `open` + 定位 `read` 反而最直白，也方便"不够就往前翻倍再读一次"。
 */
export async function readRemoteTail(
  sftp: SFTPWrapper,
  remotePath: string,
  lines?: number
): Promise<TailContent> {
  const stats = await new Promise<{ size: number }>((resolve, reject) => {
    sftp.stat(remotePath, (err, st) => {
      if (err) return reject(new Error(translateSftpError(err, remotePath)))
      resolve({ size: st.size })
    })
  })
  if (stats.size === 0) return emptyTail(0)

  const handle = await sftpOpenRead(sftp, remotePath)
  try {
    // 尾巴上没有 BOM，编码只能从文件头嗅
    const head = await sftpReadRange(sftp, handle, 0, Math.min(4, stats.size))
    const { encoding } = sniffEncoding(head)
    const slice = await collectTail(
      stats.size,
      clampLines(lines),
      (start, length) => sftpReadRange(sftp, handle, start, length),
      encoding
    )
    return { ...slice, size: stats.size, encoding }
  } finally {
    await new Promise<void>((resolve) => sftp.close(handle, () => resolve()))
  }
}

/* ---------------- 进度上报 ---------------- */

/** 上报节流间隔（毫秒）。10 次/秒肉眼已经连续，再密就是白烧 IPC。 */
const PROGRESS_INTERVAL = 100

export interface ReporterInit {
  sessionId: string
  direction: 'upload' | 'download'
  filename: string
  /** 源 / 目标完整路径：一路带到界面，完成后直接写进传输记录 */
  from: string
  to: string
  /** 目录传输（记录里标出来，界面能显示「文件夹」而不是猜） */
  dir?: boolean
  /** 已知总字节数；未知先给 0，等 step 回调补 */
  total: number
  /** 目录传输时的文件总数 */
  fileCount?: number
  /**
   * 外部指定的传输 id。镜像导入/导出在 docker save/load 阶段就要往底部
   * 挂一条进度，等真正开始 SFTP 时必须复用同一个 id，否则会出现两条。
   */
  transferId?: string
}

export interface Reporter {
  /** 传输 id：界面的暂停/继续/取消都拿它当句柄，必须和任务注册表里的一致 */
  readonly id: string
  setTotal(total: number): void
  /** 设置绝对已传字节（单文件 step 回调给的就是累计值） */
  progress(transferred: number, total?: number): void
  /** 累加字节（目录传输按文件累加） */
  add(bytes: number): void
  /** 完成一个文件（目录传输用） */
  countFile(): void
  /** 暂停/继续时立刻推一帧，不用等下一次节流窗口 */
  setPaused(paused: boolean): void
  finish(error?: string, canceled?: boolean): void
}

/**
 * 进度上报器。
 *
 * 直接转发 step 回调会出三个问题，这里一并解决：
 *   1. ssh2 每传一个 chunk（约 32KB）就回调一次，100MB 文件就是 3000+ 次 IPC，
 *      主进程和渲染进程都会被拖住 —— 按 100ms 节流。
 *   2. step 给的瞬时速度抖得没法看（网络本来就是脉冲式的），
 *      用两次上报之间的增量算速度再做指数平滑，读数才稳定 —— 而且平滑放在主进程做，
 *      渲染进程只管显示，避免两边各算一套导致数字对不上。
 *   3. 收尾时把 transferred 对齐到 total，否则进度条永远停在 99%。
 */
export function createReporter(
  init: ReporterInit,
  onProgress: (p: TransferProgress) => void
): Reporter {
  const transferId = init.transferId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const startedAt = Date.now()

  let total = init.total
  let transferred = 0
  let fileDone = 0
  let speed = 0
  let sampleAt = startedAt
  let sampleBytes = 0
  let lastEmitAt = 0
  let closed = false
  let paused = false

  function emit(done: boolean, error?: string, force = false, canceled?: boolean): void {
    if (closed) return
    const now = Date.now()
    if (!done && !force && now - lastEmitAt < PROGRESS_INTERVAL) return
    lastEmitAt = now

    // 暂停期间速度归零：留着上一次的读数会让人以为还在跑
    const dt = now - sampleAt
    if (dt > 0) {
      const instant = ((transferred - sampleBytes) / dt) * 1000
      // 首帧没有历史，直接采信；之后 0.65/0.35 平滑，既跟得上又不跳字
      speed = speed === 0 ? instant : speed * 0.65 + instant * 0.35
      sampleAt = now
      sampleBytes = transferred
    }

    onProgress({
      transferId,
      sessionId: init.sessionId,
      direction: init.direction,
      filename: init.filename,
      from: init.from,
      to: init.to,
      dir: init.dir,
      transferred,
      total,
      speed: paused ? 0 : Math.max(0, Math.round(speed)),
      elapsed: now - startedAt,
      fileCount: init.fileCount,
      fileDone: init.fileCount ? fileDone : undefined,
      paused,
      canceled,
      done,
      error
    })
    if (done) closed = true
  }

  return {
    id: transferId,
    setTotal(next: number) {
      if (next > 0) total = next
    },
    progress(bytes: number, nextTotal?: number) {
      if (nextTotal && nextTotal > 0) total = nextTotal
      transferred = bytes
      emit(false)
    },
    add(bytes: number) {
      transferred += bytes
      emit(false)
    },
    countFile() {
      fileDone++
    },
    setPaused(next: boolean) {
      paused = next
      // 强制推一帧：点下去按钮文字要立刻变，不能等 100ms 节流
      emit(false, undefined, true)
    },
    finish(error?: string, canceled?: boolean) {
      /*
       * 这里**不能**把 transferred 对齐到 total。
       *
       * total 是估算的分母（Compose 导出传的是镜像原始大小，实际落盘的是 gzip 后的包，
       * 差两三倍），对齐过去等于把估算值当成真实字节写进传输记录 —— 于是资源管理器里
       * 133 MB 的包，列表里显示 412 MB。进度条走满由界面按 done 直接给 100%，
       * 不需要在这里做假。
       */
      if (error || canceled) speed = 0
      paused = false
      emit(true, error, true, canceled)
    }
  }
}

function statRemote(sftp: SFTPWrapper, remotePath: string): Promise<{ size: number }> {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (err, stats) => (err ? reject(err) : resolve(stats)))
  })
}

/**
 * 一次传输的公共外壳：建上报器 → 建控制器 → 登记进注册表 → 收口。
 *
 * 收口这块最容易写漏：取消要落成"已取消"而不是"失败"，而且得先把半成品删掉，
 * 否则下次会以为能接着传、其实数据是断的。集中在这里写一次，四个入口都不用再操心。
 *
 * work 可以返回一句"部分失败"的提示（目录传输里个别文件没权限就走这条路），
 * 返回值会作为告警写进记录。
 */
async function runTask(
  init: ReporterInit,
  onProgress: (p: TransferProgress) => void,
  work: (ctx: { ctl: TransferControl; reporter: Reporter }) => Promise<string | void>,
  /** 出错时拿哪个远端路径去翻译（下载是源，上传是目标） */
  remoteForError: string
): Promise<void> {
  const reporter = createReporter(init, onProgress)
  // onChange 里引用 ctl：暂停/继续要立刻推一帧，等 100ms 节流的话按钮会有明显延迟
  const ctl = new TransferControl(reporter.id, () => reporter.setPaused(ctl.paused))
  registerTask(ctl)
  try {
    const warning = await work({ ctl, reporter })
    reporter.finish(warning || undefined)
  } catch (err) {
    if (err instanceof TransferCanceled) {
      reporter.finish(undefined, true)
      throw err
    }
    const message = translateSftpError(err as Error, remoteForError)
    reporter.finish(message)
    throw new Error(message)
  } finally {
    unregisterTask(reporter.id)
  }
}

export async function downloadRemote(
  sftp: SFTPWrapper,
  remotePath: string,
  localPath: string,
  onProgress: (p: TransferProgress) => void,
  sessionId: string,
  transferId?: string
): Promise<string> {
  fs.mkdirSync(path.dirname(localPath), { recursive: true })
  const filename = path.basename(remotePath)

  // 先 stat 一次：进度条第一帧就能显示总大小，而不是等第一个 chunk 到达。
  // 顺带也是续传的前提 —— 没有总大小就没法判断 .part 是不是已经传完了。
  let size = 0
  try {
    size = (await statRemote(sftp, remotePath)).size
  } catch {
    /* 拿不到就当未知：此时不做续传，老老实实从头传 */
  }

  await runTask(
    {
      sessionId,
      direction: 'download',
      filename,
      from: remotePath,
      to: localPath,
      total: size,
      transferId
    },
    onProgress,
    async ({ ctl, reporter }) => {
      let sent = 0
      try {
        await pipeFile({
          sftp,
          direction: 'download',
          from: remotePath,
          to: localPath,
          total: size,
          ctl,
          // 从 .part 的末尾接着传时，先把进度条摆到断点位置
          onResume: (start) => {
            sent = start
            reporter.progress(sent, size)
          },
          onBytes: (n) => {
            sent += n
            reporter.progress(sent, size)
          }
        })
      } catch (err) {
        // 取消 = 放弃：半成品留着只会让人误以为"下次还能续"
        if (err instanceof TransferCanceled) await dropPart('download', sftp, localPath)
        throw err
      }
    },
    remotePath
  )
  return localPath
}

export async function uploadLocal(
  sftp: SFTPWrapper,
  localPath: string,
  remotePath: string,
  onProgress: (p: TransferProgress) => void,
  sessionId: string,
  transferId?: string
): Promise<string> {
  const filename = path.basename(localPath)

  let size = 0
  try {
    size = fs.statSync(localPath).size
  } catch {
    /* 文件在选完之后被删掉了，交给流去报错 */
  }

  await runTask(
    {
      sessionId,
      direction: 'upload',
      filename,
      from: localPath,
      to: remotePath,
      total: size,
      transferId
    },
    onProgress,
    async ({ ctl, reporter }) => {
      let sent = 0
      try {
        await pipeFile({
          sftp,
          direction: 'upload',
          from: localPath,
          to: remotePath,
          total: size,
          ctl,
          onResume: (start) => {
            sent = start
            reporter.progress(sent, size)
          },
          onBytes: (n) => {
            sent += n
            reporter.progress(sent, size)
          }
        })
      } catch (err) {
        if (err instanceof TransferCanceled) await dropPart('upload', sftp, remotePath)
        throw err
      }
    },
    remotePath
  )
  return remotePath
}

interface ScannedFile {
  remote: string
  /** 相对根目录的路径，用 / 分隔 */
  rel: string
  size: number
}

interface ScanAcc {
  files: ScannedFile[]
  totalBytes: number
  skipped: number
}

/** Windows 不允许的字符，出现就要替换，否则 mkdir/write 直接 EINVAL */
function sanitizeSegment(name: string): string {
  if (process.platform !== 'win32') return name
  let out = name.replace(/[\\/:*?"<>|]/g, '_')
  // 结尾的点和空格会被资源管理器悄悄吞掉
  out = out.replace(/[. ]+$/, '')
  // 设备保留名
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i.test(out)) out = '_' + out
  return out || '_'
}

function toLocalPath(baseLocal: string, rel: string): string {
  const segments = rel.split('/').filter(Boolean).map(sanitizeSegment)
  return path.join(baseLocal, ...segments)
}

async function scanRemoteDir(
  sftp: SFTPWrapper,
  remoteDir: string,
  relBase: string,
  acc: ScanAcc,
  depth = 0
): Promise<void> {
  // 深度兜底：正常项目目录不会超过 24 层，超过基本是软链环
  if (depth > 24) {
    acc.skipped++
    return
  }
  let entries: FileEntry[]
  try {
    entries = await listRemote(sftp, remoteDir)
  } catch {
    // 单个子目录没权限就跳过，不要让整个任务失败
    acc.skipped++
    return
  }

  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name
    if (entry.isDir) {
      // 不跟随符号链接目录，否则 /proc 这类目录会无限递归
      if (entry.isSymlink) {
        acc.skipped++
        continue
      }
      await scanRemoteDir(sftp, entry.path, rel, acc, depth + 1)
    } else {
      acc.files.push({ remote: entry.path, rel, size: entry.size })
      acc.totalBytes += entry.size
    }
  }
}

/**
 * 目录递归下载。
 *
 * 分两趟：先完整扫描统计总字节数（进度条才有分母），再逐个 fastGet。
 * 单个文件失败不中断整体，收集到 failed 里最后统一报告 —— 大目录下载到
 * 第 300 个文件因为一个没权限的文件整体失败，体验太差。
 */
export async function downloadDirectory(
  sftp: SFTPWrapper,
  remotePath: string,
  localPath: string,
  onProgress: (p: TransferProgress) => void,
  sessionId: string
): Promise<DirDownloadResult> {
  const folderName = remotePath.replace(/\/+$/, '').split('/').pop() || 'download'

  const acc: ScanAcc = { files: [], totalBytes: 0, skipped: 0 }
  await scanRemoteDir(sftp, remotePath, '', acc)

  fs.mkdirSync(localPath, { recursive: true })

  const failed: { path: string; message: string }[] = []
  let downloaded = 0

  try {
    await runTask(
      {
        sessionId,
        direction: 'download',
        filename: `${folderName}（${acc.files.length} 个文件）`,
        from: remotePath,
        to: localPath,
        dir: true,
        total: Math.max(acc.totalBytes, 1),
        fileCount: acc.files.length
      },
      onProgress,
      async ({ ctl, reporter }) => {
        // batch = 前面那些文件已经计入的字节；当前文件的进度叠在它上面，
        // 这样一次目录传输在界面上是一条连续的进度条，而不是每个文件归零重来
        let batch = 0
        for (const file of acc.files) {
          // 暂停挡在"下一个文件"之前，取消直接抛出去
          await ctl.gate()
          const target = toLocalPath(localPath, file.rel)
          let cur = 0
          try {
            fs.mkdirSync(path.dirname(target), { recursive: true })
            await pipeFile({
              sftp,
              direction: 'download',
              from: file.remote,
              to: target,
              total: file.size,
              ctl,
              onResume: (start) => {
                cur = start
                reporter.progress(batch + cur)
              },
              onBytes: (n) => {
                cur += n
                reporter.progress(batch + cur)
              }
            })
            downloaded++
          } catch (err) {
            if (err instanceof TransferCanceled) {
              await dropPart('download', sftp, target)
              throw err
            }
            // 单个文件失败不中断整体 —— 大目录传到第 300 个因为一个没权限的文件
            // 整体作废，体验太差
            failed.push({ path: file.remote, message: translateSftpError(err as Error, file.remote) })
            // 失败的文件按整块推进，否则进度条会卡在半路再也不动
            cur = file.size
          }
          batch += cur
          reporter.progress(batch)
          reporter.countFile()
        }
        return failed.length ? `${failed.length} 个文件下载失败` : undefined
      },
      remotePath
    )
  } catch (err) {
    // 取消：已经传完的照实返回，不要当成失败往上抛 ——
    // 界面刚收到"已取消"，再弹一个红框说"下载失败"只会让人困惑
    if (err instanceof TransferCanceled) {
      return {
        total: acc.files.length,
        downloaded,
        failed,
        skipped: acc.skipped,
        bytes: acc.totalBytes,
        canceled: true
      }
    }
    throw err
  }

  return {
    total: acc.files.length,
    downloaded,
    failed,
    skipped: acc.skipped,
    bytes: acc.totalBytes
  }
}

/* ---------------- 目录上传 ---------------- */

interface LocalScanAcc {
  files: { src: string; rel: string; size: number }[]
  /** 所有子目录的相对路径。空目录没有文件，只能靠这份清单在远端补建 */
  dirs: string[]
  totalBytes: number
  skipped: number
}

function scanLocalDir(dir: string, relBase: string, acc: LocalScanAcc, depth = 0): void {
  if (depth > 24) {
    acc.skipped++
    return
  }
  let dirents: fs.Dirent[]
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    acc.skipped++
    return
  }
  for (const dirent of dirents) {
    const full = path.join(dir, dirent.name)
    const rel = relBase ? `${relBase}/${dirent.name}` : dirent.name

    let stat: fs.Stats
    try {
      // 跟随符号链接取大小；坏链直接跳过，不让整个上传失败
      stat = fs.statSync(full)
    } catch {
      acc.skipped++
      continue
    }

    if (stat.isDirectory()) {
      // 不跟随符号链接目录，否则指回上级的软链会让扫描原地打转
      if (dirent.isSymbolicLink()) {
        acc.skipped++
        continue
      }
      acc.dirs.push(rel)
      scanLocalDir(full, rel, acc, depth + 1)
    } else {
      acc.files.push({ src: full, rel, size: stat.size })
      acc.totalBytes += stat.size
    }
  }
}

/**
 * 逐级确保远程目录存在。
 * SFTP 的 mkdir 只建一层，且已存在时返回 code 4（和权限错误同一个码），
 * 所以先 stat 判断，再看情况 mkdir；created 缓存避免同一路径反复 stat。
 */
async function ensureRemoteDir(
  sftp: SFTPWrapper,
  dir: string,
  created: Set<string>
): Promise<void> {
  const segments = dir.split('/').filter(Boolean)
  let cursor = ''
  for (const segment of segments) {
    cursor += '/' + segment
    if (created.has(cursor)) continue
    try {
      await statRemote(sftp, cursor)
    } catch {
      try {
        await mkdirRemote(sftp, cursor)
      } catch {
        /* 并发下别人已经建好；真没权限的话后面的 fastPut 会报错 */
      }
    }
    created.add(cursor)
  }
}

/**
 * 目录递归上传 —— downloadDirectory 的反向操作。
 * 同样是两趟：先扫本地统计总字节（进度条要有分母），再逐个 fastPut。
 * 单个文件失败不中断，收进 failed 最后统一报告。
 */
export async function uploadDirectory(
  sftp: SFTPWrapper,
  localDir: string,
  remotePath: string,
  onProgress: (p: TransferProgress) => void,
  sessionId: string
): Promise<DirUploadResult> {
  const folderName = path.basename(localDir) || 'upload'
  const acc: LocalScanAcc = { files: [], dirs: [], totalBytes: 0, skipped: 0 }
  scanLocalDir(localDir, '', acc)

  const created = new Set<string>()
  const failed: { path: string; message: string }[] = []
  let uploaded = 0

  // 先把目标目录本身和所有子目录建出来：
  // 只靠上传前逐级 ensure 的话，空目录会被整个丢掉（本地有、远端没有），
  // 而且整个目录一个文件都没有时远端连根目录都不会建。
  try {
    await ensureRemoteDir(sftp, remotePath, created)
    for (const rel of acc.dirs) {
      await ensureRemoteDir(sftp, joinRemote(remotePath, rel), created)
    }
  } catch (err) {
    failed.push({ path: remotePath, message: translateSftpError(err as Error, remotePath) })
  }

  try {
    await runTask(
      {
        sessionId,
        direction: 'upload',
        filename: `${folderName}（${acc.files.length} 个文件）`,
        from: localDir,
        to: remotePath,
        dir: true,
        total: Math.max(acc.totalBytes, 1),
        fileCount: acc.files.length
      },
      onProgress,
      async ({ ctl, reporter }) => {
        let batch = 0
        for (const file of acc.files) {
          await ctl.gate()
          const remoteFile = joinRemote(remotePath, file.rel)
          let cur = 0
          try {
            await ensureRemoteDir(sftp, path.posix.dirname(remoteFile), created)
            await pipeFile({
              sftp,
              direction: 'upload',
              from: file.src,
              to: remoteFile,
              total: file.size,
              ctl,
              onResume: (start) => {
                cur = start
                reporter.progress(batch + cur)
              },
              onBytes: (n) => {
                cur += n
                reporter.progress(batch + cur)
              }
            })
            uploaded++
          } catch (err) {
            if (err instanceof TransferCanceled) {
              await dropPart('upload', sftp, remoteFile)
              throw err
            }
            failed.push({ path: file.src, message: translateSftpError(err as Error, remoteFile) })
            cur = file.size
          }
          batch += cur
          reporter.progress(batch)
          reporter.countFile()
        }
        return failed.length ? `${failed.length} 个文件上传失败` : undefined
      },
      remotePath
    )
  } catch (err) {
    if (err instanceof TransferCanceled) {
      return {
        total: acc.files.length,
        uploaded,
        failed,
        skipped: acc.skipped,
        bytes: acc.totalBytes,
        canceled: true
      }
    }
    throw err
  }

  return {
    total: acc.files.length,
    uploaded,
    failed,
    skipped: acc.skipped,
    bytes: acc.totalBytes
  }
}

function translateSftpError(err: NodeJS.ErrnoException & { code?: number }, remotePath: string): string {
  const msg = err?.message ?? String(err)
  if (/No such file/i.test(msg)) return `路径不存在：${remotePath}`
  if (/Permission denied/i.test(msg)) return `权限不足：${remotePath}`
  if (/Failure/i.test(msg)) return `操作失败（可能是权限或路径问题）：${remotePath}`
  return msg
}

/* ---------------- 写权限探测 ---------------- */

/**
 * 把任意字符串塞进单引号里，唯一安全的转义方式：
 * 单引号内的字符串不做任何展开，遇到字面量 ' 就断开、转义、再接回去（'\''）。
 * 路径里带空格、$、`、; 都不会出问题。
 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 远程文件当前登录用户能不能写 —— 决定「保存」按钮是否可用、编辑器是否只读。
 *
 * 为什么不让渲染层用 mode 位自己算：
 *   mode 只说明"属主/属组/其他人"各自的权限位，要判断当前用户还得知道 uid/gid、
 *   所属附加组，而且 root、ACL、只读挂载（有 w 位但 FS 是 ro）这几种例外全靠猜。
 *   直接让服务器自己回答 `test -w`，一次往返把所有情况覆盖掉，结论和真正写入时一致。
 *
 * 注意：`test -w` 只反映"此刻能不能写"，不排除保存瞬间被别人改了属主/挂载变 ro。
 * 所以写失败的分支仍要保留，不能拿这个探测结果当保险。
 */
export async function checkRemoteWritable(
  run: (command: string) => Promise<{ stdout: string; stderr: string; code: number }>,
  remotePath: string
): Promise<boolean> {
  // 不用 test 的退出码（ssh2 的 exit code 有时拿不到 0/1 之外的语义），
  // 直接把结果打到 stdout，肉眼可查也最好解析
  const res = await run(`test -w ${shellQuote(remotePath)} && echo WRITABLE || echo READONLY`)
  return res.stdout.trim().split('\n').pop() === 'WRITABLE'
}


/* ---------------- 二进制读取（办公文档预览用） ---------------- */

/** 预览上限：docx/xlsx 一般几百 KB，50MB 足够，再大传 base64 给渲染进程会把内存顶爆 */
export const MAX_PREVIEW_BYTES = 50 * 1024 * 1024

/**
 * 读远程文件原始字节，返回 base64。
 * 为什么不用 readRemoteFile：那个会做 UTF-8 解码 + 二进制拦截，
 * docx/xlsx 是 zip 包，解码即毁。
 */
export function readRemoteBinary(
  sftp: SFTPWrapper,
  remotePath: string,
  maxBytes = MAX_PREVIEW_BYTES
): Promise<{ base64: string; size: number }> {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (statErr, stats) => {
      if (statErr) return reject(new Error(translateSftpError(statErr, remotePath)))
      if (stats.size > maxBytes) {
        return reject(
          new Error(`文件 ${Math.round(stats.size / 1024 / 1024)}MB，超过预览上限 ${Math.round(maxBytes / 1024 / 1024)}MB`)
        )
      }
      sftp.readFile(remotePath, (err, data) => {
        if (err) return reject(new Error(translateSftpError(err, remotePath)))
        resolve({ base64: data.toString('base64'), size: data.length })
      })
    })
  })
}
