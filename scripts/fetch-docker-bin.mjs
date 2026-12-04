#!/usr/bin/env node
/**
 * 按 manifest.json 下载内置离线包（二进制不进 git）。
 *
 * 为什么不全塞进仓库：每升级一次 Docker / Compose 就再多一版历史，克隆和 CI checkout
 * 都会被拖慢。仓库里只留 manifest.json（每个架构的版本号 + 地址 + sha256 + 大小），
 * 谁要出包谁跑一遍本脚本，CI 在打包前跑一次即可。
 *
 * 架构是**按需下载**的：默认只下 manifest.default 里那几个（x86_64 / aarch64 / armv7l，
 * 覆盖绝大多数服务器）；ppc64le / s390x / riscv64 / armv6l 属于冷门架构，每个约 140MB，
 * 需要时用 --arch 或 --all 单独拉，免得安装包无脑涨到 1GB。
 *
 * 校验是硬门槛：下完必须和 manifest.json 里的 sha256 一致才改名落地，
 * 半截文件（GitHub 直连被掐断时很常见）会停在 .part，不会被当成完整包。
 * manifest 里 sha256 为空（新加架构还没算过）时，下载完自动回填并写回 manifest。
 *
 * 用法：
 *   node scripts/fetch-docker-bin.mjs                 # 缺什么下什么（默认架构），已完整则跳过
 *   node scripts/fetch-docker-bin.mjs --all           # 全部架构
 *   node scripts/fetch-docker-bin.mjs --arch ppc64le,s390x
 *   node scripts/fetch-docker-bin.mjs --force         # 强制重下
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import https from 'node:https'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const binDir = path.join(root, 'resources', 'docker-bin')
const argv = process.argv.slice(2)
const force = argv.includes('--force')
const all = argv.includes('--all')

function argValue(name) {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] || '' : ''
}
const archFilter = argValue('--arch')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

const manifestPath = path.join(binDir, 'manifest.json')
if (!fs.existsSync(manifestPath)) {
  console.error('✗ 缺 resources/docker-bin/manifest.json，无法校验下载结果')
  process.exit(1)
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
const archs = manifest.archs || {}

const wanted = archFilter.length
  ? archFilter
  : all
    ? Object.keys(archs)
    : manifest.default || Object.keys(archs)
const unknown = wanted.filter((a) => !archs[a])
if (unknown.length) {
  console.error(`✗ manifest.json 里没有这些架构：${unknown.join(', ')}`)
  console.error(`  可用：${Object.keys(archs).join(' / ')}`)
  process.exit(1)
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/** 已存在且大小 / sha256 都对，就不重复下 */
function isReady(rel, meta) {
  const abs = path.join(binDir, rel)
  if (!fs.existsSync(abs)) return false
  if (meta.size && fs.statSync(abs).size !== meta.size) return false
  if (!meta.sha256) return false
  return sha256File(abs) === meta.sha256.toLowerCase()
}

function download(url, dest, expectedSize, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('重定向过多'))
    // 必须带 UA：清华镜像对没有 User-Agent 的请求直接 403（node 的 https.get 默认不带）
    const req = https.get(
      url,
      { timeout: 60000, headers: { 'User-Agent': 'thshell-fetch/1.0 (+electron)' } },
      (res) => {
        if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) {
          res.resume()
          const next = new URL(res.headers.location, url).toString()
          return resolve(download(next, dest, expectedSize, redirects + 1))
        }
        if (res.statusCode !== 200) {
          res.resume()
          return reject(new Error(`HTTP ${res.statusCode}`))
        }
        const total = Number(res.headers['content-length']) || expectedSize
        let got = 0
        let lastPct = -1
        const ws = fs.createWriteStream(dest)
        res.on('data', (chunk) => {
          got += chunk.length
          const pct = total ? Math.floor((got / total) * 100) : 0
          if (pct !== lastPct && pct % 10 === 0) {
            lastPct = pct
            process.stdout.write(`\r  ${pct}%  ${(got / 1024 / 1024).toFixed(0)}/${(total / 1024 / 1024).toFixed(0)}MB`)
          }
        })
        // 连接被中途掐断时 res 会抛 aborted，必须显式 reject，否则 Promise 永远挂着
        res.on('aborted', () => reject(new Error('连接中断')))
        res.on('error', reject)
        ws.on('error', reject)
        ws.on('close', () => {
          process.stdout.write('\n')
          resolve(got)
        })
        res.pipe(ws)
      }
    )
    req.on('timeout', () => req.destroy(new Error('超时')))
    req.on('error', reject)
  })
}

/** 把某个架构的两个包展开成待下载任务 */
function tasksOf(arch) {
  const entry = archs[arch]
  const out = []
  const push = (rel, part, kind) => {
    if (!part) return
    // 国内镜像优先：download.docker.com 直连常年 100KB/s 级别，70MB 的包要等十几分钟；
    // 镜像没同步到这个版本时再回落到官方站
    const urls = [part.mirror, part.url].filter(Boolean)
    out.push({ rel: `${arch}/${rel}`, part, kind, urls })
  }
  push('docker.tgz', entry.docker, 'docker')
  push('docker-compose', entry.compose, 'compose')
  return out
}

const tasks = wanted.flatMap(tasksOf)
let failed = 0
let filled = false
let totalBytes = 0

for (const t of tasks) {
  if (!force && isReady(t.rel, t.part)) {
    totalBytes += t.part.size || 0
    console.log(`✓ ${t.rel}  已就绪，跳过`)
    continue
  }
  if (!t.urls.length) {
    console.error(`✗ ${t.rel}  manifest 里没配 url / mirror`)
    failed++
    continue
  }
  const abs = path.join(binDir, t.rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const part = `${abs}.part`
  let done = false
  for (const url of t.urls) {
    // 同一地址重试一次：官方站偶发 ECONNRESET，换个连接往往就好了
    for (let attempt = 1; attempt <= 2 && !done; attempt++) {
      try {
        console.log(`↓ ${t.rel}${attempt > 1 ? '（重试）' : ''}\n  ${url}`)
        const got = await download(url, part, t.part.size)
        if (t.part.size && got !== t.part.size) throw new Error(`大小不对：${got} != ${t.part.size}`)
        const sum = sha256File(part)
        if (t.part.sha256 && sum !== t.part.sha256.toLowerCase()) {
          throw new Error(`sha256 不对：${sum.slice(0, 16)}…`)
        }
        if (!t.part.sha256) {
          // 新加的架构：第一次下完把哈希写回 manifest，后面就都能校验了
          t.part.sha256 = sum
          t.part.size = got
          filled = true
          console.log(`  已回填 sha256：${sum}`)
        }
        fs.renameSync(part, abs)
        totalBytes += got
        console.log(`✓ ${t.rel}  ${(got / 1024 / 1024).toFixed(1)}MB`)
        done = true
      } catch (e) {
        console.error(`  ✗ ${e.message}`)
        fs.existsSync(part) && fs.rmSync(part, { force: true })
      }
    }
    if (done) break
  }
  if (!done) failed++
}

if (filled) {
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  console.log('✓ 已把新算出的 sha256 / 大小写回 manifest.json')
}

if (failed) {
  console.error(`✗ ${failed} 个包没下完整，出包会缺离线安装能力`)
  process.exit(1)
}
console.log(`✓ ${wanted.join(' / ')} 齐全，合计约 ${(totalBytes / 1024 / 1024).toFixed(0)}MB`)
