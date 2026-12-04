#!/usr/bin/env node
/**
 * 一条命令跑完冒烟验证。
 *
 * 为什么需要它：
 * 1. 验证项一多，手动 `THSHELL_SMOKE=xxx` 一个个跑既慢又容易漏 ——
 *    改了文件管理器的图标，其实 text/log/edit/tips/icons 都该过一遍，人工记不住。
 * 2. 更要命的是**上一次的窗口没退干净**：ThShell 有单实例锁，第二个实例抢不到锁会
 *    静默 `app.quit()` —— 零输出、退出码 0、日志 2 字节，看着像代码编译坏了。
 *    这里每个进程自己等它 exit 再跑下一个，并显式识别"无任何 [smoke] 输出"这种情形。
 *
 * 用法（**默认不跑全量**，必须指名本次改动对应的组）：
 *   npm run verify -- local           # 只跑本次动到的那一组
 *   npm run verify -- local bar       # 动了几处就跑几组
 *   npm run verify -- docker:compose  # 组内分段：只跑 docker 这一组的 compose 段
 *   npm run verify -- docker:logs,image
 *   npm run verify -- --core          # 全部核心组（发版前才用，慢）
 *   npm run verify -- --layout        # 布局/视觉那批（foot menu jump transfer clip tabs quick monitor sys）
 *   npm run verify -- --all           # 全跑
 *   npm run verify -- -b              # 先 build 再跑
 *   npm run verify -- -v              # 逐条打印断言（默认只吐失败行）
 *   npm run verify -- --list          # 看看有哪些组、每组能切成哪几段
 *
 * 为什么去掉"裸跑就全量"：一组 ~10s，全量十来组就两三分钟。
 * 改一处 CSS 把 22 个组全跑一遍，除了让输出变长、把真正的失败埋掉，没有收益。
 * 只跑本次改动对应的组，失败才是信号。
 *
 * 为什么还要"组内分段"：docker 这类大模块一个组里塞了安装预检、容器、日志、
 * 镜像、概览、仓库配置、Compose 导出等 88 项，改一处 Compose 导出却要连真机把
 * 日志弹窗也点一遍（40 多秒的等待全花在无关功能上）。有了分段就只跑那一段，
 * 依赖的上一段（如 logs 需要容器列表）由主进程的 PART_NEEDS 自动带出来。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 单独一份 userData。
 * 正式版开着的时候，冒烟进程会和它抢同一个单实例锁 → 静默退出、零输出，
 * 看上去跟编译坏了没区别。这里给冒烟一份隔离目录，再把现有配置拷进去，
 * 服务器列表照旧可用，锁互不打扰。
 */
const ISOLATED_DATA = (() => {
  const dir = path.join(os.tmpdir(), 'thshell-smoke-userdata')
  try {
    fs.mkdirSync(dir, { recursive: true })
    const appData = process.env.APPDATA || path.join(os.homedir(), '.config')
    const srcDir = path.join(appData, 'thshell')
    // Local State 里存着加密配置用的 key：只拷配置文件、不拷它的话，
    // 密码会解成 undefined，冒烟全部卡在「认证失败」。
    for (const file of ['thshell-config.json', 'Local State']) {
      const src = path.join(srcDir, file)
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, file))
    }
  } catch {
    /* 拷不了就算了：最多还是撞锁，不是必挂 */
  }
  return dir
})()
/** electron 包导出的就是可执行文件路径 */
const electronPath = require('electron')

/** 改完代码必须过一遍的几组：都自带数据准备，不依赖机器上有什么文件 */
const CORE = ['bar', 'update', 'text', 'log', 'pdf', 'edit', 'tips', 'icons', 'perm', 'local']
/** 布局 / 视觉类：只在动了对应区域时带上，跑得慢（每组 ~10s） */
const LAYOUT = [
  'foot',
  'menu',
  'jump',
  'transfer',
  'clip',
  'tabs',
  'quick',
  'monitor',
  'sys',
  'procs',
  'services',
  'tunnel'
]
/** 需要真机 / 真实数据的组：只有全量回归才跑，平时别顺手带上 */
const EXTRA = ['docker', 'files', 'metrics']
const ALL = [...CORE, ...LAYOUT, ...EXTRA]

/**
 * 组内分段：一个模式的断言按功能切成几段，改一处只跑那一段。
 * 名字必须与 electron/main.ts 里的 KNOWN_PARTS 一致 —— 对不上时主进程会直接
 * 打一条 FAIL（未知分段），不会静默跑 0 项。
 */
const PARTS = {
  docker: [
    'install',
    'compose',
    'registry',
    'logs',
    'image',
    'engine',
    'container',
    'overview',
    'network',
    'volume',
    'exec'
  ]
}

const argv = process.argv.slice(2)
const flags = argv.filter((a) => a.startsWith('-'))
const named = argv
  .filter((a) => !a.startsWith('-'))
  .join(',')
  .split(',')
  .filter(Boolean)

/**
 * `docker:logs,image` → { mode: 'docker', parts: ['logs', 'image'] }
 * 分段只在支持的组里有效：写错组名 / 段名直接报错退出，绝不"跑了 0 项还显示 ✓"。
 */
const parseSpec = (spec) => {
  const i = spec.indexOf(':')
  if (i < 0) return { mode: spec, parts: [] }
  const mode = spec.slice(0, i)
  const parts = spec.slice(i + 1).split(',').filter(Boolean)
  if (!PARTS[mode]) {
    console.error(`✗ ${mode} 这一组还没有分段，去掉 “:” 直接跑整组：pnpm verify -- ${mode}`)
    process.exit(1)
  }
  const bad = parts.filter((p) => !PARTS[mode].includes(p))
  if (!parts.length || bad.length) {
    console.error(`✗ ${mode} 没有这些分段：${(bad.length ? bad : ['(空)']).join(', ')}`)
    console.error(`  可用：${PARTS[mode].join(' / ')}`)
    process.exit(1)
  }
  return { mode, parts }
}

let specs = named
if (flags.includes('--all')) specs = ALL
else if (flags.includes('--core')) specs = CORE
else if (flags.includes('--layout')) specs = named.length ? named : LAYOUT

const targets = specs.map((s) => (typeof s === 'string' ? parseSpec(s) : s))
/** docker:logs,image 这样显示，汇总时一眼看出跑了什么 */
const labelOf = (t) => (t.parts.length ? `${t.mode}:${t.parts.join(',')}` : t.mode)

if (flags.includes('--list')) {
  console.log('core  :', CORE.join(' '))
  console.log('layout:', LAYOUT.join(' '))
  console.log('extra :', EXTRA.join(' '))
  for (const [mode, parts] of Object.entries(PARTS)) {
    console.log(`  ${mode} 分段: ${parts.join(' / ')}`)
  }
  process.exit(0)
}

// 裸跑不再默认全量：只跑本次改动对应的组，这是纪律不是省事
if (!targets.length) {
  console.error('✗ 没指定要跑哪组。只跑本次改动涉及的那一组就行，不要全量回归。')
  console.error('  例：pnpm verify -- local       （改了本地终端）')
  console.error('      pnpm verify -- quick bar   （改了两处就写两组）')
  console.error('  发版前确需全量：pnpm verify -- --all')
  console.error('  看有哪些组  ：pnpm verify -- --list')
  process.exit(1)
}

const TIMEOUT_MS = 150_000

function runBuild() {
  console.log('▶ build（vue-tsc + vite）…')
  // 走 scripts/build.mjs 而不是 `npm run build`：npm 会把 pnpm 导出的
  // npm_config_* 全部当成"不认识的配置"警告一遍（详见 build.mjs 顶部注释）
  const r = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: root, stdio: 'inherit' })
  if (r.status !== 0) {
    console.error('✗ build 失败，先修编译错误')
    process.exit(1)
  }
}

function runOne(target) {
  const { mode, parts } = target
  const label = labelOf(target)
  return new Promise((resolve) => {
    const started = Date.now()
    const env = { ...process.env, THSHELL_SMOKE: mode }
    // 组内分段：只跑这几段，其余段主进程直接跳过（不进命令、不点界面）
    if (parts.length) env.THSHELL_SMOKE_PARTS = parts.join(',')
    else delete env.THSHELL_SMOKE_PARTS
    // 有它在 Electron 会退化成纯 Node 进程，窗口都起不来
    delete env.ELECTRON_RUN_AS_NODE

    const child = spawn(electronPath, ['.', `--user-data-dir=${ISOLATED_DATA}`], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let out = ''

    // 默认只实时吐失败行，其余的攒到最后汇总 —— 全过程刷屏反而看不见重点。
    // 想逐条看就加 -v。
    const verbose = flags.includes('-v') || flags.includes('--verbose')
    const onChunk = (buf) => {
      const text = buf.toString()
      out += text
      for (const line of text.split('\n')) {
        if (verbose && line.includes('[smoke]')) process.stdout.write(`  ${line.trim()}\n`)
        else if (/\[smoke\].*(FAIL|MISS)/.test(line)) process.stdout.write(`  ${line.trim()}\n`)
      }
    }
    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)

    const timer = setTimeout(() => {
      out += '\n[verify] 超时，已杀掉进程\n'
      child.kill()
    }, TIMEOUT_MS)

    child.on('exit', (code) => {
      clearTimeout(timer)
      const pass = (out.match(/\[smoke\] PASS/g) || []).length
      const fail = (out.match(/\[smoke\] FAIL/g) || []).length
      const miss = (out.match(/\[smoke\] MISS/g) || []).length
      // 每组的收尾语句格式不统一（"全部通过（31 项）" / "全部有提示" / "全部一致"），
      // 认"不是 PASS/FAIL/MISS/SKIP 的那条 [smoke] 行"最稳
      const tails = out
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.startsWith('[smoke]') && !/^\[smoke\]\s*(PASS|FAIL|MISS|SKIP)/.test(s))
      resolve({ label, pass, fail: fail + miss, verdict: tails.pop() || '', out, ms: Date.now() - started, code })
    })
  })
}

const results = []
const t0 = Date.now()
if (flags.includes('-b') || flags.includes('--build')) runBuild()

function killStray() {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore' })
  }
  return new Promise((r) => setTimeout(r, 2500))
}

console.log(`▶ 跑 ${targets.length} 组：${targets.map(labelOf).join(' ')}\n`)
for (const target of targets) {
  process.stdout.write(`▶ ${labelOf(target)} … `)
  let r = await runOne(target)
  let silent = !/\[smoke\]/.test(r.out)
  if (silent) {
    // 单实例锁的竞态：上一组的 Electron 还没退干净，这一组起来就被顶掉、一条都不打印。
    // 清掉残留进程重跑一次 —— 真失败会打印 FAIL 行，不会被这个重试掩盖
    await killStray()
    process.stdout.write('（重试）… ')
    r = await runOne(target)
    silent = !/\[smoke\]/.test(r.out)
  }
  results.push(r)
  console.log(silent ? `静默退出（${r.ms}ms）` : `${r.pass} 项通过${r.fail ? `，${r.fail} 项失败` : ''}（${r.ms}ms）`)
  if (silent) {
    console.log('  ⚠ 这个模式一条 [smoke] 都没输出，重试也没起来 —— 大概有别的 ThShell 开着占单实例锁。')
    console.log('    关掉已运行的 ThShell 再跑。')
  }
}

/* ---------------- 汇总 ---------------- */
const bad = results.filter((r) => r.fail > 0 || !/\[smoke\]/.test(r.out))
console.log('\n──────── 汇总 ────────')
for (const r of results) {
  const mark = r.fail > 0 ? '✗' : /\[smoke\]/.test(r.out) ? '✓' : '?'
  console.log(`${mark} ${r.label.padEnd(16)} ${(r.verdict || '无结果').replace(/^\[smoke\]\s*/, '')}`)
}
const totalSec = ((Date.now() - t0) / 1000).toFixed(1)
console.log(`──────── ${results.length} 组，${bad.length ? bad.length + ' 组有问题' : '全部通过'}，${totalSec}s ────────`)
process.exit(bad.length ? 1 : 0)
