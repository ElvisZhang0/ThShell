/**
 * curl 下载进度的解析。
 *
 * curl 默认静默（`-fsSL`）不输出进度；给它加 `--progress-bar` 后，
 * 进度条写到 stderr，用 `\r` 反复刷新同一行，形如：
 *   `#####                         25.3%`
 * 一块 chunk 里可能带好几个快照（含半个百分比），所以：
 *   1. 取这一块里出现的所有百分比中最大的那个，当作最新进展；
 *      只取最后一行会被半截数字或重试刚冒头的低百分比骗到；
 *   2. 只往大报，避免重试时 curl 从 0 重来把界面进度条打回去；
 *   3. 节流（默认 1%）避免 \r 高频刷新把 IPC 通道刷爆。
 */
export function makeDownloadReporter(
  emit: (percent: number) => void,
  minStep = 1
): (chunk: string) => void {
  let last = -1
  return (chunk: string) => {
    // 一块里可能挤着好几个快照（\r 刷新），取其中最大的那个当作这一块的最新进展。
    // 不能只取最后一行：最后一行可能是半截数字，或重试后刚冒头的低百分比。
    const all = chunk.match(/\d{1,3}(?:\.\d+)?%/g)
    if (!all?.length) return
    let value = -1
    for (const m of all) value = Math.max(value, parseFloat(m))
    value = Math.min(100, Math.max(0, Math.floor(value)))
    if (value < last) return // 重试回到 0：不回退界面
    if (value - last < minStep && value < 100) return
    last = value
    emit(value)
  }
}

/**
 * 并行跑多个下载项，等全部收口再返回。取消异常原样穿透，普通失败聚合成一句话。
 * 用 allSettled 而不是 all：一个文件失败时另一个可能还在下载，必须等它结束
 * （否则它的 onStep 会在主流程已经进入回滚后继续冒出来）。
 */
export async function settleDownloads(jobs: Array<Promise<string>>): Promise<string> {
  const settled = await Promise.allSettled(jobs)
  const aborted = settled.find((r) => r.status === 'rejected')
  if (aborted?.status === 'rejected') throw aborted.reason
  return settled
    .filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled')
    .map((r) => r.value)
    .filter(Boolean)
    .join('；')
}

/** 给 curl 命令加进度条参数；保留静默模式，只是把 stderr 的进度打开 */
export function withProgress(curlCmd: string): string {
  // -fsSL 的 -s 会关掉进度条；--progress-bar 显式打开，并保留失败时报错
  return curlCmd.replace('curl -fsSL', 'curl -fL --progress-bar')
}

/**
 * SFTP 上传字节进度 → 百分比。和下载进度同一套口径：总量未知报 0，
 * 封顶 100（断点续传时已传字节可能略大于 stat 到的 size），不往回退由调用方的 reporter 保证。
 */
export function uploadPercent(sent: number, total: number): number {
  return total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0
}
