#!/usr/bin/env node
/**
 * 重新计算 resources/docker-bin 下已有文件的 sha256 与大小，写回 manifest.json。
 *
 * manifest.json 是**手写的元数据**（每个架构的版本号、下载地址、tier）+ **算出来的校验值**：
 * 版本和地址由人决定，sha256 不该手抄 —— 抄错一个字符，安装时远端校验才会炸，
 * 而且报出来的是"传输损坏"，最容易带偏排查方向。所以校验值一律由本脚本从文件算。
 *
 * 只动磁盘上真实存在的文件：没下载的冷门架构保留原来的 size / sha256，
 * 不会因为本机没这些包就把它们从清单里抹掉（否则打包机换个架构就丢支持）。
 *
 * 用法：
 *   node scripts/docker-bin-manifest.mjs            # 算出校验值写回
 *   node scripts/docker-bin-manifest.mjs --check    # 只检查不写（CI 用）
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const binDir = path.join(root, 'resources', 'docker-bin')
const manifestPath = path.join(binDir, 'manifest.json')
const checkOnly = process.argv.includes('--check')

if (!fs.existsSync(manifestPath)) {
  console.error('✗ 缺 resources/docker-bin/manifest.json')
  process.exit(1)
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
const archs = manifest.archs || {}
const core = manifest.default || []

const FILES = [
  ['docker', 'docker.tgz'],
  ['compose', 'docker-compose']
]

let changed = 0
let missingCore = 0

for (const [arch, entry] of Object.entries(archs)) {
  for (const [kind, name] of FILES) {
    const part = entry[kind]
    if (!part) continue // 该架构本就没有这一类包（compose 写 null）
    const abs = path.join(binDir, arch, name)
    const rel = `${arch}/${name}`
    if (!fs.existsSync(abs)) {
      // 冷门架构没下载是正常的；core 架构缺了要报出来
      if (core.includes(arch)) {
        console.error(`✗ 缺少默认架构的包：${rel}`)
        missingCore++
      } else {
        console.log(`· ${rel} 不在本机（${arch} 属按需架构，保留清单原有校验值）`)
      }
      continue
    }
    const buf = fs.readFileSync(abs)
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
    if (part.size !== buf.length || part.sha256 !== sha256) changed++
    part.size = buf.length
    part.sha256 = sha256
    console.log(`✓ ${rel}  ${(buf.length / 1024 / 1024).toFixed(1)}MB  ${sha256.slice(0, 16)}…`)
  }
}

if (missingCore) {
  console.error(`✗ 默认架构缺 ${missingCore} 个包，先跑 \`pnpm fetch:docker-bin\``)
  process.exit(1)
}

if (checkOnly) {
  if (changed) {
    console.error(`✗ manifest.json 有 ${changed} 项校验值与实际文件不一致`)
    process.exit(1)
  }
  console.log('✓ manifest.json 与磁盘文件一致')
  process.exit(0)
}

// 键名固定顺序，避免每次重算都把文件 diff 打乱
const out = {
  schemaVersion: 2,
  updatedAt: new Date().toISOString().slice(0, 10),
  default: core,
  archs
}
fs.writeFileSync(manifestPath, JSON.stringify(out, null, 2) + '\n')
console.log(`✓ 已写 resources/docker-bin/manifest.json${changed ? `（${changed} 项更新）` : ''}`)
