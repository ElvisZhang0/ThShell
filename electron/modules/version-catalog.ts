/**
 * 版本目录：告诉用户「内置版本」和「能查到的最新版本」各是多少。
 *
 * 只查版本、不下载二进制、不改安装逻辑——装什么由安装器决定，这里只提供信息。
 *
 * 三条硬规矩：
 * 1. 内置版本一律读 manifest，绝不在代码里写死（否则升级内置包后界面还显示旧号）；
 * 2. 联网查询必须带超时，离线/超时就返回空的最新版 + 明确标注来源，绝不让界面转圈或报错；
 * 3. 查到的结果缓存一段时间，避免每次开弹窗都打网络（国内源慢，一次几秒）。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { app } from 'electron'
import type {
  BundledInventory,
  BundledVersionGroup,
  ComponentVersion,
  VersionCatalog
} from '../types'

/** 网络超时（毫秒）——国内源慢但不能让用户等太久 */
const FETCH_TIMEOUT = 8000
/** 缓存有效期（毫秒），半小时内不重复查 */
const CACHE_TTL = 30 * 60 * 1000

let cached: { at: number; value: VersionCatalog } | null = null

/** 内置包根目录，解析方式和 docker-installer 保持一致 */
function bundledDir(name: string): string {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, name)]
    : [path.resolve(app.getAppPath(), 'resources', name), path.resolve(process.cwd(), 'resources', name)]
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir
  }
  return candidates[0]
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

/** Docker 内置版本：manifest 按架构各写各的，取 default 里第一个架构的 docker.version */
export function dockerBundledVersion(): string {
  const m = readJson(path.join(bundledDir('docker-bin'), 'manifest.json'))
  const archs = m?.archs as Record<string, { docker?: { version?: string } }> | undefined
  const def = (m?.default as string[] | undefined)?.[0]
  return (def && archs?.[def]?.docker?.version) || ''
}

/**
 * 「关于」弹窗：随安装包内置的全部组件版本，一律读 manifest，绝不写死。
 * 当前内置组件只有 Docker（引擎 + Compose）。
 * 读不到/解析不了的项直接跳过，界面不会因为一个坏 manifest 就整块空白。
 */
export function bundledInventory(): BundledInventory {
  const groups: BundledVersionGroup[] = []

  // Docker：manifest 按架构各记一份，取默认架构（x64）那份
  const dm = readJson(path.join(bundledDir('docker-bin'), 'manifest.json'))
  const darchs = dm?.archs as
    | Record<string, { docker?: { version?: string }; compose?: { version?: string } }>
    | undefined
  const darch = (dm?.default as string[] | undefined)?.[0]
  const d = darch ? darchs?.[darch] : undefined
  const dockerItems: { name: string; version: string }[] = []
  if (d?.docker?.version) dockerItems.push({ name: 'Docker Engine', version: d.docker.version })
  if (d?.compose?.version) dockerItems.push({ name: 'Docker Compose', version: d.compose.version })
  if (dockerItems.length) groups.push({ label: 'Docker', items: dockerItems })

  return {
    groups,
    note: '以上为随安装包内置的版本，离线可用；与最新版本对比见安装页的版本信息。'
  }
}

/** 带超时的 GET，失败/超时返回空串，绝不抛出 */
async function getText(url: string): Promise<string> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT)
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' })
    if (!res.ok) return ''
    return await res.text()
  } catch {
    return ''
  } finally {
    clearTimeout(timer)
  }
}

/** 从镜像站目录页解析最新 Docker tag，形如 docker-29.10.1.tgz */
export function parseDockerLatest(text: string, archDir: string): string {
  const re = new RegExp(`docker-(\\d+\\.\\d+\\.\\d+)\\.tgz`, 'g')
  const all = [...text.matchAll(re)].map((m) => m[1])
  if (!all.length) return ''
  // 语义化排序：数字段逐个比，避免 29.9 > 29.10 的字符串序错误
  all.sort((a, b) => {
    const x = a.split('.').map(Number)
    const y = b.split('.').map(Number)
    for (let i = 0; i < 3; i++) {
      if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0)
    }
    return 0
  })
  void archDir // 保留参数：不同架构目录不同，解析逻辑一致
  return all[all.length - 1]
}

/** 查最新版本（带缓存）。离线时 latest 为空、origin 标注清楚 */
export async function loadVersionCatalog(force = false): Promise<VersionCatalog> {
  const now = Date.now()
  if (!force && cached && now - cached.at < CACHE_TTL) return cached.value

  // Docker 官方站国内连不上，从国内镜像站目录页解析最新 tag
  const dockerHtml = await getText('https://mirrors.ustc.edu.cn/docker-ce/linux/static/stable/x86_64/')
  const dockerLatest = parseDockerLatest(dockerHtml, 'x86_64')

  const items: ComponentVersion[] = [
    {
      key: 'docker',
      bundled: dockerBundledVersion(),
      latest: dockerLatest,
      origin: dockerLatest ? 'mirror' : 'bundled',
      note: dockerLatest
        ? '参考版本来自国内镜像站目录；官方站没有对应的校验文件'
        : '未获取到参考版本，当前离线或网络受限'
    }
  ]

  const value: VersionCatalog = { checkedAt: now, items }
  cached = { at: now, value }
  return value
}

/** 清缓存（供测试与「刷新版本」用） */
export function clearVersionCache(): void {
  cached = null
}
