/**
 * Docker 镜像导入/导出的**流式**通道。
 *
 * 为什么不再用远程 /tmp：
 *   导出原本是 `docker save -o /tmp/x.tar` 再 SFTP 下载，导入是上传到 /tmp 再
 *   `docker load -i`。小分区的机器一个稍微大点的镜像就直接 No space left，
 *   而且并发几个任务时空间需求是叠加的。现在改成：
 *     导出：docker save 的 stdout → 本地 <目标>.part → 改名
 *     导入：本地 tar → docker load 的 stdin
 *   远程 0 临时文件，也就没有"失败后清理残留"这回事了。
 *
 * 两条都不能走 SshManager.exec()：它把 stdout 按 UTF-8 解码成字符串，
 * tar 是任意字节，过一遍解码就废了。必须拿原始 ClientChannel 按 Buffer 处理。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { StringDecoder } from 'node:string_decoder'
import { pipeline } from 'node:stream/promises'
import type { ClientChannel } from 'ssh2'
import type { TransferProgress } from '../types'
import {
  createReporter,
  type Reporter,
  type ReporterInit
} from './sftp-service'
import {
  registerTask,
  TransferCanceled,
  TransferControl,
  unregisterTask
} from './transfer-task'

export interface ImageStreamInit {
  sessionId: string
  transferId: string
  /** 进行中显示的名字（"正在导出镜像 xxx…"） */
  filename: string
  /** done 帧显示的名字（"已导出镜像 xxx"） */
  doneLabel: string
  from: string
  to: string
  direction: 'upload' | 'download'
  /** 预估总字节数；0 表示未知（进度条不显示百分比，但速度正常） */
  total: number
  /** 本地 tar 路径 */
  localPath: string
  /** 远端命令（save 写 stdout / load 读 stdin） */
  command: string
  openExec: (sessionId: string, command: string) => Promise<ClientChannel>
  onProgress: (p: TransferProgress) => void
}

interface ExecCapture {
  stdout: string
  stderr: string
  code: number
  /** 等通道真正关闭，确保 exit code 已经拿到 */
  closed: Promise<void>
}

/** stderr 永远单独收集：docker save 的 stderr 一旦混进 stdout 就会破坏 tar */
function capture(channel: ClientChannel, collectStdout: boolean): ExecCapture {
  const outDecoder = new StringDecoder('utf8')
  const errDecoder = new StringDecoder('utf8')
  const cap: ExecCapture = { stdout: '', stderr: '', code: 0, closed: Promise.resolve() }
  channel.on('data', (chunk: Buffer) => {
    if (collectStdout) cap.stdout += outDecoder.write(chunk)
  })
  channel.stderr.on('data', (chunk: Buffer) => {
    cap.stderr += errDecoder.write(chunk)
  })
  channel.on('exit', (code: number) => {
    cap.code = code ?? 0
  })
  cap.closed = new Promise<void>((resolve) => {
    channel.on('close', () => {
      cap.stdout += outDecoder.end()
      cap.stderr += errDecoder.end()
      resolve()
    })
    // 通道自己报错时也要让 closed 落地，否则另一侧的 pipeline 失败会把这里挂死
    channel.on('error', () => resolve())
  })
  return cap
}

function imageError(action: string, cap: ExecCapture): string {
  return cap.stderr.trim() || cap.stdout.trim() || `${action} 失败（退出码 ${cap.code}）`
}

/**
 * 和 sftp-service.runTask 同一套外壳：建 reporter → 建控制器 → 登记 → 收口。
 * 取消必须落成"已取消"而不是"失败"，收口集中写一次，两条流不会漏。
 */
async function runImageStream<T>(
  init: ImageStreamInit,
  work: (ctx: { ctl: TransferControl; reporter: Reporter }) => Promise<T>
): Promise<T> {
  const initProgress: ReporterInit = {
    sessionId: init.sessionId,
    direction: init.direction,
    filename: init.filename,
    from: init.from,
    to: init.to,
    total: init.total,
    transferId: init.transferId
  }
  const reporter = createReporter(initProgress, (p) => {
    // 传输记录里留"已导出/已导入镜像 xxx"，进行中才显示"正在…"
    init.onProgress({ ...p, filename: p.done ? init.doneLabel : init.filename })
  })
  const ctl = new TransferControl(reporter.id, () => reporter.setPaused(ctl.paused))
  registerTask(ctl)
  try {
    const result = await work({ ctl, reporter })
    reporter.finish()
    return result
  } catch (err) {
    // pipeline 会把 destroy(TransferCanceled) 包在 cause 里，和 pipeFile 一样认三层
    const reason = err as Error & { cause?: unknown }
    const canceled =
      ctl.canceled ||
      err instanceof TransferCanceled ||
      reason?.cause instanceof TransferCanceled
    if (canceled) {
      reporter.finish(undefined, true)
      throw err instanceof TransferCanceled ? err : new TransferCanceled()
    }
    const message = err instanceof Error ? err.message : String(err)
    reporter.finish(message)
    throw new Error(message)
  } finally {
    unregisterTask(reporter.id)
  }
}

/**
 * 一边收 docker save 的 stdout 一边写本地 <目标>.part，全部成功才改名。
 * 中途取消/磁盘满都只删 .part，不会留下一个看着完整其实截断的 tar。
 */
export async function exportImageStream(init: ImageStreamInit): Promise<void> {
  await runImageStream(init, async ({ ctl, reporter }) => {
    let channel: ClientChannel | undefined
    let part = ''
    try {
      channel = await init.openExec(init.sessionId, init.command)
      const cap = capture(channel, false)
      channel.on('data', (chunk: Buffer) => reporter.add(chunk.length))

      fs.mkdirSync(path.dirname(init.localPath), { recursive: true })
      part = `${init.localPath}.part`
      const sink = fs.createWriteStream(part)
      ctl.attach(channel, sink)
      const writing = pipeline(channel, sink)
      try {
        await Promise.all([writing, cap.closed])
      } catch (err) {
        // 本地写失败时远端还在往外吐字节，必须关掉通道让 closed 落地
        channel.destroy()
        await Promise.allSettled([writing, cap.closed])
        throw err
      } finally {
        ctl.detach()
      }
      if (cap.code !== 0) throw new Error(imageError('docker save', cap))
      fs.renameSync(part, init.localPath)
    } catch (err) {
      if (part) fs.rmSync(part, { force: true })
      throw err
    } finally {
      channel?.destroy()
    }
  })
}

/**
 * 本地 tar 直接喂给 `docker load` 的 stdin。
 * 本地文件只读，不产生任何半成品；返回的 stdout 是 "Loaded image: ..."。
 */
export async function importImageStream(init: ImageStreamInit): Promise<string> {
  return runImageStream(init, async ({ ctl, reporter }) => {
    const channel = await init.openExec(init.sessionId, init.command)
    const cap = capture(channel, true)
    const src = fs.createReadStream(init.localPath, { highWaterMark: 64 * 1024 })
    src.on('data', (chunk: Buffer) => reporter.add(chunk.length))

    ctl.attach(src, channel)
    const uploading = pipeline(src, channel)
    try {
      await Promise.all([uploading, cap.closed])
    } catch (err) {
      // 本地读失败（文件被删 / 没权限）时远端还在等 stdin，关掉它
      channel.destroy()
      await Promise.allSettled([uploading, cap.closed])
      throw err
    } finally {
      ctl.detach()
      channel.destroy()
    }
    if (cap.code !== 0) throw new Error(imageError('docker load', cap))
    return cap.stdout.trim()
  })
}

/* ---------------- 归档嗅探：这是镜像包还是 Compose 项目包 ---------------- */

/** docker save 的顶层条目：新格式 manifest.json，老格式 repositories，containerd 存储是 OCI */
const IMAGE_ENTRY = /(^|\/)(manifest\.json|repositories|oci-layout|index\.json)$/
/** Compose 导出包的顶层条目（见 compose-export.ts 的目录结构） */
const COMPOSE_ENTRY = /(^|\/)(MANIFEST\.json|restore\.sh|images\.tar)$|^\.?\/?files(\/|$)/

/** 顺着 tar 的头块走，只取前几个条目名；遇到第一个大文件就停（镜像层有几个 G，不往下翻） */
function tarEntryNames(buf: Buffer): string[] {
  const names: string[] = []
  let off = 0
  while (names.length < 4 && off + 512 <= buf.length) {
    const name = buf.toString('utf8', off, off + 100).replace(/\0[\s\S]*$/, '').trim()
    if (!name) break
    names.push(name)
    // size 在头块的 124..136，八进制 11 位；用它的位置推算下一个头块
    const raw = buf.toString('ascii', off + 124, off + 136).replace(/\0[\s\S]*$/, '').trim()
    const size = parseInt(raw, 8)
    if (!Number.isFinite(size) || size < 0) break
    off += 512 + Math.ceil(size / 512) * 512
  }
  return names
}

/**
 * 看一眼文件头部，判断是 `docker save` 的镜像归档还是 ThShell 导出的 Compose 项目包。
 *
 * 两者都是 .tar / .tar.gz，用户在「导入镜像」里很容易选错；错了以后 docker load 只会抛
 * `open /var/lib/docker/tmp/docker-import-xxx/files: no such file or directory`——
 * 一句英文，完全看不出是「选错文件」。
 *
 * 只读前 16KB：gzip 用 Z_SYNC_FLUSH 解，输入被截断也不报错，够看清目录结构，
 * 不会为了判断格式把几百 MB 读进来。判不准一律 unknown，交给 docker load 自己报错，
 * 免得拦错别的归档。
 */
export function inspectImageArchive(file: string): 'image' | 'compose' | 'unknown' {
  let fd = -1
  try {
    fd = fs.openSync(file, 'r')
    const raw = Buffer.alloc(16 * 1024)
    const n = fs.readSync(fd, raw, 0, raw.length, 0)
    if (n <= 0) return 'unknown'
    let head: Buffer = raw.subarray(0, n)
    if (head.length > 2 && head[0] === 0x1f && head[1] === 0x8b) {
      try {
        head = zlib.gunzipSync(head, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
      } catch {
        return 'unknown'
      }
    }
    const names = tarEntryNames(head)
    if (!names.length) return 'unknown'
    if (names.some((x) => COMPOSE_ENTRY.test(x))) return 'compose'
    if (names.some((x) => IMAGE_ENTRY.test(x))) return 'image'
    return 'unknown'
  } catch {
    return 'unknown'
  } finally {
    if (fd >= 0) fs.closeSync(fd)
  }
}
