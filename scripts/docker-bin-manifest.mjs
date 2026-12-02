#!/usr/bin/env node
/**
 * 给 resources/docker-bin 生成 manifest.json：记录四个内置包的 sha256 与大小。
 *
 * 为什么要这个清单：下载中断会留下半截 tgz，光看"文件存在且 >1MB"会把它当成
 * 完整包，传到服务器校验 sha256 才失败，白折腾一趟。安装模块用这份清单在预检
 * 阶段就把损坏的包挡住。
 *
 * 用法：node scripts/docker-bin-manifest.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const binDir = path.join(root, 'resources', 'docker-bin')
const files = [
  'x64/docker.tgz',
  'x64/docker-compose',
  'arm64/docker.tgz',
  'arm64/docker-compose',
  'armhf/docker.tgz',
  'armhf/docker-compose'
]

const manifest = { version: 'docker-27.5.1 / compose-2.39.4', files: {} }
let missing = 0
for (const rel of files) {
  const abs = path.join(binDir, rel)
  if (!fs.existsSync(abs)) {
    console.error(`✗ 缺文件：${rel}`)
    missing++
    continue
  }
  const buf = fs.readFileSync(abs)
  manifest.files[rel] = {
    size: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex')
  }
  console.log(`✓ ${rel}  ${(buf.length / 1024 / 1024).toFixed(1)}MB  ${manifest.files[rel].sha256.slice(0, 16)}…`)
}
if (missing) {
  console.error(`✗ 缺 ${missing} 个文件，未写清单`)
  process.exit(1)
}
fs.writeFileSync(path.join(binDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log('✓ 已写 resources/docker-bin/manifest.json')
