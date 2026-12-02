#!/usr/bin/env node
/**
 * 下载资源/docker-bin 下的六个离线安装包（不纳入 git）。
 *
 * 为什么不把 440MB 二进制塞进仓库：每升级一次 Docker / Compose 就再多一版历史，
 * 克隆和 CI checkout 都会被拖慢。仓库里只留 manifest.json（版本号 + sha256 + 大小），
 * 谁需要出包谁跑一遍本脚本，CI 在打包前跑一次即可。
 *
 * 校验是硬门槛：下完必须和 manifest.json 里的 sha256 一致才改名落地，
 * 半截文件（GitHub 直连被掐断时很常见）会停在 .part，不会被当成完整包。
 *
 * 用法：
 *   node scripts/fetch-docker-bin.mjs            # 缺什么下什么，已完整则跳过
 *   node scripts/fetch-docker-bin.mjs --force    # 强制重下
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import https from 'node:https'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const binDir = path.join(root, 'resources', 'docker-bin')
const force = process.argv.includes('--force')

const DOCKER_VERSION = '27.5.1'
const COMPOSE_VERSION = 'v2.39.4'

/**
 * 远端地址候选，按顺序试。
 * - Docker 静态包：官方站 + 阿里云镜像（官方站在国内经常 000/超时）
 * - Compose：GitHub 直连 + ghfast 镜像（直连基本必挂）
 * 架构只收 x86_64 / aarch64 / armhf(32 位 ARM)：ppc64le、s390x 的目录还在但已经没有
 * 可用版本，龙芯 loong64 从来没有官方静态包，这几种只能走发行版仓库。
 */
const SOURCES = {
  'x64/docker.tgz': [
    `https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_VERSION}.tgz`,
    `https://mirrors.aliyun.com/docker-ce/linux/static/stable/x86_64/docker-${DOCKER_VERSION}.tgz`
  ],
  'arm64/docker.tgz': [
    `https://download.docker.com/linux/static/stable/aarch64/docker-${DOCKER_VERSION}.tgz`,
    `https://mirrors.aliyun.com/docker-ce/linux/static/stable/aarch64/docker-${DOCKER_VERSION}.tgz`
  ],
  'armhf/docker.tgz': [
    `https://mirrors.aliyun.com/docker-ce/linux/static/stable/armhf/docker-${DOCKER_VERSION}.tgz`,
    `https://download.docker.com/linux/static/stable/armhf/docker-${DOCKER_VERSION}.tgz`
  ],
  'x64/docker-compose': [
    `https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-x86_64`,
    `https://ghfast.top/https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-x86_64`
  ],
  'arm64/docker-compose': [
    `https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-aarch64`,
    `https://ghfast.top/https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-aarch64`
  ],
  'armhf/docker-compose': [
    `https://ghfast.top/https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-armv7`,
    `https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-armv7`
  ]
}

const manifestPath = path.join(binDir, 'manifest.json')
if (!fs.existsSync(manifestPath)) {
  console.error('✗ 缺 resources/docker-bin/manifest.json，无法校验下载结果')
  process.exit(1)
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/** 已存在且大小 / sha256 都对，就不重复下 */
function isReady(rel, meta) {
  const abs = path.join(binDir, rel)
  if (!fs.existsSync(abs)) return false
  if (fs.statSync(abs).size !== meta.size) return false
  return sha256File(abs) === meta.sha256.toLowerCase()
}

function download(url, dest, expectedSize, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('重定向过多'))
    const req = https.get(url, { timeout: 60000 }, (res) => {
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
    })
    req.on('timeout', () => req.destroy(new Error('超时')))
    req.on('error', reject)
  })
}

let failed = 0
for (const [rel, meta] of Object.entries(manifest.files)) {
  if (!force && isReady(rel, meta)) {
    console.log(`✓ ${rel}  已就绪，跳过`)
    continue
  }
  const abs = path.join(binDir, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const part = `${abs}.part`
  const urls = SOURCES[rel] || []
  if (!urls.length) {
    console.error(`✗ ${rel}  没有配置下载地址`)
    failed++
    continue
  }
  let done = false
  for (const url of urls) {
    try {
      console.log(`↓ ${rel}\n  ${url}`)
      const got = await download(url, part, meta.size)
      if (got !== meta.size) throw new Error(`大小不对：${got} != ${meta.size}`)
      const sum = sha256File(part)
      if (sum !== meta.sha256.toLowerCase()) throw new Error(`sha256 不对：${sum.slice(0, 16)}…`)
      fs.renameSync(part, abs)
      console.log(`✓ ${rel}  ${(got / 1024 / 1024).toFixed(1)}MB`)
      done = true
      break
    } catch (e) {
      console.error(`  ✗ ${e.message}`)
      fs.existsSync(part) && fs.rmSync(part, { force: true })
    }
  }
  if (!done) failed++
}

if (failed) {
  console.error(`✗ ${failed} 个包没下完整，出包会缺离线安装能力`)
  process.exit(1)
}
console.log('✓ 内置包齐全')
