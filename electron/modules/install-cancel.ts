/**
 * 安装取消的公共异常。
 *
 * 为什么单独一个模块：安装器、SSH 执行层、IPC 层三处都要认这个异常，
 * 但又都不该互相依赖（ssh-manager 不认安装器，安装器不认主进程）。
 * 用一个只有异常类的小模块做中介，避免循环 import。
 *
 * 异常而不是布尔返回值：它要能从最里层的 SSH 通道一路穿透到安装器外层的
 * catch/回滚，中间任何一层都不该把它当成"命令执行失败"改写掉。
 */
export class InstallCanceled extends Error {
  constructor() {
    super('安装已取消')
    this.name = 'InstallCanceled'
  }
}

export function isInstallCanceled(err: unknown): err is InstallCanceled {
  return err instanceof InstallCanceled || (err instanceof Error && err.name === 'InstallCanceled')
}

/** exec 返回形状，和 metrics.ExecFn 保持一致，避免安装器反向依赖 ssh-manager */
export interface ExecOutcome {
  code: number
  stdout: string
  stderr: string
}

/** 流式执行：边收边发，下载进度靠它把 curl 的输出实时回传 */
export type StreamExecFn = (
  command: string,
  onChunk: (chunk: string) => void
) => Promise<ExecOutcome>

/**
 * 一次安装的可取消控制器。
 *
 * signal 给主流程的命令用；取消后 release() 换一条全新的 signal 给回滚 ——
 * 否则回滚命令会被同一个已 abort 的 signal 立刻掐断，半装状态留在服务器上。
 */
export class InstallController {
  private current = new AbortController()
  private released = false

  get signal(): AbortSignal {
    return this.current.signal
  }

  get canceled(): boolean {
    return this.released || this.current.signal.aborted
  }

  cancel(): void {
    this.current.abort()
  }

  /** 进入回滚阶段：换一条未中止的通道，让清理命令照常下发 */
  release(): void {
    this.released = true
    this.current = new AbortController()
  }
}
