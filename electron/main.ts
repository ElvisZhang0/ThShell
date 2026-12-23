import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  shell,
  Tray
} from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import zlib from 'node:zlib'
import { createHash, randomUUID } from 'node:crypto'
import os from 'node:os'
import { ConfigStore } from './modules/config-store'
import { readComposeServiceState, writeComposeRestart } from './modules/compose-restart'
import { shWrap, SshManager, withPassword } from './modules/ssh-manager'
import { InstallController, InstallCanceled, isInstallCanceled, type StreamExecFn } from './modules/install-cancel'
import { makeDownloadReporter, settleDownloads, uploadPercent, withProgress } from './modules/download-progress'
import { LocalShellManager } from './modules/local-shell'
import { execLocal, execLocalFollow, execLocalStream, openLocalExec } from './modules/local-exec'
import { clearMetricsState, collectMetrics } from './modules/metrics'
import { clearProcState, collectProcesses, killProcess } from './modules/procs'
import {
  clearServiceState,
  collectServices,
  dropSeen,
  parseJournal,
  serviceAction,
  serviceLogs
} from './modules/services'
import { bundledInventory, loadVersionCatalog } from './modules/version-catalog'
import { collectSystemInfo, parseFirewall } from './modules/sysinfo'
import { applyNetConfig, listUnmountedDisks, mountDisk, readNetConfig } from './modules/syscfg'
import {
  dockerApplyRestart,
  dockerComposeOrigin,
  dockerCompose,
  dockerComposeAction,
  dockerComposeServices,
  dockerContainerAction,
  dockerContainerDetail,
  dockerContainerLogs,
  dockerContainers,
  dockerImageLoadStreamCommand,
  dockerImageSaveStreamCommand,
  dockerImageSize,
  dockerImages,
  dockerNetworks,
  dockerOverview,
  dockerPrune,
  dockerUpdateRestart,
  readComposeFiles,
  dockerPullImage,
  dockerRemoveImage,
  dockerRemoveNetwork,
  dockerRemoveVolume,
  dockerLogsFollowCommand,
  dockerLoginCommand,
  dockerPushCommand,
  dockerTagCommand,
  dockerVolumes,
  probeDocker,
  safeRegistryHost,
  withRegistryHost
} from './modules/docker'
import { registryLogin, registryPush } from './modules/docker-registry'
import {
  composeProjectInfo,
  formatBytes as formatBundleBytes,
  packComposeBundle,
  parseComposeConfigFiles,
  prepareComposeBundle,
  type ComposeBundlePlan
} from './modules/compose-export'
import { detectComposeCli, importComposeProject, resolveTargetDir } from './modules/compose-import'
import { applyRemotePerm, listRemoteIds, normalizeMode, readRemotePerm } from './modules/remote-perm'
import {
  archBundle,
  bundledBinDir,
  bundledDockerVersion,
  bundleArchDir,
  downloadUrls,
  installDocker,
  latestVersionFromSource,
  normalizeArch,
  normalizeDaemonHosts,
  normalizeInstallVersion,
  probeInstall,
  sourceLabel,
  serviceDefine,
  serviceStart,
  serviceStop
} from './modules/docker-installer'
import {
  applyRegistryConfig,
  changeDataRoot,
  migrateDataRootCommand,
  readDaemonConfigCommand,
  readRegistryConfig,
  validateDataRoot,
  validateInsecure,
  validateMirror,
  writeDaemonConfigCommand
} from './modules/docker-config'
import {
  checkRemoteWritable,
  createReporter,
  downloadDirectory,
  downloadRemote,
  listRemote,
  mkdirRemote,
  readRemoteBinary,
  readRemoteFile,
  readRemoteTail,
  removeRemote,
  renameRemote,
  uploadDirectory,
  uploadLocal,
  writeRemoteFile
} from './modules/sftp-service'
import { cancelTask, pauseTask, resumeTask, TransferCanceled } from './modules/transfer-task'
import { copyLocal, moveLocal, pasteRemote } from './modules/file-ops'
import {
  cancelDownload,
  checkForUpdates,
  compareVersions,
  downloadUpdate,
  installUpdate,
  parseManifest,
  pickAsset,
  withFallbackUrls
} from './modules/updater'
import {
  appendTransfer,
  clearTransferLog,
  loadTransferLog,
  removeTransfer
} from './modules/transfer-log'
import { exportImageStream, importImageStream, inspectImageArchive } from './modules/image-stream'
import {
  dirSizeLocal,
  isLocalWritable,
  listLocal,
  localDrives,
  localHome,
  localPlaces,
  mkdirLocal,
  openLocalPath,
  readLocalBinary,
  readLocalFile,
  readLocalTail,
  removeLocal,
  renameLocal,
  writeLocalFile
} from './modules/local-fs'
import { DEFAULT_UPDATE_FEEDS } from './types'
import type {
  AppInfo,
  DockerDataRootRequest,
  DockerInstallSource,
  FileEntry,
  MountRequest,
  NetConfigApply,
  PasteMode,
  ServerConfig,
  ServiceAction,
  ServiceLogQuery,
  TransferProgress,
  UpdateAsset
} from './types'
import type { TextEncoding } from './modules/text-guard'

const isDev = !!process.env.VITE_DEV_SERVER_URL
const store = new ConfigStore()

let mainWindow: BrowserWindow | null = null
/**
 * 是否处于「真退出」流程。点标题栏 X 只隐藏到托盘，不算退出；
 * 只有托盘菜单「退出」、before-quit（Cmd+Q / 系统关机等）才置 true。
 * close 事件据此决定是 preventDefault+hide 还是放行销毁窗口。
 */
let isQuitting = false
let tray: Tray | null = null
/** 最近一次 sftp:list 的会话 id，仅冒烟模式使假进度用 */
let lastSessionId = ''
/** 最近弹出的右键菜单：冒烟核对弹了哪些项，也用来强行关掉 */
let lastContextMenu: Menu | null = null

/**
 * docker logs -f 长连接日志流登记表（streamId → 通道）。
 * 放在模块顶层：ssh:disconnect 清理、Docker IPC 注册、docker 冒烟断言三处都要访问。
 */
const dockerLogStreams = new Map<string, { sessionId: string; stop: () => void }>()

/**
 * 正在进行的安装（Docker）按 session 登记控制器。
 * 取消 IPC 拿到它 abort 当前 exec；安装器收到取消后调 release() 换通道跑回滚。
 * 同一 session 同时只会有一个安装对话框，直接用 sessionId 做 key。
 */
const installControllers = new Map<string, InstallController>()
function beginInstall(sessionId: string): InstallController {
  // 上一个没清掉（界面崩了/异常退出）就先取消掉，避免旧通道串进新安装
  installControllers.get(sessionId)?.cancel()
  const ctl = new InstallController()
  installControllers.set(sessionId, ctl)
  return ctl
}
function endInstall(sessionId: string, ctl: InstallController): void {
  if (installControllers.get(sessionId) === ctl) installControllers.delete(sessionId)
}
/** 给安装器注入的流式执行：带当前 signal，取消时和 exec 一起掐断 */
function streamExecFor(sessionId: string, ctl: InstallController): StreamExecFn {
  return localShell.has(sessionId)
    ? (command, onChunk) => execLocalStream(command, onChunk, ctl.signal)
    : (command, onChunk) => ssh.execStream(sessionId, command, onChunk, ctl.signal)
}
/** SSH 会话断开时把它的日志流一并清掉（通道挂在 client 上，client 死了流也死了，但 Map 里会留尸体） */
function clearDockerLogStreams(sessionId: string): void {
  for (const [streamId, s] of dockerLogStreams) {
    if (s.sessionId === sessionId) {
      s.stop()
      dockerLogStreams.delete(streamId)
    }
  }
}

/** preload 事件统一从这里出，窗口销毁后 send 会抛，用 safeSend 兜一层 */
function safeSend(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

const ssh = new SshManager(
  (payload) => safeSend('ssh:data', payload),
  (payload) => safeSend('ssh:state', payload)
)
// 跳板机按 id 从托管配置里找；渲染层只传"经由哪台"，主进程自己取凭据
ssh.resolveVia = (id) => store.getServer(id)

/**
 * 本地终端（本机 shell）。
 * 事件走独立通道（shell:data / shell:exit），不跟 ssh 混：
 * ssh 的 payload 里有 serverId，本地终端没有，硬塞会导致渲染层到处判空。
 */
const localShell = new LocalShellManager(
  (payload) => safeSend('shell:data', payload),
  (payload) => safeSend('shell:exit', payload)
)

/** 原始 handler 登记表：冒烟里临时替换 IPC（如镜像导入导出）后靠它恢复 */
const ipcHandlers = new Map<string, (...args: any[]) => any>()

/** 统一把异常转成前端可直接展示的中文消息 */
function register(channel: string, handler: (...args: any[]) => any): void {
  ipcHandlers.set(channel, handler)
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return await handler(...args)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(message)
    }
  })
}

/**
 * 不要原生菜单栏。
 *
 * 这个应用的功能全在自己的界面里（标题栏有新建 / 导入 / 设置），而 Electron 的默认菜单
 * 是英文的 File / Edit / View / Window / Help，里面还挂着 Reload 和 Toggle Developer Tools。
 * 它平时被 `autoHideMenuBar` 藏着，**但按一下 Alt 就会冒出来**，还把自绘标题栏顶下去一截，
 * 看着像界面坏了。所以直接摘掉 —— Windows / Linux 上"没有菜单栏"本来就是正常形态。
 */
function setupAppMenu(): void {
  if (process.platform === 'darwin') {
    // macOS 没有"无菜单"这个选项：删干净之后 Cmd+C / Cmd+V / Cmd+Q 全都没了。
    // 只留最小的三组，菜单文字交给系统本地化
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
    )
    return
  }
  Menu.setApplicationMenu(null)
}

/**
 * 系统托盘：让关闭窗口等于「隐藏到托盘」，应用继续在后台常驻。
 * Windows 托盘图标区小（16~20px），直接用 256 的 png 会被压糊；用 nativeImage
 * 生成后让系统自行缩放。macOS 没有传统「右下角托盘」，但菜单栏图标同样可用，
 * 用模板图标（template）跟随系统明暗主题。
 */
function createTray(): void {
  // 冒烟是无界面自动化，建托盘没意义还可能因无桌面环境抛错
  if (process.env.THSHELL_SMOKE) return
  try {
    const iconPath = path.join(__dirname, '../resources/icon.png')
    const image = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty()
    if (process.platform === 'darwin' && !image.isEmpty()) image.setTemplateImage(true)

    const next = new Tray(image)
    next.setToolTip('ThShell')
    next.setContextMenu(
      Menu.buildFromTemplate([
        { label: '显示主窗口', click: showWindow },
        { type: 'separator' },
        { label: '退出 ThShell', click: quitFromTray }
      ])
    )
    // Windows / Linux 单击托盘图标唤出窗口；macOS 统一走点击菜单
    if (process.platform !== 'darwin') next.on('click', showWindow)
    next.on('double-click', showWindow)
    tray = next
  } catch (err) {
    // 某些无托盘实现的 Linux 桌面 new Tray 会抛错；没托盘就退回「关闭即退出」
    console.warn('[tray] 系统托盘不可用，关闭窗口将直接退出：', err)
    tray = null
  }
}

/** 从托盘把窗口唤回：隐藏或最小化都能恢复 */
function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

/** 托盘菜单的退出：打开发行旗标，让 close 事件放行、正常走清理流程 */
function quitFromTray(): void {
  isQuitting = true
  app.quit()
}

/**
 * 右键菜单模板。
 *
 * 应用菜单被摘掉了（见 setupAppMenu），`pre` 里选中的日志没有系统菜单可点，
 * 右键只能弹个空白 —— 所以自己拼一份。刻意只放剪贴板动作：里面既没有
 * 「重新加载」也没有「检查元素」，点错位置不会把界面刷掉。
 *
 * 返回 null 表示这个位置不该弹菜单（没选区、也不是输入框），
 * 界面上其它地方保持"右键没反应"的原样。
 */
function contextMenuTemplate(
  params: {
    selectionText?: string
    isEditable?: boolean
    editFlags?: { canPaste?: boolean; canCopy?: boolean; canCut?: boolean }
  },
  /** 只读区点「复制」时回调；由调用方决定怎么把选区写进剪贴板并提示 */
  onCopy?: () => void
): MenuItemConstructorOptions[] | null {
  const sel = (params.selectionText || '').trim()

  if (params.isEditable) {
    return [
      { label: '剪切', role: 'cut', enabled: params.editFlags?.canCut !== false && !!sel },
      { label: '复制', role: 'copy', enabled: params.editFlags?.canCopy !== false && !!sel },
      { label: '粘贴', role: 'paste', enabled: params.editFlags?.canPaste !== false },
      { type: 'separator' },
      { label: '全选', role: 'selectAll' }
    ]
  }

  if (!sel) return null

  /*
   * 只读区只有一项「复制」。刻意不用 role:'copy'：
   *   role 会绑上原生复制命令，Ctrl+A 之后右键一弹菜单，选区就被系统复制掉了，
   *   用户还没点菜单项就看到「已复制」的提示。改成显式 click，只有真点了才复制。
   * 具体写入走渲染层（能拿到完整选区），这里只发个信号。
   */
  return [{ label: '复制', click: () => onCopy?.() }]
}

function createWindow(): void {
  // 打包后 __dirname 在 app.asar 内，Electron 的 fs 补丁能直接读 asar 里的 png
  const iconPath = path.join(__dirname, '../resources/icon.png')

  mainWindow = new BrowserWindow({
    width: 1460,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    title: 'ThShell',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#141821',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // sandbox 关闭：preload 里需要 Node 的 Buffer 做编码转换；
      // 页面本身没有 node 权限，风险可控。
      sandbox: false,
      spellcheck: false
    }
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())

  // 点标题栏 X / app:close 不退出，改成藏到托盘；真正的退出走托盘菜单的「退出」
  // 或 before-quit（Cmd+Q、系统关机）。冒烟用 app.exit(0) 硬退，不走这里；
  // 但留个 THSHELL_SMOKE 放行口，免得哪天冒烟改用 close() 时被隐藏、进程退不掉。
  mainWindow.on('close', (event) => {
    // 没有托盘可用时放行真退出，避免把用户锁在一个唤不回来的隐藏窗口里
    if (isQuitting || !tray || process.env.THSHELL_SMOKE) return
    event.preventDefault()
    mainWindow?.hide()
  })

  // 菜单摘掉后，Reload / DevTools 的快捷键一并消失（它们本来挂在菜单项上）。
  // 开发时还要用，所以自己接回来：F12 或 Ctrl+Shift+I 开关开发者工具。
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const key = (input.key || '').toLowerCase()
    const isF12 = input.key === 'F12'
    const isCtrlShiftI = input.control && input.shift && key === 'i'
    if (!isF12 && !isCtrlShiftI) return
    mainWindow?.webContents.toggleDevTools()
    event.preventDefault()
  })

  /**
   * 右键菜单：日志区能拖选，但应用菜单被摘掉之后选区没有可点的复制项。
   * 冒烟要核对"到底弹了什么"，所以留一个引用（也方便弹卡住时强行关掉）。
   */
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const template = contextMenuTemplate(params, () => {
      mainWindow?.webContents.send('clipboard:copy-request')
    })
    if (!template) return
    lastContextMenu = Menu.buildFromTemplate(template)
    lastContextMenu.popup({ window: mainWindow! })
  })

  // 页面加载失败时也要把窗口亮出来。show:false 配 ready-to-show 的写法有个坑：
  // 一旦 did-fail-load，窗口会永远隐藏，表现就是「点了没反应」，很容易误判成
  // Electron 根本没启动。
  mainWindow.webContents.on('did-fail-load', (_event, code, desc, url) => {
    console.error(`[window] 页面加载失败：${code} ${desc} ${url}`)
    mainWindow?.show()
  })

  // 再兜一层：5 秒还没显示就强制亮出来，宁可看到一个空白窗口也不要静默
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      console.warn('[window] ready-to-show 未触发，强制显示窗口')
      mainWindow.show()
    }
  }, 5000)

  /**
   * 自动化冒烟入口：THSHELL_SMOKE=1 启动 → 截图写到系统临时目录 → 自动退出。
   * 改完界面跑一次，不用人工开窗口就能确认没有白屏、错位或样式崩坏。
   */
  if (process.env.THSHELL_SMOKE) {
    const mode = process.env.THSHELL_SMOKE
    /**
     * 打包版（GUI 子系统）没有 stdout：`ThShell.exe` 双击起来的进程不挂控制台，
     * console.log 全丢，跑冒烟只能看到"静默退出"，分不清是崩了还是断言失败。
     * 所以冒烟期间把 console 的输出同时镜像一份到临时文件 ——
     * 验证 asarUnpack 之后 node-pty 还活不活着，只能靠这条路。
     */
    const smokeLogPath = path.join(os.tmpdir(), `thshell-smoke-${mode}.log`)
    try {
      fs.writeFileSync(smokeLogPath, '')
    } catch {
      /* 写不了就只靠 stdout */
    }
    const rawLog = console.log.bind(console)
    console.log = (...args: unknown[]) => {
      rawLog(...args)
      try {
        fs.appendFileSync(smokeLogPath, args.map((a) => String(a)).join(' ') + '\n')
      } catch {
        /* 镜像失败不影响冒烟本身 */
      }
    }
    mainWindow.webContents.once('did-finish-load', async () => {
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
      const js = (code: string) => mainWindow!.webContents.executeJavaScript(code)
      /**
       * 把渲染进程的 warn/error 转出来。
       * 冒烟断言全是"看界面长什么样"，而界面坏了之前往往先在控制台留一句原因
       * （比如 PDF 渲染失败会 console.warn 一个 RenderingCancelledException 之外的东西），
       * 不转出来就只剩一个 FAIL，还得反复猜。THSHELL_SMOKE_WEBLOG=1 连 info 也打。
       */
      const webLogAll = process.env.THSHELL_SMOKE_WEBLOG === '1'
      mainWindow!.webContents.on('console-message', (...args: unknown[]) => {
        // Electron 33 是 (event, level, message, line, source)，新版收成一个 details 对象
        const details = args[1] as { level?: string | number; message?: string }
        const level = typeof details === 'object' ? details.level : (args[1] as number)
        const message = typeof details === 'object' ? details.message : (args[2] as string)
        if (!message) return
        const loud = level === 2 || level === 3 || level === 'warning' || level === 'error'
        if (!loud && !webLogAll) return
        console.log(`[web] ${message}`)
      })
      // 默认丢系统临时目录；需要留档给用户看时用 THSHELL_SHOT_DIR 指到指定目录
      const shotDir = process.env.THSHELL_SHOT_DIR || os.tmpdir()
      const shot = async (name: string) => {
        try {
          if (!fs.existsSync(shotDir)) fs.mkdirSync(shotDir, { recursive: true })
          // 窗口被别的窗口盖住 / 最小化时，capturePage 会返回**上一帧**：
          // 断言全绿但截图停在几秒前的画面上，最容易让人误判"功能没生效"
          try {
            mainWindow!.show()
            mainWindow!.moveTop()
            // 失焦窗口里 Chromium 会把选区画成"非活动态"（几乎看不见），
            // 截"选中复制"这种图时不聚焦等于白截
            mainWindow!.focus()
            // moveTop 之后要等合成器真的画一帧；不等的话拿到的是"上移之前"的那张
            await new Promise((r) => setTimeout(r, 250))
          } catch {
            /* 窗口状态异常不该让截图失败 */
          }
          const image = await mainWindow!.capturePage()
          fs.writeFileSync(path.join(shotDir, name), image.toPNG())
        } catch (err) {
          console.error('[smoke] 截图失败', err)
        }
      }

      /**
       * 冒烟收尾统一走这里。
       * 用 app.quit() 时偶尔退不掉：before-quit 里要断开 SSH，而卸载 xterm 那一套
       * 可能卡住，进程就挂在那儿、还占着单实例锁，让下一次冒烟静默退出。
       * 冒烟实例没有"正常关闭"的需求，断完连接直接 exit 更省事。
       */
      const finish = () => {
        try {
          ssh.disconnectAll()
        } catch {
          /* 已经断了就算了 */
        }
        // 本地 shell 是真进程：冒烟是 app.exit(0) 硬退，不走 window-all-closed，
        // 不在这里收一遍就会在机器上留一堆 pwsh
        try {
          localShell.closeAll()
        } catch {
          /* 同上 */
        }
        app.exit(0)
      }

      /**
       * sh 模式：不开界面，直接在一个会话里跑命令，把输出打到控制台。
       * 纯诊断用（比开窗口点来点去快）：THSHELL_SMOKE=sh THSHELL_SH_CMD="cmd1;;cmd2"
       * THSHELL_SH_HOST 指定主机（默认配置里第一台）。
       */
      if (mode === 'sh') {
        const cfg = store.load()
        const host = process.env.THSHELL_SH_HOST
        const srv = host ? cfg.servers.find((s) => s.host === host) : cfg.servers[0]
        if (!srv) {
          console.log('[sh] 找不到服务器')
          finish()
          return
        }
        const sessionId = await ssh.connect(srv, 200, 50)
        const cmds = (process.env.THSHELL_SH_CMD || 'uname -a').split(';;')
        for (const cmd of cmds) {
          const res = await ssh.exec(sessionId, cmd)
          console.log(`\n### ${cmd}\n${(res.stdout || '').trim()}`)
          if (res.stderr?.trim()) console.log(`[stderr] ${res.stderr.trim()}`)
        }
        finish()
        return
      }

      /**
       * tunnel 模式：验证形态 A（跳板机二段跳）和形态 C（SOCKS5 代理）两条进内网的路。
       * 进程内起真 ssh2 Server 当跳板机和目标（transfer-e2e 同款套路），再起一个
       * 最小 SOCKS5 服务端；SshManager 真连它们 —— 协议栈全是真的，只是端口在本机，
       * 不需要真实凭据，也碰不到任何生产机。
       */
      if (mode === 'tunnel') {
        const net = await import('node:net')
        const { generateKeyPairSync } = await import('node:crypto')
        const ssh2mod = (await import('ssh2')) as any
        const SshServer = ssh2mod.Server ?? ssh2mod.default?.Server

        type Stats = { auth: number; forwards: number; shells: number; execs: string[] }
        const servers: { server: any; stats: Stats }[] = []

        /** 起一台迷你 SSH 服务器：只认任意密码，shell 回特征串，exec 回 "标签:命令" */
        const makeSshServer = (label: string) => {
          const { privateKey } = generateKeyPairSync('rsa', {
            modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
          })
          const stats: Stats = { auth: 0, forwards: 0, shells: 0, execs: [] }
          const server = new SshServer({ hostKeys: [privateKey] }, (conn: any) => {
            conn.on('authentication', (ctx: any) => {
              stats.auth += 1
              ctx.accept()
            })
            conn.on('ready', () => {
              conn.on('session', (accept: any) => {
                const session = accept()
                // SshManager 的 shell() 会申请 PTY（xterm-256color），mini 服务端必须显式受理
                session.on('pty', (acceptPty: any) => acceptPty())
                session.on('shell', (acceptShell: any) => {
                  stats.shells += 1
                  const sh = acceptShell()
                  sh.write(`[${label}-shell-ready]\r\n`)
                  sh.on('data', () => { /* 吃掉终端输入，防止 EPIPE */ })
                })
                session.on('exec', (acceptExec: any, _reject: any, info: any) => {
                  stats.execs.push(info.command)
                  const ex = acceptExec()
                  ex.stdout.write(`${label}:${info.command}\n`)
                  ex.exit(0)
                  ex.close()
                })
              })
              // direct-tcpip：跳板机把通道真的接到信息里指定的目标端口（等价 ssh -W）
              conn.on('tcpip', (accept: any, _reject: any, info: any) => {
                stats.forwards += 1
                const stream = accept()
                const upstream = net.connect(info.destPort, info.destIP || '127.0.0.1')
                stream.pipe(upstream)
                upstream.pipe(stream)
                upstream.on('error', () => stream.close())
                stream.on('error', () => upstream.destroy())
              })
            })
          })
          return new Promise<{ server: any; stats: Stats; port: number }>((resolve) => {
            server.listen(0, '127.0.0.1', () => {
              const port = (server.address() as net.AddressInfo).port
              servers.push({ server, stats })
              resolve({ server, stats, port })
            })
          })
        }

        /**
         * 最小 SOCKS5 服务端：只实现 CONNECT + 无认证/用户名密码认证。
         * 状态机按客户端实际发包顺序推进（greeting → user/pass → request），
         * 收到 request 后真连目标并回 05 00 00 01 ...，之后两端 pipe。
         */
        const makeSocksServer = (user: string, pass: string) => {
          const stats = { connections: 0, authOk: 0, forwarded: 0 }
          const server = net.createServer((sock) => {
            stats.connections += 1
            let buf = Buffer.alloc(0)
            let step = 0
            let upstream: net.Socket | null = null
            const reply = (b: number[]) => { try { sock.write(Buffer.from(b)) } catch { /* 已断 */ } }
            const consume = () => {
              for (;;) {
                if (step === 0) {
                  if (buf.length < 2) return
                  const n = buf[1]
                  if (buf.length < 2 + n) return
                  const methods = buf.subarray(2, 2 + n)
                  buf = buf.subarray(2 + n)
                  if (methods.includes(0x02)) { reply([5, 2]); step = 1 }
                  else if (methods.includes(0x00)) { reply([5, 0]); step = 2 }
                  else { sock.destroy(); return }
                } else if (step === 1) {
                  if (buf.length < 2) return
                  const ulen = buf[1]
                  if (buf.length < 3 + ulen) return
                  const plen = buf[2 + ulen]
                  if (buf.length < 3 + ulen + plen) return
                  const name = buf.subarray(2, 2 + ulen).toString()
                  const pwd = buf.subarray(3 + ulen, 3 + ulen + plen).toString()
                  buf = buf.subarray(3 + ulen + plen)
                  if (name === user && pwd === pass) { reply([1, 0]); stats.authOk += 1; step = 2 }
                  else { sock.destroy(); return }
                } else {
                  if (buf.length < 4) return
                  const atyp = buf[3]
                  let host = ''
                  let addrLen = 0
                  if (atyp === 1) addrLen = 4
                  else if (atyp === 3) { if (buf.length < 5) return; addrLen = 1 + buf[4] }
                  else if (atyp === 4) addrLen = 16
                  else { sock.destroy(); return }
                  if (buf.length < 4 + addrLen + 2) return
                  const addr = buf.subarray(4, 4 + addrLen)
                  host = atyp === 3
                    ? addr.subarray(1).toString()
                    : atyp === 1
                      ? [...addr].join('.')
                      : [...addr].join(':')
                  const destPort = buf.readUInt16BE(4 + addrLen)
                  buf = buf.subarray(4 + addrLen + 2)
                  stats.forwarded += 1
                  upstream = net.connect(destPort, host, () => {
                    reply([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
                  })
                  upstream.on('error', () => sock.destroy())
                  sock.pipe(upstream)
                  upstream.pipe(sock)
                }
              }
            }
            sock.on('data', (chunk: Buffer) => {
              if (upstream) return
              buf = Buffer.concat([buf, chunk])
              consume()
            })
            sock.on('error', () => { /* 对端断开不算错误 */ })
          })
          return new Promise<{ server: net.Server; stats: typeof stats; port: number }>((resolve) => {
            server.listen(0, '127.0.0.1', () => {
              resolve({
                server,
                stats,
                port: (server.address() as net.AddressInfo).port
              })
            })
          })
        }

        // 起服务：A 是跳板机，B 是目标，S 是零信任客户端常见的本地代理
        const jump = await makeSshServer('jump')
        const target = await makeSshServer('target')
        const socks = await makeSocksServer('u001', 'p001')

        const { SshManager } = await import('./modules/ssh-manager')
        const recv = new Map<string, string>()
        const mgr = new SshManager(
          (p) => recv.set(p.sessionId, (recv.get(p.sessionId) ?? '') + p.data),
          () => { /* 状态事件不影响断言 */ }
        )
        const serversById = new Map<string, ServerConfig>([
          ['jump', {
            id: 'jump', name: '跳板', host: '127.0.0.1', port: jump.port,
            username: 'u', authType: 'password', password: 'x', groupId: 'g', createdAt: 0
          }],
          ['target', {
            id: 'target', name: '目标', host: '127.0.0.1', port: target.port,
            username: 'u', authType: 'password', password: 'x', groupId: 'g', createdAt: 0
          }]
        ])
        mgr.resolveVia = (id) => serversById.get(id)

        const base = serversById.get('target')!
        const proxyCfg = {
          host: '127.0.0.1',
          port: socks.port,
          username: 'u001',
          password: 'p001'
        }
        const waitText = async (sid: string, text: string) => {
          for (let i = 0; i < 100; i += 1) {
            if ((recv.get(sid) ?? '').includes(text)) return true
            await wait(100)
          }
          return false
        }
        const expectError = async (cfg: ServerConfig, keyword: string) => {
          try {
            await mgr.connect(cfg)
            return false
          } catch (err) {
            return String((err as Error)?.message ?? err).includes(keyword)
          }
        }

        const checks: [string, boolean, string][] = []
        try {
          // 1. 直连基线：链路本身没问题
          const sid0 = await mgr.connect(base)
          const ok0 = await waitText(sid0, '[target-shell-ready]')
          const exec0 = await mgr.exec(sid0, 'whoami')
          checks.push(['直连基线：shell 和 exec 可用', ok0 && exec0.stdout.trim() === 'target:whoami', exec0.stdout.trim()])
          mgr.disconnect(sid0)

          // 2. 形态 A：经由跳板机二段跳
          const sid1 = await mgr.connect({ ...base, via: 'jump' })
          const ok1 = await waitText(sid1, '[target-shell-ready]')
          const exec1 = await mgr.exec(sid1, 'hostname')
          checks.push([
            '形态 A：经跳板机连到目标（shell/exec）',
            ok1 && exec1.stdout.trim() === 'target:hostname',
            exec1.stdout.trim()
          ])
          checks.push([
            '形态 A：流量确实走了跳板机的 direct-tcpip',
            jump.stats.forwards > 0 && jump.stats.auth > 0,
            `跳转 ${jump.stats.forwards} 次，跳板认证 ${jump.stats.auth} 次`
          ])
          mgr.disconnect(sid1)

          // 3. 形态 C：SOCKS5 代理（带用户名密码）
          const sid2 = await mgr.connect({ ...base, proxy: proxyCfg })
          const ok2 = await waitText(sid2, '[target-shell-ready]')
          const exec2 = await mgr.exec(sid2, 'id')
          checks.push([
            '形态 C：经 SOCKS5 代理连到目标',
            ok2 && exec2.stdout.trim() === 'target:id',
            exec2.stdout.trim()
          ])
          checks.push([
            '形态 C：代理握手和转发都发生',
            socks.stats.authOk > 0 && socks.stats.forwarded > 0,
            `认证 ${socks.stats.authOk} 次，转发 ${socks.stats.forwarded} 次`
          ])
          mgr.disconnect(sid2)

          // 4. 叠加：代理 → 跳板机 → 目标（代理挂在最外层跳板机上）
          serversById.set('jump', { ...serversById.get('jump')!, proxy: proxyCfg })
          const before = socks.stats.connections
          const sid3 = await mgr.connect({ ...base, via: 'jump' })
          const ok3 = await waitText(sid3, '[target-shell-ready]')
          const exec3 = await mgr.exec(sid3, 'date')
          checks.push([
            '叠加：代理 → 跳板机 → 目标',
            ok3 && exec3.stdout.trim() === 'target:date' && socks.stats.connections === before + 1,
            `${exec3.stdout.trim()}，代理连接数 ${socks.stats.connections}`
          ])
          mgr.disconnect(sid3)
          serversById.set('jump', { ...serversById.get('jump')!, proxy: undefined })

          // 5. 配置错误要给人话，不能静默卡住
          // 真闭环：A → B → A（两个节点都要在配置表里，才能走到防环那一层）
          serversById.set('loopA', { ...base, id: 'loopA', via: 'loopB' })
          serversById.set('loopB', { ...serversById.get('jump')!, id: 'loopB', via: 'loopA' })
          checks.push([
            '防环：A → B → A 报「成环」',
            await expectError(serversById.get('loopA')!, '成环'),
            ''
          ])
          checks.push([
            '跳板机被删除时报「不存在」',
            await expectError({ ...base, via: 'missing-hop' }, '跳板机不存在'),
            ''
          ])

          // 6. 断干净：会话表里不留残留
          checks.push(['断连后会话清空', mgr.listSessions().length === 0, `${mgr.listSessions().length} 个残留`])

          // 7. UI：新建连接对话框要显示新字段。表单改动光靠类型检查看不出渲染事故
          await js(
            `[...document.querySelectorAll('.actions .el-button')].find((b) => b.textContent.includes('新建连接'))?.click()`
          )
          await wait(800)
          const dialog = (await js(`(() => {
            const d = [...document.querySelectorAll('.el-dialog')].find((x) => x.textContent.includes('新建连接'))
            if (!d) return { ok: false }
            const t = d.textContent || ''
            return {
              ok: true,
              via: t.includes('经由跳板机'),
              proxy: t.includes('SOCKS5 代理'),
              options: d.querySelectorAll('.el-select').length
            }
          })()`)) as { ok: boolean; via: boolean; proxy: boolean; options: number }
          checks.push(['UI：跳板机/代理字段渲染', dialog.ok && dialog.via && dialog.proxy, ''])
          await shot('thshell-tunnel-dialog.png')
        } catch (err) {
          checks.push(['tunnel 冒烟执行中断', false, String((err as Error)?.message ?? err)])
        } finally {
          mgr.disconnectAll()
          for (const s of servers) {
            try { s.server.close() } catch { /* 已关 */ }
          }
          try { socks.server.close() } catch { /* 已关 */ }
        }

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
        }
        console.log(`[smoke] tunnel ${failed ? failed + ' 项失败' : '全部通过'}（${checks.length} 项）`)
        finish()
        return
      }

      /**
       * shots 模式：只做「把每个页面截齐」这一件事，不做断言。
       * 用 THSHELL_SHOT_DIR 指到项目外的目录，跑一次得到全套界面截图，用来交付/目检。
       * 顺序刻意从静态页走到活数据页：弹窗会抢焦点，放在最前面截完就关掉。
       */
      if (mode === 'shots') {
        await wait(1800)
        await shot('01-welcome.png')

        // 新建连接弹窗
        // 新建连接弹窗（按文案点，不按下标 —— 标题栏前面还会继续加按钮）
        await js(
          `[...document.querySelectorAll('.actions .el-button')].find((b) => b.textContent.includes('新建连接'))?.click()`
        )
        await wait(900)
        await shot('02-dialog-new-server.png')
        await js(`document.querySelector('.el-dialog__headerbtn')?.click()`)
        await wait(500)

        // 设置弹窗（第三个按钮是圆形图标按钮）
        await js(`document.querySelector('.actions .el-button.is-circle')?.click()`)
        await wait(800)
        await shot('03-dialog-settings.png')
        await js(`document.querySelector('.el-dialog__headerbtn')?.click()`)
        await wait(400)

        // 双击侧栏第一台服务器，走完 配置→IPC→SSH→终端
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(5500)
        await shot('04-terminal.png')

        const seg = (text: string) =>
          js(
            `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('${text}'))?.click()`
          )

        await seg('文件')
        await wait(2000)
        await shot('05-files.png')

        // 监控页要等两次采样做差分，别截太早（否则 CPU 曲线是空的）
        await seg('监控')
        await wait(3500)
        await shot('06-monitor.png')

        await seg('系统')
        await wait(3000)
        await shot('07-system.png')

        // 浅色主题下再看一眼系统页和文件页（浅色最容易暴露对比度问题）
        await js(`document.documentElement.dataset.theme = 'light'`)
        await wait(900)
        await shot('08-system-light.png')
        await seg('文件')
        await wait(1400)
        await shot('09-files-light.png')

        // 切回深色截右键菜单：远程栏第一行，菜单里是全套文件操作
        await js(`document.documentElement.dataset.theme = 'dark'`)
        await wait(700)
        await js(
          `(() => {
            const row = document.querySelectorAll('.fm .panes .pane')[1]?.querySelector('.row')
            if (!row) return 'no-row'
            const r = row.getBoundingClientRect()
            row.dispatchEvent(new MouseEvent('contextmenu', {
              bubbles: true, cancelable: true, clientX: r.left + 120, clientY: r.top + 12
            }))
            return 'ok'
          })()`
        )
        await wait(600)
        await shot('10-remote-menu.png')

        /* ---------------- 以下补拍本轮新增的功能 ---------------- */

        // 展示页上原有的图全是浅色，这一批也统一成浅色，混进深色会显得像两套产品
        await js(`document.documentElement.dataset.theme = 'light'`)
        await wait(900)

        // 11. 权限与属主弹窗。
        // 上一张 shot() 会让窗口重新聚焦，右键菜单在这中间已经被 closeMenu 收掉了，
        // 所以这里必须重新右键一次，不能接着用上一张的状态。
        await js(
          `(() => {
            const row = document.querySelectorAll('.fm .panes .pane')[1]?.querySelector('.row')
            if (!row) return 'no-row'
            row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
            const r = row.getBoundingClientRect()
            row.dispatchEvent(
              new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 120, clientY: r.top + 12 })
            )
            return 'ok'
          })()`
        )
        await wait(600)
        await js(
          `[...document.querySelectorAll('.ctx-menu .ctx-item')].find((e) => e.textContent.includes('权限与属主'))?.click()`
        )
        await wait(1400)
        await shot('11-perm-dialog.png')
        await js(`document.querySelector('.perm-dialog .el-dialog__footer .el-button')?.click()`)
        await wait(500)

        // 12~13. 概览：Compose 项目（行内启停/拉取/导出 + 展开服务）
        await seg('Docker')
        await wait(2400)
        await js(
          `[...document.querySelectorAll('.dk-sub .seg-btn')].find((b) => b.textContent.includes('概览'))?.click()`
        )
        // compose 是登进服务器后才发起的第二拨请求，等到 DOM 里真出现再截
        for (let i = 0; i < 50; i++) {
          const ready = (await js(`!!document.querySelector('.compose-row')`)) as boolean
          if (ready) break
          await wait(300)
        }
        await wait(1500)
        await shot('12-overview.png')

        // 展开第一个项目的服务列表，并把 Compose 区顶到视口上沿
        await js(`document.querySelector('.compose-row .cmp-caret')?.click()`)
        await wait(1600)
        await js(`(() => {
          const box = document.querySelector('.dk-body')
          const t = document.querySelector('.cmp-wrap')
          if (box && t) box.scrollTop += t.getBoundingClientRect().top - box.getBoundingClientRect().top - 36
          return 1
        })()`)
        await wait(500)
        await shot('13-compose.png')

        // 14. 系统服务：开机列做成可点胶囊（开机自启 / 手动 / 被依赖）
        await seg('系统服务')
        for (let i = 0; i < 40; i++) {
          const n = (await js(`document.querySelectorAll('.boot-btn').length`)) as number
          if (n > 0) break
          await wait(300)
        }
        await wait(1200)
        await shot('14-services-boot.png')

        /*
         * 17. 悬停提示：确认页头「提权」这类按钮的说明走的是应用内浮层，
         * 不是浏览器原生的白底灰条。原生 title 要等 1 秒、且不跟深色主题，
         * 所以这里必须真的把鼠标移上去看 popper 有没有出来。
         */
        mainWindow!.webContents.sendInputEvent({ type: 'mouseMove', x: 620, y: 320 })
        await wait(200)
        const tipBox = (await js(`(() => {
          const b = document.querySelector('.pane-ops .sudo-btn')
          if (!b) return null
          const r = b.getBoundingClientRect()
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
        })()`)) as { x: number; y: number } | null
        if (tipBox) {
          mainWindow!.webContents.sendInputEvent({
            type: 'mouseMove',
            x: tipBox.x,
            y: tipBox.y
          })
          // 合成的 mouseMove 要等渲染层空闲才派发 mouseenter，再加 400ms 的 show-after，
          // 900ms 量过不够；这里给足，免得断言比截图早半拍
          await wait(1800)
          const tip = (await js(`(() => {
            const hit = [...document.querySelectorAll('.el-popper')].find((p) => {
              const cs = getComputedStyle(p)
              return cs.display !== 'none' && cs.visibility !== 'hidden' && (p.textContent || '').includes('授权一次')
            })
            return hit ? (hit.textContent || '').trim() : ''
          })()`)) as string
          console.log(`[shots] 悬停提示 = ${tip || '（没出现）'}`)
          await shot('17-tooltip.png')
          mainWindow!.webContents.sendInputEvent({ type: 'mouseMove', x: 620, y: 320 })
          await wait(300)
        } else {
          // root 会话本来就不该有这颗按钮，浮层验证交给 18（纯图标按钮）那张
          console.log('[shots] 悬停提示 = （root 会话没有提权按钮，见 18-tooltip-icon.png）')
        }

        // 18. 标题栏只有图标的按钮：同一套浮层，位置得贴在下沿而不是盖住侧栏
        const gearBox = (await js(`(() => {
          const b = document.querySelector('.titlebar [aria-label="设置"]')
          if (!b) return null
          const r = b.getBoundingClientRect()
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
        })()`)) as { x: number; y: number } | null
        if (gearBox) {
          mainWindow!.webContents.sendInputEvent({ type: 'mouseMove', x: gearBox.x, y: gearBox.y })
          await wait(1800)
          const gearTip = (await js(`(() => {
            const hit = [...document.querySelectorAll('.el-popper')].find((p) => {
              const cs = getComputedStyle(p)
              return cs.display !== 'none' && cs.visibility !== 'hidden' && (p.textContent || '').includes('设置')
            })
            return hit ? (hit.textContent || '').trim() : ''
          })()`)) as string
          console.log(`[shots] 图标按钮提示 = ${gearTip || '（没出现）'}`)
          await shot('18-tooltip-icon.png')
          mainWindow!.webContents.sendInputEvent({ type: 'mouseMove', x: 620, y: 320 })
          await wait(300)
        }

        // 19. 系统页底部：防火墙栏目（四种实现只报实际生效的那层）
        // 前一步停在容器页，切页偶发被残留浮层吃掉点击 —— 关掉浮层再重试轮次，
        // 否则截出来是容器页，图还是能存但内容全错
        await js(
          `document.querySelector('.el-overlay') && document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`
        )
        await wait(400)
        let fwReady = false
        for (let round = 0; round < 3 && !fwReady; round++) {
          await seg('系统')
          for (let i = 0; i < 20; i++) {
            fwReady = (await js(
              `[...document.querySelectorAll('.sys-body h4')].some((h) => h.textContent.includes('系统防火墙'))`
            )) as boolean
            if (fwReady) break
            await wait(300)
          }
        }
        if (!fwReady) console.log('[shots] 19 未能切到系统页，这张图不可用')
        await wait(1200)
        await js(`(() => {
          const box = document.querySelector('.sys-body')
          if (box) box.scrollTop = box.scrollHeight
          return 1
        })()`)
        await wait(600)
        await shot('19-firewall.png')

        // 15~16. 导入导向：确认页 + 步骤条。
        // 这里把文件选择换成固定路径、把导入 IPC 换成"只发步骤事件"的假实现：
        // 真跑一次要往生产机传包 + docker load，为一张图不值得。
        ipcMain.removeHandler('dialog:pickFiles')
        register('dialog:pickFiles', async () => [path.join(os.tmpdir(), 'landrevive-compose.tar.gz')])
        ipcMain.removeHandler('docker:compose-import')
        register('docker:compose-import', async (sessionId: string) => {
          const send = (step: string, message: string) =>
            mainWindow!.webContents.send('docker:compose-import-step', { sessionId, step, message })
          send('upload', '上传归档 → /tmp/thshell-compose-4821.tar.gz  42.6 MB')
          await wait(700)
          send('unpack', '解包：3 个 compose 文件、1 个镜像包（sha256 一致）')
          await wait(700)
          send('files', '还原到 /opt/landrevive-model（docker-compose.yml / .env / MANIFEST）')
          // 停在第三格：截图要的就是"进行中"，返回一个永不落地的 Promise 最省事
          await new Promise((r) => setTimeout(r, 120_000))
          return { ok: true, project: 'landrevive-model', containers: 2, dir: '/opt/landrevive-model' }
        })
        await seg('Docker')
        await wait(1800)
        await js(
          `[...document.querySelectorAll('.dk-sub .seg-btn')].find((b) => b.textContent.includes('概览'))?.click()`
        )
        await wait(2200)
        await js(`(() => {
          const box = document.querySelector('.dk-body')
          const t = document.querySelector('.compose-row')
          if (box && t) box.scrollTop += t.getBoundingClientRect().top - box.getBoundingClientRect().top - 250
          return 1
        })()`)
        await wait(400)
        await js(
          `[...document.querySelectorAll('.sec-head .el-button')].find((b) => b.textContent.includes('导入项目'))?.click()`
        )
        await wait(900)
        await shot('15-compose-import.png')
        await js(
          `document.querySelector('.compose-import-dialog .el-dialog__footer .el-button--primary')?.click()`
        )
        await wait(2200)
        await shot('16-compose-import-steps.png')
        console.log('[shots] 新增功能截图完成')
        // 给 verify.mjs 一个收尾行：shots 只截图不断言，没有 [smoke] 行它会把「跑完了」
        // 误判成「静默退出」并重试一遍，白白多花两分钟
        console.log('[smoke] shots 截图完成')

        finish()
        return
      }

      /**
       * nativebar 模式：验证「切浅色后 Windows 原生标题栏跟着变浅」。
       * capturePage 只能截 web 内容，截不到系统标题栏，所以用 desktopCapturer 截全屏。
       * 启动后先把主题从配置值切到 light（走 applyTheme → IPC → nativeTheme 真链路），
       * 等 DWM 生效再截屏；再切回 dark 截一张对照。
       */
      if (mode === 'nativebar') {
        await wait(2500)
        await js(
          `(() => { const s = window.__store; if (!s) return 'no-store';
            s.config.settings.theme = 'light'; s.applyTheme(); return 'ok' })()`
        )
        await wait(1500)
        const grab = async (name: string) => {
          const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 2560, height: 1440 }
          })
          if (sources[0]) fs.writeFileSync(path.join(shotDir, name), sources[0].thumbnail.toPNG())
        }
        await grab('native-titlebar-light.png')
        await js(
          `(() => { const s = window.__store; s.config.settings.theme = 'dark'; s.applyTheme(); return 'ok' })()`
        )
        await wait(1500)
        await grab('native-titlebar-dark.png')
        console.log('[smoke] nativebar 完成')
        finish()
        return
      }

      /**
       * docker 模式：连第一台服务器 → 等「Docker」页签出现（说明 probe 命中）→
       * 截图容器/镜像/概览/日志/详情，并把行数打到控制台当断言。
       * 没装 docker 的机器上这个页签不该出现，这里也顺便验证一下。
       */
      if (mode === 'docker') {
        /**
         * 组内分段：改一处只跑那一段，别再拿整块 88 项当全量回归。
         *   pnpm verify -- docker:compose      只跑 Compose 导出
         *   pnpm verify -- docker:logs,image   跑两段
         *   pnpm verify -- docker              不分段 = 全跑
         * 前置依赖（容器列表、概览页）由 PART_NEEDS 自动带出来，不用手写一串。
         * KNOWN_PARTS 必须与 scripts/verify.mjs 里的 PARTS.docker 保持一致。
         *
         * 段内代码保持原来的缩进没动：整块重排会让 diff 变成一千多行空白改动，
         * 真出问题时反而看不出改了哪。边界认 `// ── 分段 x` 与 `} // ── /x` 两行注释。
         */
        const KNOWN_PARTS = [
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
        const PARTS = (process.env.THSHELL_SMOKE_PARTS || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        /** 分段 → 它必须先跑的前置分段：选 logs 就自动带上 container + engine */
        const PART_NEEDS: Record<string, string[]> = {
          container: ['engine'],
          logs: ['engine', 'container'],
          exec: ['engine', 'container'],
          image: ['engine'],
          overview: ['engine'],
          registry: ['engine', 'overview'],
          network: ['engine'],
          volume: ['engine']
        }
        const on = (name: string): boolean =>
          !PARTS.length ||
          PARTS.includes(name) ||
          Object.entries(PART_NEEDS).some(
            ([child, needs]) => PARTS.includes(child) && needs.includes(name)
          )
        const unknownParts = PARTS.filter((p) => !KNOWN_PARTS.includes(p))
        if (unknownParts.length) {
          console.log(
            `[smoke] FAIL 未知分段 ${unknownParts.join(',')}（可用：${KNOWN_PARTS.join(' / ')}）`
          )
          finish()
          return
        }
        if (PARTS.length) {
          const implied = KNOWN_PARTS.filter((p) => !PARTS.includes(p) && on(p))
          console.log(`[smoke] 分段：${PARTS.join('+')}（自动带上：${implied.join('+') || '无'}）`)
        }

        /** 切顶层页签：分段共用，不能放进某个 if 里（否则后面的段拿不到） */
        const clickSeg = (text: string) =>
          js(
            `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('${text}'))?.click()`
          )


        // ── 分段 logs：日志取法：tail / since / 跟随命令（pnpm verify -- docker:logs）
        if (on('logs')) {
        // 先做不依赖真机的命令构造断言：日志的两种取法（全量 tail / 增量 since）
        const logCmds: string[] = []
        const fakeExec = async (cmd: string) => {
          logCmds.push(cmd)
          return { code: 0, stdout: '', stderr: '' }
        }
        await dockerContainerLogs(fakeExec, 'abcdef123456', 300, '')
        await dockerContainerLogs(fakeExec, 'abcdef123456', 300, '2026-11-23T07:27:53.123456789Z')
        // since 必须走白名单：非时间戳一律退化成 tail，绝不能把内容拼进命令
        await dockerContainerLogs(fakeExec, 'abcdef123456', 300, '1; rm -rf /')
        const cmdTail = logCmds[0] || ''
        const cmdSince = logCmds[1] || ''
        const cmdBad = logCmds[2] || ''
        console.log(
          `[smoke] ${cmdTail.includes('--tail 300') && !cmdTail.includes('--since') ? 'PASS' : 'FAIL'} 首屏日志按行数取 ${cmdTail}`
        )
        console.log(
          `[smoke] ${cmdSince.includes('--since') && cmdSince.includes('2026-11-23T07:27:53.123456789Z') && !cmdSince.includes('--tail') ? 'PASS' : 'FAIL'} 增量日志按时间戳取 ${cmdSince}`
        )
        console.log(
          `[smoke] ${cmdBad.includes('--tail 300') && !cmdBad.includes('rm -rf') ? 'PASS' : 'FAIL'} 非法 since 退回 tail 且不拼进命令 ${cmdBad}`
        )
        // 流式跟随命令：按容器名（recreate 后重连命中新容器）、tail 边界、重连 tail=0
        const followName = dockerLogsFollowCommand('landrevive-tomcat-1', 300)
        const followZero = dockerLogsFollowCommand('landrevive-tomcat-1', 0)
        // 注入型 ref 会被 safeRef 直接拒绝（throw）—— 这正是要的防护，接住就算 PASS
        let injectedRef = ''
        let refRejected = false
        try {
          injectedRef = dockerLogsFollowCommand('x; rm -rf /', 999999)
        } catch {
          refRejected = true
        }
        const followCap = dockerLogsFollowCommand('web', 999999)
        console.log(
          `[smoke] ${followName.includes('logs -f') && followName.includes('--tail 300') && followName.includes('landrevive-tomcat-1') && !followName.includes('--since') ? 'PASS' : 'FAIL'} 跟随命令按名字+行数取 ${followName}`
        )
        console.log(
          `[smoke] ${followZero.includes('--tail 0') ? 'PASS' : 'FAIL'} 重连接续用 tail=0 ${followZero}`
        )
        console.log(
          `[smoke] ${refRejected && !injectedRef.includes('rm -rf') ? 'PASS' : 'FAIL'} 注入型容器名被 safeRef 拒绝 ${refRejected ? '已拒绝' : injectedRef}`
        )
        console.log(
          `[smoke] ${followCap.includes('--tail 5000') ? 'PASS' : 'FAIL'} tail 封顶 5000 ${followCap}`
        )
        } // ── /logs

        // ── 分段 image：镜像导入导出命令（pnpm verify -- docker:image）
        if (on('image')) {
        // 镜像导入导出：stdout/stdin 直连，不再落远程 /tmp；仍验镜像名注入防护
        const saveCmd = dockerImageSaveStreamCommand('nginx:1.27')
        const loadCmd = dockerImageLoadStreamCommand()
        let badSave = ''
        try {
          badSave = dockerImageSaveStreamCommand('x; rm -rf /')
        } catch {
          badSave = 'REJECTED'
        }
        const saveStreamOk =
          saveCmd.startsWith('docker save ') &&
          saveCmd.includes("'nginx:1.27'") &&
          !saveCmd.includes(' -o ') &&
          !saveCmd.includes('2>&1')
        console.log(`[smoke] ${saveStreamOk ? 'PASS' : 'FAIL'} 导出走 stdout 且不并 stderr ${saveCmd}`)
        console.log(
          `[smoke] ${loadCmd === 'docker load' ? 'PASS' : 'FAIL'} 导入从 stdin 读 ${loadCmd}`
        )
        console.log(
          `[smoke] ${!saveCmd.includes('/tmp') && !loadCmd.includes('/tmp') ? 'PASS' : 'FAIL'} 不再使用远程临时文件`
        )
        console.log(
          `[smoke] ${badSave === 'REJECTED' ? 'PASS' : 'FAIL'} 镜像名注入被拒绝 ${badSave}`
        )

        // Compose 项目导出包和镜像包都是 tar(.gz)，选错了 docker load 只会抛
        // 「docker-import-xxx/files: no such file or directory」。用真实字节验一次嗅探。
        {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thsa-'))
          const mkTar = (entries: string[]): Buffer => {
            const blocks = entries.map((n) => {
              const h = Buffer.alloc(512)
              h.write(n, 0, 'utf8')
              h.write('00000000000\0', 124, 'ascii') // size = 0，纯头块
              return h
            })
            blocks.push(Buffer.alloc(1024))
            return Buffer.concat(blocks)
          }
          const saveTar = mkTar(['manifest.json', 'blobs/sha256/aaa'])
          const cmpTar = mkTar([
            './',
            './MANIFEST.json',
            './files/docker-compose.yaml',
            './restore.sh'
          ])
          const fImg = path.join(dir, 'img.tar')
          const fImgGz = path.join(dir, 'img.tar.gz')
          const fCmpGz = path.join(dir, 'cmp.tar.gz')
          fs.writeFileSync(fImg, saveTar)
          fs.writeFileSync(fImgGz, zlib.gzipSync(saveTar))
          fs.writeFileSync(fCmpGz, zlib.gzipSync(cmpTar))
          const k = {
            img: inspectImageArchive(fImg),
            imgGz: inspectImageArchive(fImgGz),
            compose: inspectImageArchive(fCmpGz),
            missing: inspectImageArchive(path.join(dir, 'nope.tar'))
          }
          const kindOk =
            k.img === 'image' && k.imgGz === 'image' && k.compose === 'compose' && k.missing === 'unknown'
          console.log(
            `[smoke] ${kindOk ? 'PASS' : 'FAIL'} 识别 Compose 导出包与镜像包 ${JSON.stringify(k)}`
          )
          fs.rmSync(dir, { recursive: true, force: true })
        }
        } // ── /image

        // ── 分段 install：服务托管（systemd / OpenRC / SysV / 无 init）与预检（pnpm verify -- docker:install）
        if (on('install')) {
        /* ---------- 非 systemd 环境：OpenRC / SysV init / 无 init ---------- */
        const openrcDef = serviceDefine('', 'openrc')
        const openrcStart = serviceStart('', 'openrc').join('\n')
        const openrcStop = serviceStop('', 'openrc').join('\n')
        console.log(
          `[smoke] ${
            openrcDef.includes('#!/sbin/openrc-run') &&
            openrcDef.includes('command_background="yes"') &&
            openrcDef.includes(`command="/usr/local/bin/dockerd"`) &&
            openrcDef.includes('/etc/init.d/docker') &&
            !openrcDef.includes('systemctl')
              ? 'PASS'
              : 'FAIL'
          } OpenRC 服务脚本 ${openrcDef.split('\n').slice(0, 2).join(' | ')}`
        )
        console.log(
          `[smoke] ${
            openrcStart.includes('rc-update add docker default') &&
            openrcStart.includes('rc-service docker start') &&
            openrcStop.includes('rc-update del docker default') &&
            openrcStop.includes('rc-service docker stop')
              ? 'PASS'
              : 'FAIL'
          } OpenRC 注册自启与启停`
        )

        const sysvDef = serviceDefine('', 'sysvinit')
        const sysvStart = serviceStart('', 'sysvinit').join('\n')
        const sysvStop = serviceStop('', 'sysvinit').join('\n')
        console.log(
          `[smoke] ${
            sysvDef.includes('### BEGIN INIT INFO') &&
            sysvDef.includes('chmod 0755') &&
            sysvDef.includes('kill -9') &&
            sysvDef.includes('/var/run/docker.pid') &&
            !sysvDef.includes('systemctl')
              ? 'PASS'
              : 'FAIL'
          } SysV init 脚本带 LSB 头与 pidfile`
        )
        console.log(
          `[smoke] ${
            sysvStart.includes('chkconfig --add docker') &&
            sysvStart.includes('update-rc.d docker defaults') &&
            sysvStart.includes('/etc/init.d/docker start') &&
            sysvStop.includes('chkconfig --del docker') &&
            sysvStop.includes('update-rc.d -f docker remove')
              ? 'PASS'
              : 'FAIL'
          } SysV 兼顾 chkconfig / update-rc.d`
        )

        const noneDef = serviceDefine('', 'none')
        const noneStart = serviceStart('', 'none').join('\n')
        const noneStop = serviceStop('', 'none').join('\n')
        console.log(
          `[smoke] ${
            !noneDef.includes('/etc/init.d') &&
            noneStart.includes('nohup /usr/local/bin/dockerd') &&
            noneStart.includes('</dev/null') &&
            noneStop.includes('/var/run/docker.pid')
              ? 'PASS'
              : 'FAIL'
          } 无 init 时 nohup 后台直跑`
        )

        /** 造一段 probeCommand 的输出，验预检不再拿 systemd 当阻断条件 */
        const probeFixture = (init: string, os: string) => async (cmd: string) => {
          if (cmd.includes('id -u')) return { code: 0, stdout: '0\n', stderr: '' }
          if (cmd.includes('@@ARCH@@')) {
            return {
              code: 0,
              stdout: [
                '@@ARCH@@',
                'x86_64',
                '@@KERNEL@@',
                '5.15.0',
                '@@OS@@',
                os,
                '@@DISK@@',
                '/dev/sda1 100000000000 5000000000 95000000000 5% /',
                '@@DOCKER@@',
                '',
                '@@INIT@@',
                init,
                '@@OLD@@',
                'none|-|-',
                '@@IPTABLES@@',
                'YES'
              ].join('\n'),
              stderr: ''
            }
          }
          return { code: 0, stdout: '', stderr: '' }
        }
        const pOpenrc = await probeInstall(probeFixture('openrc', 'Alpine Linux v3.20'))
        const pSysv = await probeInstall(probeFixture('sysvinit', 'CentOS release 6.10 (Final)'))
        const pNone = await probeInstall(probeFixture('none', 'Debian GNU/Linux 12 (bookworm)'))
        console.log(
          `[smoke] ${
            pOpenrc.initSystem === 'openrc' &&
            !pOpenrc.blockers.length &&
            pOpenrc.initLabel === 'OpenRC' &&
            pOpenrc.warnings.some((w) => w.includes('OpenRC'))
              ? 'PASS'
              : 'FAIL'
          } 预检不再用 systemd 卡安装 init=${pOpenrc.initSystem} blockers=${pOpenrc.blockers.length}`
        )
        console.log(
          `[smoke] ${
            pSysv.initSystem === 'sysvinit' &&
            !pSysv.blockers.length &&
            pNone.initSystem === 'none' &&
            !pNone.blockers.length &&
            pNone.warnings.some((w) => w.includes('重启'))
              ? 'PASS'
              : 'FAIL'
          } SysV / 无 init 也能装 sysv=${pSysv.blockers.length} none=${pNone.blockers.length}`
        )

        // 旧 daemon.json 里若写着 fd://（systemd socket activation 专用），非 systemd 下必须换掉
        const fdCfg = normalizeDaemonHosts(
          { hosts: ['fd://', 'unix:///var/run/docker.sock'] },
          'openrc'
        )
        const fdKeep = normalizeDaemonHosts({ hosts: ['fd://'] }, 'systemd')
        const fdNone = normalizeDaemonHosts({ hosts: ['tcp://0.0.0.0:2375'] }, 'openrc')
        console.log(
          `[smoke] ${
            fdCfg.changed &&
            fdCfg.hosts?.length === 1 &&
            (fdCfg.hosts?.[0] ?? '') === 'unix:///var/run/docker.sock' &&
            !fdKeep.changed &&
            !fdNone.changed
              ? 'PASS'
              : 'FAIL'
          } 非 systemd 下 fd:// 换成 unix socket 并去重 ${JSON.stringify(fdCfg.hosts)}`
        )
        } // ── /install

        // ── 分段 compose：Compose 导出：清单、恢复脚本、缺失与反推（pnpm verify -- docker:compose）
        if (on('compose')) {
        /* ---- 项目动作：up / down 的命令拼装、安全校验、服务列表过滤 ---- */
        const cmpActCmds: string[] = []
        // 整段脚本一次 exec，桩必须一律回 rc=0 —— 不能按「含 docker compose version」特判，
        // 脚本本身就带这行，特判会让成功路径也拿不到 rc
        const cmpActExec = async (cmd: string) => {
          cmpActCmds.push(cmd)
          return { code: 0, stdout: 'Container landrevive-web-1  Started\nrc=0', stderr: '' }
        }
        let cmpUpOut = ''
        let cmpUpErr = ''
        try {
          cmpUpOut = await dockerComposeAction(cmpActExec, {
            name: 'landrevive',
            configFiles: [
              '/database/LandRevive/docker-compose.yml',
              '/database/LandRevive/docker-compose.override.yml'
            ],
            action: 'up'
          })
        } catch (err) {
          // 断言里要看到原因，不能让一个未捕获异常把整段后续都带走
          cmpUpErr = err instanceof Error ? err.message : String(err)
        }
        const upScript = cmpActCmds.join('\n')
        // 兼容 v1 的前缀判断必须每次都跑；-f 按原顺序，项目名单独 -p
        console.log(
          `[smoke] ${
            upScript.includes('if docker compose version') &&
            !cmpUpErr &&
            upScript.includes(
              "$DC -p 'landrevive' -f '/database/LandRevive/docker-compose.yml' -f '/database/LandRevive/docker-compose.override.yml' up -d"
            ) &&
            cmpUpOut.includes('Started')
              ? 'PASS'
              : 'FAIL'
          } compose 启动按 -p + 多个 -f 拼命令 ${cmpUpErr || upScript.split('\n').slice(-1)[0]}`
        )

        cmpActCmds.length = 0
        let downErr = ''
        try {
          await dockerComposeAction(cmpActExec, { name: 'landrevive', configFiles: [], action: 'down' })
        } catch (err) {
          downErr = err instanceof Error ? err.message : String(err)
        }
        const downScript = cmpActCmds.join('\n')
        console.log(
          `[smoke] ${
            !downErr &&
            downScript.includes("$DC -p 'landrevive' down") &&
            !downScript.includes(' -f ')
              ? 'PASS'
              : 'FAIL'
          } compose down 只按项目名，不带 -f（配置文件可能已不在）${downErr} `
        )

        // 项目名和配置文件路径都拼进 shell：必须在发命令之前拦住
        let cmpActBadName = ''
        let cmpActBadPath = ''
        const cmpGuardBefore = cmpActCmds.length
        try {
          await dockerComposeAction(cmpActExec, { name: 'x; rm -rf /', configFiles: [], action: 'down' })
          cmpActBadName = 'NOT-REJECTED'
        } catch (err) {
          cmpActBadName = err instanceof Error ? err.message : String(err)
        }
        try {
          await dockerComposeAction(cmpActExec, {
            name: 'ok',
            configFiles: ['relative/docker-compose.yml'],
            action: 'up'
          })
          cmpActBadPath = 'NOT-REJECTED'
        } catch (err) {
          cmpActBadPath = err instanceof Error ? err.message : String(err)
        }
        console.log(
          `[smoke] ${
            cmpActBadName.includes('非法') &&
            cmpActBadPath.includes('非法') &&
            cmpActCmds.length === cmpGuardBefore
              ? 'PASS'
              : 'FAIL'
          } compose 非法项目名 / 相对路径在发命令前拦住 `
        )

        // 服务列表用 label 过滤，且项目名同样过白名单
        cmpActCmds.length = 0
        const svcExec = async (cmd: string) => {
          cmpActCmds.push(cmd)
          return {
            code: 0,
            // 真实命令是两段（列表 + 策略），桩也得这么给，否则解析器拿不到 @@PS@@ 段
            stdout:
              '@@PS@@\n{"ID":"abc","Names":"landrevive-web-1","State":"running"}\n' +
              '@@POL@@\nabc|always|0\n',
            stderr: ''
          }
        }
        const svcList = await dockerComposeServices(svcExec, 'landrevive')
        console.log(
          `[smoke] ${
            svcList.length === 1 &&
            svcList[0].name === 'landrevive-web-1' &&
            svcList[0].restart === 'always' &&
            cmpActCmds[0].includes("--filter 'label=com.docker.compose.project=landrevive'")
              ? 'PASS'
              : 'FAIL'
          } compose 服务列表按项目 label 过滤 ${cmpActCmds[0]}`
        )

        /**
         * Compose 项目导出：只验命令编排（真导一次要看项目体积）。
         * 假 exec 让 docker ps 回两个重复镜像、inspect 回 200/300MB、df 回 100GB，
         * 这样镜像去重、save 目标、清单内容、恢复脚本、临时目录清理都能断言。
         */
        const cmpCmds: string[] = []
        const cmpExec = async (cmd: string) => {
          cmpCmds.push(cmd)
          // 两个配置文件都在服务器上（正常情况）
          if (cmd.includes('test -f') && cmd.includes('docker-compose')) {
            return { code: 0, stdout: 'YES\n', stderr: '' }
          }
          if (cmd.includes('docker ps -a --filter')) {
            return { code: 0, stdout: 'nginx:1.27\nmysql:8.0\nnginx:1.27\n', stderr: '' }
          }
          if (cmd.includes('docker image inspect')) {
            return {
              code: 0,
              // 现在按镜像逐个 inspect：每个 250MB，两个镜像合计 500MB
              stdout: `${250 * 1024 * 1024}\n`,
              stderr: ''
            }
          }
          if (cmd.includes('df -Pk /tmp')) {
            return {
              code: 0,
              stdout:
                'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 104857600 1000 104856600 1% /\n',
              stderr: ''
            }
          }
          if (cmd.includes('hostname')) return { code: 0, stdout: 'ycx-206\n', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        }
        const cmpPlan = await prepareComposeBundle(
          cmpExec,
          {
            name: 'landrevive',
            configFiles: '/opt/landrevive/docker-compose.yml,/opt/landrevive/docker-compose.override.yml',
            status: 'running(4)'
          },
          { includeImages: true }
        )
        const cmpText = cmpCmds.join('\n')
        const decodeB64 = (cmd: string) => {
          const m = cmd.match(/printf '%s' '([A-Za-z0-9+/=]+)'/)
          return m ? Buffer.from(m[1], 'base64').toString('utf8') : ''
        }
        const cmpManifest = decodeB64(cmpCmds.find((c) => c.includes('/MANIFEST.json')) || '')
        const cmpRestore = decodeB64(cmpCmds.find((c) => c.includes('/restore.sh')) || '')
        let cmpJson: Record<string, unknown> = {}
        try {
          cmpJson = JSON.parse(cmpManifest) as Record<string, unknown>
        } catch {
          cmpJson = {}
        }
        const cpCount = cmpCmds.filter((c) => c.trim().startsWith('cp -a')).length
        console.log(
          `[smoke] ${
            cpCount === 2 &&
            cmpText.includes("cp -a '/opt/landrevive/docker-compose.yml'") &&
            cmpText.includes('docker-compose.override.yml')
              ? 'PASS'
              : 'FAIL'
          } compose 导出收集两个配置文件 ${cpCount}`
        )
        const saveLine = cmpCmds.find((c) => c.includes('docker save -o')) || ''
        console.log(
          `[smoke] ${
            cmpPlan.images.length === 2 &&
            [...cmpPlan.images].sort().join(',') === 'mysql:8.0,nginx:1.27' &&
            saveLine.includes(`${cmpPlan.dir}/images.tar`) &&
            saveLine.includes("'nginx:1.27'") &&
            saveLine.includes("'mysql:8.0'")
              ? 'PASS'
              : 'FAIL'
          } compose 导出镜像去重后 docker save ${JSON.stringify(cmpPlan.images)}`
        )
        console.log(
          `[smoke] ${
            cmpJson.project === 'landrevive' &&
            cmpJson.host === 'ycx-206' &&
            Array.isArray(cmpJson.images) &&
            (cmpJson.images as string[]).length === 2 &&
            cmpJson.includesImages === true
              ? 'PASS'
              : 'FAIL'
          } compose 导出清单记录项目/来源主机/镜像 ${JSON.stringify(cmpJson).slice(0, 160)}`
        )
        console.log(
          `[smoke] ${
            cmpRestore.includes('docker load -i images.tar') &&
            cmpRestore.includes("docker compose -p 'landrevive'") &&
            cmpRestore.includes("-f 'files/docker-compose.yml'") &&
            cmpRestore.includes("-f 'files/docker-compose.override.yml'") &&
            cmpRestore.includes('up -d')
              ? 'PASS'
              : 'FAIL'
          } compose 恢复脚本按原项目名与文件顺序启动 ${cmpRestore.replace(/\n/g, ' | ').slice(0, 160)}`
        )
        console.log(
          `[smoke] ${
            cmpPlan.streamCommand === `tar -czf - -C '${cmpPlan.dir}' .` &&
            cmpPlan.cleanup === `rm -rf '${cmpPlan.dir}' '${cmpPlan.dir}.tar.gz'` &&
            cmpPlan.estimatedBytes === 500 * 1024 * 1024 && !('streamBytes' in cmpPlan)
              ? 'PASS'
              : 'FAIL'
          } compose 兜底流式命令、临时目录与包一起清、不给 gzip 后体积瞎估 ${
            cmpPlan.streamCommand
          }`
        )

        /*
         * 打包落盘：这是进度条拿到真实分母的唯一来源。
         *
         * 断言三件事：命令真的 -czf 到 <dir>.tar.gz（不是打进包里）、
         * wc -c 的值被原样当 bytes 返回、空间不足时给 null 而不是抛错（要能降级）。
         */
        const packCmds: string[] = []
        const packExec = async (cmd: string) => {
          packCmds.push(cmd)
          if (cmd.includes('df -Pk /tmp')) {
            return {
              code: 0,
              stdout:
                'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 104857600 1000 104856600 1% /\n',
              stderr: ''
            }
          }
          if (cmd.startsWith('tar -czf')) return { code: 0, stdout: '', stderr: '' }
          if (cmd.includes('wc -c <')) return { code: 0, stdout: '139586437\n', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        }
        const packed = await packComposeBundle(packExec, '/tmp/thshell-compose-abc', 500 * 1024 * 1024)
        const packTar = packCmds.find((c) => c.startsWith('tar -czf')) || ''
        console.log(
          `[smoke] ${
            !!packed &&
            packed.bytes === 139586437 &&
            packTar === `tar -czf '/tmp/thshell-compose-abc.tar.gz' -C '/tmp/thshell-compose-abc' . 2>&1` &&
            packCmds.some((c) => c.includes("wc -c < '/tmp/thshell-compose-abc.tar.gz'"))
              ? 'PASS'
              : 'FAIL'
          } compose 先落 tar.gz 再取真实字节 ${packTar} → ${packed?.bytes}`
        )

        // /tmp 只剩 10 MB：不能写半个包，直接给 null 让调用方降级为流式
        const tightExec = async (cmd: string) => {
          if (cmd.includes('df -Pk /tmp')) {
            return {
              code: 0,
              stdout:
                'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 104857600 104847600 10240 99% /\n',
              stderr: ''
            }
          }
          return { code: 0, stdout: '', stderr: '' }
        }
        let tightPacked: unknown = 'THREW'
        try {
          tightPacked = await packComposeBundle(tightExec, '/tmp/thshell-compose-def', 500 * 1024 * 1024)
        } catch {
          tightPacked = 'THREW'
        }
        console.log(
          `[smoke] ${tightPacked === null ? 'PASS' : 'FAIL'} compose /tmp 放不下整包时降级为流式 ${String(
            tightPacked
          )}`
        )

        // tar 中途被写满（预判没拦住）：删半成品、返回 null，同样降级
        const fullExec = async (cmd: string) => {
          if (cmd.includes('df -Pk /tmp')) {
            return { code: 0, stdout: 'Filesystem 1024-blocks Used Available\n/dev/sda1 104857600 1000 104856600\n', stderr: '' }
          }
          if (cmd.startsWith('tar -czf')) {
            return { code: 2, stdout: "tar: ./images.tar: Cannot write: No space left on device\n", stderr: '' }
          }
          return { code: 0, stdout: '', stderr: '' }
        }
        let fullPacked: unknown = 'THREW'
        try {
          fullPacked = await packComposeBundle(fullExec, '/tmp/thshell-compose-ghi', 0)
        } catch {
          fullPacked = 'THREW'
        }
        console.log(
          `[smoke] ${fullPacked === null ? 'PASS' : 'FAIL'} compose 打包被写满时删半成品并降级 ${String(
            fullPacked
          )}`
        )

        /*
         * total 是估算的分母，成功时**不能**把它当成实际字节。
         * 曾经 finish() 里有一句 `transferred = total`，结果 Compose 包落到磁盘 133 MB，
         * 传输记录里却写着镜像原始大小 412 MB，跟资源管理器对不上。
         */
        const repFrames: TransferProgress[] = []
        const rep = createReporter(
          {
            sessionId: 'smoke',
            direction: 'download',
            filename: 'demo.tar.gz',
            from: 'compose demo',
            to: '/tmp/demo.tar.gz',
            total: 1000
          },
          (p) => repFrames.push(p)
        )
        rep.add(320)
        rep.finish()
        const repLast = repFrames[repFrames.length - 1]
        console.log(
          `[smoke] ${
            !!repLast && repLast.done && repLast.transferred === 320 && repLast.total === 1000
              ? 'PASS'
              : 'FAIL'
          } 传输完成保留真实字节，不拿估算分母顶替 ${JSON.stringify({
            transferred: repLast?.transferred,
            total: repLast?.total
          })}`
        )

        // 只导定义：不碰 docker save，恢复脚本也不 load 镜像
        const cmpCmds2: string[] = []
        const cmpExec2 = async (cmd: string) => {
          cmpCmds2.push(cmd)
          if (cmd.includes('test -f') && cmd.includes('docker-compose')) {
            return { code: 0, stdout: 'YES\n', stderr: '' }
          }
          return { code: 0, stdout: cmd.includes('hostname') ? 'ycx-206\n' : '', stderr: '' }
        }
        const cmpPlan2 = await prepareComposeBundle(
          cmpExec2,
          { name: 'planning-eval', configFiles: '/data/planning-eval/docker-compose.yml' },
          { includeImages: false }
        )
        const cmpRestore2 = decodeB64(cmpCmds2.find((c) => c.includes('/restore.sh')) || '')
        console.log(
          `[smoke] ${
            !cmpCmds2.some((c) => c.includes('docker save')) &&
            cmpPlan2.images.length === 0 &&
            !cmpRestore2.includes('docker load') &&
            cmpRestore2.includes("docker compose -p 'planning-eval'")
              ? 'PASS'
              : 'FAIL'
          } compose 只导定义时不打包镜像 ${cmpPlan2.files.join(',')}`
        )

        // 注入与非法输入：项目名进 label 过滤、配置路径进 cp，都必须先过白名单
        let cmpBadName = ''
        try {
          await prepareComposeBundle(cmpExec2, { name: 'x; rm -rf /', configFiles: '/a/b.yml' }, { includeImages: false })
          cmpBadName = 'NOT-REJECTED'
        } catch {
          cmpBadName = 'REJECTED'
        }
        const cmpRel = parseComposeConfigFiles('docker-compose.yml, /abs/ok.yml, /bad\nrm -rf /')
        console.log(
          `[smoke] ${
            cmpBadName === 'REJECTED' &&
            cmpRel.length === 2 &&
            cmpRel.includes('docker-compose.yml') &&
            cmpRel.includes('/abs/ok.yml') &&
            !cmpRel.some((f) => f.includes('\n'))
              ? 'PASS'
              : 'FAIL'
          } compose 项目名与配置路径白名单 ${cmpBadName} ${JSON.stringify(cmpRel)}`
        )

        // 部分缺失：跳过服务器上不存在的那份，归档里只留能读到的
        const cmpCmds3: string[] = []
        const cmpExec3 = async (cmd: string) => {
          cmpCmds3.push(cmd)
          if (cmd.includes('test -f')) {
            return { code: 0, stdout: cmd.includes('override') ? 'NO\n' : 'YES\n', stderr: '' }
          }
          if (cmd.includes('hostname')) return { code: 0, stdout: 'ycx-206\n', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        }
        const cmpPlan3 = await prepareComposeBundle(
          cmpExec3,
          {
            name: 'landrevive',
            configFiles: '/database/LandRevive/docker-compose.yml,/D:/IdeaProjects/LandRevive/docker-compose.override.yml'
          },
          { includeImages: false }
        )
        console.log(
          `[smoke] ${
            !cmpPlan3.generated &&
            cmpPlan3.files.length === 1 &&
            cmpPlan3.files[0] === 'docker-compose.yml' &&
            cmpPlan3.missingFiles.length === 1 &&
            cmpPlan3.missingFiles[0].includes('override')
              ? 'PASS'
              : 'FAIL'
          } compose 导出跳过服务器上缺失的配置文件 ${JSON.stringify(cmpPlan3.files)} / ${JSON.stringify(cmpPlan3.missingFiles)}`
        )

        // 全部缺失：按运行中的容器反推一份 compose（docker context 部署的项目只能这样导）
        const cmpCmds4: string[] = []
        const inspectFixture = [
          {
            Name: '/p-web-1',
            Config: {
              Image: 'nginx:1.27',
              Env: ['TZ=Asia/Shanghai', 'API_TOKEN=a$b', 'PATH=/usr/bin:/bin'],
              Labels: { 'com.docker.compose.service': 'web' }
            },
            HostConfig: {
              RestartPolicy: { Name: 'unless-stopped' },
              PortBindings: { '80/tcp': [{ HostIp: '', HostPort: '8080' }] }
            },
            Mounts: [
              { Type: 'volume', Name: 'p_html', Destination: '/usr/share/nginx/html', RW: true }
            ],
            NetworkSettings: { Networks: { p_default: {} } }
          },
          {
            Name: '/p-db-1',
            Config: { Image: 'postgres:15', Labels: { 'com.docker.compose.service': 'db' } },
            HostConfig: { RestartPolicy: { Name: 'always' } },
            Mounts: [{ Type: 'bind', Source: '/data/pg', Destination: '/var/lib/postgresql/data', RW: true }],
            NetworkSettings: { Networks: { p_default: {} } }
          }
        ]
        const cmpExec4 = async (cmd: string) => {
          cmpCmds4.push(cmd)
          if (cmd.includes('test -f')) return { code: 0, stdout: 'NO\n', stderr: '' }
          // 镜像自带 ENV：PATH 应被过滤掉，TZ / TOKEN 这类项目变量要留下
          if (cmd.includes('docker image inspect')) {
            return { code: 0, stdout: '["PATH=/usr/bin:/bin"]\n', stderr: '' }
          }
          if (cmd.includes('docker inspect $(docker ps')) {
            return { code: 0, stdout: JSON.stringify(inspectFixture), stderr: '' }
          }
          if (cmd.includes('hostname')) return { code: 0, stdout: 'ycx-206\n', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        }
        const cmpPlan4 = await prepareComposeBundle(
          cmpExec4,
          { name: 'p', configFiles: 'D:\\proj\\docker-compose.yml' },
          { includeImages: false }
        )
        const genCmd = cmpCmds4.find((c) => c.includes('docker-compose.generated.yml')) || ''
        const genYaml = decodeB64(genCmd)
        console.log(
          `[smoke] ${
            cmpPlan4.generated &&
            cmpPlan4.files.length === 1 &&
            cmpPlan4.files[0] === 'docker-compose.generated.yml' &&
            cmpPlan4.missingFiles.length === 1 &&
            genYaml.includes('image: "nginx:1.27"') &&
            genYaml.includes('"8080:80"') &&
            genYaml.includes('"TZ=Asia/Shanghai"') &&
            genYaml.includes('a$$b') &&
            !genYaml.includes('PATH=') &&
            genYaml.includes('"p_html:/usr/share/nginx/html"') &&
            genYaml.includes('"/data/pg:/var/lib/postgresql/data"') &&
            genYaml.includes('"web":') &&
            genYaml.includes('"db":')
              ? 'PASS'
              : 'FAIL'
          } compose 配置文件全缺时从容器反推 ${genYaml.replace(/\n/g, ' | ').slice(0, 200)}`
        )
        console.log(
          `[smoke] ${
            // 反推出来的网络/卷不能标 external —— 目标机上没有，compose up 会直接失败。
            // 用 name: 锁原名，缺就建、有就复用。
            genYaml.includes('networks:\n  "p_default":\n    name: "p_default"') &&
            genYaml.includes('volumes:\n  "p_html":\n    name: "p_html"') &&
            !genYaml.includes('external: true')
              ? 'PASS'
              : 'FAIL'
          } compose 反推的网络与卷可自动创建 ${genYaml.slice(-160).replace(/\n/g, ' | ')}`
        )
        // ── Compose 导入：上传 → 解包 → 还原 → load → up → 校验（假 exec，不碰真机）
        const impLocal = path.join(os.tmpdir(), `thshell-smoke-compose-${Date.now()}.tar.gz`)
        fs.writeFileSync(impLocal, Buffer.alloc(64))
        const impManifest = {
          generator: 'ThShell',
          project: 'landrevive',
          host: 'ycx-206',
          files: [
            { name: 'files/docker-compose.yml', source: '/database/LandRevive/docker-compose.yml' },
            {
              name: 'files/docker-compose.override.yml',
              source: '/database/LandRevive/docker-compose.override.yml'
            },
            { name: 'files/.env', source: '/database/LandRevive/.env' }
          ],
          images: ['nginx:1.27', 'mysql:8.0'],
          includesImages: true
        }
        const impSteps: string[] = []
        const impCmds: string[] = []
        const impExec = async (cmd: string) => {
          impCmds.push(cmd)
          if (cmd.includes('df -Pk /tmp')) {
            return {
              code: 0,
              stdout:
                'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 104857600 1000 104856600 1% /\n',
              stderr: ''
            }
          }
          if (cmd.includes('wc -c <') && cmd.includes('bundle.tar.gz')) {
            return { code: 0, stdout: '64\n', stderr: '' }
          }
          if (cmd.includes('tar --no-same-owner -xzf')) return { code: 0, stdout: '', stderr: '' }
          if (cmd.includes('MANIFEST.json')) {
            return { code: 0, stdout: `${JSON.stringify(impManifest)}\n`, stderr: '' }
          }
          if (cmd.includes('ls -1 ')) return { code: 0, stdout: '', stderr: '' }
          if (cmd.includes('printf %s "$HOME"')) return { code: 0, stdout: '/root\n', stderr: '' }
          if (cmd.includes('docker compose version')) return { code: 0, stdout: 'v2\n', stderr: '' }
          if (cmd.includes('test -f') && cmd.includes('images.tar')) {
            return { code: 0, stdout: 'YES\n', stderr: '' }
          }
          if (cmd.includes('wc -c <') && cmd.includes('images.tar')) {
            return { code: 0, stdout: '2097152\n', stderr: '' }
          }
          if (cmd.includes('docker load -i')) {
            return {
              code: 0,
              stdout: 'Loaded image: nginx:1.27\nLoaded image: mysql:8.0\n',
              stderr: ''
            }
          }
          if (cmd.includes('docker ps -aq --filter')) return { code: 0, stdout: '', stderr: '' }
          if (cmd.includes('docker compose -p')) {
            return { code: 0, stdout: 'Container landrevive-web-1  Started\n', stderr: '' }
          }
          if (cmd.includes('docker ps -a --filter')) {
            return {
              code: 0,
              stdout:
                'landrevive-web-1\trunning\tUp 3 seconds\nlandrevive-db-1\trunning\tUp 2 seconds\n',
              stderr: ''
            }
          }
          if (cmd.includes('test -f')) return { code: 0, stdout: 'YES\n', stderr: '' }
          if (cmd.includes('test -d')) return { code: 0, stdout: 'NO\n', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        }
        const impRes = await importComposeProject(impExec, impLocal, {
          onStep: (step) => impSteps.push(step),
          upload: async () => {}
        })
        fs.unlinkSync(impLocal)
        const upCmd = impCmds.find((c) => c.includes('docker compose -p')) || ''
        const stepOrder = ['upload', 'unpack', 'files', 'images', 'start', 'verify']
          .filter((k) => impSteps.includes(k))
          .join(',')
        console.log(
          `[smoke] ${
            impRes.ok &&
            impRes.project === 'landrevive' &&
            impRes.dir === '/database/LandRevive' &&
            impRes.containers === 2 &&
            stepOrder === 'upload,unpack,files,images,start,verify'
              ? 'PASS'
              : 'FAIL'
          } compose 导入按清单还原并起项目 ${JSON.stringify({ dir: impRes.dir, n: impRes.containers, stepOrder })}`
        )
        console.log(
          `[smoke] ${
            upCmd.includes("cd '/database/LandRevive'") &&
            upCmd.includes("-p 'landrevive'") &&
            upCmd.includes("-f '/database/LandRevive/docker-compose.yml'") &&
            upCmd.includes("-f '/database/LandRevive/docker-compose.override.yml'") &&
            !upCmd.includes("-f '/database/LandRevive/.env'") &&
            impCmds.some((c) => c.includes('cp -af') && c.includes('files/.'))
              ? 'PASS'
              : 'FAIL'
          } compose 导入按清单顺序 -f 启动且跳过 .env ${upCmd}`
        )
        // 目标目录进 mkdir / cp：系统目录、相对路径、含 .. 的一律先拒
        let impBadRoot = ''
        let impBadRel = ''
        let impBadDots = ''
        let impHome = ''
        try {
          impHome = await resolveTargetDir(impExec, '~/projects/demo', '')
        } catch {
          impHome = 'THREW'
        }
        try {
          await resolveTargetDir(impExec, '/', '')
          impBadRoot = 'NOT-REJECTED'
        } catch {
          impBadRoot = 'REJECTED'
        }
        try {
          await resolveTargetDir(impExec, 'relative/x', '')
          impBadRel = 'NOT-REJECTED'
        } catch {
          impBadRel = 'REJECTED'
        }
        try {
          await resolveTargetDir(impExec, '/opt/../etc/x', '')
          impBadDots = 'NOT-REJECTED'
        } catch {
          impBadDots = 'REJECTED'
        }
        console.log(
          `[smoke] ${
            impBadRoot === 'REJECTED' &&
            impBadRel === 'REJECTED' &&
            impBadDots === 'REJECTED' &&
            impHome === '/root/projects/demo'
              ? 'PASS'
              : 'FAIL'
          } compose 导入目标目录白名单 ${JSON.stringify({ impHome, impBadRoot, impBadRel, impBadDots })}`
        )

        // 选错文件：镜像包（files/ 里只有 images.tar）要提前说清，不能等到 compose up 才报
        const impNotComposeExec = async (cmd: string) => {
          if (cmd.includes('df -Pk /tmp')) return { code: 0, stdout: '', stderr: '' }
          if (cmd.includes('wc -c <') && cmd.includes('bundle.tar.gz')) {
            return { code: 0, stdout: '64\n', stderr: '' }
          }
          if (cmd.includes('MANIFEST.json')) return { code: 0, stdout: '', stderr: '' }
          if (cmd.includes('ls -1 ')) return { code: 0, stdout: 'images.tar\n', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        }
        const impLocal2 = path.join(os.tmpdir(), `thshell-smoke-compose-bad-${Date.now()}.tar.gz`)
        fs.writeFileSync(impLocal2, Buffer.alloc(64))
        let impNotCompose = ''
        try {
          await importComposeProject(impNotComposeExec, impLocal2, { upload: async () => {} })
          impNotCompose = 'NOT-REJECTED'
        } catch (err) {
          impNotCompose = err instanceof Error ? err.message : String(err)
        }
        fs.unlinkSync(impLocal2)
        console.log(
          `[smoke] ${
            impNotCompose.includes('没有 compose 文件') ? 'PASS' : 'FAIL'
          } compose 导入拦下镜像包 ${impNotCompose.split('\n')[0].slice(0, 60)}`
        )

        // compose CLI 识别：v2 插件 / v1 独立二进制 / 都没有 —— 三种都要认得住
        const cliStub = (out: string) => async () => ({ code: 0, stdout: out, stderr: '' })
        const cliV2 = await detectComposeCli(cliStub('v2\n'))
        const cliV1 = await detectComposeCli(cliStub('v1\n'))
        const cliNone = await detectComposeCli(cliStub('none\n'))
        console.log(
          `[smoke] ${
            cliV2 === 'docker compose' && cliV1 === 'docker-compose' && cliNone === ''
              ? 'PASS'
              : 'FAIL'
          } compose CLI 兼容 v2 插件与 v1 独立二进制 ${JSON.stringify({ cliV2, cliV1, cliNone })}`
        )

        /* ---- 重启策略写回 compose 文件：行级改写，别把文件写坏 ----
           这段是纯逻辑，不连服务器。真实文件改写只在用户点保存时发生，
           所以这里穷举四种落点：替换已有值、块末新增、deploy 冲突注释、service 不存在。 */
        const cmpYml = [
          '# 生产编排',
          'services:',
          '  web:',
          '    image: nginx:1.27',
          '    ports:',
          '      - "8080:80"',
          '    restart: unless-stopped   # 别动',
          '  api:',
          '    image: api:1.0',
          '    environment:',
          '      MODE: prod',
          '  worker:',
          '    image: worker:1.0',
          '    deploy:',
          '      restart_policy:',
          '        condition: on-failure',
          '        max_attempts: 3',
          'volumes:',
          '  data:',
          ''
        ].join('\n')

        const ymlRep = writeComposeRestart(cmpYml, 'web', 'always')
        const ymlRepLine = ymlRep.text.split('\n')[6]
        console.log(
          `[smoke] ${
            ymlRep.action === 'replaced' &&
            ymlRepLine === '    restart: always  # 别动' &&
            ymlRep.text.split('\n').length === cmpYml.split('\n').length
              ? 'PASS'
              : 'FAIL'
          } 已有 restart 原地换值、缩进与行尾注释不丢：${JSON.stringify(ymlRepLine)}`
        )

        const ymlIns = writeComposeRestart(cmpYml, 'api', 'on-failure:5')
        const ymlInsLines = ymlIns.text.split('\n')
        const insAt = ymlInsLines.indexOf('    restart: on-failure:5')
        console.log(
          `[smoke] ${
            ymlIns.action === 'inserted' &&
            insAt > 0 &&
            ymlInsLines[insAt - 1] === '      MODE: prod' &&
            readComposeServiceState(ymlIns.text, 'api').restart === 'on-failure:5'
              ? 'PASS'
              : 'FAIL'
          } 没有 restart 就插在块末、缩进跟随兄弟键 ${JSON.stringify(ymlInsLines.slice(insAt - 2, insAt + 2))}`
        )

        // `restart: no` 裸写会被 YAML 1.1 当布尔 false，compose 校验直接报错
        const ymlNo = writeComposeRestart(cmpYml, 'api', 'no')
        console.log(
          `[smoke] ${ymlNo.text.includes('restart: "no"') ? 'PASS' : 'FAIL'} no 写成带引号的字符串，不会变布尔`
        )

        const ymlDep = writeComposeRestart(cmpYml, 'worker', 'always')
        console.log(
          `[smoke] ${
            ymlDep.deployCommented &&
            ymlDep.text.includes('        # condition: on-failure') &&
            ymlDep.text.includes('      # restart_policy:') &&
            readComposeServiceState(ymlDep.text, 'worker').restart === 'always'
              ? 'PASS'
              : 'FAIL'
          } deploy.restart_policy 同时存在时注释掉，只留 restart`
        )

        let ymlMiss = ''
        try {
          writeComposeRestart(cmpYml, 'nope', 'always')
        } catch (err) {
          ymlMiss = err instanceof Error ? err.message : String(err)
        }
        console.log(
          `[smoke] ${ymlMiss.includes('nope') ? 'PASS' : 'FAIL'} 配置里没有这个服务就拒绝改写 ${ymlMiss.slice(0, 40)}`
        )

        } // ── /compose


        // ── 分段 registry：仓库源：login / tag / push（pnpm verify -- docker:registry）
        if (on('registry')) {
        // 镜像仓库源：login 密码走 stdin（命令行里没有密码）、host 白名单、前缀拼接不重复
        const loginCmd = dockerLoginCommand('harbor.example.com:5000', 'admin')
        const tagCmd = dockerTagCommand('nginx:1.27', 'harbor.example.com:5000/team/app:v1')
        const pushCmd = dockerPushCommand('harbor.example.com:5000/team/app:v1')
        let badHost = ''
        try {
          badHost = safeRegistryHost('harbor.com; rm -rf /')
        } catch {
          badHost = 'REJECTED'
        }
        const joined = withRegistryHost('harbor.example.com:5000', 'team/app:v1')
        const joinedTwice = withRegistryHost(
          'harbor.example.com:5000',
          'harbor.example.com:5000/team/app:v1'
        )
        console.log(
          `[smoke] ${loginCmd.includes('--password-stdin') && loginCmd.includes("'admin'") && !loginCmd.includes('s3cr3t') ? 'PASS' : 'FAIL'} login 密码走 stdin 不进命令行 ${loginCmd}`
        )
        console.log(
          `[smoke] ${tagCmd.startsWith('docker tag') && pushCmd.startsWith('docker push') ? 'PASS' : 'FAIL'} 仓库 tag/push 命令构造 ${tagCmd}`
        )
        console.log(
          `[smoke] ${badHost === 'REJECTED' ? 'PASS' : 'FAIL'} 仓库地址注入被拒绝 ${badHost}`
        )
        console.log(
          `[smoke] ${joined === 'harbor.example.com:5000/team/app:v1' && joinedTwice === joined ? 'PASS' : 'FAIL'} 仓库前缀拼接不重复 ${joined}`
        )
        console.log(
          `[smoke] ${ipcHandlers.has('docker:registry-login') && ipcHandlers.has('docker:registry-push') ? 'PASS' : 'FAIL'} 仓库 IPC 已注册`
        )
        } // ── /registry

        // ── 分段 install：一键安装：架构归一 / 内置包 / IPC（pnpm verify -- docker:install）
        if (on('install')) {
        // 一键安装：架构归一 + 内置包路径 + IPC 注册（不碰真机、不上传大包）
        const archX64 = normalizeArch('x86_64') === 'x64'
        const archArm = normalizeArch('aarch64') === 'arm64'
        const archArmhf = normalizeArch('armv7l') === 'armhf' && normalizeArch('armv8l') === 'armhf'
        const archArmel = normalizeArch('armv6l') === 'armel'
        const archOdd =
          normalizeArch('ppc64le') === 'ppc64le' &&
          normalizeArch('s390x') === 's390x' &&
          normalizeArch('riscv64') === 'riscv64'
        const archBad = normalizeArch('mips') === 'unknown' && normalizeArch('loongarch64') === 'unknown'
        console.log(
          `[smoke] ${archX64 && archArm && archArmhf && archArmel && archOdd && archBad ? 'PASS' : 'FAIL'} 安装架构归一 x64/arm64/armhf/armel/ppc64le/s390x/riscv64/unknown`
        )
        // 版本按架构分开写在 manifest 里：x86 系留在 27.x（保 cgroup v1 老系统），
        // ppc64le 那批只有 29.x。三类信息缺一样都算清单坏了：版本号、sha256、compose。
        const coreArchs = ['x64', 'arm64', 'armhf'] as const
        const partOk = (p?: { version?: string; sha256?: string }) =>
          !!p && /^\d+\.\d+\.\d+$/.test(p.version || '') && /^[0-9a-f]{64}$/.test(p.sha256 || '')
        const manifestOk = coreArchs.every((a) => {
          const b = archBundle(a)
          return !!b && partOk(b.docker) && partOk(b.compose || undefined)
        })
        console.log(
          `[smoke] ${manifestOk ? 'PASS' : 'FAIL'} manifest 按架构分版本 ` +
            `x64=${bundledDockerVersion('x64')} ppc64le=${bundledDockerVersion('ppc64le') || '未内置'} riscv64=${bundledDockerVersion('riscv64') || '未内置'}`
        )
        const binRoot = bundledBinDir()
        const x64Dir = bundleArchDir('x64')
        const armDir = bundleArchDir('arm64')
        const armhfDir = bundleArchDir('armhf')
        // 光比字符串不够：曾经 dev 态 __dirname 多跳了一级，路径"看着对"但目录不存在
        const bundleHere = fs.existsSync(path.join(binRoot, 'manifest.json'))
        console.log(
          `[smoke] ${x64Dir.startsWith(binRoot) && armDir.startsWith(binRoot) && armhfDir.startsWith(binRoot) && x64Dir !== armDir && bundleHere ? 'PASS' : 'FAIL'} 内置包路径解析 ${binRoot}`
        )
        console.log(
          `[smoke] ${ipcHandlers.has('docker:install-probe') && ipcHandlers.has('docker:install') ? 'PASS' : 'FAIL'} 一键安装 IPC 已注册`
        )
        // 取消链路：install:cancel IPC 要注册；控制器 abort 后信号立即置位，
        // release() 换新通道让回滚不被掐断；取消异常要能被三处安装器共同识别。
        const ctl = new InstallController()
        const beforeAbort = ctl.signal.aborted
        ctl.cancel()
        const afterAbort = ctl.signal.aborted
        ctl.release()
        const afterRelease = !ctl.signal.aborted && ctl.canceled
        const cancelOk =
          ipcHandlers.has('install:cancel') &&
          !beforeAbort &&
          afterAbort &&
          afterRelease &&
          isInstallCanceled(new InstallCanceled()) &&
          !isInstallCanceled(new Error('安装失败'))
        console.log(
          `[smoke] ${cancelOk ? 'PASS' : 'FAIL'} 安装取消信号/回滚放行与异常识别`
        )
        // 下载进度：curl 静默参数换成进度条，\r 刷新的百分比只增不减，重试回 0 不回退。
        const dlCmd = withProgress('curl -fsSL --retry 2 -o /tmp/x https://e/x')
        const seen: number[] = []
        const report = makeDownloadReporter((p) => seen.push(p), 1)
        report('\r#####       25.3%')
        report('\r##########       50.1%\r#####       30.0%') // 重试回退，应忽略
        report('\r####################100.0%')
        const progressOk =
          dlCmd.includes('--progress-bar') &&
          !dlCmd.includes('-fsSL') &&
          seen.join(',') === '25,50,100'
        console.log(
          `[smoke] ${progressOk ? 'PASS' : 'FAIL'} 下载进度解析 ${dlCmd.slice(0, 30)}… → ${seen.join(',')}`
        )
        // 上传进度：SFTP 字节数转百分比，总量未知报 0、超过总量封顶 100。
        // 弹窗日志靠这条把「上传安装包…」画成带字节数的进度条。
        const upPct = [uploadPercent(0, 100), uploadPercent(25, 100), uploadPercent(120, 100), uploadPercent(5, 0)]
        const uploadPctOk = upPct.join(',') === '0,25,100,0'
        console.log(
          `[smoke] ${uploadPctOk ? 'PASS' : 'FAIL'} 上传字节进度转百分比 → ${upPct.join(',')}`
        )
        // 并行下载收口：等所有项结束、失败聚合；取消异常必须穿透而非被 allSettled 吞掉
        {
          const okAll = await settleDownloads([Promise.resolve(''), Promise.resolve('')])
          const oneBad = await settleDownloads([Promise.resolve(''), Promise.resolve('a 失败')])
          let canceledThrough = false
          try {
            await settleDownloads([Promise.reject(new InstallCanceled()), Promise.resolve('')])
          } catch (e) {
            canceledThrough = isInstallCanceled(e)
          }
          const parallelOk = okAll === '' && oneBad === 'a 失败' && canceledThrough
          console.log(
            `[smoke] ${parallelOk ? 'PASS' : 'FAIL'} 并行下载收口 ${JSON.stringify({ okAll, oneBad, canceledThrough })}`
          )
        }
        // 联网 / 国内镜像来源：同一个已校验版本，只换下载通道。
        // Compose 在国内没有官方镜像，必须走代理前缀；版本和校验值仍取 manifest。
        const du = archBundle('x64')
        const uOfficial = du ? downloadUrls(du, 'official') : null
        const uTuna = du ? downloadUrls(du, 'tuna') : null
        const uUstc = du ? downloadUrls(du, 'ustc') : null
        const uAliyun = du ? downloadUrls(du, 'aliyun') : null
        const dlSourcesOk =
          !!uOfficial?.tgz.includes('download.docker.com') &&
          !!uOfficial?.compose.startsWith('https://github.com/') &&
          !!uTuna?.tgz.includes('mirrors.tuna.tsinghua.edu.cn') &&
          !!uUstc?.tgz.includes('mirrors.ustc.edu.cn') &&
          !!uAliyun?.tgz.includes('mirrors.aliyun.com') &&
          !!uTuna?.compose.includes('ghfast.top') &&
          sourceLabel('tuna') === '清华镜像站'
        console.log(
          `[smoke] ${dlSourcesOk ? 'PASS' : 'FAIL'} Docker 官方/国内镜像下载源拼接 ` +
            `tuna=${uTuna?.tgz || '无'}`
        )
        // 装最新版：版本号拼进 tgz 文件名（官方与镜像站都要），版本号只接受 x.y.z
        const uLatestOfficial = du ? downloadUrls(du, 'official', '29.10.1') : null
        const uLatestUstc = du ? downloadUrls(du, 'ustc', '29.10.1') : null
        const latestUrlsOk =
          !!uLatestOfficial?.tgz.includes('/docker-29.10.1.tgz') &&
          !!uLatestUstc?.tgz.includes('/docker-29.10.1.tgz') &&
          !!uLatestUstc?.tgz.includes('mirrors.ustc.edu.cn') &&
          normalizeInstallVersion('29.10.1') === '29.10.1' &&
          normalizeInstallVersion('v29.10.1') === '' &&
          normalizeInstallVersion('29.10.1;rm') === ''
        console.log(
          `[smoke] ${latestUrlsOk ? 'PASS' : 'FAIL'} Docker 最新版下载地址按版本号拼接 ` +
            `official=${uLatestOfficial?.tgz || '无'}`
        )
        // 切来源要重新查该来源自己的最新版：查询走目标机 exec，地址带来源域名。
        const fakeExec = (body: string, exit = 0, http = 200) => async (cmd: string) => ({
          code: 0,
          stdout: cmd.includes('uname -m')
            ? 'x86_64\n'
            : `${body}\n__THSHELL_HTTP__${http}\n__THSHELL_EXIT__${exit}\n`,
          stderr: ''
        })
        const srcLatest = await latestVersionFromSource(
          fakeExec('<a href="docker-27.5.1.tgz">27.5.1</a><a href="docker-29.10.1.tgz">29.10.1</a>'),
          'ustc'
        )
        const srcLatestOk =
          srcLatest.version === '29.10.1' &&
          srcLatest.arch === 'x64' &&
          srcLatest.url.includes('mirrors.ustc.edu.cn')
        console.log(
          `[smoke] ${srcLatestOk ? 'PASS' : 'FAIL'} Docker 按来源在目标机查最新版本 ` +
            `${srcLatest.arch}/${srcLatest.version}@${srcLatest.url}`
        )
        // 连不上和目录里没版本要给两种不同原因，界面才能提示换镜像还是换版本
        const srcDns = await latestVersionFromSource(fakeExec('', 6, 0), 'official')
        const srcEmpty = await latestVersionFromSource(fakeExec('<html>empty</html>', 0, 200), 'official')
        const srcReasonOk =
          !srcDns.version && srcDns.reason.includes('域名解析失败') &&
          !srcEmpty.version && srcEmpty.reason.includes('没有可解析的版本')
        console.log(
          `[smoke] ${srcReasonOk ? 'PASS' : 'FAIL'} Docker 来源失败原因可区分 ` +
            `dns=${srcDns.reason || '无'} empty=${srcEmpty.reason || '无'}`
        )
        } // ── /install

        // ── 分段 registry：仓库配置与 data-root（命令构造 + 编排）（pnpm verify -- docker:registry）
        if (on('registry')) {
        // daemon.json 仓库配置：地址校验 + 写回命令形态（不碰真机）
        const mirrorOk = validateMirror('https://docker.1ms.run').ok
        const mirrorBad =
          validateMirror('docker.1ms.run').ok === false &&
          validateMirror('https://x; rm -rf /').ok === false
        const insecureOk = validateInsecure('172.30.10.211:5000').ok
        const insecureBad =
          validateInsecure('http://172.30.10.211:5000').ok === false &&
          validateInsecure('172.30.10.211:5000/x').ok === false
        const regWriteCmd = writeDaemonConfigCommand(
          JSON.stringify({
            'data-root': '/data/docker',
            'registry-mirrors': ['https://docker.1ms.run'],
            'insecure-registries': ['172.30.10.211:5000']
          }),
          'sudo -n '
        )
        console.log(
          `[smoke] ${mirrorOk && mirrorBad && insecureOk && insecureBad ? 'PASS' : 'FAIL'} daemon 仓库地址校验 ${JSON.stringify({ mirrorOk, mirrorBad, insecureOk, insecureBad })}`
        )
        console.log(
          `[smoke] ${regWriteCmd.includes('base64 -d') && regWriteCmd.includes("'/etc/docker/daemon.json'") ? 'PASS' : 'FAIL'} daemon 仓库配置写回走 base64`
        )
        console.log(
          `[smoke] ${ipcHandlers.has('docker:registry-config-read') && ipcHandlers.has('docker:registry-config-apply') ? 'PASS' : 'FAIL'} daemon 仓库配置 IPC 已注册`
        )

        // data-root：路径白名单 + 命令形态（不碰真机，只验构造）
        const rootOk = validateDataRoot('/data/docker').ok && validateDataRoot('/data').ok
        const rootBad = [
          validateDataRoot('relative/path').ok,
          validateDataRoot('/data/$HOME').ok,
          validateDataRoot('/data/../etc').ok,
          validateDataRoot('/').ok
        ].every((v) => !v)
        const migCmd = migrateDataRootCommand('/var/lib/docker', '/data/docker', 'sudo -n ')
        const cfgCmd = writeDaemonConfigCommand('{"data-root":"/data/docker"}', 'sudo -n ')
        const readCfgCmd = readDaemonConfigCommand('sudo -n ')
        console.log(
          `[smoke] ${rootOk && rootBad ? 'PASS' : 'FAIL'} data-root 路径白名单 ${JSON.stringify({ rootOk, rootBad })}`
        )
        console.log(
          `[smoke] ${migCmd.includes("cp -a '/var/lib/docker'/.") && migCmd.includes("mkdir -p '/data/docker'") ? 'PASS' : 'FAIL'} data-root 迁移命令 ${migCmd}`
        )
        console.log(
          `[smoke] ${cfgCmd.includes('base64 -d') && cfgCmd.includes("'/etc/docker/daemon.json'") && readCfgCmd.includes('cat') ? 'PASS' : 'FAIL'} daemon.json 读写命令走 base64 ${cfgCmd.split('\n')[0]}`
        )

        // 用假 exec 把 changeDataRoot 的编排真跑一遍（不碰真机）。
        // 之前只验命令构造，结果 run() 返回值被当成 exec 结果对象——
        // `(await run(...)).stdout.trim()` 拿到 undefined，备份那一步直接 TypeError，
        // 用户看到的就是「失败：Cannot read properties of undefined (reading 'trim')」。
        const fakeCalls: string[] = []
        const drFakeExec = async (cmd: string) => {
          fakeCalls.push(cmd)
          const out = (stdout: string) => ({ code: 0, stdout, stderr: '' })
          if (cmd.trim() === 'id -u 2>/dev/null') return out('0\n')
          if (cmd.includes('@@ROOT@@')) {
            return out('{"data-root":"/var/lib/docker"}\n@@ROOT@@\n/var/lib/docker\n')
          }
          if (cmd.includes('docker info --format')) return out('/data/docker\n')
          if (cmd.includes('if [ -e ')) return out('ABSENT\n')
          if (cmd.includes('then echo YES')) return out('YES\n')
          return out('')
        }
        const drFlow = await changeDataRoot(drFakeExec, { newRoot: '/data/docker', migrate: true })
        const drWrote = fakeCalls.some((c) => c.includes('base64 -d'))
        const drOrder =
          fakeCalls.findIndex((c) => c.includes("cp -a '/etc/docker/daemon.json'")) <
          fakeCalls.findIndex((c) => c.includes("cp -a '/var/lib/docker'"))
        console.log(
          `[smoke] ${drFlow.ok && drWrote && drOrder ? 'PASS' : 'FAIL'} data-root 流程跑通（备份→停服→迁移→写配置→校验）${drFlow.ok ? '' : ` ${drFlow.log.split('\n').slice(-2).join(' ')}`}`
        )
        } // ── /registry

        // 界面分段的地基：连上第一台服务器。只跑纯逻辑分段（compose / install /
        // registry 的命令构造）时不必付这 7 秒等待。
        if (on('engine')) {
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(5500)

        // ── 分段 engine：容器页首屏：安装引导 / 安装向导（pnpm verify -- docker:engine）
        if (on('engine')) {
        // 等 probe 回来（多台机器可能要走一次 docker info）
        let hasTab = false
        for (let i = 0; i < 40; i++) {
          hasTab = (await js(
            `!![...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('Docker'))`
          )) as boolean
          if (hasTab) break
          await wait(250)
        }
        console.log(`[smoke] ${hasTab ? 'PASS' : 'FAIL'} 「Docker」页签${hasTab ? '已出现' : '没有出现'}`)
        if (!hasTab) {
          finish()
          return
        }

        await clickSeg('Docker')
        await wait(3000)

        /**
         * 没装 docker 的机器：页签常驻，内容区是安装引导。
         * 这条分支单独断言 + 截图，否则「新机器能不能直接用」永远只靠手点。
         */
        const guide = (await js(`(() => {
          const el = document.querySelector('.dk-install')
          if (!el) return null
          const btn = [...el.querySelectorAll('button')].find((b) => b.textContent.includes('一键安装'))
          return {
            title: el.querySelector('h3')?.textContent.trim() || '',
            hasInstallBtn: !!btn,
            facts: [...el.querySelectorAll('.di-facts span')].map((s) => s.textContent.trim())
          }
        })()`)) as { title: string; hasInstallBtn: boolean; facts: string[] } | null
        if (guide) {
          console.log(
            `[smoke] ${guide.title.includes('还没有安装 Docker') && guide.hasInstallBtn ? 'PASS' : 'FAIL'} 未装引擎时「Docker」页显示安装引导 ${JSON.stringify(guide)}`
          )
          await shot('docker-install-guide.png')
          // 引导页上的按钮必须真的能开弹窗；开了再关，别在冒烟里真往人家机器上装东西
          const opened = (await js(`(() => {
            const b = [...document.querySelectorAll('.dk-install button')].find((x) => x.textContent.includes('一键安装'))
            if (!b) return 'no-btn'
            b.click()
            return 'ok'
          })()`)) as string
          await wait(1200)
          const dlgTitle = (await js(
            `document.querySelector('.install-dialog .el-dialog__title')?.textContent.trim() || ''`
          )) as string
          console.log(
            `[smoke] ${opened === 'ok' && dlgTitle ? 'PASS' : 'FAIL'} 安装引导能拉起安装向导 ${JSON.stringify({ opened, dlgTitle })}`
          )
          await shot('docker-install-guide-dialog.png')
          await js(`document.querySelector('.install-dialog .el-dialog__headerbtn')?.click(); 1`)
          await wait(600)
          console.log('[smoke] 未装 docker：安装引导断言完成，跳过容器/镜像用例')
          finish()
          return
        }
        } // ── /engine
        } // ── /engine 的地基（连服务器）

        // ── 分段 container：容器列表：窄窗口、行数、操作图标（pnpm verify -- docker:container）
        if (on('container')) {
        /**
         * 容器表是最容易在窄窗口下露馅的地方：列宽一旦写死，合计超过容器宽度，
         * 整个列表底部就会横出一条滚动条（鼠标滚轮还能把内容拖歪）。
         * 这里缩到最小宽度量一遍，再恢复，别影响后面按宽窗口设计的断言。
         */
        const [origW, origH] = mainWindow!.getContentSize()
        mainWindow!.setContentSize(1082, 647)
        await wait(800)
        const hOverflow = (await js(`(() => {
          const out = []
          document.querySelectorAll('.dk *').forEach((el) => {
            if (el.scrollWidth <= el.clientWidth + 1) return
            const ox = getComputedStyle(el).overflowX
            if (ox !== 'auto' && ox !== 'scroll') return
            out.push(\`\${el.tagName.toLowerCase()}.\${(el.className || '').toString().slice(0, 40)}\`)
          })
          return out
        })()`)) as string[]
        console.log(
          `[smoke] ${hOverflow.length === 0 ? 'PASS' : 'FAIL'} 窄窗口容器表没有横向滚动条 ${JSON.stringify(hOverflow)}`
        )
        await shot('docker-narrow.png')
        mainWindow!.setContentSize(origW, origH)
        await wait(600)

        // 诊断：直接在主进程跑一遍 docker ps，和界面渲染对照，"行数 0"才能分清是没容器还是解析挂了
        try {
          const sid = (await js(`window.__store?.tabs.find((t) => t.sessionId)?.sessionId || ''`)) as string
          if (sid) {
            const raw = await ssh.exec(sid, `docker ps -a --format '{{json .}}' 2>&1 | head -2`)
            console.log(
              `[smoke] docker ps 原始输出(code=${raw.code}): ${JSON.stringify(raw.stdout.slice(0, 240))}`
            )
          }
        } catch (err) {
          console.log('[smoke] docker ps 诊断失败', err)
        }
        const rows = (await js(`document.querySelectorAll('.dk .row').length`)) as number
        const states = (await js(
          `[...document.querySelectorAll('.dk .row .pill')].map((e) => e.textContent.trim()).slice(0, 8)`
        )) as string[]
        console.log(`[smoke] ${rows > 0 ? 'PASS' : 'FAIL'} 容器行数=${rows} 状态=${states.join('/')}`)

        /**
         * 操作列图标：这一排曾经是 Element Plus 拼凑出来的 —— 启动用 CircleCheck（对勾）、
         * 进终端用 Film（胶片），语义都不对，而且"启动"和"恢复"共用同一个图标。
         * 现在统一成 OpIcon 的 9 个形状，并按"变更 / 只读 / 危险"分成三组。
         * 这里钉住两件事：整排都得是同一套 SVG（不许混回 el-icon），分组线有 2 条。
         */
        const ops = (await js(`(() => {
          const row = document.querySelector('.dk .row')
          if (!row) return null
          const act = row.querySelector('.c-act')
          return {
            buttons: [...act.querySelectorAll('.op')].map((b) => b.dataset.op || ''),
            own: act.querySelectorAll('.op svg.op-svg').length,
            elIcon: act.querySelectorAll('.op .el-icon').length,
            seps: act.querySelectorAll('.op-sep').length
          }
        })()`)) as { buttons: string[]; own: number; elIcon: number; seps: number } | null
        console.log(
          `[smoke] ${
            ops && ops.own === ops.buttons.length && ops.elIcon === 0 && ops.seps === 2 ? 'PASS' : 'FAIL'
          } 操作列用统一图标并有 2 处分组：${JSON.stringify(ops)}`
        )
        // 运行中的容器，第一颗必须是"停止"，不能同时冒出"启动"
        const hasStop = !!ops?.buttons?.includes('stop')
        const hasStart = !!ops?.buttons?.includes('start')
        console.log(
          `[smoke] ${hasStop && !hasStart ? 'PASS' : 'FAIL'} 运行中容器的首颗是「停止」不是「启动」`
        )
        /* ---------- 重启策略 ----------
           列表那一列要读到真值（不是全「—」），点开弹窗四档齐全、当前档已选中。
           真发 `docker update` 会改测试机的容器配置，所以只验到「弹窗 + 取消」——
           和 services 组那个开机自启开关同一条原则。 */
        const polCol = (await js(`(() => {
          const rows = [...document.querySelectorAll('.dk .row')]
          const cells = rows.map((r) => (r.querySelector('.c-pol')?.textContent || '').trim())
          return {
            count: cells.length,
            cells: cells.slice(0, 12),
            unknown: cells.filter((t) => t === '—' || !t).length,
            btn: rows.every((r) => r.querySelector('.c-pol')?.tagName === 'BUTTON'),
            // 可点元素一律用 el-tooltip，别退回原生 title（白底气泡、1s 延迟、不跟主题）
            nativeTitle: rows.filter((r) => r.querySelector('.c-pol')?.hasAttribute('title')).length
          }
        })()`)) as {
          count: number
          cells: string[]
          unknown: number
          btn: boolean
          nativeTitle: number
        }
        const known = polCol.cells.filter((t) =>
          /^(no|always|unless-stopped|on-failure|on-fail:\d+)$/.test(t)
        )
        console.log(
          `[smoke] ${
            polCol.count > 0 &&
            polCol.unknown === 0 &&
            polCol.btn &&
            polCol.nativeTitle === 0 &&
            known.length === polCol.cells.length
              ? 'PASS'
              : 'FAIL'
          } 重启策略列每行都读到真值、按钮没有原生 title ${JSON.stringify(polCol)}`
        )

        /** el-dialog 关掉是 v-show，DOM 还在 —— 判断"开着"要看它外层遮罩的 display */
        const policyOpen = async (): Promise<boolean> =>
          (await js(`(() => {
            const box = document.querySelector('.pol-dialog')
            const ov = box?.closest('.el-overlay')
            return !!ov && getComputedStyle(ov).display !== 'none'
          })()`)) as boolean

        await js(`document.querySelector('.dk .row .c-pol')?.click()`)
        await wait(500)
        const polUI = (await js(`(() => {
          const box = document.querySelector('.pol-dialog')
          if (!box) return null
          const opts = [...box.querySelectorAll('.pol-opt')]
          return {
            title: (box.querySelector('.el-dialog__title')?.textContent || '').trim(),
            opts: opts.length,
            codes: opts.map((o) => (o.querySelector('code')?.textContent || '').trim()),
            checked: opts.filter((o) => o.classList.contains('on')).length,
            cancel: [...box.querySelectorAll('.el-button')].some((b) => b.textContent.includes('取消'))
          }
        })()`)) as { title: string; opts: number; codes: string[]; checked: number; cancel: boolean } | null
        // 四档的名字和顺序一起钉住：以后删档位或调顺序，这条会直接红
        console.log(
          `[smoke] ${
            polUI &&
            polUI.opts === 4 &&
            polUI.codes.join(',') === 'no,on-failure,unless-stopped,always' &&
            polUI.checked === 1 &&
            polUI.cancel
              ? 'PASS'
              : 'FAIL'
          } 重启策略弹窗四档齐全、当前档已选中 ${JSON.stringify(polUI)}`
        )
        await shot('thshell-docker-policy.png')

        // 取消：弹窗收起，第一行的显示值不变（说明没有偷偷发命令）
        const beforeCell = (await js(
          `(document.querySelector('.dk .row .c-pol')?.textContent || '').trim()`
        )) as string
        await js(`(() => {
          const box = document.querySelector('.pol-dialog')
          ;[...(box?.querySelectorAll('.el-button') || [])].find((b) => b.textContent.includes('取消'))?.click()
        })()`)
        await wait(600)
        const afterCell = (await js(
          `(document.querySelector('.dk .row .c-pol')?.textContent || '').trim()`
        )) as string
        const closed = !(await policyOpen())
        console.log(
          `[smoke] ${closed && afterCell === beforeCell ? 'PASS' : 'FAIL'} 取消后弹窗收起、策略值不变（${beforeCell} → ${afterCell}）`
        )

        /* 浅色主题下这一列最容易糊：绿 / 黄系在白底上对比度掉得厉害。
           主题由断言自己切（用户配置可能是任一种），拍一张留档，最后还原。 */
        const theme0 = (await js(`document.documentElement.dataset.theme || 'dark'`)) as string
        await js(`document.documentElement.dataset.theme = 'light'`)
        await wait(600)
        await shot('thshell-docker-policy-light.png')
        await js(`document.documentElement.dataset.theme = ${JSON.stringify(theme0)}`)
        await wait(400)

        // 详情里的「重启策略」也得是能点的按钮，点开是同一个弹窗
        await js(`document.querySelector('.dk .row [data-op="detail"]')?.click()`)
        await wait(2000)
        const detRow = (await js(`(() => {
          const box = document.querySelector('.detail-dialog')
          const row = [...(box?.querySelectorAll('.kv') || [])].find((r) =>
            (r.querySelector('.k')?.textContent || '').includes('重启策略')
          )
          return { has: !!row, tag: row?.querySelector('.v')?.tagName || '' }
        })()`)) as { has: boolean; tag: string }
        console.log(
          `[smoke] ${detRow.has && detRow.tag === 'BUTTON' ? 'PASS' : 'FAIL'} 详情里的重启策略可点开修改 ${JSON.stringify(detRow)}`
        )
        await js(`document.querySelector('.detail-dialog .kv .v-edit')?.click()`)
        await wait(500)
        console.log(
          `[smoke] ${(await policyOpen()) ? 'PASS' : 'FAIL'} 从详情点「修改」开的是同一个策略弹窗`
        )
        // 先关掉，下面要动列表里的 compose 容器
        await js(`(() => {
          ;[...(document.querySelectorAll('.pol-dialog .el-button') || [])].find((b) =>
            b.textContent.includes('取消')
          )?.click()
          document.querySelector('.detail-dialog .el-dialog__headerbtn')?.click()
        })()`)
        await wait(700)

        /* ---------- Compose 来源 ----------
           「改完会被覆盖」这句话得落到具体文件：弹窗里要列出项目配置文件、
           里面现在写的值，以及「同时写入配置文件」两个开关。
           只读断言 —— 不点保存，不碰测试机上的 yml。 */
        const cmpRowInfo = (await js(`(() => {
          const row = document.querySelector('.dk .row[data-compose="1"]')
          if (!row) return { has: false }
          row.querySelector('.c-pol')?.click()
          return { has: true }
        })()`)) as { has: boolean }
        if (cmpRowInfo.has) {
          // 读配置文件要一次 ssh 往返，比弹窗本身慢
          await wait(2600)
          const poUI = (await js(`(() => {
            const box = document.querySelector('.pol-dialog')
            if (!box) return null
            const paths = [...box.querySelectorAll('.po-path')].map((e) => e.textContent.trim())
            return {
              card: !!box.querySelector('.pol-origin'),
              files: paths.length,
              abs: paths.every((p) => p.startsWith('/') || /^[A-Za-z]:[\\\\/]/.test(p)),
              paths,
              target: [...box.querySelectorAll('.po-file.target')].length,
              switches: box.querySelectorAll('.po-switch').length,
              loading: !!box.querySelector('.po-loading'),
              notes: [...box.querySelectorAll('.po-note')].map((e) => e.textContent.trim())
            }
          })()`)) as {
            card: boolean
            files: number
            abs: boolean
            target: number
            switches: number
            loading: boolean
            notes: string[]
          } | null
          console.log(
            `[smoke] ${
              poUI && poUI.card && poUI.files >= 1 && poUI.abs && !poUI.loading
                ? 'PASS'
                : 'FAIL'
            } compose 容器列出项目配置文件路径 ${JSON.stringify(poUI)}`
          )
          /* 配置文件在这台机器上读得到（target=1）才给两个开关；
             读不到（别人的机器部署过来的）就只留说明，不给能点的开关 */
          const switchOk = poUI?.target === 1
            ? poUI.switches === 2 && poUI.notes.length >= 0
            : poUI?.switches === 0 && (poUI?.notes.length ?? 0) > 0
          console.log(
            `[smoke] ${switchOk ? 'PASS' : 'FAIL'} 开关跟着落点走：可写才给「写入配置文件」 ${JSON.stringify({
              switches: poUI?.switches,
              target: poUI?.target,
              notes: poUI?.notes
            })}`
          )
          await shot('thshell-docker-compose-origin.png')
          // 浅色下这块是新加的：卡片里套文件行，底色差太近就会糊成一片，拍一张留档
          const themeC = (await js(`document.documentElement.dataset.theme || 'dark'`)) as string
          await js(`document.documentElement.dataset.theme = 'light'`)
          await wait(500)
          await shot('thshell-docker-compose-origin-light.png')
          await js(`document.documentElement.dataset.theme = ${JSON.stringify(themeC)}`)
          await wait(300)
          await js(`(() => {
            ;[...(document.querySelectorAll('.pol-dialog .el-button') || [])].find((b) =>
              b.textContent.includes('取消')
            )?.click()
          })()`)
          await wait(600)
        } else {
          console.log('[smoke] SKIP compose 来源：这台机器上没有 compose 起的容器')
        }

        /* 分段读取是写文件的地基：标记错一个字节，回写给 yml 的内容就废了。
           这里拿真实 SSH 只读验一遍（存在的文件 / 不存在的文件），不碰任何 compose 配置。 */
        const rawSid = (await js(
          `window.__store?.tabs.find((t) => t.sessionId)?.sessionId || ''`
        )) as string
        if (rawSid) {
          try {
            const probe = await readComposeFiles((cmd) => ssh.exec(rawSid, cmd), [
              '/etc/hostname',
              '/tmp/ths-verify-missing.yml'
            ])
            const ok =
              probe.length === 2 && probe[0].exists && probe[0].text.trim().length > 0 && !probe[1].exists
            console.log(
              `[smoke] ${ok ? 'PASS' : 'FAIL'} 配置文件分段读取分得清「有」和「没有」 ${JSON.stringify(
                probe.map((p) => ({ f: p.file, e: p.exists, w: p.writable, len: p.text.length }))
              )}`
            )
          } catch (err) {
            console.log('[smoke] FAIL 配置文件分段读取抛错', err instanceof Error ? err.message : err)
          }
        }

        await shot('thshell-docker-containers.png')
        } // ── /container

        // ── 分段 logs：日志弹窗：跟随、搜索、选区、右键、详情（pnpm verify -- docker:logs）
        if (on('logs')) {
        // 日志弹窗（取第一个容器的日志按钮）
        await js(`document.querySelector('.dk .row [data-op="logs"]')?.click()`)
        await wait(2500)
        const logLen = (await js(
          `(document.querySelector('.log-body')?.textContent || '').trim().length`
        )) as number
        console.log(`[smoke] ${logLen > 20 ? 'PASS' : 'FAIL'} 日志长度=${logLen}`)

        // 实时跟随默认是开的，工具条上要有呼吸绿点 + 说明，用户才知道"它自己在刷"
        const liveUI = (await js(`(() => {
          const box = document.querySelector('.log-dialog')
          const cb = [...(box?.querySelectorAll('.el-checkbox') || [])].find((el) => el.textContent.includes('实时'))
          return {
            checked: !!cb && cb.classList.contains('is-checked'),
            dot: !!box?.querySelector('.live-dot'),
            hint: !!box?.querySelector('.log-hint')
          }
        })()`)) as { checked: boolean; dot: boolean; hint: boolean }
        console.log(
          `[smoke] ${liveUI.checked && liveUI.dot && liveUI.hint ? 'PASS' : 'FAIL'} 日志默认开着实时跟随 ${JSON.stringify(liveUI)}`
        )
        const liveHint = (await js(
          `(document.querySelector('.log-hint')?.textContent || '').trim()`
        )) as string
        console.log(
          `[smoke] ${liveHint === '跟随中' ? 'PASS' : 'FAIL'} 流式跟随着提示「跟随中」 ${liveHint}`
        )
        // 流式架构的核心标志：面板开着时主进程恰好挂着一条 -f 长连接（轮询架构没有这个概念）
        console.log(
          `[smoke] ${dockerLogStreams.size === 1 ? 'PASS' : 'FAIL'} 面板开着恰好一条日志流 ${dockerLogStreams.size} 条`
        )

        /**
         * 工具条在 1082 宽的窗口里原本会折成两行（四档行数 + 实时 + 说明 + 两颗按钮）。
         * 元素高度不同，`align-items: center` 下 top 天然有差，所以比中心线。
         */
        const [lw, lh] = mainWindow!.getContentSize()
        mainWindow!.setContentSize(1082, 647)
        await wait(600)
        const tools = (await js(`(() => {
          const row = document.querySelector('.log-tools')
          if (!row) return null
          const mid = (el) => {
            const r = el.getBoundingClientRect()
            return r.height > 4 ? Math.round(r.top + r.height / 2) : null
          }
          const centers = [...row.children].map(mid).filter((v) => v !== null)
          const radios = [...row.querySelectorAll('.el-radio-button')].map(mid).filter((v) => v !== null)
          const hint = row.querySelector('.log-hint')
          return {
            centers,
            radios,
            hintHidden: !hint || getComputedStyle(hint).display === 'none'
          }
        })()`)) as { centers: number[]; radios: number[]; hintHidden: boolean } | null
        const sameRow = (arr?: number[]) =>
          !!arr && arr.length > 1 && Math.max(...arr) - Math.min(...arr) <= 3
        console.log(
          `[smoke] ${sameRow(tools?.centers) && sameRow(tools?.radios) ? 'PASS' : 'FAIL'} 窄窗口日志工具条不换行 ${JSON.stringify(tools)}`
        )
        await shot('docker-log-narrow.png')
        mainWindow!.setContentSize(lw, lh)
        await wait(400)

        /**
         * 真增量验证：不点刷新，往容器 pid1 的 stdout 写一行，看 1.5s 轮询能不能自己捞回来。
         * docker logs 读的就是 pid1 的 stdout；有的镜像 /proc 是只读的，写不进去就 SKIP，
         * 不能因为环境不支持判失败。但一旦写进去了却没捞到，那是真 bug，必须 FAIL。
         */
        const liveSid = (await js(
          `((window.__store?.tabs || []).map((t) => t.sessionId).find(Boolean)) || ''`
        )) as string
        const liveRef = (await js(
          `document.querySelector('.dk .row .sid')?.textContent?.trim() || ''`
        )) as string
        const mark = `THSHELL_LIVE_${Date.now()}`
        const inj = liveSid && liveRef
          ? await ssh.exec(
              liveSid,
              `docker exec ${liveRef} sh -c 'echo ${mark} > /proc/1/fd/1' 2>&1; echo "rc=$?"`
            )
          : null
        if (!inj || !inj.stdout.includes('rc=0')) {
          console.log(
            `[smoke] SKIP 实时跟随未验证：容器 pid1 stdout 不可写 ${JSON.stringify(
              (inj?.stdout || '').slice(0, 120)
            )}`
          )
        } else {
          await wait(2600)
          const liveHit = (await js(
            `(document.querySelector('.log-body')?.textContent || '').includes(${JSON.stringify(mark)})`
          )) as boolean
          console.log(`[smoke] ${liveHit ? 'PASS' : 'FAIL'} 实时跟随自己捞到了新写入的日志行`)
        }

        /**
         * 增量刷新的价值就在这儿：用户往上翻看历史时不能被新日志拽走，
         * 所以上翻要浮出「跳到最新」，点一下再回到底部继续跟随。
         */
        await js(`(() => { const el = document.querySelector('.log-body'); if (el) el.scrollTop = 0 })()`)
        await wait(300)
        const jumpShown = (await js(`!!document.querySelector('.log-jump')`)) as boolean
        await shot('docker-log-jump.png')
        await js(`document.querySelector('.log-jump')?.click()`)
        await wait(300)
        const jumpedBack = (await js(`(() => {
          const el = document.querySelector('.log-body')
          return !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 24
        })()`)) as boolean
        console.log(`[smoke] ${jumpShown && jumpedBack ? 'PASS' : 'FAIL'} 上翻浮出「跳到最新」且点击回到底部`)

        /* 着色后的结构：每一行是一个块级 span。整行底色要靠它铺满宽度，
           纯文本 pre 做不到 —— 但也不能把行拼成一坨，所以块级 + 行数对得上都要验。
           "这一行有没有颜色"取决于容器的日志格式，认不出来时本来就不该上色，只记不判。 */
        const shape = (await js(`(() => {
          const body = document.querySelector('.log-body')
          const rows = [...(body?.querySelectorAll('.lg-row') || [])]
          return {
            rows: rows.length,
            block: rows[0] ? getComputedStyle(rows[0]).display : '',
            colored: (body?.querySelectorAll('[class*="lg-"][class*="lg-"]') || []).length,
            textLen: (body?.textContent || '').length
          }
        })()`)) as Record<string, any>
        console.log(
          `[smoke] ${shape.rows > 0 && shape.block === 'block' && shape.textLen > 40 ? 'PASS' : 'FAIL'} 每行是独立块级行（可铺整行底色） ${JSON.stringify(shape)}`
        )

        /**
         * 选中复制。三道坎：
         * 1. body 上是 user-select: none（界面文字本来不该被拖选），日志区得单独放开；
         * 2. 实时刷新每 1.5s 整段重写 pre 的 textContent，选区一更新就没了 —— 有选区必须冻结；
         * 3. Windows/Linux 摘掉了应用菜单，不能指望系统默认的 Ctrl+C，得自己写进剪贴板。
         */
        const pick = (await js(`(() => {
          const el = document.querySelector('.log-body')
          const sel = window.getSelection()
          if (!el || !sel) return null
          // 每一行现在是块级 span，行首往往又是一个着色的 span（时间戳），
          // 所以 firstChild 可能是元素。这里直接选整行的内容 —— 也比选"第一个文本节点"
          // 更接近用户的真实动作（人拖的是一行字，不是一个着色片段）
          const row = el.querySelector('.lg-row') || el
          const range = document.createRange()
          range.selectNodeContents(row)
          sel.removeAllRanges()
          sel.addRange(range)
          return {
            selectable: getComputedStyle(el).userSelect === 'text',
            picked: sel.toString().trim().length
          }
        })()`)) as { selectable: boolean; picked: number } | null
        await wait(200)
        console.log(
          `[smoke] ${pick?.selectable && (pick?.picked ?? 0) > 40 ? 'PASS' : 'FAIL'} 日志正文能拖选 ${JSON.stringify(pick)}`
        )

        // 同一个容器再写一行：冻结期间不该出现在界面上，松手后必须补上
        const mark2 = `THSHELL_SEL_${Date.now()}`
        const inj2 =
          liveSid && liveRef
            ? await ssh.exec(
                liveSid,
                `docker exec ${liveRef} sh -c 'echo ${mark2} > /proc/1/fd/1' 2>&1; echo "rc=$?"`
              )
            : null
        const inj2ok = !!inj2?.stdout.includes('rc=0')

        if (inj2ok) {
          await wait(2400)
          const frozen = (await js(`(() => {
            const el = document.querySelector('.log-body')
            return {
              has: (el?.textContent || '').includes(${JSON.stringify(mark2)}),
              hold: !!document.querySelector('.live-dot.hold'),
              hint: (document.querySelector('.log-hint')?.textContent || '').trim()
            }
          })()`)) as { has: boolean; hold: boolean; hint: string }
          console.log(
            `[smoke] ${!frozen.has && frozen.hold && frozen.hint.includes('已暂停') ? 'PASS' : 'FAIL'} 选中期间冻结刷新并提示已暂停 ${JSON.stringify(frozen)}`
          )
          await shot('docker-log-select.png')
        }

        // Ctrl+C 自己接管：先塞个哨兵，免得读到上一轮的残留
        const selText = (await js(`window.getSelection().toString()`)) as string
        clipboard.writeText('__THSHELL_BEFORE__')
        await js(
          `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))`
        )
        await wait(400)
        const clipSel = clipboard.readText()
        const selHead = selText.trim().slice(0, 24)
        console.log(
          `[smoke] ${selHead && clipSel.includes(selHead) ? 'PASS' : 'FAIL'} Ctrl+C 把选中日志写进剪贴板（${clipSel.length} 字符）`
        )

        // 右键菜单：模板三条（有选区 / 空白 / 输入框），再真按一次右键看菜单是不是真弹了
        const tplSel = contextMenuTemplate({ selectionText: 'aaa\nbbb\nccc' })
        const tplBlank = contextMenuTemplate({ selectionText: '   ' })
        const tplInput = contextMenuTemplate({ isEditable: true, selectionText: '' })
        let copyClicked = false
        const tplWithCb = contextMenuTemplate({ selectionText: 'aaa\nbbb\nccc' }, () => {
          copyClicked = true
        })
        // Electron 的 click 签名带三个参数，这里只关心回调有没有被触发；
        // 用空参数调用即可（我们的回调不读参数）
        ;(tplWithCb?.[0].click as unknown as (() => void) | undefined)?.()
        console.log(
          `[smoke] ${tplSel?.length === 1 && !tplSel[0].role && tplSel[0].label === '复制' && copyClicked ? 'PASS' : 'FAIL'} 右键菜单：选区只给「复制」且需点才触发 ${JSON.stringify(tplSel?.map((i) => i.label))}`
        )
        console.log(
          `[smoke] ${tplBlank === null ? 'PASS' : 'FAIL'} 右键菜单：空白处不弹`
        )
        console.log(
          `[smoke] ${tplInput?.some((i) => i.role === 'paste') ? 'PASS' : 'FAIL'} 右键菜单：输入框带粘贴`
        )

        /**
         * 接线：模板对了不代表挂上了。
         * 注意别指望 sendInputEvent 造一次右键 —— 合成事件不进 Chromium 的
         * context-menu 请求那条路（试过，永远不触发），只能查监听器 + 走一遍 popup。
         */
        const listeners = mainWindow!.webContents.listenerCount('context-menu')
        console.log(`[smoke] ${listeners > 0 ? 'PASS' : 'FAIL'} 右键菜单已接管（监听器 ${listeners} 个）`)
        const popTpl = contextMenuTemplate({ selectionText: 'x\ny' })
        let popOk = false
        try {
          lastContextMenu = Menu.buildFromTemplate(popTpl!)
          lastContextMenu.popup({ window: mainWindow! })
          await wait(250)
          popOk =
            lastContextMenu.items.length === 1 &&
            !lastContextMenu.items[0].role &&
            lastContextMenu.items[0].label === '复制'
          lastContextMenu.closePopup()
          await wait(200)
        } catch (err) {
          console.log(`[smoke] 右键菜单 popup 抛错 ${err}`)
        }
        console.log(`[smoke] ${popOk ? 'PASS' : 'FAIL'} 右键菜单能真的弹出来（build + popup + 关闭）`)

        // 松手（清空选区）→ 冻结解除，落下的那行必须补回来

        // 松手（清空选区）→ 冻结解除，落下的那行必须补回来
        await js(`window.getSelection()?.removeAllRanges()`)
        await wait(2400)
        if (inj2ok) {
          const thawed = (await js(`(() => {
            const el = document.querySelector('.log-body')
            const t = el?.textContent || ''
            return {
              has: t.includes(${JSON.stringify(mark2)}),
              partial: t.includes(${JSON.stringify(mark2.slice(0, 20))}),
              reconnect: t.includes('重连'),
              hint: (document.querySelector('.log-hint')?.textContent || '').trim(),
              tail: t.slice(-160)
            }
          })()`)) as { has: boolean; partial: boolean; reconnect: boolean; hint: string; tail: string }
          console.log(`[smoke] ${thawed.has ? 'PASS' : 'FAIL'} 清空选区后立刻补上冻结期间的日志 ${JSON.stringify(thawed)}`)
        }

        await js(
          `[...document.querySelectorAll('.log-dialog .el-button')].find((b) => b.textContent.includes('复制全部'))?.click()`
        )
        await wait(400)
        const clipAll = clipboard.readText()
        console.log(
          `[smoke] ${clipAll.length > logLen * 0.8 ? 'PASS' : 'FAIL'} 「复制全部」写进剪贴板（${clipAll.length} 字符）`
        )

        await shot('thshell-docker-logs.png')

        // 日志搜索：拿日志里真实存在的一段当关键字，确认命中高亮、计数和清空恢复
        const searchTerm = await js(`(() => {
          const input = document.querySelector('.log-search input')
          if (!input) return 'no-input'
          const body = document.querySelector('.log-body')?.textContent || ''
          const line = body.split('\\n').find((l) => l.trim().length >= 12) || ''
          const term = line.trim().slice(0, 10)
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(input, term)
          input.dispatchEvent(new Event('input', { bubbles: true }))
          return term
        })()`)
        await wait(500)
        const logSearch = (await js(`(() => ({
          marks: document.querySelectorAll('.log-body .log-hit').length,
          current: document.querySelectorAll('.log-body .log-hit.current').length,
          count: (document.querySelector('.log-search .hit-count')?.textContent || '').trim(),
          bodyLen: (document.querySelector('.log-body')?.textContent || '').length
        }))()`)) as { marks: number; current: number; count: string; bodyLen: number }
        console.log(
          `[smoke] ${typeof searchTerm === 'string' && searchTerm.length > 0 && searchTerm !== 'no-input' && logSearch.marks > 0 && logSearch.current === 1 && /\d+\/\d+/.test(logSearch.count) && logSearch.bodyLen > 20 ? 'PASS' : 'FAIL'} 日志搜索命中高亮与计数 ${JSON.stringify({ term: searchTerm, ...logSearch })}`
        )
        await js(`(() => {
          const input = document.querySelector('.log-search input')
          if (!input) return
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(input, '')
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })()`)
        await wait(300)
        const searchCleared = (await js(
          `document.querySelectorAll('.log-body .log-hit').length === 0 && (document.querySelector('.log-body')?.textContent || '').length > 20`
        )) as boolean
        console.log(`[smoke] ${searchCleared ? 'PASS' : 'FAIL'} 清空搜索词后日志正文恢复`)

        // 静态模式：关掉实时 → 长连接立即退掉；点刷新走一次性快照，内容照样在
        await js(
          `[...document.querySelectorAll('.log-dialog .el-checkbox')].find((el) => el.textContent.includes('实时'))?.querySelector('input')?.click()`
        )
        await wait(800)
        console.log(
          `[smoke] ${dockerLogStreams.size === 0 ? 'PASS' : 'FAIL'} 关掉实时后长连接已退 ${dockerLogStreams.size} 条`
        )
        await js(
          `[...document.querySelectorAll('.log-dialog .el-button')].find((b) => b.textContent.includes('刷新'))?.click()`
        )
        await wait(1500)
        const snapLen = (await js(
          `(document.querySelector('.log-body')?.textContent || '').trim().length`
        )) as number
        console.log(`[smoke] ${snapLen > 20 ? 'PASS' : 'FAIL'} 静态快照刷新仍有内容 ${snapLen}`)

        /* ---------- 窗口三颗按钮 ----------
           和文件管理器的日志窗口同一套（用户要求两处别有两种样子）。
           不只数图标：点了要真变尺寸 —— 光画三个按钮不接线的界面，看着也一样。 */
        const winUI = (await js(`(() => {
          const box = document.querySelector('.dk-log')
          return {
            labels: [...(box?.querySelectorAll('.win-ctl .wc') || [])].map((b) => b.getAttribute('aria-label')),
            head: !!box?.querySelector('.log-head'),
            badge: (box?.querySelector('.log-badge')?.textContent || '').trim(),
            name: (box?.querySelector('.log-name')?.textContent || '').trim(),
            // 诊断：失败时要看清"是不是一开就是最大化"、"有没有残留的第二个弹窗"
            cls: box?.className || '',
            copies: document.querySelectorAll('.dk-log').length
          }
        })()`)) as Record<string, any>
        console.log(
          `[smoke] ${winUI.head && ['最小化', '最大化', '关闭'].every((k) => winUI.labels.includes(k)) ? 'PASS' : 'FAIL'} 日志窗口带最小化/最大化/关闭 ${JSON.stringify(winUI)}`
        )

        const widthOf = async () =>
          (await js(`Math.round(document.querySelector('.dk-log').getBoundingClientRect().width)`)) as number
        const clickWin = (label: string) =>
          js(
            `[...document.querySelectorAll('.dk-log .win-ctl .wc')].find((b) => b.getAttribute('aria-label') === ${JSON.stringify(label)})?.click()`
          )

        const normalW = await widthOf()
        await clickWin('最大化')
        await wait(500)
        const maxW = await widthOf()
        /* 最大化后日志区要真长高，而且深色底不能丢 —— 用计算样式验，
           别靠截图的像素判断（截图在合成层上有时候会漏画背景）。
           底色挂在 .log-wrap 上（不挂在被 flex 拉伸的 <pre> 上），所以这里读 wrap。 */
        const maxStyle = (await js(`(() => {
          const body = document.querySelector('.log-body')
          const wrap = document.querySelector('.log-wrap')
          const wcs = wrap ? getComputedStyle(wrap) : null
          const foot = document.querySelector('.dk-log .el-dialog__footer')
          return {
            bg: wcs?.backgroundColor || '',
            color: body ? getComputedStyle(body).color : '',
            bodyH: Math.round(body?.getBoundingClientRect().height || 0),
            wrapH: Math.round(wrap?.getBoundingClientRect().height || 0),
            /* 正文底边到页脚顶边的空隙：最大化时该是页脚自己的内边距（约 20px），
               多出来就是没铺满 */
            gap: foot && wrap ? Math.round(foot.getBoundingClientRect().top - wrap.getBoundingClientRect().bottom) : -1
          }
        })()`)) as { bg: string; color: string; bodyH: number; wrapH: number; gap: number }
        await shot('thshell-docker-log-max.png')
        await clickWin('还原窗口')
        await wait(500)
        const backW = await widthOf()
        await clickWin('最小化')
        await wait(400)
        const minW = await widthOf()
        const minState = (await js(`(() => {
          const box = document.querySelector('.dk-log')
          const body = box?.querySelector('.el-dialog__body')
          return {
            bodyHidden: !!body && getComputedStyle(body).display === 'none',
            h: Math.round(box.getBoundingClientRect().height),
            right: Math.round(window.innerWidth - box.getBoundingClientRect().right),
            name: (box?.querySelector('.log-name')?.textContent || '').trim()
          }
        })()`)) as { bodyHidden: boolean; h: number; right: number; name: string }
        await shot('thshell-docker-log-min.png')
        await clickWin('展开')
        await wait(400)

        console.log(
          `[smoke] ${maxW > normalW + 40 ? 'PASS' : 'FAIL'} 最大化后窗口变宽（${normalW} → ${maxW}）`
        )
        console.log(
          `[smoke] ${maxStyle.bg === 'rgb(11, 15, 21)' && maxStyle.bodyH > 300 && maxStyle.bodyH > maxStyle.wrapH - 6 && maxStyle.gap >= 0 && maxStyle.gap < 48 ? 'PASS' : 'FAIL'} 最大化后日志区铺满且深色底没丢 ${JSON.stringify(maxStyle)}`
        )
        console.log(
          `[smoke] ${Math.abs(backW - normalW) < 8 ? 'PASS' : 'FAIL'} 还原回原尺寸（${backW}）`
        )
        console.log(
          `[smoke] ${minW === 320 && minState.bodyHidden && minState.h < 80 ? 'PASS' : 'FAIL'} 最小化成右下角小条（正文仍在 DOM 不过断流） ${JSON.stringify({ minW, ...minState })}`
        )

        await js(`document.querySelector('.dk-log .win-ctl .wc.close')?.click()`)
        await wait(600)
        console.log(
          `[smoke] ${dockerLogStreams.size === 0 ? 'PASS' : 'FAIL'} 关闭面板后日志流清零（不泄漏通道） ${dockerLogStreams.size} 条`
        )

        // 详情（stats + inspect 关键字段）
        await js(`document.querySelector('.dk .row [data-op="detail"]')?.click()`)
        await wait(2500)
        const detailRows = (await js(`document.querySelectorAll('.detail-list .kv').length`)) as number
        console.log(`[smoke] ${detailRows > 5 ? 'PASS' : 'FAIL'} 详情字段=${detailRows}`)
        await shot('thshell-docker-detail.png')
        // 关弹窗要用各自的 class 精确匹配：两个 dialog 的 headerbtn 结构一样，
        // 全局 querySelector 会命中已经关掉的那个，等于没关
        await js(`document.querySelector('.detail-dialog .el-dialog__headerbtn')?.click()`)
        await wait(800)
        } // ── /logs

        // ── 分段 image：镜像页：行数、导入导出、并发（pnpm verify -- docker:image）
        if (on('image')) {
        await clickSeg('镜像')
        await wait(2200)
        const imgRows = (await js(`document.querySelectorAll('.dk .row').length`)) as number
        console.log(`[smoke] ${imgRows > 0 ? 'PASS' : 'FAIL'} 镜像行数=${imgRows}`)
        // 导入在工具栏、导出在每一行；两个按钮都要真的渲染出来
        const imgOps = (await js(`(() => ({
          imp: !!document.querySelector('.image-import'),
          exp: !!document.querySelector('.dk-body.images .row .op-export')
        }))()`)) as { imp: boolean; exp: boolean }
        console.log(`[smoke] ${imgOps.imp && imgOps.exp ? 'PASS' : 'FAIL'} 镜像导入/导出按钮 ${JSON.stringify(imgOps)}`)
        const regUi = (await js(`(() => ({
          noGear: !document.querySelector('.registry-manage'),
          noPush: !document.querySelector('.dk-body.images .row .op-push')
        }))()`)) as { noGear: boolean; noPush: boolean }
        console.log(
          `[smoke] ${regUi.noGear && regUi.noPush ? 'PASS' : 'FAIL'} 镜像标签无仓库齿轮/推送按钮 ${JSON.stringify(regUi)}`
        )
        const noInlineBar = (await js(
          `!document.querySelector('.image-progress')`
        )) as boolean
        console.log(`[smoke] ${noInlineBar ? 'PASS' : 'FAIL'} 镜像标签无重复就地进度条`)
        // 导出信息只走底部传输：注入一条 50% 的导出进度，确认底部摘要能显示镜像名和百分比
        safeSend('sftp:progress', {
          transferId: `smoke-img-${Date.now()}`,
          sessionId: ssh.listSessions()[0] ?? '',
          direction: 'download',
          filename: '正在导出镜像 nginx:1.27…',
          from: '/tmp/thshell-image-smoke.tar',
          to: '/tmp/thshell-smoke.tar',
          transferred: 512,
          total: 1024,
          speed: 12345,
          elapsed: 1000,
          done: false
        })
        await wait(400)
        const dockSum = (await js(
          `document.querySelector('.h-sum')?.textContent.trim() || ''`
        )) as string
        console.log(
          `[smoke] ${dockSum.includes('正在导出镜像 nginx:1.27') && dockSum.includes('50%') ? 'PASS' : 'FAIL'} 镜像导出进度在底部传输显示 ${JSON.stringify(dockSum)}`
        )

        /**
         * 两个镜像同时导出：打包阶段（SFTP 还没开始）也必须各自有一条进度。
         * 以前打包阶段不发事件，小镜像传完才冒出一条，大镜像那条全程不可见。
         * 这里注入两条不同 transferId 的"正在打包"进度，验证底部能同时挂两条。
         */
        const stageIds = [`smoke-stage-a-${Date.now()}`, `smoke-stage-b-${Date.now()}`]
        for (const [i, id] of stageIds.entries()) {
          safeSend('sftp:progress', {
            transferId: id,
            sessionId: ssh.listSessions()[0] ?? '',
            direction: 'download',
            filename: `正在导出镜像 stage-${i}…`,
            from: `docker save stage-${i}`,
            to: `/tmp/thshell-smoke-stage-${i}.tar`,
            transferred: 0,
            total: 0,
            speed: 0,
            elapsed: 0,
            done: false
          })
        }
        await wait(200)
        // 面板默认收起，先点开头再数行；断言完恢复原状
        const dockWasOpen = (await js(
          `document.querySelector('.dock')?.classList.contains('open') || false`
        )) as boolean
        if (!dockWasOpen) await js(`document.querySelector('.dock .head')?.click()`)
        await wait(200)
        const stageRows = (await js(`(() => {
          const rows = [...document.querySelectorAll('.dock .row.live')]
          return rows.filter((r) => r.textContent.includes('正在导出镜像 stage-')).length
        })()`)) as number
        console.log(
          `[smoke] ${stageRows === 2 ? 'PASS' : 'FAIL'} 两个镜像打包阶段各有一条进度 ${stageRows}`
        )
        if (!dockWasOpen) await js(`document.querySelector('.dock .head')?.click()`)
        // 收掉这两条，别污染后面的并发断言
        for (const id of stageIds) {
          safeSend('sftp:progress', {
            transferId: id,
            sessionId: ssh.listSessions()[0] ?? '',
            direction: 'download',
            filename: '已导出镜像',
            from: '',
            to: '',
            transferred: 0,
            total: 0,
            speed: 0,
            elapsed: 0,
            done: true,
            canceled: true
          })
        }
        await wait(1500)
        await shot('thshell-docker-images.png')

        /**
         * 并发门槛：以前一个 imageBusy 把导入/导出全锁死，同时只能跑一条。
         * 真实 save/load 不能在冒烟里跑（会在生产机写临时文件），这里临时把
         * 文件选择 + save/load 四个 IPC 换成受控假任务，真实点击两个导出按钮 +
         * 一次多选导入（两个 tar），确认峰值并发 4、按钮不锁、角标和行内状态正确。
         */
        const savedIpc = {
          pickSave: ipcHandlers.get('dialog:pickSave'),
          pickFiles: ipcHandlers.get('dialog:pickFiles'),
          exp: ipcHandlers.get('docker:image-export'),
          imp: ipcHandlers.get('docker:image-import')
        }
        const canPatch = Object.values(savedIpc).every(Boolean)
        const patchIpc = (channel: string, handler: (...args: any[]) => any) => {
          // Electron 的 ipcMain.handle 不允许同 channel 注册第二次，先摘掉再挂
          ipcMain.removeHandler(channel)
          register(channel, handler)
        }
        let fakeRunning = 0
        let fakePeak = 0
        const fakeHold = () =>
          new Promise<string>((resolve) => {
            fakeRunning++
            fakePeak = Math.max(fakePeak, fakeRunning)
            setTimeout(() => {
              fakeRunning--
              resolve('ok')
            }, 700)
          })
        if (canPatch) {
          patchIpc('dialog:pickSave', async () => '/tmp/thshell-smoke-export.tar')
          patchIpc('dialog:pickFiles', async () => [
            '/tmp/thshell-smoke-a.tar',
            '/tmp/thshell-smoke-b.tar'
          ])
          patchIpc('docker:image-export', async () => fakeHold())
          patchIpc('docker:image-import', async () => fakeHold())
        }
        let concurrent: Record<string, unknown> = { skipped: !canPatch, reason: 'handler missing' }
        if (canPatch) {
          await js(
            `(() => { const bs = [...document.querySelectorAll('.dk-body.images .row .op-export')];
              bs[0]?.click(); bs[1]?.click(); document.querySelector('.image-import')?.click() })()`
          )
          await wait(180)
          const during = (await js(`(() => ({
            badge: document.querySelector('.image-import .task-count')?.textContent.trim() || '',
            busy: document.querySelectorAll('.op-export.busy').length,
            rowDisabled: [...document.querySelectorAll('.dk-body.images .row .op-export')].slice(0,2).some((b) => b.disabled),
            impDisabled: !!document.querySelector('.image-import')?.disabled
          }))()`)) as {
            badge: string
            busy: number
            rowDisabled: boolean
            impDisabled: boolean
          }
          await wait(800)
          const after = (await js(`(() => ({
            badge: document.querySelector('.image-import .task-count')?.textContent.trim() || '',
            busy: document.querySelectorAll('.op-export.busy').length
          }))()`)) as { badge: string; busy: number }
          concurrent = { during, after, peak: fakePeak }
          // 交付截图：两个导出 + 两个导入同时在跑，角标与行内忙碌态都在
          await shot('thshell-docker-images-busy.png')
          // 无论断言如何都要恢复，否则后续冒烟会拿到假的文件对话框
          patchIpc('dialog:pickSave', savedIpc.pickSave!)
          patchIpc('dialog:pickFiles', savedIpc.pickFiles!)
          patchIpc('docker:image-export', savedIpc.exp!)
          patchIpc('docker:image-import', savedIpc.imp!)
        }
        const cd = concurrent.during as
          | { badge: string; busy: number; rowDisabled: boolean; impDisabled: boolean }
          | undefined
        console.log(
          `[smoke] ${cd && cd.badge === '4' && cd.busy >= 1 && !cd.rowDisabled && !cd.impDisabled && concurrent.peak === 4 ? 'PASS' : 'FAIL'} 镜像导入导出并发（2 导出 + 2 导入） ${JSON.stringify(concurrent)}`
        )
        await wait(600)
        } // ── /image

        // ── 分段 overview：概览页与 Compose 导出弹窗（pnpm verify -- docker:overview）
        if (on('overview')) {
        await clickSeg('概览')
        await wait(2200)
        await shot('thshell-docker-overview.png')

        // 「可回收」带问号说明：chip 上要有图标，表头「可回收」那一列也要有。
        // chip 只在有可回收量时渲染，没有就跳过（刚清理完的机器会这样）。
        const reclaimHint = (await js(`(() => {
          const chip = document.querySelector('.chip.reclaim')
          return {
            chip: !!chip,
            chipIcon: !!chip?.querySelector('.hint'),
            headIcon: !!document.querySelector('.df-head .df-help .hint'),
            // 表头是 5 列 grid，tooltip 不能多包一层，否则第 6 个格子会把列挤歪
            cols: document.querySelectorAll('.df-head > *').length,
            text: (chip?.textContent || '').replace(/\\s+/g, ' ').trim()
          }
        })()`)) as { chip: boolean; chipIcon: boolean; headIcon: boolean; cols: number; text: string }
        console.log(
          reclaimHint.chip
            ? `[smoke] ${reclaimHint.chipIcon && reclaimHint.headIcon && reclaimHint.cols === 5 ? 'PASS' : 'FAIL'} 可回收带问号说明 ${JSON.stringify(reclaimHint)}`
            : '[smoke] PASS 可回收带问号说明（当前没有可回收空间，chip 未渲染，跳过）'
        )

        // Compose 项目导出入口：每行右端有导出按钮，弹窗里能看清项目、文件与镜像体积
        const cmpRowCount = (await js(`document.querySelectorAll('.compose-row').length`)) as number
        if (cmpRowCount === 0) {
          console.log('[smoke] PASS Compose 项目导出入口与弹窗（本机没有 compose 项目，跳过）')
        } else {
          const cmpOpened = (await js(`(() => {
            const b = document.querySelector('.compose-row .cmp-export')
            if (!b) return 'no-btn'
            b.click()
            return 'ok'
          })()`)) as string
          // 镜像统计要跑 docker ps + inspect，等它回来再断言文案
          let cmpProbed = false
          for (let i = 0; i < 24; i++) {
            cmpProbed = (await js(`(() => {
              const d = document.querySelector('.compose-dialog')
              if (!d) return false
              const t = d.textContent || ''
              return !t.includes('正在统计项目镜像')
            })()`)) as boolean
            if (cmpProbed) break
            await wait(250)
          }
          const cmpDlg = (await js(`(() => {
            const d = document.querySelector('.compose-dialog')
            if (!d) return null
            const t = (d.textContent || '').replace(/\\s+/g, ' ')
            return {
              title: d.querySelector('.el-dialog__title')?.textContent.trim() || '',
              files: d.querySelectorAll('.cp-file').length,
              // 体积预期那行：要么「共 N 个镜像 · X」，要么「没有探测到该项目的镜像」
              meta: /个镜像/.test(t),
              primary: d.querySelector('.cp-footer .el-button--primary')?.textContent.trim() || '',
              unchecked: !d.querySelector('.cp-opt .el-checkbox')?.classList.contains('is-checked'),
              // Windows 路径（docker context 从别的机器部署）必须在弹窗里被标成「不存在」
              winPath: (d.querySelector('.cp-file')?.textContent || '').includes(':'),
              miss: !!d.querySelector('.cp-file.miss'),
              note: !!d.querySelector('.cp-missing')
            }
          })()`)) as
            | {
                title: string
                files: number
                meta: boolean
                primary: string
                unchecked: boolean
                winPath: boolean
                miss: boolean
                note: boolean
              }
            | null
          console.log(
            `[smoke] ${
              cmpOpened === 'ok' &&
              cmpProbed &&
              !!cmpDlg &&
              cmpDlg.title.includes('导出 Compose 项目') &&
              cmpDlg.files >= 1 &&
              cmpDlg.meta &&
              cmpDlg.unchecked &&
              cmpDlg.primary.includes('导出') &&
              (!cmpDlg.winPath || (cmpDlg.miss && cmpDlg.note))
                ? 'PASS'
                : 'FAIL'
            } Compose 项目导出入口与弹窗 ${JSON.stringify(cmpDlg)}`
          )
          await shot('thshell-docker-compose-export.png')

          /**
           * 选完位置就关窗：导出是后台任务（底部「传输」面板给进度、可暂停取消），
           * 弹窗要是继续挂着，用户既看不了日志也不敢动别的，还容易以为必须等它跑完。
           *
           * 桩必须打在主进程：渲染层的 window.api 是 contextBridge 暴露的只读对象，
           * 在页面里赋值会静默失败 —— 那样真实保存框照样弹出来，冒烟卡在这里等超时。
           */
          const origPickSave = ipcHandlers.get('dialog:pickSave')
          const origComposeExport = ipcHandlers.get('docker:compose-export')
          ipcMain.removeHandler('dialog:pickSave')
          register('dialog:pickSave', async () => 'C:\\Users\\smoke\\x-compose.tar.gz')
          ipcMain.removeHandler('docker:compose-export')
          register('docker:compose-export', () => new Promise((r) => setTimeout(() => r(true), 1200)))

          const beforeClick = (await js(
            `!!document.querySelector('.compose-dialog') && document.querySelector('.compose-dialog').offsetParent !== null`
          )) as boolean
          await js(
            `document.querySelector('.compose-dialog .cp-footer .el-button--primary')?.click()`
          )
          await wait(500)
          const closedAfterPick = (await js(`(() => {
            const d = document.querySelector('.compose-dialog')
            return !d || d.offsetParent === null || getComputedStyle(d).display === 'none'
          })()`)) as boolean
          console.log(
            `[smoke] ${beforeClick && closedAfterPick ? 'PASS' : 'FAIL'} 选完导出位置后弹窗自动关闭（导出转后台）`
          )

          // 还原真实现，后面的用例还得用真的导出
          if (origPickSave) {
            ipcMain.removeHandler('dialog:pickSave')
            register('dialog:pickSave', origPickSave)
          }
          if (origComposeExport) {
            ipcMain.removeHandler('docker:compose-export')
            register('docker:compose-export', origComposeExport)
          }

          await js(`document.querySelector('.compose-dialog .el-dialog__headerbtn')?.click()`)
          await wait(400)
        }

        // 界面：Compose 项目行的操作入口（展开 / 编辑 / 导出）是否都在
        const cmpBox = (await js(`(() => ({
          caret: document.querySelectorAll('.compose-row .cmp-caret').length,
          ops: document.querySelectorAll('.compose-row .cmp-ops .op').length
        }))()`)) as { caret: number; ops: number }
        console.log(
          `[smoke] ${
            cmpBox.caret === cmpRowCount && (cmpRowCount === 0 || cmpBox.ops >= cmpRowCount * 3)
              ? 'PASS'
              : 'FAIL'
          } Compose 操作入口 ${JSON.stringify(cmpBox)}`
        )

        // 展开第一个项目：容器列表要真的出来（有容器出 .csvc，没有出空提示）
        const expandable = (await js(`(() => {
          const caret = document.querySelector('.compose-row .cmp-caret')
          if (!caret) return false
          caret.click()
          return true
        })()`)) as boolean
        if (expandable) {
          // 服务列表要跑一次 docker ps -a --filter，给够时间
          await wait(1800)
          const svcBox = (await js(`(() => {
            const box = document.querySelector('.cmp-svcs')
            if (!box) return { open: false, rows: 0, empty: false, text: '' }
            const rows = [...box.querySelectorAll('.csvc')]
            return {
              open: true,
              rows: rows.length,
              empty: !!box.querySelector('.cmp-svc-empty'),
              text: rows
                .slice(0, 2)
                .map((r) => (r.textContent || '').replace(/\\s+/g, ' ').trim())
                .join(' / ')
            }
          })()`)) as { open: boolean; rows: number; empty: boolean; text: string }
          console.log(
            `[smoke] ${
              svcBox.open && (svcBox.rows > 0 || svcBox.empty) ? 'PASS' : 'FAIL'
            } Compose 项目展开出服务列表 ${JSON.stringify(svcBox)}`
          )
          await js(
            `document.querySelector('.cmp-svcs')?.scrollIntoView({ block: 'center' })`
          )
          await wait(400)
        } else {
          console.log('[smoke] PASS Compose 项目展开出服务列表（本机没有 compose 项目，跳过）')
        }
        await shot('thshell-docker-overview.png')
        } // ── /overview

        // ── 分段 registry：概览页上的仓库配置 / 数据目录 / 重装入口 / 清理按钮（pnpm verify -- docker:registry）
        if (on('registry')) {
        // 仓库配置弹窗：daemon.json 的 registry-mirrors / insecure-registries 编辑器
        // 顺手留一张图给交付页用（只开不保存，不碰远端 daemon.json）
        const regDlgOpened = (await js(
          `(() => { const b = document.querySelector('.registry-config .kv-act'); if (!b) return 'no-btn'; b.click(); return 'ok' })()`
        )) as string
        await wait(900)
        const regDlg = (await js(`(() => {
          const d = document.querySelector('.registry-dialog')
          if (!d) return null
          const t = (d.textContent || '').replace(/\\s+/g, ' ')
          return { mirrors: t.includes('registry-mirrors'), insecure: t.includes('insecure-registries') }
        })()`)) as { mirrors: boolean; insecure: boolean } | null
        console.log(
          `[smoke] ${regDlgOpened === 'ok' && regDlg && regDlg.mirrors && regDlg.insecure ? 'PASS' : 'FAIL'} 仓库配置弹窗含镜像加速与不安全仓库 ${JSON.stringify({ regDlgOpened, regDlg })}`
        )
        await shot('thshell-docker-registry.png')
        await js(`document.querySelector('.registry-dialog .el-dialog__headerbtn')?.click()`)
        await wait(600)

        // data-root 入口：只验证弹窗能打开，绝不在冒烟里真改服务配置
        const drOpened = await js(
          `(() => { const b = [...document.querySelectorAll('.ov-grid .kv')].find((k) => k.textContent.includes('数据目录'))?.querySelector('.kv-act'); if (!b) return 'no-btn'; b.click(); return 'ok' })()`
        )
        await wait(500)
        const drDialog = (await js(`(() => {
          const d = document.querySelector('.dataroot-dialog')
          if (!d) return null
          return {
            current: d.textContent.includes('当前数据目录'),
            migrate: d.textContent.includes('迁移'),
            ack: !!d.querySelector('.dr-footer .el-checkbox'),
            submit: !!d.querySelector('.dr-footer .el-button--primary')
          }
        })()`)) as { current: boolean; migrate: boolean; ack: boolean; submit: boolean } | null
        console.log(
          `[smoke] ${drOpened === 'ok' && !!drDialog?.current && drDialog.migrate && drDialog.ack && drDialog.submit ? 'PASS' : 'FAIL'} data-root 修改入口与确认弹窗 ${JSON.stringify(drDialog)}`
        )
        await js(`document.querySelector('.dataroot-dialog .el-dialog__headerbtn')?.click()`)
        await wait(400)

        // 仓库配置入口挪到概览「数据目录」下一行：验证按钮能打开 daemon.json 配置弹窗
        const regOpened = await js(
          `(() => { const row = document.querySelector('.ov-grid .kv.registry-config'); if (!row || !row.textContent.includes('仓库配置')) return 'no-row'; const b = row.querySelector('.kv-act'); if (!b) return 'no-btn'; b.click(); return 'ok' })()`
        )
        await wait(700)
        const regDialog = (await js(`(() => {
          const d = document.querySelector('.registry-dialog')
          if (!d) return null
          return {
            title: d.textContent.includes('配置 Docker 仓库地址'),
            mirror: d.textContent.includes('镜像加速器'),
            insecure: d.textContent.includes('不安全仓库')
          }
        })()`)) as { title: boolean; mirror: boolean; insecure: boolean } | null
        console.log(
          `[smoke] ${regOpened === 'ok' && !!regDialog?.title && regDialog.mirror && regDialog.insecure ? 'PASS' : 'FAIL'} 概览仓库配置入口（数据目录下一行） ${JSON.stringify(regDialog)}`
        )
        await js(`document.querySelector('.registry-dialog .el-dialog__headerbtn')?.click()`)
        await wait(400)

        // 安装/重装入口：概览「安装状态」行的按钮能打开向导（只读预检，不真装）
        const installEntry = (await js(
          `(() => { const row = document.querySelector('.ov-grid .kv.install-row'); if (!row || !row.textContent.includes('安装状态')) return { open: 'no-row' }; const b = row.querySelector('.kv-act'); if (!b) return { open: 'no-btn' }; const label = b.textContent.trim(); b.click(); return { open: 'ok', label } })()`
        )) as { open: string; label?: string }
        // 标题里的「重装」要等远端预检回来才知道，别用固定 700ms 猜
        let probed = false
        for (let i = 0; i < 24; i++) {
          probed = (await js(
            `(() => { const d = document.querySelector('.install-dialog'); if (!d) return false; const t = d.textContent; return t.includes('环境预检') || t.includes('无法安装') })()`
          )) as boolean
          if (probed) break
          await wait(250)
        }
        const installDlg = (await js(`(() => {
          const d = document.querySelector('.install-dialog')
          if (!d) return null
          const t = d.textContent
          const head = d.querySelector('.el-dialog__title')?.textContent.trim() || ''
          return {
            head,
            replace: head.includes('重装'),
            check: t.includes('环境预检') || t.includes('正在检查'),
            buttons: [...d.querySelectorAll('.el-dialog__footer .el-button')].map((x) => x.textContent.trim())
          }
        })()`)) as { head: string; replace: boolean; check: boolean; buttons: string[] } | null
        // 能走到这里说明机器上已经有 Docker（没装的话前面引导分支就结束了），
        // 所以按钮必须是「重装」、向导标题和主按钮也必须跟着改口
        const labelOk = installEntry.open === 'ok' && installEntry.label === '重装'
        console.log(
          `[smoke] ${labelOk && installDlg?.replace && installDlg.check && installDlg.buttons.includes('开始重装') ? 'PASS' : 'FAIL'} 已装引擎时入口是「重装」且向导同步改口 ${JSON.stringify({ entry: installEntry, dlg: installDlg })}`
        )
        await shot('docker-install-dialog.png')
        await js(`document.querySelector('.install-dialog .el-dialog__headerbtn')?.click()`)
        await wait(400)

        /**
         * 清理按钮行：点「一键清理」时按钮里会多出一个 loading 转圈图标。
         * 原来这排是 flex 自动排，五颗加起来 ≈ 524px 而卡片可用宽度只有 523px ——
         * 转圈图标一进来，最后一颗就被挤到下一行。
         * 现在改成 grid 五等分，这里模拟一次"正在 loading"来钉住布局不变。
         */
        const prune = (await js(`(() => {
          const row = document.querySelector('.prune-row')
          if (!row) return null
          const btns = [...row.querySelectorAll('.el-button')]
          const tops = () => btns.map((b) => Math.round(b.getBoundingClientRect().top))
          const before = tops()
          // 手动插一个 Element Plus 风味的 loading 图标，等价于点下去那一瞬间
          const target = btns[0]
          const fake = document.createElement('i')
          fake.className = 'el-icon is-loading'
          fake.style.marginRight = '6px'
          fake.innerHTML = '<svg viewBox="0 0 1024 1024" width="1em" height="1em"><path fill="currentColor" d="M512 64a32 32 0 1 1 0 64 32 32 0 0 1 0-64z"/></svg>'
          target.insertBefore(fake, target.firstChild)
          const during = tops()
          const span = target.querySelector('span')
          const fits = span ? span.scrollWidth <= span.clientWidth + 1 : false
          fake.remove()
          return { n: btns.length, before, during, fits }
        })()`)) as { n: number; before: number[]; during: number[]; fits: boolean } | null
        const oneRow = (t?: number[]) => !!t && new Set(t).size === 1
        console.log(
          `[smoke] ${prune && prune.n === 5 && oneRow(prune.before) && oneRow(prune.during) ? 'PASS' : 'FAIL'} 清理按钮点下去不换行：${JSON.stringify(prune)}`
        )
        console.log(
          `[smoke] ${prune?.fits ? 'PASS' : 'FAIL'} 等宽后「清理停止的容器」文字没被省略号截断`
        )
        } // ── /registry

        // ── 分段 network：网络列表（pnpm verify -- docker:network）
        if (on('network')) {
        await clickSeg('网络')
        await wait(1800)
        const netRows = (await js(`document.querySelectorAll('.dk .row').length`)) as number
        console.log(`[smoke] ${netRows > 0 ? 'PASS' : 'FAIL'} 网络行数=${netRows}`)
        await shot('thshell-docker-networks.png')
        } // ── /network

        // ── 分段 volume：卷列表（pnpm verify -- docker:volume）
        if (on('volume')) {
        await clickSeg('卷')
        await wait(1800)
        const volRows = (await js(`document.querySelectorAll('.dk .row').length`)) as number
        console.log(`[smoke] ${volRows > 0 ? 'PASS' : 'FAIL'} 卷行数=${volRows}`)
        await shot('thshell-docker-volumes.png')
        } // ── /volume

        // ── 分段 exec：进入容器终端（只截图不断言）（pnpm verify -- docker:exec）
        if (on('exec')) {
        // 进入容器终端：点第一行的 shell 按钮，会切到终端页并执行 docker exec -it
        // 有些镜像（distroless/scratch）没有 sh，失败也正常，只截图不断言。
        // 注意：clickSeg 只切顶层页签，Docker 面板内部的子页签还停在「卷」，
        // 要再点 .dk-sub 里的「容器」子页签，shell 按钮才存在。
        await clickSeg('Docker')
        await wait(1500)
        await js(
          `[...document.querySelectorAll('.dk-sub .seg-btn')].find((b) => b.textContent.includes('容器'))?.click()`
        )
        await wait(2500)
        try {
          await js(`document.querySelector('.dk .row [data-op="shell"]')?.click()`)
          await wait(4000)
          const buf = (await js(
            `(document.querySelector('.xterm-rows')?.textContent || '').slice(-300)`
          )) as string
          console.log(`[smoke] exec 终端尾部=${JSON.stringify(buf.slice(-120))}`)
          await shot('thshell-docker-exec.png')
          // 退出容器，别把 shell 卡在容器里
          await js(
            `(() => { const s = window.__store; const t = s.tabs.find((x) => x.sessionId); return t ? t.id : '' })()`
          )
        } catch (err) {
          console.log('[smoke] exec 终端跳过', err)
        }
        } // ── /exec

        console.log(`[smoke] docker 冒烟完成（分段：${PARTS.length ? PARTS.join('+') : '全部'}）`)
        finish()
        return
      }

      /**
       * uploaddir 模式：验证「上传文件夹」。
       * 造一个含子目录 + 空目录的本地临时目录，走 preload 的真链路 uploadDir 传到
       * 远程 /tmp，再用 ssh find 核对结构（空目录在不在是关键 —— 只传文件的话它会丢），
       * 顺便钉住工具栏按钮的形态。跑完两端都清理。
       */
      if (mode === 'uploaddir') {
        const src = path.join(os.tmpdir(), 'thshell-upload-src')
        const remoteTest = '/tmp/thshell-upload-test'
        fs.rmSync(src, { recursive: true, force: true })
        fs.mkdirSync(path.join(src, 'sub'), { recursive: true })
        fs.mkdirSync(path.join(src, 'empty', 'deeper'), { recursive: true })
        fs.writeFileSync(path.join(src, 'a.txt'), 'hello thshell\n')
        fs.writeFileSync(path.join(src, 'sub', 'b.txt'), 'nested\n')

        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(5000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(2000)

        // 工具栏的「上传到远程」是纯按钮：点下去直接选文件，不再挂下拉菜单。
        // 文件夹上传走右键（本地目录 → 上传此目录；空白处 → 上传文件夹到此处）。
        // 别真点它 —— 会弹系统文件选择框，冒烟直接挂住。
        const uploadBtn = (await js(`(() => {
          const b = [...document.querySelectorAll('footer button')]
            .find((x) => x.textContent.includes('上传到远程'))
          return b ? { text: b.textContent.trim(), caret: !!b.querySelector('.el-icon--right') } : null
        })()`)) as { text: string; caret: boolean } | null
        console.log(
          `[smoke] ${uploadBtn && !uploadBtn.caret ? 'PASS' : 'FAIL'} 上传按钮是纯按钮（没有下拉三角）：${JSON.stringify(uploadBtn)}`
        )
        await shot('thshell-upload-btn.png')

        const sid = (await js(
          `window.__store?.tabs.find((t) => t.sessionId)?.sessionId || ''`
        )) as string
        console.log(`[smoke] ${sid ? 'PASS' : 'FAIL'} sessionId=${sid ? 'ok' : '空'}`)
        if (sid) {
          await ssh.exec(sid, `rm -rf ${remoteTest}`)
          const res = (await js(
            `window.api.sftp.uploadDir(${JSON.stringify(sid)}, ${JSON.stringify(src)}, ${JSON.stringify(remoteTest)})`
          )) as { total: number; uploaded: number; failed: unknown[] }
          console.log(
            `[smoke] ${res.total === 2 && res.uploaded === 2 ? 'PASS' : 'FAIL'} 上传 ${res.uploaded}/${res.total} 失败=${res.failed.length}`
          )
          const tree = await ssh.exec(sid, `cd ${remoteTest} && find . | sort`)
          const lines = tree.stdout.trim().split('\n')
          const hasEmpty = lines.includes('./empty') && lines.includes('./empty/deeper')
          const hasNested = lines.includes('./sub/b.txt')
          console.log(
            `[smoke] ${hasEmpty ? 'PASS' : 'FAIL'} 空目录已建=${hasEmpty}；${hasNested ? 'PASS' : 'FAIL'} 子目录文件=${hasNested}`
          )
          console.log(`[smoke] 远端树=${JSON.stringify(lines.join(' '))}`)

          // 真传一次就该落一条记录 —— 这条走的是完整的 IPC → reporter → 落盘链路，
          // 上面 transfer 模式里那两条是手塞的，证明不了"真实传输会记账"
          const rec = loadTransferLog().find((r) => r.from === src && r.to === remoteTest)
          const okRec = !!rec && rec.dir === true && rec.direction === 'upload' && rec.size > 0
          console.log(
            `[smoke] ${okRec ? 'PASS' : 'FAIL'} 上传已记入传输记录：${
              rec ? `${rec.name} ${rec.from} → ${rec.to}（${rec.size} 字节）` : '没找到'
            }`
          )
          // 冒烟造的记录不留在用户真实历史里
          if (rec) removeTransfer([rec.id])

          await ssh.exec(sid, `rm -rf ${remoteTest}`)
        }
        fs.rmSync(src, { recursive: true, force: true })
        finish()
        return
      }

      /**
       * editor 模式：验证 CodeMirror 编辑器。
       * 双击远程 /root/.bashrc 打开编辑器，断言 .cm-editor / 行号 / 语法高亮是否渲染，
       * 再切浅色主题截一张（主题是 Compartment 热替换，不该重建编辑器）。
       */
      if (mode === 'editor') {
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(5000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(2000)

        const opened = (await js(
          `(() => {
            // 只在第二个 .rows（远程栏）里找：本地 C:\\Users\\13311 恰好也有个空的 .bashrc
            const rows = document.querySelectorAll('.rows')[1]?.querySelectorAll('.row') ?? []
            const row = [...rows].find((r) => r.textContent.includes('.bashrc'))
            if (!row) return 'no-row'
            row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
            return 'ok'
          })()`
        )) as string
        console.log(`[smoke] ${opened === 'ok' ? 'PASS' : 'FAIL'} 打开文件=${opened}`)
        await wait(1800)

        const hasCm = (await js(`!!document.querySelector('.edit-dialog .cm-editor')`)) as boolean
        const lines = (await js(`document.querySelectorAll('.edit-dialog .cm-line').length`)) as number
        const gutters = (await js(`document.querySelectorAll('.edit-dialog .cm-lineNumbers .cm-gutterElement').length`)) as number
        const tokens = (await js(`document.querySelectorAll('.edit-dialog .cm-line span[class*="ͼ"]').length`)) as number
        console.log(`[smoke] ${hasCm ? 'PASS' : 'FAIL'} CodeMirror 挂载=${hasCm}`)
        console.log(`[smoke] ${lines > 0 ? 'PASS' : 'FAIL'} 渲染行数=${lines} 行号=${gutters}`)
        console.log(`[smoke] ${tokens > 0 ? 'PASS' : 'FAIL'} 高亮 token=${tokens}`)
        await shot('thshell-editor-dark.png')

        await js(
          `(() => { const s = window.__store; s.config.settings.theme = 'light'; s.applyTheme(); return 'ok' })()`
        )
        await wait(1200)
        await shot('thshell-editor-light.png')

        // 切回深色，别把用户配置留成浅色
        await js(
          `(() => { const s = window.__store; s.config.settings.theme = 'dark'; s.applyTheme(); return 'ok' })()`
        )
        await wait(600)
        await js(`document.querySelector('.edit-dialog .el-dialog__headerbtn')?.click()`)
        await wait(600)
        finish()
        return
      }

      /**
       * office 模式：验证办公文档只读预览。
       * 依赖环境里预置的三个测试文件（mkfixtures 生成在用户主目录）：
       * thshell-preview-test.docx / .xlsx / .pptx，分别覆盖 docx 渲染、xlsx 表格 + 多 sheet、
       * 以及"不支持预览"的提示分支。
       */
      if (mode === 'office') {
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(5000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(2500)

        const openLocalFile = (suffix: string) =>
          js(
            `(() => {
              const rows = document.querySelectorAll('.rows')[0]?.querySelectorAll('.row') ?? []
              const row = [...rows].find((r) => r.textContent.includes('thshell-preview-test.${suffix}'))
              if (!row) return 'no-row'
              row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
              return 'ok'
            })()`
          )
        const closeDialog = () =>
          js(`document.querySelector('.preview-dialog .el-dialog__headerbtn')?.click()`)

        // ---- docx ----
        console.log(`[smoke] 打开 docx: ${await openLocalFile('docx')}`)
        await wait(3000)
        const docxPages = (await js(
          `document.querySelectorAll('.preview-dialog section.docx').length`
        )) as number
        const docxText = (await js(
          `(document.querySelector('.preview-dialog .docx-host')?.textContent || '').slice(0, 80)`
        )) as string
        console.log(`[smoke] ${docxPages > 0 ? 'PASS' : 'FAIL'} docx 页数=${docxPages} 文本=${JSON.stringify(docxText.trim())}`)
        await shot('thshell-office-docx.png')
        await closeDialog()
        await wait(700)

        // ---- xlsx ----
        console.log(`[smoke] 打开 xlsx: ${await openLocalFile('xlsx')}`)
        await wait(2500)
        const cells = (await js(`document.querySelectorAll('.preview-dialog .sheet-body td').length`)) as number
        const tabs = (await js(
          `[...document.querySelectorAll('.preview-dialog .sheet-tab')].map((e) => e.textContent.trim())`
        )) as string[]
        const firstCell = (await js(
          `document.querySelector('.preview-dialog .sheet-body td')?.textContent?.trim() || ''`
        )) as string
        console.log(`[smoke] ${cells > 10 ? 'PASS' : 'FAIL'} 单元格=${cells} sheet=${JSON.stringify(tabs)} 首格=${JSON.stringify(firstCell)}`)
        await shot('thshell-office-xlsx.png')
        // 切第二个 sheet
        if (tabs.length > 1) {
          await js(`document.querySelectorAll('.preview-dialog .sheet-tab')[1]?.click()`)
          await wait(600)
          const secondCell = (await js(
            `document.querySelector('.preview-dialog .sheet-body td')?.textContent?.trim() || ''`
          )) as string
          console.log(`[smoke] ${secondCell === '指标' ? 'PASS' : 'FAIL'} 第二个 sheet 首格=${JSON.stringify(secondCell)}`)
          await shot('thshell-office-xlsx-sheet2.png')
        }
        await closeDialog()
        await wait(700)

        // ---- pptx：应当落到"不支持预览"的提示 ----
        console.log(`[smoke] 打开 pptx: ${await openLocalFile('pptx')}`)
        await wait(1800)
        const tip = (await js(
          `!!document.querySelector('.preview-dialog .office-tip')`
        )) as boolean
        console.log(`[smoke] ${tip ? 'PASS' : 'FAIL'} pptx 走了提示分支=${tip}`)
        await closeDialog()
        await wait(500)

        // ---- 远程 docx：走 sftp readBinary 的真链路 ----
        const sid = (await js(
          `window.__store?.tabs.find((t) => t.sessionId)?.sessionId || ''`
        )) as string
        if (sid) {
          const sftp = await ssh.getSftp(sid)
          // onProgress 必须给：uploadLocal 里 reporter 会直接调用它，缺了就是 TypeError
          await uploadLocal(
            sftp,
            path.join(os.homedir(), 'thshell-preview-test.docx'),
            '/root/thshell-preview-test.docx',
            () => {},
            sid
          )
          // 上传不会自动刷新列表，按 F5 刷新远程栏（先点一下远程行把焦点切过去）
          await js(
            `[...document.querySelectorAll('.rows')[1]?.querySelectorAll('.row') ?? []][0]?.click()`
          )
          await js(
            `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true }))`
          )
          await wait(1500)
          const ls = await ssh.exec(sid, 'ls -la /root/thshell-preview-test.docx 2>&1')
          console.log(`[smoke] 远端文件: ${ls.stdout.trim()}`)
          const remoteRowCount = (await js(
            `document.querySelectorAll('.rows')[1]?.querySelectorAll('.row').length ?? 0`
          )) as number
          console.log(`[smoke] 远程栏行数=${remoteRowCount}`)
          const openRemote = await js(
            `(() => {
              const rows = document.querySelectorAll('.rows')[1]?.querySelectorAll('.row') ?? []
              const row = [...rows].find((r) => r.textContent.includes('thshell-preview-test.docx'))
              if (!row) return 'no-row'
              row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
              return 'ok'
            })()`
          )
          await wait(3000)
          const remotePages = (await js(
            `document.querySelectorAll('.preview-dialog section.docx').length`
          )) as number
          const badge = (await js(
            `document.querySelector('.preview-dialog .edit-badge')?.textContent?.trim() || ''`
          )) as string
          console.log(
            `[smoke] ${remotePages > 0 && badge === '远程' ? 'PASS' : 'FAIL'} 远程 docx 页数=${remotePages} 徽标=${badge} 打开=${openRemote}`
          )
          await shot('thshell-office-docx-remote.png')
          await closeDialog()
          await wait(500)
          await ssh.exec(sid, 'rm -f /root/thshell-preview-test.docx')
        }

        finish()
        return
      }

      // tabs 模式：验证页签栏的右键菜单（关闭当前 / 其他 / 左侧 / 右侧）。      // 用真实连接铺数据要 4 次 SSH 握手，连不上的还得等超时，所以走 ?smoke=1 挂出来的
      // store 后门直接塞假页签，重点看"菜单项、禁用态、关闭后还剩谁"。
      if (mode === 'tabs') {
        await wait(1500)
        // 卡片式标签的设计稿是按浅色给的（灰边 #B4B2A9 / 绿线 #00A870），
        // 这一组显式切浅色，颜色断言才能卡死具体值而不随默认主题漂移。
        await js(`document.documentElement.dataset.theme = 'light'`)

        const seed = async (n: number, active: number) =>
          js(`(() => {
            const s = window.__store
            if (!s) return 'no-store'
            s.tabs.splice(0, s.tabs.length)
            for (let i = 0; i < ${n}; i++) {
              s.tabs.push({
                id: 'tab-' + i,
                sessionId: '',
                serverId: 'srv-' + i,
                title: 'demo-' + (i + 1),
                subtitle: 'root@10.0.0.' + (i + 1),
                status: 'connected',
                view: 'terminal',
                epoch: 0
              })
            }
            s.activeTabId = s.tabs[${active}].id
            return s.tabs.length
          })()`)

        const rightClickTab = (i: number) =>
          js(`(() => {
            const el = document.querySelectorAll('.tabbar .tab')[${i}]
            if (!el) return 'no-tab'
            const r = el.getBoundingClientRect()
            el.dispatchEvent(new MouseEvent('contextmenu', {
              bubbles: true, cancelable: true, clientX: r.left + 24, clientY: r.top + 12
            }))
            return 'ok'
          })()`)

        /**
         * 空白区域右键：不指向任何页签，应该落到当前活动页签上。
         * 分段式标签栏里 .tabs 是贴内容的窄轨道，右侧 -6 会落在最后一个页签上，
         * 所以改点轨道与会话数之间的 gap（落 .tabbar 空白，冒泡到 onBlankMenu）。
         */
        const rightClickBlank = () =>
          js(`(() => {
            const bar = document.querySelector('.tabbar')
            const track = document.querySelector('.tabbar .tabs')
            if (!bar || !track) return 'no-bar'
            const r = track.getBoundingClientRect()
            bar.dispatchEvent(new MouseEvent('contextmenu', {
              bubbles: true, cancelable: true, clientX: r.right + 30, clientY: r.top + 15
            }))
            return 'ok'
          })()`)

        const readMenu = () =>
          js(`(() => {
            const m = document.querySelector('.ctx-menu')
            if (!m) return null
            return [...m.querySelectorAll('.ctx-item')].map((e) => ({
              text: e.textContent.trim(),
              disabled: e.classList.contains('disabled')
            }))
          })()`) as Promise<{ text: string; disabled: boolean }[] | null>

        const clickItem = (text: string) =>
          js(`(() => {
            const el = [...document.querySelectorAll('.ctx-menu .ctx-item')]
              .find((e) => e.textContent.includes('${text}'))
            if (!el) return 'no-item'
            el.click()
            return 'ok'
          })()`)

        const readTabs = () =>
          js(`(() => {
            const s = window.__store
            return { count: s.tabs.length, ids: s.tabs.map((t) => t.id), active: s.activeTabId }
          })()`) as Promise<{ count: number; ids: string[]; active: string }>

        /**
         * 等菜单出现再读，别写死 wait。
         * v-if 卸载→重挂之间有一帧的间隔，固定 300ms 偶尔会读到"菜单还不存在"，
         * 表现为禁用态断言莫名 FAIL（上一版就踩了）。
         */
        const waitMenu = async () => {
          for (let i = 0; i < 30; i++) {
            const items = await readMenu()
            if (items?.length) return items
            await wait(50)
          }
          return null
        }

        const stateOf = async (text: string) => {
          const items = await waitMenu()
          return items?.find((i) => i.text.includes(text))?.disabled
        }

        const checks: [string, boolean, string][] = []

        // 分段式标签栏：必须和工具栏 .seg 这套分段控件共用配色（用户圈出两处要求一致）
        await seed(3, 1)
        await wait(200)
        const look = (await js(`(() => {
          const tabs = [...document.querySelectorAll('.tabbar .tab')]
          const active = tabs.find((t) => t.classList.contains('active'))
          const idle = tabs.find((t) => !t.classList.contains('active'))
          const track = document.querySelector('.tabbar .tabs')
          /* 工具栏那套分段控件，作为"应该长一样"的对照物 */
          const seg = document.querySelector('.pane-head .seg')
          const segActive = document.querySelector('.pane-head .seg-btn.active')
          const segIdle = [...document.querySelectorAll('.pane-head .seg-btn')].find((b) => !b.classList.contains('active'))
          const cs = (el) => getComputedStyle(el)
          /* 用临时元素把 --success 解析成 rgb，深浅主题都能比对，不写死色值 */
          const probe = document.createElement('span')
          probe.style.color = 'var(--success)'
          document.body.appendChild(probe)
          const successRgb = cs(probe).color
          probe.remove()
          return {
            successRgb,
            trackBg: track ? cs(track).backgroundColor : '',
            trackRadius: track ? cs(track).borderRadius : '',
            activeBg: active ? cs(active).backgroundImage : '',
            activeColor: active ? cs(active).color : '',
            idleBg: idle ? cs(idle).backgroundColor : '',
            segTrackBg: seg ? cs(seg).backgroundColor : '',
            segTrackRadius: seg ? cs(seg).borderRadius : '',
            segActiveBg: segActive ? cs(segActive).backgroundImage : '',
            segActiveColor: segActive ? cs(segActive).color : '',
            segIdleBg: segIdle ? cs(segIdle).backgroundColor : '',
            /* 关闭按钮默认隐藏，鼠标移到标签上才显形（:hover 合成事件测不了，这里只卡默认态） */
            closeOpacity: active && active.querySelector('.close-btn') ? cs(active.querySelector('.close-btn')).opacity : '',
            idleDot: idle && idle.querySelector('.status-dot') ? cs(idle.querySelector('.status-dot')).backgroundColor : '',
            activeDot: active && active.querySelector('.status-dot') ? cs(active.querySelector('.status-dot')).backgroundColor : '',
            /* 绿点不加描边，和其他状态圆点一致（上一版加过深色描边，用户嫌脏要求去掉） */
            activeDotShadow: active && active.querySelector('.status-dot') ? cs(active.querySelector('.status-dot')).boxShadow : ''
          }
        })()`)) as {
          successRgb: string
          trackBg: string
          trackRadius: string
          activeBg: string
          activeColor: string
          idleBg: string
          segTrackBg: string
          segTrackRadius: string
          segActiveBg: string
          segActiveColor: string
          segIdleBg: string
          closeOpacity: string
          idleDot: string
          activeDot: string
          activeDotShadow: string
        }
        checks.push([
          '标签轨道背景 = 工具栏轨道背景',
          !!look.trackBg && look.trackBg === look.segTrackBg,
          `标签 ${look.trackBg} / 工具栏 ${look.segTrackBg}`
        ])
        checks.push([
          '标签轨道圆角 = 工具栏轨道圆角',
          look.trackRadius === look.segTrackRadius && look.trackRadius === '7px',
          `${look.trackRadius} / ${look.segTrackRadius}`
        ])
        checks.push([
          '标签选中背景 = 工具栏选中背景（青绿渐变）',
          !!look.activeBg && look.activeBg === look.segActiveBg && look.activeBg.includes('gradient'),
          `标签 ${look.activeBg} / 工具栏 ${look.segActiveBg}`
        ])
        checks.push([
          '标签选中文字色 = 工具栏选中文字色',
          !!look.activeColor && look.activeColor === look.segActiveColor,
          `标签 ${look.activeColor} / 工具栏 ${look.segActiveColor}`
        ])
        checks.push([
          '标签未选中背景 = 工具栏未选中背景',
          look.idleBg === look.segIdleBg &&
            (look.idleBg === 'rgba(0, 0, 0, 0)' || look.idleBg === 'transparent'),
          `标签 ${look.idleBg} / 工具栏 ${look.segIdleBg}`
        ])
        checks.push([
          '已连接标签圆点为绿色（含选中态）',
          !!look.successRgb && look.idleDot === look.successRgb && look.activeDot === look.successRgb,
          `未选中 ${look.idleDot} / 选中 ${look.activeDot} / 期望 ${look.successRgb}`
        ])
        checks.push([
          '圆点无描边（和其他状态一致）',
          look.activeDotShadow === 'none',
          look.activeDotShadow
        ])
        checks.push([
          '关闭按钮默认隐藏（hover 才显形）',
          look.closeOpacity === '0',
          `opacity=${look.closeOpacity}`
        ])

        // 5 个页签，活动页在中间；右键第 2 个
        await seed(5, 2)
        await wait(250)
        await rightClickTab(1)
        let items = await waitMenu()
        checks.push(['菜单项数量', items?.length === 4, `${items?.length} 项（期望 4）`])
        checks.push([
          '菜单文案',
          (items ?? []).map((i) => i.text.replace(/\s+/g, '')).join('/') ===
            '关闭当前标签页/关闭其他标签页/关闭左侧标签页/关闭右侧标签页',
          (items ?? []).map((i) => i.text).join(' | ')
        ])
        checks.push(['5 个页签时四项全可用', (items ?? []).every((i) => !i.disabled), ''])

        // 关闭左侧：应只剩被右键的那个及其右侧
        checks.push(['点中「关闭左侧」', (await clickItem('关闭左侧')) === 'ok', ''])
        await wait(300)
        let tabs = await readTabs()
        checks.push(['关闭左侧', tabs.count === 4 && tabs.ids[0] === 'tab-1', tabs.ids.join(',')])
        checks.push(['关闭左侧后活动页不变', tabs.active === 'tab-2', tabs.active])

        // 第一个页签 → 左侧禁用；最后一个 → 右侧禁用
        await rightClickTab(0)
        checks.push(['首项时「关闭左侧」禁用', (await stateOf('关闭左侧')) === true, ''])
        checks.push(['「关闭其他」仍可用', (await stateOf('关闭其他')) === false, ''])

        // 空白处右键：不指向任何页签，应作用于当前活动页签
        await js('window.__store.activeTabId = window.__store.tabs[0].id')
        await rightClickBlank()
        checks.push(['空白处右键能弹菜单', (await waitMenu())?.length === 4, ''])

        checks.push(['点中「关闭右侧」', (await clickItem('关闭右侧')) === 'ok', ''])
        await wait(300)
        tabs = await readTabs()
        checks.push(['关闭右侧', tabs.count === 1 && tabs.ids[0] === 'tab-1', tabs.ids.join(',')])

        // 只剩一个页签：其他/左/右三项都该禁用，「关闭当前」仍可用
        await rightClickTab(0)
        checks.push(['单页签时「关闭其他」禁用', (await stateOf('关闭其他')) === true, ''])
        checks.push(['单页签时「关闭左侧」禁用', (await stateOf('关闭左侧')) === true, ''])
        checks.push(['单页签时「关闭右侧」禁用', (await stateOf('关闭右侧')) === true, ''])
        checks.push(['单页签时「关闭当前」可用', (await stateOf('关闭当前')) === false, ''])

        checks.push(['点中「关闭当前」', (await clickItem('关闭当前')) === 'ok', ''])
        await wait(300)
        tabs = await readTabs()
        checks.push(['关闭当前', tabs.count === 0 && tabs.active === '', `${tabs.count} 个 / active=${tabs.active || '空'}`])

        /**
         * 截图放在所有交互断言之后，单独一轮。
         * capturePage 会让窗口短暂失焦，而失焦会触发菜单的 closeMenu ——
         * 先截图再点菜单项，就会出现"断言全过、点击全落空"的诡异现象（踩过）。
         */
        // 无菜单的卡片样式截图，直接对标用户给的设计稿
        await seed(3, 1)
        await wait(300)
        await shot('thshell-tabs-cards.png')

        await seed(5, 2)
        await wait(250)
        await rightClickTab(1)
        await waitMenu()
        await wait(500)
        await shot('thshell-tabs-menu.png')

        await seed(1, 0)
        await wait(250)
        await rightClickTab(0)
        await waitMenu()
        await wait(500)
        await shot('thshell-tabs-disabled.png')

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ': ' + detail : ''}`)
        }
        console.log(`[smoke] tabs ${failed ? failed + ' 项失败' : '全部通过'}`)

        finish()
        return
      }

      // edit 模式：双击文件进内置编辑器（本地 + 远程），验证"能编辑的判断、读、改、存"整条链路。
      // 用真实的临时目录和 /etc 下的真文件，别拿假数据糊过去 —— 读写落到磁盘才算数。
      if (mode === 'edit') {
        await wait(1500)

        const dir = path.join(os.tmpdir(), 'thshell-edit-smoke')
        fs.rmSync(dir, { recursive: true, force: true })
        fs.mkdirSync(dir, { recursive: true })
        const textFile = path.join(dir, 'conf.txt')
        const binFile = path.join(dir, 'blob.bin')
        fs.writeFileSync(textFile, 'server {\n  listen 80;\n}\n', 'utf-8')
        // 头几个字节就给 NUL，模拟"扩展名看不出来但确实是二进制"的文件
        fs.writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0x02]))

        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(5000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(1800)

        /** 把某一栏切到指定目录：路径输入框是 v-model，得先派发 input 再回车 */
        const goto = (pane: number, target: string) =>
          js(`(() => {
            const el = document.querySelectorAll('.fm .pane')[${pane}]?.querySelector('.path-input')
            if (!el) return 'no-input'
            el.value = ${JSON.stringify(target)}
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
            return 'ok'
          })()`)

        const dblclickRow = (pane: number, name: string) =>
          js(`(() => {
            const rows = document.querySelectorAll('.fm .pane')[${pane}]?.querySelectorAll('.rows .row') || []
            const row = [...rows].find((r) => r.textContent.includes(${JSON.stringify(name)}))
            if (!row) return 'no-row'
            row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
            return 'ok'
          })()`)

        const editorState = () =>
          js(`(() => {
            const dlg = document.querySelector('.edit-dialog')
            if (!dlg) return null
            // 编辑器换成 CodeMirror 之后没有 textarea 了，内容在 .cm-line 里
            const lines = [...dlg.querySelectorAll('.cm-line')].map((l) => l.textContent)
            // el-dialog 关掉后外壳可能还留在 DOM 里（display:none），不能只看节点在不在
            const overlay = dlg.closest('.el-overlay') || dlg
            const open =
              getComputedStyle(overlay).display !== 'none' && overlay.getBoundingClientRect().height > 0
            return {
              open,
              badge: dlg.querySelector('.edit-badge')?.textContent.trim() || '',
              name: dlg.querySelector('.edit-name')?.textContent.trim() || '',
              value: lines.join('\\n'),
              dirty: !!dlg.querySelector('.edit-dirty'),
              saveDisabled: !!dlg.querySelector('.el-button--primary')?.disabled
            }
          })()`) as Promise<{
          open: boolean
          badge: string
          name: string
          value: string
          dirty: boolean
          saveDisabled: boolean
        } | null>

        const checks: [string, boolean, string][] = []

        // ---------- 本地：双击文本文件 → 编辑器 ----------
        await goto(0, dir)
        await wait(900)
        const openLocal = await dblclickRow(0, 'conf.txt')
        await wait(700)
        let st = await editorState()
        checks.push(['双击本地文本文件', openLocal === 'ok' && !!st, openLocal])
        checks.push(['弹窗标为「本地」', st?.badge === '本地', st?.badge || '无'])
        checks.push(['文件名正确', st?.name === 'conf.txt', st?.name || '无'])
        checks.push(['读到了内容', (st?.value || '').includes('listen 80'), (st?.value || '').slice(0, 24)])
        checks.push(['初始不算脏', st?.dirty === false, ''])
        checks.push(['未改动时保存按钮禁用', st?.saveDisabled === true, ''])

        // ---------- 改内容 → 脏 → 保存 → 落盘 ----------
        /**
         * 往 CodeMirror 里插入文本。
         * 不能再直接改 value（contenteditable 没有 value），走 DOM 层插入：
         * 先把选区折叠到文末，再 execCommand('insertText')。CM6 用 DOM 观察器接管浏览器输入，
         * 这样插进去的字对它来说就是一次正常编辑，会走 onUpdate → v-model 更新。
         */
        const typeIntoEditor = (text: string) =>
          js(`(() => {
            const cm = document.querySelector('.edit-dialog .cm-content')
            if (!cm) return 'no-cm'
            cm.focus()
            const sel = window.getSelection()
            const range = document.createRange()
            range.selectNodeContents(cm)
            range.collapse(false)
            sel.removeAllRanges()
            sel.addRange(range)
            return document.execCommand('insertText', false, ${JSON.stringify(text)}) ? 'ok' : 'exec-failed'
          })()`)

        mainWindow!.focus()
        const typed = await typeIntoEditor('\n// patched by smoke')
        await wait(400)
        st = await editorState()
        checks.push(['改动后标记未保存', st?.dirty === true, `type=${typed}`])
        checks.push(['改动后保存按钮可用', st?.saveDisabled === false, ''])
        await wait(300)
        await shot('thshell-editor-dirty.png')

        await js(
          `document.querySelector('.edit-dialog .el-button--primary')?.click()`
        )
        await wait(1200)
        const saved = fs.readFileSync(textFile, 'utf-8')
        checks.push(['保存写回磁盘', saved.includes('patched by smoke'), JSON.stringify(saved.slice(-24))])
        st = await editorState()
        checks.push(['保存后弹窗仍开着', st?.open === true, ''])
        checks.push(['保存后脏标记清掉', st?.dirty === false, ''])

        const closeHit = await js(
          `(() => {
            const btn = [...document.querySelectorAll('.edit-dialog .el-button')]
              .find((b) => b.textContent.includes('关闭'))
            if (!btn) return 'no-btn'
            btn.click()
            return 'ok'
          })()`
        )
        // 弹窗有淡出动画，关掉之后 DOM 还会留一小会儿；轮询到它真消失再断言
        let closedOk = false
        for (let i = 0; i < 20; i++) {
          const state = await editorState()
          if (state === null || state.open === false) {
            closedOk = true
            break
          }
          await wait(100)
        }
        if (!closedOk) {
          const dump = await js(`(() => {
            const box = document.querySelector('.el-message-box')
            const dlg = document.querySelector('.edit-dialog')
            return JSON.stringify({
              box: box ? box.textContent.trim().slice(0, 40) : '',
              dialog: dlg ? dlg.className : 'gone',
              overlay: dlg?.closest('.el-overlay') ? getComputedStyle(dlg.closest('.el-overlay')).display : ''
            })
          })()`)
          console.log(`[smoke] 关闭失败诊断: hit=${closeHit} ${dump}`)
        }
        checks.push(['关闭编辑器', closedOk, ''])

        // ---------- 二进制：右键没有「在编辑器中打开」，直接读也会被主进程挡掉 ----------
        const rightClickRow = (name: string) =>
          js(`(() => {
            const rows = document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row') || []
            const row = [...rows].find((r) => r.textContent.includes(${JSON.stringify(name)}))
            if (!row) return 'no-row'
            const r = row.getBoundingClientRect()
            row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 8 }))
            return 'ok'
          })()`)

        const menuText = () =>
          js(`JSON.stringify([...document.querySelectorAll('.ctx-menu .ctx-item')].map((e) => e.textContent.trim()))`)

        await rightClickRow('conf.txt')
        await wait(400)
        checks.push(['文本文件有「在编辑器中打开」', String(await menuText()).includes('在编辑器中打开'), ''])
        await js(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
        await wait(200)

        await rightClickRow('blob.bin')
        await wait(400)
        const binMenu = await menuText()
        checks.push(['二进制文件不给「编辑器打开」', !String(binMenu).includes('在编辑器中打开'), String(binMenu).slice(0, 60)])
        // 文件右键菜单是监听 mousedown(capture) 关的，派发 click 关不掉，别搞错事件类型
        await js(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
        await wait(200)

        const binRead = await js(
          `window.api.local.readFile(${JSON.stringify(binFile)}).then(() => 'read-ok').catch((e) => String(e.message || e))`
        )
        checks.push(['主进程挡住二进制', String(binRead).includes('文本文件'), String(binRead).slice(0, 40)])

        // ---------- 远程：双击 /etc/hosts → 编辑器 ----------
        await goto(1, '/etc')
        await wait(1600)
        const openRemote = await dblclickRow(1, 'hosts')
        await wait(1000)
        st = await editorState()
        checks.push(['双击远程文本文件', openRemote === 'ok' && !!st, openRemote])
        checks.push(['弹窗标为「远程」', st?.badge === '远程', st?.badge || '无'])
        checks.push(['远程内容非空', (st?.value || '').length > 0, `${(st?.value || '').length} 字符`])
        checks.push(['远程未改动时保存禁用', st?.saveDisabled === true, ''])
        await wait(300)
        await shot('thshell-editor.png')

        /* 窗口态：编辑器正文是 CodeMirror，"最大化"必须真的把编辑器拉高 ——
           只是外壳变大、里面还是 58vh 的话，这功能等于没做（图片预览那边踩过一次） */
        const readBox = `(() => {
          const dlg = document.querySelector('.edit-dialog')
          if (!dlg) return null
          const r = dlg.getBoundingClientRect()
          const cm = dlg.querySelector('.cm-editor')
          const body = dlg.querySelector('.el-dialog__body')
          return {
            vh: window.innerHeight,
            h: Math.round(r.height),
            bottom: Math.round(r.bottom),
            cmH: cm ? Math.round(cm.getBoundingClientRect().height) : 0,
            bodyShown: !!body && getComputedStyle(body).display !== 'none',
            lines: dlg.querySelectorAll('.cm-line').length,
            btns: dlg.querySelectorAll('.win-ctl .wc').length
          }
        })()`
        type EditBox = {
          vh: number
          h: number
          bottom: number
          cmH: number
          bodyShown: boolean
          lines: number
          btns: number
        }
        const clickEditWin = (title: string) =>
          js(
            `[...document.querySelectorAll('.edit-dialog .win-ctl .wc')].find((b) => (b.getAttribute('title') || '').startsWith(${JSON.stringify(
              title
            )}))?.click()`
          )

        const eb0 = (await js(readBox)) as EditBox | null
        checks.push(['编辑器标题栏也有三颗窗口按钮', eb0?.btns === 3, `${eb0?.btns} 颗`])

        await clickEditWin('最大化')
        await wait(600)
        const ebMax = (await js(readBox)) as EditBox | null
        checks.push([
          '编辑器最大化后外壳铺满',
          !!ebMax && !!eb0 && ebMax.h > eb0.h + 40,
          `${eb0?.h} → ${ebMax?.h}px`
        ])
        checks.push([
          '最大化后编辑器本体跟着长高',
          !!ebMax && !!eb0 && ebMax.cmH > eb0.cmH + 60,
          `${eb0?.cmH} → ${ebMax?.cmH}px`
        ])
        checks.push(['最大化后底边没出屏', !!ebMax && ebMax.bottom <= ebMax.vh, `底边 ${ebMax?.bottom} / ${ebMax?.vh}`])

        await clickEditWin('最小化')
        await wait(500)
        const ebMin = (await js(readBox)) as EditBox | null
        checks.push([
          '编辑器最小化也收成一条',
          !!ebMin && ebMin.h <= 44 && !ebMin.bodyShown,
          `高 ${ebMin?.h}px`
        ])

        await js(`document.querySelector('.edit-dialog .edit-head.min')?.click()`)
        await wait(500)
        const ebBack = (await js(readBox)) as EditBox | null
        checks.push([
          '展开回来编辑器内容还在（没被销毁重建）',
          !!ebBack && !!eb0 && ebBack.h > 200 && ebBack.bodyShown && ebBack.lines === eb0.lines,
          `高 ${ebBack?.h}px，${ebBack?.lines} 行`
        ])

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ': ' + detail : ''}`)
        }
        console.log(`[smoke] edit ${failed ? failed + ' 项失败' : '全部通过'}`)

        fs.rmSync(dir, { recursive: true, force: true })
        finish()
        return
      }

      // text 模式：文本编码的读写往返。
      // 起因是"Windows 上的 .ini 打不开"：UTF-16 文件的 ASCII 部分每隔一个字节就是 0x00，
      // 被 looksBinary 当成二进制挡掉了。这里按字节验，别只验"能打开"——
      // 保存时写错编码等于把文件写坏，比打不开更糟。
      if (mode === 'text') {
        await wait(1200)

        const dir = path.join(os.tmpdir(), 'thshell-text-smoke')
        fs.rmSync(dir, { recursive: true, force: true })
        fs.mkdirSync(dir, { recursive: true })

        const cjk = '[server]\n端口 = 8080\n名称 = 测试机\n'
        const winIni = path.join(dir, 'win.ini')
        const plainIni = path.join(dir, 'plain.ini')
        const bom8Ini = path.join(dir, 'bom8.ini')
        const noBom16 = path.join(dir, 'nobom.ini')
        const blobIni = path.join(dir, 'blob.ini')

        // UTF-16 LE + BOM：记事本"Unicode"另存出来的 .ini 就长这样
        fs.writeFileSync(winIni, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(cjk, 'utf16le')]))
        fs.writeFileSync(plainIni, cjk, 'utf-8')
        fs.writeFileSync(bom8Ini, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(cjk, 'utf-8')]))
        // 不带 BOM 的 UTF-16：我们不猜，仍按二进制挡下（记录这条边界）
        fs.writeFileSync(noBom16, Buffer.from(cjk, 'utf16le'))
        // 扩展名叫 .ini 但内容是二进制：白名单放行 ≠ 内容放行
        fs.writeFileSync(blobIni, Buffer.from([0x00, 0x01, 0x02, 0x50, 0x4b, 0x00, 0x00]))

        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])
        const tryRead = (p: string) => {
          try {
            return readLocalFile(p)
          } catch (err) {
            return { content: `__throw__${(err as Error).message}`, encoding: 'utf-8', bom: false } as any
          }
        }

        const w = tryRead(winIni)
        push('UTF-16 ini 能读出来', w.content === cjk, w.content.startsWith('__throw__') ? w.content : '')
        push('识别为 utf-16le', w.encoding === 'utf-16le', w.encoding)
        push('记下了 BOM', w.bom === true, `${w.bom}`)

        // 原编码写回：多加一行，再按字节核
        writeLocalFile(winIni, cjk + '刚才改过 = 是\n', 'utf-16le', true)
        const back = fs.readFileSync(winIni)
        push(
          '写回仍是 UTF-16LE + BOM',
          back[0] === 0xff && back[1] === 0xfe && back.subarray(2).toString('utf16le') === cjk + '刚才改过 = 是\n',
          `头两字节 ${back[0]?.toString(16)} ${back[1]?.toString(16)}`
        )
        // 关键：不能混进 UTF-8 的字节序列，否则读它的老程序整份乱码
        push('没写成 UTF-8', !back.includes(Buffer.from('端口', 'utf-8')), '')

        const b8 = tryRead(bom8Ini)
        push('UTF-8 BOM 去掉了', b8.content === cjk && b8.bom === true, `${b8.bom}`)
        writeLocalFile(bom8Ini, cjk, 'utf-8', true)
        const b8back = fs.readFileSync(bom8Ini)
        push(
          'UTF-8 BOM 写回时补回',
          b8back[0] === 0xef && b8back[1] === 0xbb && b8back[2] === 0xbf,
          b8back.subarray(0, 3).toString('hex')
        )

        const pl = tryRead(plainIni)
        push('普通 UTF-8 照常', pl.content === cjk && pl.bom === false && pl.encoding === 'utf-8', pl.encoding)
        writeLocalFile(plainIni, 'x = 1\n')
        push('默认写回不带 BOM', fs.readFileSync(plainIni)[0] === 0x78, '')

        const blob = tryRead(blobIni)
        push('真二进制仍被挡住', blob.content.startsWith('__throw__') && blob.content.includes('文本文件'), blob.content.slice(0, 24))
        const nb = tryRead(noBom16)
        push(
          '无 BOM 的 UTF-16 仍判二进制',
          nb.content.startsWith('__throw__') && nb.content.includes('文本文件'),
          '宁可打不开也不猜错编码'
        )

        // ---------- 体积上限：旧上限是 5MB，现在放到 20MB ----------
        // 6MB 正好卡在"以前打不开、现在能打开"的区间，拿它当判据最直接。
        // 用 .txt 不用 .log：.log 现在双击走只读日志查看器（那条链路由 log 模式单独验），
        // 这里要验的是"大号普通文本挂在 CodeMirror 里到底卡不卡"。
        const bigLog = path.join(dir, 'big.txt')
        const hugeLog = path.join(dir, 'huge.txt')
        fs.writeFileSync(bigLog, 'line of log content 0123456789 abcdef\n'.repeat(160000))
        fs.writeFileSync(hugeLog, Buffer.alloc(25 * 1024 * 1024, 0x41))
        const bigStat = fs.statSync(bigLog).size
        const bigRead = tryRead(bigLog)
        push(
          `6MB（${Math.round(bigStat / 1024 / 1024)}MB）能读`,
          !bigRead.content.startsWith('__throw__') && bigRead.content.length > 5 * 1024 * 1024,
          `${bigRead.content.length} 字符`
        )
        const huge = tryRead(hugeLog)
        push(
          '超 20MB 仍拒绝',
          huge.content.startsWith('__throw__') && huge.content.includes('20MB'),
          huge.content.replace('__throw__', '').slice(0, 30)
        )

        // ---------- 界面上真的双击一次 .ini ----------
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(5000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(1800)
        await js(`(() => {
          const el = document.querySelectorAll('.fm .pane')[0]?.querySelector('.path-input')
          if (!el) return 'no-input'
          el.value = ${JSON.stringify(dir)}
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
          return 'ok'
        })()`)
        await wait(1000)
        const hit = await js(`(() => {
          const rows = document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row') || []
          const row = [...rows].find((r) => r.textContent.includes('win.ini'))
          if (!row) return 'no-row'
          row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
          return 'ok'
        })()`)
        await wait(1400)
        const ui = (await js(`(() => {
          const dlg = document.querySelector('.edit-dialog')
          if (!dlg) return { open: false }
          const overlay = dlg.closest('.el-overlay') || dlg
          const text = [...dlg.querySelectorAll('.cm-line')].map((l) => l.textContent).join('\\n')
          return {
            open: getComputedStyle(overlay).display !== 'none' && overlay.getBoundingClientRect().height > 0,
            enc: dlg.querySelector('.edit-enc')?.textContent.trim() || '',
            text
          }
        })()`)) as { open: boolean; enc?: string; text?: string }
        push('双击 .ini 打开编辑器', hit === 'ok' && ui.open === true, hit)
        push('界面标出 UTF-16 LE', ui.enc === 'UTF-16 LE', ui.enc || '没有编码标记')
        push('编辑器内容解码正确', (ui.text || '').includes('端口 = 8080'), (ui.text || '').slice(0, 20))
        await wait(300)
        await shot('thshell-text-utf16.png')

        // ---------- 6MB 的文件在界面里到底卡不卡 ----------
        // 放不放开上限不能只凭"能读"，要看真挂进 CodeMirror 要多久
        await js(`(() => {
          const btn = [...document.querySelectorAll('.edit-dialog .el-button')].find((b) => b.textContent.includes('关闭'))
          btn?.click()
        })()`)
        await wait(800)
        const t0 = Date.now()
        const bigHit = await js(`(() => {
          const rows = document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row') || []
          const row = [...rows].find((r) => r.textContent.includes('big.txt'))
          if (!row) return 'no-row'
          row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
          return 'ok'
        })()`)
        let rendered = 0
        for (let i = 0; i < 40 && !rendered; i += 1) {
          await wait(250)
          rendered = (await js(`document.querySelectorAll('.edit-dialog .cm-line').length`)) as number
        }
        const cost = Date.now() - t0
        push('6MB 文件能挂进编辑器', bigHit === 'ok' && rendered > 0, `${rendered} 行已渲染`)
        push('打开耗时在可接受范围', cost < 8000, `${cost}ms`)
        await wait(300)
        await shot('thshell-text-big.png')

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
        }
        console.log(`[smoke] text ${failed ? failed + ' 项失败' : '全部通过'}（${checks.length} 项）`)

        fs.rmSync(dir, { recursive: true, force: true })
        finish()
        return
      }

      // log 模式：日志"只看末尾 N 行"这条链路。
      // 重点不是"能不能读"，而是：几百 MB 的日志能不能秒开、给的是不是**最后**那么多行、
      // 界面上到底有没有编辑入口（用户明确说日志不需要改）。
      if (mode === 'log') {
        await wait(1200)

        const dir = path.join(os.tmpdir(), 'thshell-log-smoke')
        fs.rmSync(dir, { recursive: true, force: true })
        fs.mkdirSync(dir, { recursive: true })

        const many = path.join(dir, 'many.log')
        const short = path.join(dir, 'short.log')
        const u16 = path.join(dir, 'u16.log')
        const fake = path.join(dir, 'fake.log')
        const huge = path.join(dir, 'huge.log')

        /* 着色用的样本：一台真实的机器上，五种格式里最该看清的都在这一份里 ——
           时间戳、真发生过的级别、IP:端口、耗时、带引号的 JSON。
           用它验"各类角色都上了色"，也用它出截图看配色是不是太花。 */
        const deco = path.join(dir, 'deco.log')
        fs.writeFileSync(
          deco,
          [
            '2026-12-07T06:53:42.459120384Z INFO  api 服务已启动 :8080 pid 1234',
            '2026-12-07T06:53:43.100000000Z WARN  慢查询 1280ms 来自 10.0.3.7:5432',
            '2026-12-07T06:53:44.200000000Z ERROR dial tcp 10.0.3.7:5432: connection refused（重试 3/5）',
            '2026-12-07T06:53:44.200000001Z \tat com.thupdi.plan.DxydService.calc(DxydService.java:297)',
            '2026-12-07T06:53:45.300000000Z DEBUG GET /api/v1/plan?id=7 -> 200 耗时 24ms',
            '2026-12-07T06:53:46.400000000Z ERROR {"level":"error","msg":"postgres down","retry":3}',
            '2026-12-07T06:53:47.500000000Z INFO  批次 214 指标回填完成，写入 8931 行',
            ''
          ].join('\n')
        )

        const row = (n: number) => `2026-11-10 10:00:00 INFO 第 ${n} 行 请求完成`
        fs.writeFileSync(many, Array.from({ length: 10000 }, (_, i) => row(i + 1)).join('\n') + '\n')
        fs.writeFileSync(short, Array.from({ length: 50 }, (_, i) => row(i + 1)).join('\n') + '\n')
        // UTF-16LE + BOM 的日志：尾巴上没有 BOM，编码只能从文件头嗅
        fs.writeFileSync(
          u16,
          Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(Array.from({ length: 300 }, (_, i) => row(i + 1)).join('\r\n'), 'utf16le')])
        )
        // 扩展名叫 .log 的二进制：白名单放行 ≠ 内容放行
        fs.writeFileSync(fake, Buffer.from([0x1f, 0x8b, 0x00, 0x00, 0x50, 0x4b, 0x00, 0x00]))
        // 40MB：这个体积正是"整份读必卡"的量级
        {
          const fd = fs.openSync(huge, 'w')
          const block = Buffer.from('2026-11-10 10:00:00 INFO 这是一条很长的访问日志 xxxxxxxxxxxxxxxxxxxxxxxxxxxx\n'.repeat(500))
          for (let i = 0; i < 2200; i += 1) fs.writeSync(fd, block)
          fs.writeSync(fd, Buffer.from('TAIL-MARKER-9527\n'))
          fs.closeSync(fd)
        }

        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])
        const tail = async (p: string, n?: number) => {
          try {
            return await readLocalTail(p, n)
          } catch (err) {
            return { content: `__throw__${(err as Error).message}`, lines: -1, size: 0, truncated: false, encoding: 'utf-8' as const }
          }
        }
        const firstOf = (t: string) => t.split('\n')[0]
        const lastOf = (t: string) => t.split('\n').filter((l) => l !== '').pop() || ''

        // ---------- 默认 200 行，且必须是「最后」200 行 ----------
        const t200 = await tail(many)
        push('默认给 200 行', t200.lines === 200, `${t200.lines} 行`)
        push('是文件最后的 200 行', lastOf(t200.content).includes('第 10000 行'), lastOf(t200.content).slice(-16))
        push('第一行是第 9801 行（10000-200+1）', firstOf(t200.content).includes('第 9801 行'), firstOf(t200.content).slice(-16))
        push('标出前面还有内容', t200.truncated === true, `${t200.truncated}`)
        push('文件大小没读错', t200.size === fs.statSync(many).size, `${t200.size}`)

        // ---------- 行数可调 ----------
        const t500 = await tail(many, 500)
        push('改成 500 行就真给 500 行', t500.lines === 500, `${t500.lines} 行`)
        push('500 行的起点也对', firstOf(t500.content).includes('第 9501 行'), firstOf(t500.content).slice(-16))
        const t20 = await tail(many, 20)
        push('小于 50 的行数被夹到 50', t20.lines === 50, `${t20.lines} 行`)

        // ---------- 比请求短的文件：全给，且不谎称"前面还有" ----------
        const tShort = await tail(short, 500)
        push('短文件全给', tShort.lines === 50, `${tShort.lines} 行`)
        push('短文件不标截断', tShort.truncated === false, `${tShort.truncated}`)

        // ---------- UTF-16 日志的尾巴 ----------
        const t16 = await tail(u16)
        push('UTF-16 日志识别正确', t16.encoding === 'utf-16le', t16.encoding)
        push('UTF-16 尾巴解码正确', lastOf(t16.content).includes('第 300 行'), lastOf(t16.content).slice(-14))

        // ---------- 二进制护栏 ----------
        const tFake = await tail(fake)
        push(
          '名字叫 .log 的二进制被挡住',
          tFake.content.startsWith('__throw__') && tFake.content.includes('文本文件'),
          tFake.content.replace('__throw__', '').slice(0, 24)
        )

        // ---------- 40MB：这才是日志查看器存在的理由 ----------
        const hugeSize = fs.statSync(huge).size
        const h0 = Date.now()
        const tHuge = await tail(huge)
        const hugeCost = Date.now() - h0
        push(`大日志（${Math.round(hugeSize / 1024 / 1024)}MB）能读`, tHuge.lines === 200, `${tHuge.lines} 行`)
        push('读到的是真末尾', lastOf(tHuge.content).includes('TAIL-MARKER-9527'), lastOf(tHuge.content))
        // 整份读进来要几十 MB 内存 + 解码 + 挂进 CodeMirror；只读尾部只有几十 KB
        push('大文件读尾部 < 1s', hugeCost < 1000, `${hugeCost}ms`)
        let wholeCost = 0
        {
          const w0 = Date.now()
          fs.readFileSync(huge)
          wholeCost = Date.now() - w0
        }
        push('比整份读快得多', hugeCost < wholeCost, `尾部 ${hugeCost}ms vs 整份 ${wholeCost}ms`)

        // ---------- 界面：双击 .log 应该进"只读日志查看器" ----------
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(4000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(1800)
        await js(`(() => {
          const el = document.querySelectorAll('.fm .pane')[0]?.querySelector('.path-input')
          if (!el) return 'no-input'
          el.value = ${JSON.stringify(dir)}
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
          return 'ok'
        })()`)
        await wait(1000)
        const hit = await js(`(() => {
          const rows = document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row') || []
          const row = [...rows].find((r) => r.textContent.includes('many.log'))
          if (!row) return 'no-row'
          row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
          return 'ok'
        })()`)
        await wait(1600)

        const readDlg = () =>
          js(`(() => {
            const dlg = document.querySelector('.log-file')
            if (!dlg) return { open: false }
            const overlay = dlg.closest('.el-overlay') || dlg
            const lines = [...dlg.querySelectorAll('.cm-line')].map((l) => l.textContent)
            const scroller = dlg.querySelector('.cm-scroller')
            const content = dlg.querySelector('.cm-content')
            return {
              open: getComputedStyle(overlay).display !== 'none' && overlay.getBoundingClientRect().height > 0,
              meta: dlg.querySelector('.log-meta')?.textContent.trim() || '',
              tag: dlg.querySelector('.log-tag')?.textContent.trim() || '',
              cut: dlg.querySelector('.log-cut')?.textContent.trim() || '',
              saveBtn: [...dlg.querySelectorAll('.el-button')].some((b) => b.textContent.includes('保存')),
              editable: content?.getAttribute('contenteditable') ?? 'missing',
              last: lines.filter((l) => l && l.trim()).pop() || '',
              first: lines.filter((l) => l && l.trim())[0] || '',
              lineCount: lines.length,
              gutter: !!dlg.querySelector('.cm-gutter'),
              atBottom: scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40 : false,
              // 诊断：atBottom 是算出来的，出问题时得看原始三项，否则只能猜
              scroll: scroller
                ? {
                    top: Math.round(scroller.scrollTop),
                    h: Math.round(scroller.scrollHeight),
                    view: Math.round(scroller.clientHeight),
                    wrapH: Math.round(dlg.querySelector('.log-wrap')?.getBoundingClientRect().height || 0)
                  }
                : null,
              // 编辑器弹窗不该被打开
              editorOpen: !!document.querySelector('.edit-dialog')
            }
          })()`)

        let ui = (await readDlg()) as Record<string, any>
        // 滚动这条要留出测量的时间：弹窗刚挂上时 CodeMirror 的 scrollHeight 还在长，
        // 差值和阈值只差几像素就会偶发假失败（内容其实已经到底了）。
        // 最多轮询 2.5 秒，一旦到底立刻停 —— 只重试一次是不够的，日志是边读边渲染的。
        for (let i = 0; i < 5 && ui.atBottom !== true; i += 1) {
          await wait(500)
          ui = { ...ui, ...((await readDlg()) as Record<string, any>) }
        }
        push('双击 .log 打开日志查看器', hit === 'ok' && ui.open === true, hit)
        push('走的是日志弹窗，不是编辑器', ui.editorOpen === false, ui.editorOpen ? '编辑弹窗也开了' : '')
        push('标了「日志 · 只读」', ui.tag === '日志 · 只读', ui.tag || '没有标记')
        push('底栏显示末尾 200 行', ui.meta.includes('末尾 200 行'), ui.meta)
        push('标出前面还有内容', ui.cut.includes('前面还有'), ui.cut || '没有提示')
        push('没有保存按钮', ui.saveBtn === false, ui.saveBtn ? '有保存按钮' : '')
        push('编辑器是真只读', ui.editable === 'false', `contenteditable=${ui.editable}`)
        // 行号从 1 开始数会让人以为那是文件真实行号（第 477 行其实是第 9977 行），日志里不要它
        push('日志不显示行号', ui.gutter === false, ui.gutter ? '还挂着行号栏' : '')
        push('打开就停在最新一行', ui.atBottom === true, `已渲染 ${ui.lineCount} 行，first=${String(ui.first).slice(0, 24)}，last=${String(ui.last).slice(-18)}，scroll=${JSON.stringify(ui.scroll)}`)

        /* ---------- 日志着色 ----------
           只验"类挂上了、颜色真的不一样"。像素级观感靠截图看，
           这里防的是"着色整块没生效"—— 换编辑器、换插件时最容易静默丢掉，
           界面上看不出坏，只是所有日志又变回一片灰。 */
        const colorInfo = (await js(`(() => {
          const sel = '.log-file .log-wrap '
          const cs = (el) => (el ? getComputedStyle(el).color : '')
          return {
            ts: cs(document.querySelector(sel + '.lg-ts')),
            lvl: cs(document.querySelector(sel + '.lg-lvl-info')),
            lines: document.querySelectorAll(sel + '.cm-line').length
          }
        })()`)) as Record<string, any>
        push(
          '时间戳和级别分了颜色（日志着色已生效）',
          !!colorInfo.ts && !!colorInfo.lvl && colorInfo.ts !== colorInfo.lvl,
          JSON.stringify(colorInfo)
        )

        // ---------- 行数可调 ----------
        await js(`document.querySelector('.log-file .log-pick .el-select__wrapper')?.click()`)
        await wait(600)
        await js(`(() => {
          const items = [...document.querySelectorAll('.el-select-dropdown__item')]
          const it = items.find((el) => el.textContent.trim() === '500 行')
          if (!it) return 'no-item'
          it.click()
          return 'ok'
        })()`)
        await wait(1400)
        ui = (await readDlg()) as Record<string, any>
        push('切到 500 行后底栏跟着变', ui.meta.includes('末尾 500 行'), ui.meta)

        // ---------- 实时：往文件里追加一行，自动刷新要能看见 ----------
        // 这一条才是"实时读取"的真正含义 —— 不是打开时读一次就完了
        await js(`document.querySelector('.log-file .log-bar .el-checkbox')?.click()`)
        await wait(400)
        fs.appendFileSync(many, '2026-11-10 10:30:00 ERROR 刚刚写进去的一行\n')
        await wait(4500)
        ui = (await readDlg()) as Record<string, any>
        push('自动刷新读到了新写入的行', String(ui.last).includes('刚刚写进去的一行'), String(ui.last).slice(-22))

        // ERROR 行要整行铺底色：只给字上色还得一行行找，整行浅红才是"扫一眼就知道出事"
        const errRow = (await js(`(() => {
          const sel = '.log-file .log-wrap '
          const rows = [...document.querySelectorAll(sel + '.cm-line.lg-row-err')]
          const last = rows[rows.length - 1]
          return {
            count: rows.length,
            text: (last?.textContent || '').slice(-20),
            bg: last ? getComputedStyle(last).backgroundColor : ''
          }
        })()`)) as Record<string, any>
        push(
          'ERROR 行整行铺底色',
          errRow.count > 0 && errRow.bg !== 'rgba(0, 0, 0, 0)' && String(errRow.text).includes('刚刚写进去'),
          JSON.stringify(errRow)
        )

        /* ---------- 选中 / 全选 / 复制 ----------
           只读编辑器是 contenteditable=false，选文本靠浏览器原生选区；
           而 body 上是 user-select:none（界面文字本来不该被拖选），没单独放开的话
           鼠标划过不出蓝框、Ctrl+C 拿不到内容、右键也没有「复制」项。
           这里验的是"选择机制到底通不通"，不是"看着像能选"。 */
        const pickSel = (await js(`(() => {
          const content = document.querySelector('.log-file .log-wrap .cm-content')
          if (!content) return { miss: true }
          // 取视口内可见的行：日志默认停在最底部，队列前几行在滚动区外，
          // 那里 getBoundingClientRect().top 是负的，鼠标事件会落到窗口外
          const line = [...content.querySelectorAll('.cm-line')]
            .filter((l) => (l.textContent || '').trim())
            .find((l) => {
              const t = l.getBoundingClientRect()
              return t.top > 120 && t.bottom < window.innerHeight - 80 && t.width > 120
            })
          if (!line) return { miss: true }
          const r = line.getBoundingClientRect()
          // 用原生 Range 复现"拖选一行"的结果：后续 Ctrl+C / 右键读的是同一份原生选区，
          // 机制不通过（user-select 没放开）时这里就选不出字来
          const range = document.createRange()
          range.selectNodeContents(line)
          const sel = window.getSelection()
          sel.removeAllRanges()
          sel.addRange(range)
          return {
            userSelect: getComputedStyle(content).userSelect,
            picked: sel.toString().length,
            head: sel.toString().slice(0, 16),
            x1: Math.round(r.left + 4),
            x2: Math.round(r.left + Math.min(r.width - 4, 240)),
            y: Math.round(r.top + r.height / 2)
          }
        })()`)) as Record<string, any>
        push(
          '日志正文能拖选（user-select 已放开，选区可建立）',
          pickSel?.userSelect === 'text' && (pickSel?.picked ?? 0) > 4,
          JSON.stringify({ ...pickSel, head: undefined })
        )

        /* 再走一次真实输入管线（sendInputEvent）确认鼠标拖拽方向也通。
           注意：Electron 的 MouseInputEvent 没有 buttons 字段，模拟不出"按住拖动"，
           这条只做信息输出 —— 真机拖拽由上面的原生选区机制保证，不拿它当断言。 */
        if (pickSel?.x1) {
          mainWindow!.webContents.sendInputEvent({
            type: 'mouseDown',
            x: pickSel.x1,
            y: pickSel.y,
            button: 'left',
            clickCount: 1
          })
          await wait(50)
          mainWindow!.webContents.sendInputEvent({
            type: 'mouseMove',
            x: Math.round((pickSel.x1 + pickSel.x2) / 2),
            y: pickSel.y,
            button: 'left'
          })
          await wait(40)
          mainWindow!.webContents.sendInputEvent({
            type: 'mouseMove',
            x: pickSel.x2,
            y: pickSel.y,
            button: 'left'
          })
          await wait(40)
          mainWindow!.webContents.sendInputEvent({
            type: 'mouseUp',
            x: pickSel.x2,
            y: pickSel.y,
            button: 'left',
            clickCount: 1
          })
          await wait(200)
          // 拖拽会清掉刚才用 Range 设的选区，这里补回去，后面 Ctrl+C 才有东西可复制
          await js(`(() => {
            const content = document.querySelector('.log-file .log-wrap .cm-content')
            const line = [...content.querySelectorAll('.cm-line')].find((l) =>
              (l.textContent || '').trim()
            )
            if (!line) return
            const range = document.createRange()
            range.selectNodeContents(line)
            const sel = window.getSelection()
            sel.removeAllRanges()
            sel.addRange(range)
          })()`)
        }

        await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))`)
        await wait(300)
        const clipPick = clipboard.readText()
        push(
          'Ctrl+C 复制选中日志',
          !!pickSel?.head && clipPick.includes(pickSel.head.slice(0, 8)),
          `${clipPick.length} 字符`
        )

        // Ctrl+A 只圈日志正文：弹窗开着时文件列表在下面，不能被一起选进去
        await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }))`)
        await wait(300)
        const selAll = (await js(`(() => {
          const sel = window.getSelection()
          const content = document.querySelector('.log-file .log-wrap .cm-content')
          return { len: sel ? sel.toString().length : 0, total: content ? content.textContent.length : 0 }
        })()`)) as Record<string, any>
        push('Ctrl+A 全选日志正文', selAll.len > 50 && selAll.len >= selAll.total * 0.9, JSON.stringify(selAll))

        // 大段日志拖选容易漏行，「复制全部」要能一键拿全文（和 Docker 日志一致）
        await js(`(() => {
          const b = [...document.querySelectorAll('.log-file .el-button')].find((x) =>
            (x.textContent || '').includes('复制全部')
          )
          b?.click()
        })()`)
        await wait(400)
        const clipAll = clipboard.readText()
        push(
          '「复制全部」把整篇写进剪贴板',
          clipAll.includes('刚刚写进去的一行') && clipAll.length > 200,
          `${clipAll.length} 字符`
        )

        // ---------- 远程链路：SFTP 的 open / 定位 read / close 也要过一遍 ----------
        // 本地的 loop 好验，远程那套"读不满要再往前翻倍"最容易出错，得真连一台机器读
        const remote = (await js(`(async () => {
          const sid = window.__store?.tabs.find((t) => t.sessionId)?.sessionId || ''
          if (!sid) return { skip: true }
          const cands = [
            // 真日志优先：几百 KB 以上，能逼出"一个窗口不够、要往前翻倍再读"那条路
            { p: '/var/log/messages', n: 1000, end: '' },
            { p: '/etc/ssl/certs/ca-certificates.crt', n: 2000, end: '-----END CERTIFICATE-----' },
            { p: '/etc/services', n: 200, end: '' },
            { p: '/etc/hosts', n: 50, end: '' }
          ]
          for (const c of cands) {
            try {
              const r = await window.api.sftp.readTail(sid, c.p, c.n)
              const rows = r.content.split('\\n')
              return {
                skip: false, path: c.p, end: c.end,
                lines: r.lines, truncated: r.truncated, size: r.size,
                tail: rows[rows.length - 1],
                bad: r.content.includes('\\uFFFD')
              }
            } catch (e) { /* 换下一个候选文件 */ }
          }
          return { skip: false, error: '所有候选文件都读不了' }
        })()`)) as Record<string, any>
        if (remote.skip) {
          console.log('[smoke] SKIP 远程尾部：当前没有可用的 SSH 会话')
        } else {
          push('远程也能读尾部', !remote.error && remote.lines > 0, remote.path || remote.error || '')
          // 切片从文件中途开始，起点落在半个汉字里就会出 U+FFFD —— 这条最容易被忽略
          push('远程尾部没有乱码', remote.bad === false, remote.bad ? '出现了 U+FFFD' : '')
          push(
            '远程读到的是真末尾',
            !remote.end || String(remote.tail).includes(remote.end),
            String(remote.tail || '').slice(-24)
          )
        }

        await wait(300)
        await shot('thshell-log.png')

        /* 日志弹窗是三段结构（路径行 + 工具条 + 编辑器），最大化最容易在这里翻车：
           工具条被 flex 压扁 / 编辑器没跟着长高 */
        const readLogBox = `(() => {
          const dlg = document.querySelector('.log-file')
          if (!dlg) return null
          const r = dlg.getBoundingClientRect()
          const cm = dlg.querySelector('.cm-editor')
          const bar = dlg.querySelector('.log-bar')
          const pick = dlg.querySelector('.log-pick')
          return {
            vh: window.innerHeight,
            h: Math.round(r.height),
            bottom: Math.round(r.bottom),
            cmH: cm ? Math.round(cm.getBoundingClientRect().height) : 0,
            barH: bar ? Math.round(bar.getBoundingClientRect().height) : 0,
            pickH: pick ? Math.round(pick.getBoundingClientRect().height) : 0
          }
        })()`
        type LogBox = { vh: number; h: number; bottom: number; cmH: number; barH: number; pickH: number }
        const lb0 = (await js(readLogBox)) as LogBox | null
        // 窗口按钮只有 aria-label，没有 title（悬停文案是 el-tooltip 包出来的）
        await js(
          `[...document.querySelectorAll('.log-file .win-ctl .wc')].find((b) => (b.getAttribute('aria-label') || '').startsWith('最大化'))?.click()`
        )
        await wait(600)
        const lbMax = (await js(readLogBox)) as LogBox | null
        push(
          '日志弹窗最大化后编辑器跟着长高',
          !!lbMax && !!lb0 && lbMax.cmH > lb0.cmH + 60 && lbMax.bottom <= lbMax.vh,
          `${lb0?.cmH} → ${lbMax?.cmH}px，底边 ${lbMax?.bottom}/${lbMax?.vh}`
        )
        // 工具条里的 select 只有 24px 高，被压一下就只剩半个
        push(
          '最大化后工具条没被压扁',
          !!lbMax && !!lb0 && lbMax.barH >= lb0.barH && lbMax.pickH >= 20,
          `条高 ${lb0?.barH} → ${lbMax?.barH}px`
        )
        await shot('thshell-log-max.png')
        // 还原回原尺寸：后面还要用底栏的「关闭」走一遍正常关窗
        await js(
          `[...document.querySelectorAll('.log-file .win-ctl .wc')].find((b) => (b.getAttribute('aria-label') || '').startsWith('还原'))?.click()`
        )
        await wait(400)
        const lbBack = (await js(readLogBox)) as LogBox | null
        push(
          '点还原能回到原来的尺寸',
          !!lbBack && !!lb0 && Math.abs(lbBack.h - lb0.h) <= 4,
          `${lbMax?.h} → ${lbBack?.h}px（原 ${lb0?.h}）`
        )

        /* ---------- 着色：该上的都上了 ----------
           前面那条只验"上色生效"（两类颜色不同就算过）。这里验"该上的都上了"：
           一份真实样本里 时间/级别/IP/数字/字符串/堆栈 六类必须都有，
           缺一类就是词法漏了分支 —— 这类漏法在界面上只表现为"某段没颜色"，很难看出来。 */
        await js(`(() => {
          const b = [...document.querySelectorAll('.log-file .el-button')].find((x) => x.textContent.includes('关闭'))
          b?.click()
        })()`)
        await wait(700)
        await js(`(() => {
          const rows = document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row') || []
          const row = [...rows].find((r) => r.textContent.includes('deco.log'))
          row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
          return 'ok'
        })()`)
        await wait(1600)
        /* 主题得先定下来：用户自己的配置可能是浅色（这台机器上就是），
           断言不能靠"默认看起来是深色"，否则两种状态都会取到同一套色，
           这条检查就变成了永真。原值留到最后还原。 */
        const origTheme = (await js(`document.documentElement.dataset.theme || 'dark'`)) as string
        await js(`document.documentElement.dataset.theme = 'dark'`)
        await wait(600)
        const decoUI = (await js(`(() => {
          const box = document.querySelector('.log-file .log-wrap')
          const n = (s) => (box?.querySelectorAll(s) || []).length
          const err = box?.querySelector('.cm-line.lg-row-err')
          return {
            title: (document.querySelector('.log-file .edit-name')?.textContent || '').trim(),
            ts: n('.lg-ts'),
            err: n('.lg-lvl-err'),
            warn: n('.lg-lvl-warn'),
            info: n('.lg-lvl-info'),
            ip: n('.lg-ip'),
            num: n('.lg-num'),
            str: n('.lg-str'),
            stack: n('.lg-stack'),
            rowErr: n('.cm-line.lg-row-err'),
            rowBg: err ? getComputedStyle(err).backgroundColor : '',
            tsColor: box?.querySelector('.lg-ts') ? getComputedStyle(box.querySelector('.lg-ts')).color : '',
            errColor: box?.querySelector('.lg-lvl-err') ? getComputedStyle(box.querySelector('.lg-lvl-err')).color : ''
          }
        })()`)) as Record<string, any>
        push(
          '六类角色都上了色（时间/级别/IP/数字/字符串/堆栈）',
          decoUI.title.includes('deco.log') &&
            ['ts', 'err', 'warn', 'info', 'ip', 'num', 'str', 'stack'].every((k) => (decoUI[k] ?? 0) > 0),
          JSON.stringify(decoUI)
        )
        push(
          'ERROR 行整行浅红底',
          decoUI.rowErr > 0 && decoUI.rowBg !== 'rgba(0, 0, 0, 0)',
          JSON.stringify({ rows: decoUI.rowErr, bg: decoUI.rowBg })
        )
        await shot('thshell-log-deco.png')

        /* 浅色主题：白底上同一套色会全垮（对比度掉到 2:1 以下），所以调色板有单独一组。
           这里验"覆盖真的生效了" —— 忘了写浅色覆盖时，界面上只是"有点淡"，很难察觉。 */
        await js(`document.documentElement.dataset.theme = 'light'`)
        await wait(700)
        const lightUI = (await js(`(() => {
          const box = document.querySelector('.log-file .log-wrap')
          const colorOf = (s) => {
            const el = box?.querySelector(s)
            return el ? getComputedStyle(el).color : ''
          }
          const err = box?.querySelector('.cm-line.lg-row-err')
          return {
            theme: document.documentElement.dataset.theme || '',
            ts: colorOf('.lg-ts'),
            err: colorOf('.lg-lvl-err'),
            rowBg: err ? getComputedStyle(err).backgroundColor : ''
          }
        })()`)) as Record<string, any>
        push(
          '浅色主题有单独的日志配色',
          lightUI.theme === 'light' && !!lightUI.ts && lightUI.ts !== decoUI.tsColor && lightUI.err !== decoUI.errColor,
          JSON.stringify({ light: lightUI, dark: { ts: decoUI.tsColor, err: decoUI.errColor } })
        )
        await shot('thshell-log-deco-light.png')
        await js(`document.documentElement.dataset.theme = ${JSON.stringify(origTheme)}`)
        await wait(500)
        await js(`(() => {
          const b = [...document.querySelectorAll('.log-file .el-button')].find((x) => x.textContent.includes('关闭'))
          b?.click()
        })()`)
        await wait(700)

        // ---------- 底栏图标语义：眼睛=看、笔=改，重命名不能再抢那支笔 ----------
        // 关掉弹窗，选中 many.log，然后看底栏第 4 个按钮（打开）是不是换成了「查看日志」
        await js(`(() => {
          const b = [...document.querySelectorAll('.log-file .el-button')].find((x) => x.textContent.includes('关闭'))
          b?.click()
        })()`)
        await wait(700)
        await js(`(() => {
          const rows = document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row') || []
          const row = [...rows].find((r) => r.textContent.includes('many.log'))
          row?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
          return 'ok'
        })()`)
        await wait(400)
        const foot = (await js(`(() => {
          const p = document.querySelectorAll('.fm .pane')[0]
          if (!p) return { err: 'no-pane' }
          const btns = [...p.querySelectorAll('.pane-foot .el-button')]
          const pathOf = (b) => b?.querySelector('svg')?.innerHTML || ''
          // 0 新建文件夹 / 1 重命名 / 2 删除 / 3 打开
          return {
            same: pathOf(btns[3]) === pathOf(btns[1])
          }
        })()`)) as Record<string, any>
        // 图标形状只有"跟重命名不一样"这一条能自动断言，文案靠下一步真悬停
        push('重命名和打开不是同一个图标', foot.same === false, foot.same ? '两个按钮图形一样' : '')
        await js(`document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.pane-foot .el-button')[3]?.dispatchEvent(new MouseEvent('mouseenter'))`)
        let openTip = ''
        for (let i = 0; i < 8 && !openTip; i += 1) {
          await wait(300)
          openTip = ((await js(`(() => {
            const b = document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.pane-foot .el-button')[3]
            const id = b?.getAttribute('aria-describedby')
            const tip = id ? document.getElementById(id) : null
            return tip && getComputedStyle(tip).visibility !== 'hidden' ? tip.textContent.trim() : ''
          })()`)) as string) || ''
        }
        push('选中日志时按钮变成「查看日志」', openTip === '查看日志', openTip || '没有提示')

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
        }
        console.log(`[smoke] log ${failed ? failed + ' 项失败' : '全部通过'}（${checks.length} 项）`)

        fs.rmSync(dir, { recursive: true, force: true })
        finish()
        return
      }

      // pdf 模式：PDF 预览。
      // 这条链路出过"浏览器能打开、我们打不开"的事故 —— 根因是 CSP 里没有 blob:，
      // pdf.js 的 worker（用 Blob 起的 module worker）被拦掉，回退的 fake worker 也被拦。
      // 所以要真造一个 PDF、真渲染、真去数画布上的黑像素，不能只看"弹窗开了"。
      if (mode === 'pdf') {
        await wait(1500)

        const dir = path.join(os.tmpdir(), 'thshell-pdf-smoke')
        fs.rmSync(dir, { recursive: true, force: true })
        fs.mkdirSync(dir, { recursive: true })
        const pdfPath = path.join(dir, 'demo.pdf')

        /**
         * 手搓一个最小合法 PDF（1 页 + Helvetica 一行字）。
         * 依赖库生成太麻烦，而要验的只是"pdf.js 能不能解析并画出来"，
         * 所以 xref 表自己算偏移 —— 少这一张表 pdf.js 会走"坏 xref 重建"，
         * 那样验的就不是正常路径了。
         */
        {
          const content = 'BT /F1 18 Tf 40 96 Td (ThShell PDF OK 2026) Tj ET'
          const bodies = [
            '<< /Type /Catalog /Pages 2 0 R >>',
            '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 340 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
            `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
            '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
          ]
          let out = '%PDF-1.4\n'
          const offsets: number[] = []
          bodies.forEach((body, i) => {
            offsets.push(out.length)
            out += `${i + 1} 0 obj\n${body}\nendobj\n`
          })
          const xrefAt = out.length
          out += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`
          for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`
          out += `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`
          fs.writeFileSync(pdfPath, Buffer.from(out, 'latin1'))
        }

        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])
        push('造出来的 PDF 有内容', fs.statSync(pdfPath).size > 400, `${fs.statSync(pdfPath).size} 字节`)

        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(4000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(1800)
        await js(`(() => {
          const el = document.querySelectorAll('.fm .pane')[0]?.querySelector('.path-input')
          if (!el) return 'no-input'
          el.value = ${JSON.stringify(dir)}
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
          return 'ok'
        })()`)
        await wait(1000)
        const hit = await js(`(() => {
          const rows = document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row') || []
          const row = [...rows].find((r) => r.textContent.includes('demo.pdf'))
          if (!row) return 'no-row'
          row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
          return 'ok'
        })()`)
        await wait(2200)

        // 渲染是异步的（解析 → 取页 → 画 canvas），轮询到画布出来为止
        let state = { open: false, alert: '', pages: '', canvases: 0, w: 0, h: 0, dark: 0 }
        for (let i = 0; i < 24; i += 1) {
          state = (await js(`(() => {
            const dlg = document.querySelector('.preview-dialog')
            if (!dlg) return { open: false, alert: '', pages: '', canvases: 0, w: 0, h: 0, dark: 0 }
            const overlay = dlg.closest('.el-overlay') || dlg
            const canvas = dlg.querySelector('.pdf-page canvas')
            let w = 0, h = 0, dark = 0
            if (canvas) {
              w = canvas.width
              h = canvas.height
              try {
                const d = canvas.getContext('2d').getImageData(0, 0, w, h).data
                // 数"够黑的像素"：文字画上去才会有，空白页是 0
                for (let k = 0; k < d.length; k += 4) {
                  if (d[k] < 160 && d[k + 1] < 160 && d[k + 2] < 160) dark += 1
                }
              } catch (e) { dark = -1 }
            }
            return {
              open: getComputedStyle(overlay).display !== 'none' && overlay.getBoundingClientRect().height > 0,
              alert: dlg.querySelector('.pdf-alert')?.textContent?.trim() || '',
              pages: dlg.querySelector('.pdf-pages')?.textContent?.trim() || '',
              canvases: dlg.querySelectorAll('.pdf-page canvas').length,
              w, h, dark
            }
          })()`)) as typeof state
          // 「有画布」和「画布上有字」不是同一时刻：canvas 挂上去之后才真正往上画，
          // 所以两个条件都满足才停，否则会把"还没画完"当成"白板"
          if ((state.canvases > 0 && state.dark > 100) || state.alert) break
          await wait(300)
        }

        push('双击 PDF 打开了预览', hit === 'ok' && state.open === true, hit)
        // 这条就是用户看到的那句 "Setting up fake worker failed…"，现在是零容忍
        push('没有报错提示', !state.alert, state.alert.slice(0, 90))
        push('读出了页数', state.pages.includes('1 页'), state.pages || '没显示页数')
        push('画布渲染出来了', state.canvases > 0, `${state.canvases} 个 canvas`)
        push('画布尺寸正常', state.w > 0 && state.h > 0, `${state.w}×${state.h}`)
        push('画布上真有内容（不是白板）', state.dark > 100, `深色像素 ${state.dark}`)

        await wait(300)
        await shot('thshell-pdf.png')

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
        }
        console.log(`[smoke] pdf ${failed ? failed + ' 项失败' : '全部通过'}（${checks.length} 项）`)

        fs.rmSync(dir, { recursive: true, force: true })
        finish()
        return
      }

      /**
       * files 模式：文件类型图标 + 图片预览。
       *
       * 图标这种"一列 16px 小图形"的东西，截图看十遍也只能说"好像不一样"，
       * 所以这里直接读每一行图标的 class（`k-image` / `k-archive` …）逐项断言。
       * 图片预览则要真解一次：造一张 24×24 的真 PNG（自算 zlib + CRC），
       * 断言 naturalWidth 和缩放按钮，最后截图目检。
       */
      if (mode === 'files') {
        const dir = path.join(os.tmpdir(), 'thshell-files-smoke')
        fs.rmSync(dir, { recursive: true, force: true })
        fs.mkdirSync(dir, { recursive: true })

        // 24×24，左上红块 / 右下蓝块 / 其余青绿，101 字节
        const PNG = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAALElEQVR42mP4b2ODFcntW0ASYhg1' +
            'aEQbRKqGUYNGDaKGQRo9/7GiUYNGtEEApCRjru8t4yEAAAAASUVORK5CYII=',
          'base64'
        )

        /** [文件名, 内容, 期望的图标种类] */
        const files: [string, string | Buffer, string][] = [
          ['shot.png', PNG, 'image'],
          ['icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>\n', 'image'],
          ['notes.md', '# 说明\n', 'text'],
          ['app.py', 'print(1)\n', 'code'],
          ['Main.java', 'class A {}\n', 'code'],
          ['config.yml', 'a: 1\n', 'config'],
          ['access.log', '2026-11-10 10:00:00 ok\n', 'log'],
          ['backup.zip', 'PK', 'archive'],
          ['photo.tar.gz', 'gz', 'archive'],
          ['movie.mp4', 'mp4', 'video'],
          ['song.mp3', 'ID3', 'audio'],
          ['report.docx', 'PK', 'doc'],
          ['sheet.xlsx', 'PK', 'sheet'],
          ['slides.pptx', 'PK', 'slide'],
          ['manual.pdf', '%PDF-1.4\n', 'pdf'],
          ['tool.exe', 'MZ', 'exe'],
          ['server.pem', '-----BEGIN-----\n', 'key'],
          ['app.db', 'SQLite', 'db'],
          ['blob.dat', 'x', 'other'],
          ['README', 'readme\n', 'text']
        ]
        for (const [name, content] of files) {
          fs.writeFileSync(path.join(dir, name), content as string | Buffer)
        }

        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )

        /**
         * 建连那几秒面板全是空的，页签图标得转起来，否则用户看不出是在连还是点错了。
         * SSH 握手通常 200ms 起步，这里 20ms 一采，抓得到。
         */
        const spinning = (await js(`(async () => {
          const seen = new Set()
          for (let i = 0; i < 80; i++) {
            document.querySelectorAll('.seg-btn').forEach((b) => {
              if (b.querySelector('.el-icon.spin')) seen.add((b.textContent || '').trim())
            })
            if (seen.size >= 4) break
            await new Promise((r) => setTimeout(r, 20))
          }
          return [...seen]
        })()`)) as string[]

        await shot('files-seg-busy.png')
        await wait(3500)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(1800)
        await js(`(() => {
          const el = document.querySelectorAll('.fm .pane')[0]?.querySelector('.path-input')
          if (!el) return 'no-input'
          el.value = ${JSON.stringify(dir)}
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
          return 'ok'
        })()`)
        await wait(1200)

        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])

        push('连接中页签图标转圈', spinning.length >= 4, spinning.join('/'))
        // 数据到位后要停，不然一排永远不会停的圈比不转还糟
        const stillSpin = (await js(`(() => {
          const b = [...document.querySelectorAll('.seg-btn')].find((x) =>
            (x.textContent || '').includes('文件')
          )
          return !!b?.querySelector('.el-icon.spin')
        })()`)) as boolean
        push('加载完文件页签停止转圈', !stillSpin)

        const rows = (await js(`(() => {
          const pane = document.querySelectorAll('.fm .pane')[0]
          if (!pane) return []
          return [...pane.querySelectorAll('.rows .row')].map((r) => ({
            name: r.querySelector('.fname')?.textContent?.trim() || '',
            // 图标的种类写在 class 上（k-image / k-archive …），比读 SVG 的 path 稳
            kind: [...(r.querySelector('.ficon')?.classList || [])]
              .find((c) => c.startsWith('k-'))?.slice(2) || ''
          }))
        })()`)) as { name: string; kind: string }[]

        const wrong: string[] = []
        for (const [name, , want] of files) {
          const row = rows.find((r) => r.name === name)
          if (!row) wrong.push(`${name}(没出现)`)
          else if (row.kind !== want) wrong.push(`${name}=${row.kind || '无'}（应 ${want}）`)
        }
        push('每个文件都用了对应类型的图标', wrong.length === 0, wrong.join('、') || `${rows.length} 行`)
        push(
          '图标种类够散（不是一张纸打天下）',
          new Set(rows.map((r) => r.kind)).size >= 10,
          `${new Set(rows.map((r) => r.kind)).size} 种`
        )

        // 先把列表本身截一张（弹窗会盖住左栏），再看预览。
        // 截图前再点一次「文件」：SSH 掉线后视图会被切回终端，那时截到的是终端页
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(500)
        await shot('thshell-files.png')

        // 双击真 PNG，看预览面板
        const hit = await js(`(() => {
          const pane = document.querySelectorAll('.fm .pane')[0]
          const row = [...(pane?.querySelectorAll('.rows .row') || [])]
            .find((r) => r.querySelector('.fname')?.textContent?.trim() === 'shot.png')
          if (!row) return 'no-row'
          row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
          return 'ok'
        })()`)
        await wait(1800)

        const readImg = `(() => {
          const dlg = document.querySelector('.preview-dialog')
          if (!dlg) return null
          const img = dlg.querySelector('.img-el')
          return {
            open: true,
            tag: (dlg.querySelector('.preview-tag')?.textContent || '').trim(),
            dim: (dlg.querySelector('.img-dim')?.textContent || '').trim(),
            pct: parseInt((dlg.querySelector('.img-scale')?.textContent || '0'), 10) || 0,
            natW: img?.naturalWidth || 0,
            natH: img?.naturalHeight || 0,
            complete: !!img?.complete,
            err: (dlg.querySelector('.img-alert')?.textContent || '').trim().slice(0, 80),
            hasStage: !!dlg.querySelector('.img-scroll')
          }
        })()`
        const img1 = (await js(readImg)) as {
          open: boolean
          tag: string
          dim: string
          pct: number
          natW: number
          natH: number
          complete: boolean
          err: string
          hasStage: boolean
        } | null

        push('双击图片打开了预览', hit === 'ok' && !!img1?.open, hit)
        push('是图片预览面板，不是 office 预览', img1?.tag === '图片预览', img1?.tag || '没有标签')
        push(
          '图真的解码出来了',
          img1?.complete === true && img1?.natW === 24 && img1?.natH === 24,
          `${img1?.natW}×${img1?.natH}`
        )
        push('尺寸显示 24 × 24', img1?.dim === '24 × 24', img1?.dim || '空')
        push('没有报错提示', !img1?.err, img1?.err || '')
        push('有棋盘格底（能看出透明区域）', img1?.hasStage === true)
        // 24px 的小图适应窗口时会放大到 4 倍上限，正好能看清像素
        push('默认按适应窗口放大', !!img1 && img1.pct >= 100 && img1.pct <= 1600, `${img1?.pct}%`)

        await js(
          `[...document.querySelectorAll('.preview-dialog .img-btn')].find((b) => b.textContent.trim() === '1:1')?.click()`
        )
        await wait(400)
        const pct11 = ((await js(readImg)) as { pct: number } | null)?.pct ?? 0
        push('切到 1:1 就是 100%', pct11 === 100, `${pct11}%`)

        await js(`document.querySelector('.preview-dialog .img-btn[aria-label="放大"]')?.click()`)
        await wait(400)
        const pctZoom = ((await js(readImg)) as { pct: number } | null)?.pct ?? 0
        push('还能再放大', pctZoom === 110, `${pctZoom}%`)

        /* ---------- 弹窗的窗口态：最大化 / 最小化 / 关闭 ----------
           一律量几何。"看起来变大了"这种结论截图给不出来，而且缩略图还会骗人。 */
        const readWin = `(() => {
          const dlg = document.querySelector('.preview-dialog')
          if (!dlg) return null
          const r = dlg.getBoundingClientRect()
          const body = dlg.querySelector('.el-dialog__body')
          const stage = dlg.querySelector('.img-scroll')
          const overlay = dlg.closest('.el-overlay')
          return {
            vw: window.innerWidth,
            vh: window.innerHeight,
            w: Math.round(r.width),
            h: Math.round(r.height),
            bottom: Math.round(r.bottom),
            bodyShown: !!body && getComputedStyle(body).display !== 'none',
            stageH: stage ? Math.round(stage.getBoundingClientRect().height) : 0,
            clickThru: !!overlay && getComputedStyle(overlay).pointerEvents === 'none',
            btns: [...dlg.querySelectorAll('.win-ctl .wc')].map((b) => b.getAttribute('title'))
          }
        })()`
        type WinBox = {
          vw: number
          vh: number
          w: number
          h: number
          bottom: number
          bodyShown: boolean
          stageH: number
          clickThru: boolean
          btns: string[]
        }

        const w0 = (await js(readWin)) as WinBox | null
        push('标题栏有最小化/最大化/关闭三颗按钮', w0?.btns.length === 3, (w0?.btns || []).join(' / '))

        // 纯图标按钮的可访问名靠 aria-label（提示气泡走弹层，不是 title）
        const clickWin = (label: string) =>
          js(
            `[...document.querySelectorAll('.preview-dialog .win-ctl .wc')].find((b) => (b.getAttribute('aria-label') || '') === ${JSON.stringify(
              label
            )})?.click()`
          )

        await clickWin('最大化')
        await wait(500)
        const wMax = (await js(readWin)) as WinBox | null
        push(
          '最大化铺满了窗口',
          !!wMax && !!w0 && wMax.w > w0.w && wMax.w >= wMax.vw - 24 && wMax.h >= wMax.vh * 0.9,
          `${wMax?.w}×${wMax?.h}（窗口 ${wMax?.vw}×${wMax?.vh}，原来 ${w0?.w}×${w0?.h}）`
        )
        // 只是外框变大、里面还是 68vh 的话，这功能等于没做
        push('内容区跟着长高了', !!wMax && !!w0 && wMax.stageH > w0.stageH + 40, `${w0?.stageH} → ${wMax?.stageH}px`)
        push('最大化后底边没被顶出屏幕', !!wMax && wMax.bottom <= wMax.vh, `底边 ${wMax?.bottom} / ${wMax?.vh}`)
        await shot('thshell-files-preview-max.png')

        await clickWin('最小化')
        await wait(500)
        const wMin = (await js(readWin)) as WinBox | null
        const minCls = (await js(`!!document.querySelector('.preview-dialog.min')`)) as boolean
        push(
          '最小化收成了右下角一条',
          minCls && !!wMin && wMin.h <= 44 && !wMin.bodyShown,
          `高 ${wMin?.h}px，正文${wMin?.bodyShown ? '还在' : '已隐藏'}`
        )
        // 遮罩不收掉点击的话，小条看着在、后面的文件列表却点不动
        push('收起后遮罩不再挡着后面的界面', !!wMin && wMin.clickThru === true)
        await shot('thshell-files-preview-min.png')

        await js(`document.querySelector('.preview-dialog .edit-head.min')?.click()`)
        await wait(500)
        const wBack = (await js(readWin)) as WinBox | null
        const backMin = (await js(`!!document.querySelector('.preview-dialog.min')`)) as boolean
        push(
          '点小条能展开回来，内容还在',
          !backMin && !!wBack && wBack.h > 200 && wBack.bodyShown && wBack.stageH > 40,
          `高 ${wBack?.h}px，图区 ${wBack?.stageH}px`
        )
        // 收起再展开如果重建了组件，缩放会跳回"适应窗口"，这里继续是刚才的 110% 才说明没重来
        const pctBack = ((await js(readImg)) as { pct: number } | null)?.pct ?? 0
        push('展开后缩放位置没被重置', pctBack === 110, `${pctBack}%`)

        await shot('thshell-files-preview.png')

        await js(`document.querySelector('.preview-dialog .win-ctl .wc.close')?.click()`)
        await wait(500)
        const gone = (await js(`!document.querySelector('.preview-dialog')`)) as boolean
        push('关闭键真的关掉了', gone)

        /* 多选：本地栏 Ctrl+A 全选、普通点击单选、Ctrl 点击切换、Shift 连选。
           focusSide 跟着最后一次点击走，所以先点本地栏一行再按键，确保作用在本地。 */
        const paneRows = (await js(`(() => {
          const pane = document.querySelectorAll('.fm .pane')[0]
          const all = [...(pane?.querySelectorAll('.rows .row') || [])]
          all[0]?.click()
          return all.length
        })()`)) as number

        // Ctrl+A：全选 + 不把界面文字选进去（preventDefault）
        await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }))`)
        await wait(250)
        const selAll = (await js(`(() => {
          const pane = document.querySelectorAll('.fm .pane')[0]
          return {
            n: pane?.querySelectorAll('.rows .row.selected').length || 0,
            textLen: window.getSelection()?.toString().length || 0
          }
        })()`)) as { n: number; textLen: number }
        push('Ctrl+A 全选当前栏文件', paneRows > 1 && selAll.n === paneRows, `${selAll.n}/${paneRows}`)
        push('Ctrl+A 不选中界面文字', selAll.textLen === 0, `选区 ${selAll.textLen} 字`)

        // 普通点击：回到单选
        await js(`document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row')[0]?.click()`)
        await wait(200)
        const selOne = (await js(`document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row.selected').length || 0`)) as number
        push('普通点击回到单选', selOne === 1, `${selOne} 项`)

        // Ctrl+点击：加选一项，再点一次取消
        await js(`(() => {
          const rows = document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row') || []
          rows[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))
        })()`)
        await wait(200)
        const selTwo = (await js(`document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row.selected').length || 0`)) as number
        push('Ctrl+点击加选', selTwo === 2, `${selTwo} 项`)

        // 批量复制：选中 2 项后 Ctrl+C，剪贴板文案应是「已复制 2 项」
        await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }))`)
        await wait(300)
        const multiHint = (await js(`document.querySelector('.el-message')?.textContent || ''`)) as string
        push('批量复制提示项数', multiHint.includes('2 项'), multiHint.trim())

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
        }
        console.log(`[smoke] files ${failed ? failed + ' 项失败' : '全部通过'}（${checks.length} 项）`)

        fs.rmSync(dir, { recursive: true, force: true })
        finish()
        return
      }

      /**
       * perm 模式：远程列表的「权限」和「用户 / 组」两列。
       *
       * 这三段逻辑都是"算错了照样能显示"的：权限串由 mode 位拼、属主从 SFTP 长格式里抠、
       * 能不能写要拿登录用户的 uid + 全部 gid 去比三档位。所以不靠截图，
       * 先造一组已知权限的文件，再用三种身份（root / 真身 / 陌生人）各列一遍逐项断言，
       * 最后才看 DOM 里红字对不对。
       */
      if (mode === 'perm') {
        await wait(1500)
        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])

        // ---- 纯逻辑：八进制解析 + chown/chmod 命令拼装（不依赖服务器） ----
        let modeBad = ''
        try {
          normalizeMode('888')
          modeBad = 'NOT-REJECTED'
        } catch {
          modeBad = 'REJECTED'
        }
        push(
          '权限位只接受 0–7777 的八进制',
          normalizeMode('750') === 0o750 && normalizeMode(0o4755) === 0o4755 && modeBad === 'REJECTED',
          `888 ${modeBad}`
        )

        const permCmds: string[] = []
        const permExec = async (cmd: string) => {
          permCmds.push(cmd)
          // 2755 的目录：改 750 之后应保留 setgid，变成 2750
          if (cmd.includes('stat -c')) {
            return { code: 0, stdout: '2755|root|root|0|0|directory\n', stderr: '' }
          }
          return { code: 0, stdout: '', stderr: '' }
        }
        await applyRemotePerm(permExec, {
          path: '/data/demo',
          mode: 0o750,
          owner: 'root',
          group: 'root',
          recursive: true
        })
        const chownAt = permCmds.findIndex((c) => c.startsWith('chown'))
        const chmodAt = permCmds.findIndex((c) => c.startsWith('chmod'))
        const chownLine = permCmds[chownAt] || ''
        const chmodLine = permCmds[chmodAt] || ''
        push(
          '先 chown 再 chmod，递归带 -R',
          chownAt >= 0 &&
            chmodAt > chownAt &&
            chownLine.includes("-R 'root':'root' -- '/data/demo'") &&
            chmodLine.includes("-R 2750 -- '/data/demo'"),
          `${chownLine} → ${chmodLine}`
        )

        // 只改属组时必须写 `:group`；写成 `group:` 是把属主也换掉，是另一回事
        const groupCmds: string[] = []
        const groupExec = async (cmd: string) => {
          groupCmds.push(cmd)
          if (cmd.includes('stat -c')) {
            return { code: 0, stdout: '644|alice|staff|1000|1000|regular file\n', stderr: '' }
          }
          return { code: 0, stdout: '', stderr: '' }
        }
        await applyRemotePerm(groupExec, { path: '/data/a.txt', group: 'staff' })
        push(
          '只改属组写成 :group，不动属主',
          groupCmds.some((c) => c.includes("chown :'staff' -- '/data/a.txt'")),
          groupCmds.find((c) => c.startsWith('chown')) || '没有 chown'
        )

        // chown 的 EPERM 要翻成人话，别把英文原样丢给用户
        const denyExec = async (cmd: string) => {
          if (cmd.includes('stat -c')) {
            return { code: 0, stdout: '644|alice|staff|1000|1000|regular file\n', stderr: '' }
          }
          if (cmd.startsWith('chown')) {
            return { code: 1, stdout: "chown: changing ownership of '/data/a.txt': Operation not permitted\n", stderr: '' }
          }
          return { code: 0, stdout: '', stderr: '' }
        }
        let denyMsg = ''
        try {
          await applyRemotePerm(denyExec, { path: '/data/a.txt', owner: 'root' })
          denyMsg = 'NOT-REJECTED'
        } catch (err) {
          denyMsg = err instanceof Error ? err.message : String(err)
        }
        push(
          'chown 没权限时给中文原因',
          denyMsg.includes('需要 root 账号'),
          denyMsg
        )

        // ---- 权限预判：非 root 账号要先看清能改什么，不能勾完才报错 ----
        const idStub = (meUid: number, meName: string) => async (cmd: string) => {
          if (cmd.startsWith('id -u')) {
            return { code: 0, stdout: `${meUid}\n${meName}\n`, stderr: '' }
          }
          if (cmd.includes('stat -c')) {
            // 文件属主是 root（uid 0），权限 755
            return { code: 0, stdout: '755|root|root|0|0|directory\n', stderr: '' }
          }
          if (cmd.includes('getfacl')) return { code: 0, stdout: '', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        }

        const permAsRoot = await readRemotePerm(idStub(0, 'root'), '/opt/app')
        push(
          'root 登录：权限位与属主都能改',
          permAsRoot.access.isRoot === true &&
            permAsRoot.access.canChmod === true &&
            permAsRoot.access.canChown === true &&
            !permAsRoot.access.unknown,
          JSON.stringify(permAsRoot.access)
        )

        const permAsOther = await readRemotePerm(idStub(1000, 'deploy'), '/opt/app')
        push(
          '普通账号看 root 的文件：整窗只读',
          permAsOther.access.user === 'deploy' &&
            permAsOther.access.canChmod === false &&
            permAsOther.access.canChown === false,
          JSON.stringify(permAsOther.access)
        )

        // 属主本人：能 chmod，但 chown 仍然只有 root
        const asOwnerStub = async (cmd: string) => {
          if (cmd.startsWith('id -u')) return { code: 0, stdout: '1000\ndeploy\n', stderr: '' }
          if (cmd.includes('stat -c')) return { code: 0, stdout: '644|deploy|staff|1000|1000|regular file\n', stderr: '' }
          if (cmd.includes('getfacl')) return { code: 0, stdout: '', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        }
        const permAsOwner = await readRemotePerm(asOwnerStub, '/home/deploy/a.txt')
        push(
          '属主本人：能改权限位，不能改属主',
          permAsOwner.access.canChmod === true && permAsOwner.access.canChown === false,
          JSON.stringify(permAsOwner.access)
        )

        // id 读不到（busybox）：别替用户做主，放行让后端报错兜底
        const noIdStub = async (cmd: string) => {
          if (cmd.startsWith('id -u')) return { code: 127, stdout: '', stderr: 'id: not found\n' }
          if (cmd.includes('stat -c')) return { code: 0, stdout: '755|root|root|0|0|directory\n', stderr: '' }
          if (cmd.includes('getfacl')) return { code: 0, stdout: '', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        }
        const permNoId = await readRemotePerm(noIdStub, '/opt/app')
        push(
          '读不到 id 时放行，不误禁',
          permNoId.access.unknown === true && permNoId.access.canChmod === true,
          JSON.stringify(permNoId.access)
        )

        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(5000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(1800)

        const sid = (await js(
          `window.__store?.tabs.find((t) => t.sessionId)?.sessionId || ''`
        )) as string
        const sftp = sid ? await ssh.getSftp(sid) : null
        if (!sid || !sftp) {
          console.log('[smoke] SKIP perm：当前没有可用的 SSH 会话')
          finish()
          return
        }

        const who = await ssh.getIdentity(sid)
        push(
          '问到了登录用户的 uid 和全部 gid',
          !!who && who.uid >= 0 && who.gids.length > 0,
          who ? `uid=${who.uid} gids=${who.gids.join(',')}` : '拿不到'
        )

        // 已知权限的一组样本：目录 755、子目录 700、文件 644 / 600 / 444。
        // 用 shell 一步做完：chmod 走 exec 比走 SFTP 少几次往返
        const dir = '/tmp/thshell-perm-smoke'
        await ssh.exec(
          sid,
          `rm -rf ${dir} && mkdir -p ${dir}/sub && printf a > ${dir}/f644 && printf b > ${dir}/f600 && printf c > ${dir}/f444 && chmod 755 ${dir} && chmod 700 ${dir}/sub && chmod 644 ${dir}/f644 && chmod 600 ${dir}/f600 && chmod 444 ${dir}/f444`
        )

        const asRoot = await listRemote(sftp, dir, { uid: 0, gids: [0], username: 'root' })
        const asMe = await listRemote(sftp, dir, who)
        const asOther = await listRemote(sftp, dir, {
          uid: 100007,
          gids: [100007],
          username: 'smoke-nobody'
        })
        const byName = (list: FileEntry[], n: string) => list.find((e) => e.name === n)
        const isRootUser = who?.uid === 0

        push(
          '权限串按 ls 的写法给',
          byName(asMe, 'f644')?.modeText === 'rw-r--r--' && byName(asMe, 'f600')?.modeText === 'rw-------',
          `${byName(asMe, 'f644')?.modeText || '空'} / ${byName(asMe, 'f600')?.modeText || '空'}`
        )
        push(
          '只读文件和目录的权限也对',
          byName(asMe, 'sub')?.modeText === 'rwx------' && byName(asMe, 'f444')?.modeText === 'r--r--r--',
          `${byName(asMe, 'sub')?.modeText} / ${byName(asMe, 'f444')?.modeText}`
        )
        push(
          '属主和属组都抠出来了',
          !!byName(asMe, 'f644')?.owner && !!byName(asMe, 'f644')?.group,
          `${byName(asMe, 'f644')?.owner}:${byName(asMe, 'f644')?.group}`
        )
        // root 不看权限位：444 也判可写。判成不可写会让人莫名其妙去 sudo
        push(
          'root 无视权限位',
          asRoot.length > 0 && asRoot.every((e) => e.writable === true),
          `${asRoot.filter((e) => e.writable !== true).length} 条判为不可写`
        )
        // 陌生人：这组样本的 other 位都没有 w，一条都不该可写
        push(
          '不属于自己/自己组的文件判为不可写',
          asOther.length > 0 && asOther.every((e) => e.writable === false),
          `${asOther.filter((e) => e.writable).length} 条判为可写`
        )
        push(
          '属主自己按 owner 位判定',
          byName(asMe, 'f600')?.writable === true &&
            byName(asMe, 'f444')?.writable === (isRootUser ? true : false),
          `600=${byName(asMe, 'f600')?.writable} 444=${byName(asMe, 'f444')?.writable}${
            isRootUser ? '（root 例外）' : ''
          }`
        )

        // ---- DOM：远程栏真的进这个目录，看两列渲染成什么样 ----
        await js(`(() => {
          const el = document.querySelectorAll('.fm .pane')[1]?.querySelector('.path-input')
          if (!el) return 'no-input'
          el.value = ${JSON.stringify(dir)}
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
          return 'ok'
        })()`)
        await wait(1800)

        const dom = (await js(`(() => {
          const pane = document.querySelectorAll('.fm .pane')[1]
          const rows = [...(pane?.querySelectorAll('.rows .row') || [])]
          return {
            head: [...(pane?.querySelectorAll('.list-head span') || [])].map((s) => s.textContent.trim()),
            rows: rows.map((r) => ({
              name: r.querySelector('.fname')?.textContent?.trim() || '',
              mode: r.querySelector('.col-mode')?.textContent?.trim() || '',
              owner: r.querySelector('.col-owner')?.textContent?.trim() || '',
              red: !!r.querySelector('.col-mode.nowrite')
            }))
          }
        })()`)) as {
          head: string[]
          rows: { name: string; mode: string; owner: string; red: boolean }[]
        }

        push(
          '表头多了「权限」和「用户 / 组」两列',
          dom.head.includes('权限') && dom.head.includes('用户 / 组'),
          dom.head.join(' | ')
        )
        push(
          '每一行都显示了 9 位权限串',
          dom.rows.length >= 4 && dom.rows.every((r) => /^[rwxsStT-]{9}$/.test(r.mode)),
          `${dom.rows.length} 行，例 ${dom.rows[0]?.mode || '空'}`
        )
        push(
          '用户 / 组按 `user:group` 显示',
          dom.rows.length >= 4 && dom.rows.every((r) => /^[^:]+:[^:]+$/.test(r.owner)),
          dom.rows[0]?.owner || '空'
        )
        // 红字必须和主进程算的一模一样：多标一行会让人白跑一趟 sudo，少标一行会白试一次保存
        const mismatched = dom.rows.filter(
          (r) => r.red !== (byName(asMe, r.name)?.writable === false)
        )
        push(
          '红字只出现在真正写不了的行',
          dom.rows.length >= 4 && mismatched.length === 0,
          mismatched.map((r) => r.name).join(',') || '全部一致'
        )
        if (!isRootUser) {
          push('444 那一行确实是红的', dom.rows.find((r) => r.name === 'f444')?.red === true, '')
        }

        /* 用 root 登录时永远不会有一行是红的（root 无视权限位），
           于是 `.nowrite` 这条 CSS 在真机上永远走不到。这里手动挂一下类，
           量一下颜色到底变没变 —— 只验"钩子接上了"，不伪造整行数据 */
        const redStyle = (await js(`(() => {
          const el = document.querySelector('.list.remote .row .col-mode')
          if (!el) return null
          const before = getComputedStyle(el).color
          el.classList.add('nowrite')
          const after = getComputedStyle(el).color
          el.classList.remove('nowrite')
          return { before, after }
        })()`)) as { before: string; after: string } | null
        push(
          '标红真的接到了危险色上',
          !!redStyle && redStyle.after !== redStyle.before,
          `${redStyle?.before} → ${redStyle?.after}`
        )

        /* 窄窗口下这两列会把文件名挤没：容器查询该按"每栏宽度"收起它们 */
        const [winW, winH] = mainWindow!.getSize()
        mainWindow!.setSize(1080, 760)
        // 改窗口尺寸后布局要再过一帧才稳，800ms 偶尔会量到中间态
        await wait(1200)
        const narrow = (await js(`(() => {
          const pane = document.querySelectorAll('.fm .pane')[1]
          const list = pane?.querySelector('.list')
          const row = pane?.querySelector('.list .row')
          const owner = pane?.querySelector('.col-owner')
          const modeCell = pane?.querySelector('.col-mode')
          const nameCell = pane?.querySelector('.col-name')
          return {
            paneW: Math.round(list?.getBoundingClientRect().width || 0),
            ownerShown: !!owner && getComputedStyle(owner).display !== 'none',
            modeShown: !!modeCell && getComputedStyle(modeCell).display !== 'none',
            template: row ? getComputedStyle(row).gridTemplateColumns : '',
            nameW: Math.round(nameCell?.getBoundingClientRect().width || 0),
            listW: row ? Math.round(row.getBoundingClientRect().width) : 0
          }
        })()`)) as {
          paneW: number
          ownerShown: boolean
          modeShown: boolean
          template: string
          nameW: number
          listW: number
        }
        push(
          '窄窗口下先舍属主列，不挤文件名',
          narrow.paneW >= 560 || (!narrow.ownerShown && narrow.nameW > 90),
          `栏宽 ${narrow.paneW}px（行宽 ${narrow.listW}），属主列${narrow.ownerShown ? '还在' : '已收起'}，权限列${
            narrow.modeShown ? '还在' : '已收起'
          }，文件名 ${narrow.nameW}px，栅格 ${narrow.template}`
        )
        mainWindow!.setSize(winW, winH)
        await wait(1000)
        await shot('thshell-perm.png')

        // 属性面板也跟着改成同一套说法（`rw-r--r-- (644)` + `root:root`），顺手验一下
        await js(`(() => {
          const pane = document.querySelectorAll('.fm .pane')[1]
          const row = [...(pane?.querySelectorAll('.rows .row') || [])].find((r) =>
            r.textContent.includes('f644')
          )
          row?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
          row?.dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 620, clientY: 300 })
          )
          return 'ok'
        })()`)
        await wait(600)
        await js(
          `[...document.querySelectorAll('.ctx-menu .ctx-item')].find((e) => e.textContent.trim() === '属性')?.click()`
        )
        await wait(600)
        const propsText = (await js(`(() => {
          return [...document.querySelectorAll('.props .prop-row')].map((r) => ({
            k: r.querySelector('.prop-k')?.textContent?.trim() || '',
            v: r.querySelector('.prop-v')?.textContent?.replace(/\\s+/g, ' ').trim() || ''
          }))
        })()`)) as { k: string; v: string }[]
        const propOf = (k: string) => propsText.find((r) => r.k === k)?.v || ''
        push(
          '属性面板的权限带八进制',
          /^[rwxsStT-]{9} \(\d{3}\)$/.test(propOf('权限')),
          propOf('权限') || '没有这一行'
        )
        push(
          '属性面板写了属主 / 属组',
          /^[^:]+:[^:]+/.test(propOf('属主 / 属组')),
          propOf('属主 / 属组') || '没有这一行'
        )
        await shot('thshell-perm-props.png')
        await js(
          `document.querySelector('.props')?.closest('.el-dialog')?.querySelector('.el-dialog__footer .el-button')?.click()`
        )
        await wait(400)

        // ---- 权限弹窗：右键「权限与属主…」，勾选框要和 644 对得上，改完要真的落到服务器 ----
        await js(`(() => {
          const pane = document.querySelectorAll('.fm .pane')[1]
          const row = [...(pane?.querySelectorAll('.rows .row') || [])].find((r) =>
            r.textContent.includes('f644')
          )
          row?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
          row?.dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 620, clientY: 300 })
          )
          return 'ok'
        })()`)
        await wait(600)
        await js(
          `[...document.querySelectorAll('.ctx-menu .ctx-item')].find((e) => e.textContent.includes('权限与属主'))?.click()`
        )
        await wait(1200)
        const pd = (await js(`(() => {
          const dlg = document.querySelector('.perm-dialog')
          if (!dlg) return null
          const boxes = [...dlg.querySelectorAll('.pm-table .el-checkbox')]
          return {
            path: dlg.querySelector('.pm-path span')?.textContent?.trim() || '',
            oct: dlg.querySelector('.pm-oct-input input')?.value || '',
            text: dlg.querySelector('.pm-text')?.textContent?.trim() || '',
            rows: dlg.querySelectorAll('.pm-table .pm-tr').length,
            bits: boxes.map((b) => b.classList.contains('is-checked')),
            owner: dlg.querySelector('.pm-ids .el-select input')?.value || ''
          }
        })()`)) as {
          path: string
          oct: string
          text: string
          rows: number
          bits: boolean[]
          owner: string
        } | null
        push(
          '权限弹窗按 3 行 × 9 位还原 644',
          !!pd &&
            pd.rows === 4 &&
            pd.bits.length === 9 &&
            pd.oct === '644' &&
            pd.text === 'rw-r--r--' &&
            pd.path.endsWith('/f644'),
          pd ? `${pd.path} ${pd.oct} ${pd.text} ${pd.bits.map((b) => (b ? 1 : 0)).join('')}` : '没打开'
        )

        // 只读提示条只在「非 root」时出现；root 登录多一条黄条只会让人以为出事了
        const roInfo = (await js(`(() => {
          const dlg = document.querySelector('.perm-dialog')
          const tip = dlg?.querySelector('.pm-ro')
          const boxes = [...(dlg?.querySelectorAll('.pm-table input[type="checkbox"]') || [])]
          return {
            tip: tip?.textContent?.trim() || '',
            disabled: boxes.filter((b) => b.disabled).length,
            total: boxes.length
          }
        })()`)) as { tip: string; disabled: number; total: number }
        push(
          '只读提示条与登录身份一致',
          !who || (isRootUser ? !roInfo.tip : !!roInfo.tip),
          `root=${isRootUser} 提示=${roInfo.tip ? roInfo.tip.slice(0, 44) : '无'} 禁用=${roInfo.disabled}/${roInfo.total}`
        )

        // 取消 other 的读 → 644 变 640；先看勾选框与八进制是否联动，再点应用落盘
        // 点原生 input 而不是外层 label：label 的默认转发在 Electron 里偶尔不触发 change
        await js(`(() => {
          const dlg = document.querySelector('.perm-dialog')
          dlg?.querySelectorAll('.pm-table input[type="checkbox"]')[6]?.click()
          return 'ok'
        })()`)
        await wait(400)
        const octAfter = (await js(
          `document.querySelector('.perm-dialog .pm-oct-input input')?.value || ''`
        )) as string
        push('取消勾选后八进制同步', octAfter === '640', octAfter || '空')

        await js(
          `document.querySelector('.perm-dialog .el-dialog__footer .el-button--primary')?.click()`
        )
        await wait(1500)
        const afterStat = (await ssh.exec(sid, `stat -c '%a' '${dir}/f644'`)).stdout.trim()
        push('应用后服务器上的权限真的变了', afterStat === '640', afterStat || '读不到')
        await ssh.exec(sid, `chmod 644 '${dir}/f644'`)
        await shot('thshell-perm-dialog.png')
        await js(
          `document.querySelector('.perm-dialog .el-dialog__footer .el-button')?.click()`
        )
        await wait(400)

        await ssh.exec(sid, `rm -rf ${dir}`)

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
        }
        console.log(`[smoke] perm ${failed ? failed + ' 项失败' : '全部通过'}（${checks.length} 项）`)

        finish()
        return
      }

      // sys 模式：系统信息页。先用一段真实格式的 shell 输出喂解析器逐项断言，
      // 再连真机切到「系统」页截图 —— 解析这种事只在真机上肉眼看，坏了也看不出来。
      if (mode === 'sys') {
        await wait(1500)

        const canned = [
          '@@OS@@',
          'NAME="Ubuntu"',
          'VERSION="22.04.4 LTS (Jammy Jellyfish)"',
          'PRETTY_NAME="Ubuntu 22.04.4 LTS"',
          'ID=ubuntu',
          '@@KERNEL@@',
          'Linux 5.15.0-119-generic x86_64',
          '@@HOST@@',
          'th-node-01',
          '@@CPU@@',
          'model name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz',
          '8',
          '@@MEM@@',
          'MemTotal:       32767684 kB',
          'MemFree:         1234567 kB',
          'MemAvailable:   20000000 kB',
          '@@UP@@',
          '10666560.78 42000000.00',
          '@@LOAD@@',
          '0.52 0.41 0.38 2/345 6789',
          '@@PROC@@',
          '187',
          '@@DATE@@',
          '2026-11-09 17:49:20 CST +0800',
          '@@VIRT@@',
          'kvm',
          '@@DISK@@',
          '/dev/sda1 ext4 40G 12G 26G 32% /boot',
          '/dev/mapper/vg-root ext4 200G 150G 40G 79% /',
          'tmpfs tmpfs 16G 0 16G 0% /dev/shm',
          '@@INODE@@',
          '/dev/sda1 ext4 2621440 300 2621140 1% /boot',
          '/dev/mapper/vg-root ext4 13107200 120000 12987200 1% /',
          'tmpfs tmpfs 4000000 2 3999998 1% /dev/shm',
          '@@LINK@@',
          '1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN mode DEFAULT group default qlen 1000\\    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00',
          '2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP mode DEFAULT group default qlen 1000\\    link/ether 00:50:56:a1:b2:c3 brd ff:ff:ff:ff:ff:ff',
          '3: docker0: <NO-CARRIER,BROADCAST,MULTICAST,UP> mtu 1500 qdisc noqueue state DOWN mode DEFAULT group default\\    link/ether 02:42:1a:2b:3c:4d brd ff:ff:ff:ff:ff:ff',
          '@@ADDR@@',
          '1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever',
          '2: eth0    inet 172.30.10.206/22 brd 172.30.11.255 scope global eth0\\       valid_lft forever preferred_lft forever',
          '2: eth0    inet6 fe80::250:56ff:fea1:b2c3/64 scope link \\       valid_lft forever preferred_lft forever',
          '3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever',
          '@@ROUTE@@',
          'default via 172.30.11.1 dev eth0 proto static',
          '172.30.8.0/22 dev eth0 proto kernel scope link src 172.30.10.206',
          '@@DNS@@',
          'nameserver 172.30.0.2',
          'nameserver 114.114.114.114',
          '@@WHO@@',
          'root     pts/0        2026-11-09 16:45 (10.200.58.237)',
          'root     pts/1        2026-11-09 17:02 ()',
          '@@CRON@@',
          '###SRC:u:root',
          '# collectd 示例注释',
          'PATH=/usr/local/sbin:/usr/bin',
          '*/5 * * * * /usr/sbin/ntpdate pool.ntp.org >/dev/null 2>&1',
          '0 3 * * * /root/backup.sh',
          '@reboot /usr/local/bin/agentd --start',
          '###SRC:f:/etc/crontab',
          'SHELL=/bin/sh',
          '17 * * * * root cd / && run-parts --report /etc/cron.hourly',
          '###SRC:f:/etc/cron.d/sysstat',
          '10 0 * * * root /usr/lib64/sa/sa1 600 6 &',
          // 防火墙：firewalld 在跑，ufw 装了但停着，nft/ipt 是它的底座
          '@@FW@@',
          '###FW:firewalld',
          'running',
          '###FW:zone',
          'public',
          '###FW:list',
          'public (active)',
          '  target: default',
          '  interfaces: eth0',
          '  services: ssh dhcpv6-client',
          '  ports: 8080/tcp 443/tcp',
          '  rich rules:',
          '  rule family="ipv4" source address="10.0.0.0/8" service name="mysql" accept',
          '###FW:ufw',
          'Status: inactive',
          '###FW:nft',
          'table inet firewalld {',
          '37',
          '###FW:ipt',
          '-P INPUT ACCEPT',
          '92',
          // 监听端口 + docker + sshd：用于「在监听但没放通」的对照
          '###FW:listen',
          'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*',
          'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*',
          'LISTEN 0 511 0.0.0.0:8080 0.0.0.0:*',
          'LISTEN 0 511 [::]:9090 [::]:*',
          'LISTEN 0 244 127.0.0.1:5432 0.0.0.0:*',
          '###FW:dockerd',
          'yes',
          '###FW:ssh',
          'Port 2222'
        ].join('\n')

        const fakeExec = async () => ({ code: 0, stdout: canned, stderr: '' })
        const s = await collectSystemInfo(fakeExec)

        const eth0 = s?.nets.find((n) => n.name === 'eth0')
        const docker0 = s?.nets.find((n) => n.name === 'docker0')
        const rootDisk = s?.disks.find((d) => d.mount === '/')

        const checks: [string, boolean, string][] = [
          ['发行版名', s?.os === 'Ubuntu 22.04.4 LTS', s?.os ?? '空'],
          ['内核', s?.kernel === 'Linux 5.15.0-119-generic', s?.kernel ?? '空'],
          ['架构', s?.arch === 'x86_64', s?.arch ?? '空'],
          ['主机名', s?.hostname === 'th-node-01', s?.hostname ?? '空'],
          ['CPU 型号', (s?.cpuModel ?? '').includes('E5-2680'), s?.cpuModel ?? '空'],
          ['核心数', s?.cpuCores === 8, `${s?.cpuCores}`],
          ['内存 MB', s?.memTotal === 32000, `${s?.memTotal}`],
          ['Swap 未启用', s?.swapTotal === 0, `${s?.swapTotal}`],
          ['运行时长', s?.uptime === 10666561, `${s?.uptime}s`],
          ['负载', s?.load1 === 0.52, `${s?.load1}`],
          ['进程数', s?.processes === 187, `${s?.processes}`],
          ['虚拟化', s?.virt === 'kvm', s?.virt ?? '空'],
          ['磁盘行数', s?.disks.length === 3, `${s?.disks.length}`],
          ['根分区使用率', rootDisk?.usePercent === 79, `${rootDisk?.usePercent}`],
          ['根分区 inode 已合并', rootDisk?.inodePercent === 1, `${rootDisk?.inodePercent}`],
          ['网卡排除 lo', s?.nets.length === 2, (s?.nets ?? []).map((n) => n.name).join(',')],
          ['eth0 是 UP', eth0?.up === true, `${eth0?.up}`],
          ['eth0 取到 IPv4', eth0?.ipv4[0] === '172.30.10.206/22', eth0?.ipv4.join(',') ?? '空'],
          ['跳过链路本地 IPv6', (eth0?.ipv6.length ?? -1) === 0, (eth0?.ipv6 ?? []).join(',')],
          ['docker0 是 DOWN', docker0?.up === false, `${docker0?.up}`],
          ['默认网关', s?.gateways[0] === '172.30.11.1', (s?.gateways ?? []).join(',')],
          ['DNS 两条', s?.dns.length === 2, (s?.dns ?? []).join(',')],
          ['登录会话两条', s?.sessions.length === 2, `${s?.sessions.length}`],
          /**
           * 定时任务解析：用户 crontab（不带 user 列）、/etc/crontab 与 /etc/cron.d（带 user 列）、
           * @reboot 特殊表达式、注释和环境变量赋值行不进任务列表。
           */
          ['定时任务条数', s?.cronJobs.length === 5, `${s?.cronJobs.length}`],
          [
            '定时任务：注释和环境变量行没被当成任务',
            (s?.cronJobs.filter((j) => j.source === '用户 root') ?? []).length === 3,
            (s?.cronJobs.map((j) => j.source) ?? []).join(', ')
          ],
          [
            '定时任务：/etc/crontab 带 user 列',
            s?.cronJobs.find((j) => j.source === '/etc/crontab')?.runUser === 'root',
            s?.cronJobs.find((j) => j.source === '/etc/crontab')?.command ?? '空'
          ],
          [
            '定时任务：@reboot 特殊表达式',
            s?.cronJobs.some((j) => j.schedule === '@reboot' && j.command.includes('agentd')) ??
              false,
            ''
          ],
          [
            '定时任务：cron.d 命令原样保留',
            s?.cronJobs.find((j) => j.source === '/etc/cron.d/sysstat')?.command === '/usr/lib64/sa/sa1 600 6 &',
            s?.cronJobs.find((j) => j.source === '/etc/cron.d/sysstat')?.command ?? '空'
          ],
          /* ---- 防火墙：canned 里 firewalld 在跑，ufw 装了但停着 ---- */
          [
            '防火墙：firewalld 在跑时选它',
            s?.firewall.backend === 'firewalld' && s?.firewall.active === true,
            `${s?.firewall.backend}/${s?.firewall.active}`
          ],
          [
            '防火墙：默认区域',
            s?.firewall.zone === 'public',
            s?.firewall.zone || '空'
          ],
          [
            '防火墙：放通服务与端口分开取',
            (s?.firewall.services ?? []).includes('ssh') &&
              (s?.firewall.ports ?? []).includes('8080/tcp') &&
              (s?.firewall.ports ?? []).includes('443/tcp'),
            `服务 ${(s?.firewall.services ?? []).join(',')} / 端口 ${(s?.firewall.ports ?? []).join(',')}`
          ],
          [
            '防火墙：富规则进明细',
            (s?.firewall.rules ?? []).some((r) => r.includes('mysql')),
            (s?.firewall.rules ?? []).join(' | ') || '空'
          ],
          [
            '防火墙：装了没跑的前端进 others',
            (s?.firewall.others ?? []).includes('ufw'),
            (s?.firewall.others ?? []).join(',') || '空'
          ],
          [
            // target: default 是「未匹配即拒」，只有 ACCEPT 才是全放通 —— 认反了会把
            // 一台正常的机器报成「入站默认放通」，等于制造假警报
            '防火墙：zone target default 判为默认拒绝',
            s?.firewall.inboundDefault === 'deny',
            s?.firewall.inboundDefault ?? '空'
          ],
          [
            '防火墙：服务名后面补端口',
            (s?.firewall.entries ?? []).some((e) => e.target === 'ssh (22/tcp)' && e.kind === 'service'),
            (s?.firewall.entries ?? []).map((e) => e.target).join(',')
          ],
          [
            '防火墙：富规则拆出动作与来源',
            (s?.firewall.entries ?? []).some(
              (e) => e.kind === 'rich' && e.action === 'allow' && e.from === '10.0.0.0/8'
            ),
            (s?.firewall.entries ?? []).filter((e) => e.kind === 'rich').map((e) => `${e.from}>${e.target}`).join(',')
          ],
          [
            '防火墙：监听端口排除只听回环的',
            (s?.firewall.listening ?? []).join(',') === '22,80,8080,9090',
            (s?.firewall.listening ?? []).join(',')
          ],
          [
            '防火墙：在监听但未放通的算得出来',
            (s?.firewall.unopened ?? []).join(',') === '80,9090',
            (s?.firewall.unopened ?? []).join(',')
          ],
          ['防火墙：docker socket 判为在跑', s?.firewall.docker === true, `${s?.firewall.docker}`],
          ['防火墙：sshd 端口从配置读', s?.firewall.sshPort === 2222, `${s?.firewall.sshPort}`]
        ]

        /* 防火墙其余分支：ufw 启用、非 root 读不到、四种都没装 */
        const fwUfw = parseFirewall(
          [
            '###FW:ufw',
            'Status: active',
            'Default: deny (incoming), allow (outgoing), disabled (routed)',
            'To                         Action      From',
            '--                         ------      ----',
            '22/tcp                     ALLOW IN    Anywhere',
            'OpenSSH                    ALLOW IN    Anywhere',
            'Anywhere on 3306/tcp       ALLOW IN    Anywhere'
          ].join('\n')
        )
        checks.push(['防火墙：ufw 启用时选 ufw', fwUfw.backend === 'ufw' && fwUfw.active, fwUfw.state])
        checks.push([
          '防火墙：ufw 默认策略排在规则第一条',
          (fwUfw.rules[0] ?? '').startsWith('默认策略'),
          fwUfw.rules[0] ?? '空'
        ])
        checks.push([
          '防火墙：ufw 的 profile 算服务、端口算端口',
          fwUfw.services.includes('OpenSSH') && fwUfw.ports.includes('22/tcp') && fwUfw.ports.includes('3306/tcp'),
          `服务 ${fwUfw.services.join(',')} / 端口 ${fwUfw.ports.join(',')}`
        ])
        checks.push([
          '防火墙：ufw 默认拒绝 → inboundDefault=deny',
          fwUfw.inboundDefault === 'deny',
          fwUfw.inboundDefault
        ])
        checks.push([
          '防火墙：ufw 的 Anywhere 来源归一成空串',
          (fwUfw.entries.find((e) => e.target === '22/tcp')?.from ?? 'x') === '',
          (fwUfw.entries.find((e) => e.target === '22/tcp')?.from ?? 'x') || '空'
        ])
        checks.push([
          '防火墙：ufw profile 也补端口',
          (fwUfw.entries ?? []).some((e) => e.target === 'OpenSSH (22/tcp)'),
          (fwUfw.entries ?? []).map((e) => e.target).join(',')
        ])

        // 默认放通是个必须认出来的反例：default: allow incoming 时规则列表只是个例外清单
        const fwOpen = parseFirewall(
          [
            '###FW:ufw',
            'Status: active',
            'Default: allow (incoming), deny (outgoing), disabled (routed)',
            '22/tcp                     ALLOW IN    Anywhere'
          ].join('\n')
        )
        checks.push([
          '防火墙：ufw 默认放通能认出来',
          fwOpen.inboundDefault === 'allow',
          fwOpen.inboundDefault
        ])

        // 停用的 firewalld 也要算出「启用后会断的端口」—— 这一步算错，界面上就少一次
        // 事前的提醒，运维按一次启用就把 80/8080 关了
        const fwStopped = parseFirewall(
          [
            '###FW:firewalld',
            'not running',
            '###FW:list',
            'public (active)',
            '  target: default',
            '  services: ssh',
            '  ports: ',
            '###FW:listen',
            'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*',
            'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*',
            '###FW:ssh',
            'Port 22'
          ].join('\n')
        )
        checks.push([
          '防火墙：停用时仍预警启用后会断的端口',
          !fwStopped.active && fwStopped.unopened.join(',') === '80',
          `${fwStopped.active} / ${fwStopped.unopened.join(',')}`
        ])

        const fwDenied = parseFirewall(
          ['###FW:ipt', 'iptables v1.8.4: Permission denied (you must be root)', '0'].join('\n')
        )
        checks.push([
          '防火墙：非 root 读不到 iptables 时标 denied',
          fwDenied.backend === 'iptables' && fwDenied.denied,
          `${fwDenied.backend}/${fwDenied.denied}`
        ])

        const fwNone = parseFirewall('')
        checks.push(['防火墙：四种都没装时 backend=none', fwNone.backend === 'none' && !fwNone.active, fwNone.backend])

        /**
         * 未挂载磁盘的筛选规则：已挂载的、loop/sr0、以及"上面有分区但自己没文件系统的整盘"
         * 都不该出现在列表里 —— 最后这条最容易错，整盘挂上去等于把分区表盖住。
         */
        const lsblkCanned = [
          'NAME="sda" PATH="/dev/sda" SIZE="20G" TYPE="disk" FSTYPE="" MOUNTPOINT="" LABEL="" MODEL="VMware Virtual disk"',
          'NAME="sda1" PATH="/dev/sda1" SIZE="1G" TYPE="part" FSTYPE="" MOUNTPOINT="" LABEL="" MODEL=""',
          'NAME="sdb" PATH="/dev/sdb" SIZE="500G" TYPE="disk" FSTYPE="" MOUNTPOINT="" LABEL="" MODEL="DATA"',
          'NAME="sdb1" PATH="/dev/sdb1" SIZE="492G" TYPE="part" FSTYPE="xfs" MOUNTPOINT="" LABEL="data" MODEL=""',
          'NAME="sdb2" PATH="/dev/sdb2" SIZE="8G" TYPE="part" FSTYPE="swap" MOUNTPOINT="[SWAP]" LABEL="" MODEL=""',
          'NAME="vda2" PATH="/dev/vda2" SIZE="49G" TYPE="part" FSTYPE="LVM2_member" MOUNTPOINT="" LABEL="" MODEL=""',
          'NAME="sr0" PATH="/dev/sr0" SIZE="1024M" TYPE="rom" FSTYPE="" MOUNTPOINT="" LABEL="" MODEL=""',
          'NAME="loop0" PATH="/dev/loop0" SIZE="56M" TYPE="loop" FSTYPE="squashfs" MOUNTPOINT="/snap/core/1" LABEL="" MODEL=""'
        ].join('\n')
        const umDisks = await listUnmountedDisks(async () => ({
          code: 0,
          stdout: `@@LSBLK@@\n${lsblkCanned}\n@@FSTAB@@\n`,
          stderr: ''
        }))
        checks.push(['未挂载磁盘：只留未挂载分区', umDisks.length === 4, umDisks.map((d) => d.path).join(',')])
        checks.push(['未挂载磁盘：带文件系统的可挂', umDisks.some((d) => d.path === '/dev/sdb1' && d.fstype === 'xfs'), ''])
        checks.push(['未挂载磁盘：空文件系统标出来', umDisks.some((d) => d.path === '/dev/sda1' && !d.fstype), ''])
        checks.push(['未挂载磁盘：swap 单独标记（前端归到系统占用）', umDisks.some((d) => d.path === '/dev/sdb2' && d.isSwap), ''])
        checks.push(['未挂载磁盘：LVM 成员标记（前端归到系统占用）', umDisks.some((d) => d.path === '/dev/vda2' && d.isLvmMember), ''])
        checks.push(['未挂载磁盘：不列整盘', !umDisks.some((d) => d.path === '/dev/sdb'), ''])
        checks.push(['未挂载磁盘：不列 loop / 光驱', !umDisks.some((d) => /loop|sr0/.test(d.path)), ''])

        /** 网络配置读取：nmcli 分支 */
        const fakeNm = async (cmd: string) => {
          if (cmd.includes('nmcli -t -f ipv4.method')) {
            return {
              code: 0,
              stdout:
                'ipv4.method:manual\nipv4.addresses:10.0.0.5/24\nipv4.gateway:10.0.0.1\nipv4.dns:8.8.8.8,1.1.1.1\n',
              stderr: ''
            }
          }
          return {
            code: 0,
            stdout:
              '@@NM@@\nyes\n@@CON@@\nWired connection 1:ens160:802-3-ethernet:yes\neth-legacy:wlan0:802-11-wireless:no\n@@IFCFG@@\n@@NETPLAN@@\n',
            stderr: ''
          }
        }
        const nmCfg = await readNetConfig(fakeNm, 'ens160')
        checks.push(['配网：认出 NetworkManager', nmCfg.backend === 'nmcli', nmCfg.backend])
        checks.push(['配网：连接名跟设备名分开取', nmCfg.connName === 'Wired connection 1', nmCfg.connName])
        checks.push(['配网：静态地址读成 CIDR', nmCfg.addresses[0] === '10.0.0.5/24', nmCfg.addresses.join(',')])
        checks.push(['配网：DNS 拆成多条', nmCfg.dns.length === 2, nmCfg.dns.join(',')])

        /** 网络配置读取：ifcfg 分支（没有 nmcli 的老 CentOS） */
        const fakeIfcfg = async () => ({
          code: 0,
          stdout:
            '@@NM@@\nno\n@@CON@@\n@@IFCFG@@\nDEVICE="eth0"\nBOOTPROTO="none"\nIPADDR="192.168.1.10"\nNETMASK="255.255.255.0"\nGATEWAY="192.168.1.1"\nDNS1="223.5.5.5"\nONBOOT="yes"\n@@NETPLAN@@\n',
          stderr: ''
        })
        const ifcfgCfg = await readNetConfig(fakeIfcfg, 'eth0')
        checks.push(['配网：认 ifcfg 文件', ifcfgCfg.backend === 'ifcfg', ifcfgCfg.backend])
        checks.push([
          '配网：NETMASK 折成前缀',
          ifcfgCfg.addresses[0] === '192.168.1.10/24',
          ifcfgCfg.addresses.join(',')
        ])

        // 连真机看界面：解析对了不代表页面排得下
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(5000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('系统'))?.click()`
        )
        await wait(2500)
        const dom = (await js(`(() => {
          const rows = document.querySelectorAll('.sys .tbl .tr:not(.th)').length
          const ifaces = document.querySelectorAll('.sys .iface').length
          const table = document.querySelector('.sys .tbl')?.textContent || ''
          const body = document.querySelector('.sys-body')?.textContent || ''
          // 挂载点路径很长时必须换行显示，不许溢出被右边的列盖住：
          // overflow-wrap 生效的话 scrollWidth 不会超过 clientWidth。
          // 注意 .dev（truncate 省略号）不能进这个检查——它的 scrollWidth 本来就 > clientWidth。
          const mntOverflow = [...document.querySelectorAll('.sys .c-mnt, .sys .c-mnt .mnt')].filter(
            (el) => el.scrollWidth > el.clientWidth + 1
          ).length
          return { rows, ifaces, overlay: table.includes('overlay2'), fold: !!document.querySelector('.sys .extra-toggle'), unsupported: body.includes('没有返回系统信息'), mntOverflow }
        })()`)) as {
          rows: number
          ifaces: number
          overlay: boolean
          fold: boolean
          unsupported: boolean
          mntOverflow: number
        }
        checks.push(['真机：磁盘行渲染', dom.rows > 0, `${dom.rows} 行`])
        checks.push(['真机：滤掉 docker 分层挂载', !dom.overlay, ''])
        checks.push(['真机：业务网卡渲染', dom.ifaces > 0, `${dom.ifaces} 张`])
        checks.push(['真机：虚拟网卡折叠', dom.fold === true, ''])
        checks.push(['真机：采到了系统信息', !dom.unsupported, ''])
        checks.push([
          '真机：挂载点长路径不溢出（换行显示）',
          dom.mntOverflow === 0,
          `${dom.mntOverflow} 个单元格溢出`
        ])

        // 真机 206 的挂载点都不长，断行行为测不出来：临时把第一个挂载点换成
        // 64 位容器 id 级别的超长路径，验证 overflow-wrap 真的按字符断行（测完还原）。
        const wrapProbe = (await js(`(() => {
          const mnt = document.querySelector('.sys .c-mnt .mnt')
          if (!mnt) return { ok: false }
          const original = mnt.textContent
          mnt.textContent = '/data/housenexus.docker/containers/f797bd2030bef18cb5336ab424bdf18e724f5e8a99684acdcddfe4bdd118cf6/mounts/shm'
          const fit = mnt.scrollWidth <= mnt.clientWidth + 1
          const height = mnt.getBoundingClientRect().height
          mnt.textContent = original
          return { ok: fit, height: Math.round(height), style: getComputedStyle(mnt).overflowWrap }
        })()`)) as { ok: boolean; height?: number; style?: string }
        checks.push([
          '真机：注入超长路径后按字符断行',
          wrapProbe.ok === true,
          `overflow-wrap=${wrapProbe.style ?? '无'}，断行后高度=${wrapProbe.height ?? '?'}px`
        ])

        // 定时任务 UI：行要渲染出来、标准表达式要有中文翻译、超长命令不允许横向溢出
        const cronUi = (await js(`(() => {
          const rows = [...document.querySelectorAll('.sys .cron-row')]
          const descs = rows.filter((r) => (r.querySelector('.cron-desc')?.textContent || '').trim()).length
          const overflow = rows.filter((r) => {
            const c = r.querySelector('.cron-cmd')
            return c && c.scrollWidth > c.clientWidth + 1
          }).length
          return { total: rows.length, descs, overflow }
        })()`)) as { total: number; descs: number; overflow: number }
        checks.push(['真机：定时任务行渲染', cronUi.total > 0, `${cronUi.total} 条`])
        checks.push([
          '真机：cron 表达式翻译成中文',
          cronUi.descs > 0,
          `${cronUi.descs}/${cronUi.total} 条有翻译`
        ])
        checks.push(['真机：命令长路径不溢出', cronUi.overflow === 0, `${cronUi.overflow} 条溢出`])
        await wait(400)
        // 定时任务区块在页面下半部，先滚过去再拍，否则截图里看不到
        await js(`document.querySelector('.sys .cron-row')?.scrollIntoView({ block: 'center' })`)
        await wait(400)
        await shot('thshell-cron.png')
        await wait(400)
        await shot('thshell-sysinfo.png')
        // 网络和会话在折叠线以下，滚到底再拍一张
        await js(`(() => { const b = document.querySelector('.sys-body'); if (b) b.scrollTop = 99999; return 'ok' })()`)
        await wait(400)
        await shot('thshell-sysinfo-net.png')

        // 折叠区要能展开：这里坏掉的话界面上看不出问题，只是"点了没反应"
        await js(`document.querySelector('.sys .extra-toggle')?.click()`)
        await wait(400)
        const extraRows = (await js(`document.querySelectorAll('.sys .extra-row').length`)) as number
        checks.push(['展开虚拟网卡', extraRows > 0, `${extraRows} 行`])
        await shot('thshell-sysinfo-fold.png')

        /**
         * 未挂载磁盘：df 里根本不会出现它们，只能靠新增的 lsblk 扫描。
         * 这台机器如果没有未挂载分区，"0 行 + 一句空态文案"就是正确结果。
         */
        const um = (await js(`(() => {
          const box = document.querySelector('.sys .unmounted')
          return {
            exists: !!box,
            rows: document.querySelectorAll('.sys .um-row').length,
            err: document.querySelector('.sys .um-empty.err')?.textContent?.trim() || '',
            empty: document.querySelector('.sys .um-empty:not(.err)')?.textContent?.trim() || ''
          }
        })()`)) as { exists: boolean; rows: number; err: string; empty: string }
        checks.push(['未挂载磁盘区块存在', um.exists, ''])
        checks.push(['未挂载扫描没有报错', !um.err, um.err || `行数=${um.rows}`])

        // 网络配置弹窗：能打开、并且认得出这台机器用哪种方式管网络
        await js(`(() => {
          const b = [...document.querySelectorAll('.sys .iface .el-button')].find((x) =>
            (x.textContent || '').includes('配置')
          )
          b?.click()
          return 'ok'
        })()`)
        await wait(1600)
        const netDlg = (await js(`(() => {
          const d = [...document.querySelectorAll('.el-dialog')].find((x) =>
            (x.textContent || '').includes('配置网络')
          )
          if (!d) return { open: false, chips: [], device: '' }
          return {
            open: true,
            chips: [...d.querySelectorAll('.dlg-row .chip')].map((c) => (c.textContent || '').trim()),
            device: d.querySelector('.dlg-row .dlg-v')?.textContent?.trim() || ''
          }
        })()`)) as { open: boolean; chips: string[]; device: string }
        checks.push(['网络配置弹窗能打开', netDlg.open, netDlg.device])
        checks.push([
          '识别出网络管理方式',
          netDlg.chips.length > 0 && !netDlg.chips.includes('未识别'),
          netDlg.chips.join(' / ')
        ])
        await shot('thshell-syscfg.png')
        // 关掉弹窗，别把遮罩留给后面的断言
        await js(`(() => {
          const d = [...document.querySelectorAll('.el-dialog')].find((x) =>
            (x.textContent || '').includes('配置网络')
          )
          d?.querySelector('.el-dialog__headerbtn')?.click()
          return 'ok'
        })()`)
        await wait(500)

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ': ' + detail : ''}`)
        }
        console.log(`[smoke] sys ${failed ? failed + ' 项失败' : '全部通过'}`)

        finish()
        return
      }

      /**
       * procs 模式：进程监控（htop 那一页）。
       *
       * 瞬时 CPU 是「两次采样求差」算出来的，这种算法最怕两件事：
       * ① 首次采样没有 prev，直接算成 0（界面全是 0.0，不报错）；
       * ② 分母用错（全机 ticks 增量 vs 单核 ticks），多核机器上直接差出 4 倍。
       * 两种都只在图上表现为"数字不对劲"，所以必须有固定的 canned 用例钉住。
       */
      if (mode === 'procs') {
        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])

        // 分隔符必须和 procs.ts 里一致：0x1F，不是 @@（ps 的 args 里可能带 @@，会切错段）
        const SEP = '\x1f'
        const canned = (ticks: number[], cpuCols: string): string =>
          [
            `${SEP}PS${SEP}`,
            '  100     1 root     Ssl   2  1048576  3.5 /usr/bin/python3 main.py --epoch 10',
            '  200     1 app      Sl    1   524288  1.0 /usr/bin/node app.js',
            '  300   100 root     Z     0        0  0.0 [python3] <defunct>',
            `${SEP}TICKS${SEP}`,
            `100 ${ticks[0]}`,
            `200 ${ticks[1]}`,
            '300 40',
            `${SEP}CPU${SEP}`,
            `cpu  ${cpuCols}`,
            `${SEP}CORES${SEP}`,
            '4',
            `${SEP}LOAD${SEP}`,
            '1.20 0.90 0.70 3/200 999',
            `${SEP}MEM${SEP}`,
            'MemTotal:       32767684 kB',
            'MemFree:         1234567 kB',
            'MemAvailable:   20000000 kB',
            'SwapTotal:       8388604 kB',
            `${SEP}HTOP${SEP}`,
            '',
            `${SEP}PKG${SEP}`,
            'apt',
            `${SEP}OS${SEP}`,
            'Ubuntu 22.04.4 LTS',
            `${SEP}END${SEP}`
          ].join('\n')

        // 第一轮：user 1000 / sys 500 / idle 8000 / iowait 200 → total 9700
        // 第二轮：user 1100 / sys 540 / idle 8060 / iowait 200 → total 9900，Δtotal 200，Δidle 60
        //          进程 100 的 ticks 涨 50 → 50/200×4 核×100 = 100%（正好一个核跑满）
        //          进程 200 的 ticks 涨 25 → 50%
        const rounds = [
          canned([500, 100], '1000 0 500 8000 200 0 0 0 0 0'),
          canned([550, 125], '1100 0 540 8060 200 0 0 0 0 0')
        ]
        let round = 0
        const fakeExec = async () => ({ code: 0, stdout: rounds[Math.min(round++, 1)], stderr: '' })

        const first = await collectProcesses('smoke-procs', fakeExec)
        const second = await collectProcesses('smoke-procs', fakeExec)

        const p = (s: typeof first, pid: number) => s.rows.find((r) => r.pid === pid)
        push(
          '首次采样没有差值时用 ps 的 pcpu 兜底',
          p(first, 100)?.cpu === 3.5 && p(first, 200)?.cpu === 1,
          `${p(first, 100)?.cpu} / ${p(first, 200)?.cpu}`
        )
        push(
          '第二次采样按 ticks 增量算瞬时 CPU（一核跑满 = 100%）',
          p(second, 100)?.cpu === 100 && p(second, 200)?.cpu === 50,
          `${p(second, 100)?.cpu}% / ${p(second, 200)?.cpu}%`
        )
        push(
          '全机 CPU 按 idle 增量算（Δidle 60 / Δtotal 200 → 70%）',
          second.stats.cpu === 70,
          `${second.stats.cpu}%`
        )
        push(
          '内存折算成 MB',
          second.stats.memTotal === 32000 && second.stats.memUsed === 12468,
          `${second.stats.memUsed}/${second.stats.memTotal} MB`
        )
        push(
          '进程状态分类（睡眠 2 / 僵尸 1 / 线程 3）',
          second.stats.sleeping === 2 &&
            second.stats.zombie === 1 &&
            second.stats.threads === 3,
          `${second.stats.sleeping}/${second.stats.zombie}/${second.stats.threads}`
        )
        push(
          '进程内存占比按 rss / MemTotal',
          p(second, 100)?.mem === 3.2 && p(second, 200)?.mem === 1.6,
          `${p(second, 100)?.mem}% / ${p(second, 200)?.mem}%`
        )
        push(
          '没装 htop 时给出 apt 安装命令',
          !second.htop.available && second.htop.install.includes('apt install -y htop'),
          second.htop.install
        )

        // 结束进程的守卫：PID 1 和非法 PID 必须在发命令之前就拦住
        const errMsg = (err: unknown): string =>
          (err instanceof Error ? err.message : String(err)).replace(/^Error:\s*/i, '').trim()
        let guard1 = ''
        try {
          await killProcess(fakeExec, 1, false)
        } catch (err) {
          guard1 = errMsg(err)
        }
        let guard2 = ''
        try {
          await killProcess(fakeExec, Number('abc'), true)
        } catch (err) {
          guard2 = errMsg(err)
        }
        push('拒绝结束 PID 1', guard1.includes('init'), guard1)
        push('拒绝非法 PID', !!guard2, guard2)
        clearProcState('smoke-procs')

        /* ---------- 真机：连上去看界面 ---------- */
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        /*
         * 连上之后还要跑 docker 探测，慢的时候十几秒才出页签。
         * 死等固定时长会偶发"没连上"（假失败），这里轮询到出现为止。
         */
        /*
         * 页签是连上之前就画出来的，但连接没完成时是 disabled 的，
         * 这时候点等于没点（进程页永远空白）。所以要等到「可点」为止。
         */
        let hasSeg = false
        for (let i = 0; i < 22; i++) {
          hasSeg = (await js(
            `(() => {
              const b = [...document.querySelectorAll('.seg-btn')].find((x) => x.textContent.includes('进程'))
              return !!b && !b.disabled
            })()`
          )) as boolean
          if (hasSeg) break
          await wait(1000)
        }
        push('「进程」页签在监控后面且可点', hasSeg)

        if (hasSeg) {
          await js(
            `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('进程'))?.click()`
          )
          // 首次采样要等两次（第一次只建游标），3s 一轮，这里直接手动点刷新等结果
          for (let i = 0; i < 20; i++) {
            const n = (await js(`document.querySelectorAll('.proc .row').length`)) as number
            if (n > 5) break
            await wait(500)
          }
          const ui = (await js(`(() => {
            const rows = [...document.querySelectorAll('.proc .row')]
            const num = (el) => Number((el?.textContent || '').trim()) || 0
            return {
              rows: rows.length,
              total: num(document.querySelector('.proc .meter:nth-child(4) b')),
              firstCpu: num(rows[0]?.querySelector('.c-num')),
              bars: document.querySelectorAll('.proc .cell-bar .bar').length,
              hasSearch: !!document.querySelector('.proc .kw input'),
              htopTip: !!document.querySelector('.proc .htop-tip'),
              tipCmd: (document.querySelector('.proc .htop-tip code')?.textContent || '').trim(),
              err: (document.querySelector('.proc .state .err')?.textContent || '').trim()
            }
          })()`)) as {
            rows: number
            total: number
            firstCpu: number
            bars: number
            hasSearch: boolean
            htopTip: boolean
            tipCmd: string
            err: string
          }
          push('真机进程表有数据', ui.rows > 5, `${ui.rows} 行${ui.err ? ' / ' + ui.err : ''}`)
          push('概要里的进程总数和表一致', ui.total >= ui.rows, `${ui.total} / ${ui.rows}`)
          push('CPU/MEM 百分比条渲染出来了', ui.bars >= ui.rows * 2, `${ui.bars} 条`)
          push('有搜索框', ui.hasSearch)
          // htop 装没装是环境相关，只要求"没装时提示条必须有命令"
          if (ui.htopTip) push('没装 htop 时提示条给了安装命令', ui.tipCmd.length > 6, ui.tipCmd)

          /* 按内存排序：点 MEM% 表头，第一行的值必须 >= 第二行。
             点完必须等一次渲染 —— Vue 的 DOM 更新在下一个 tick，
             同步读回来的还是点之前那一屏（会误判成"排序没生效"） */
          const sorted = (await js(`(async () => {
            const head = [...document.querySelectorAll('.proc .thead span')]
            head.find((s) => s.textContent.includes('MEM'))?.click()
            await new Promise((r) => setTimeout(r, 400))
            const rows = [...document.querySelectorAll('.proc .row')]
            const cells = (r) => [...(r?.querySelectorAll('.c-num') || [])]
            const val = (r) => Number((cells(r)[1]?.textContent || '0').trim()) || 0
            return {
              a: val(rows[0]),
              b: val(rows[1]),
              n: rows.length,
              cn: cells(rows[0]).length,
              t: cells(rows[0]).map((c) => (c.textContent || '').trim())
            }
          })()`)) as { a: number; b: number; n: number; cn: number; t: string[] }
          push('点 MEM% 表头能按内存降序', sorted.a > 0 && sorted.a >= sorted.b, JSON.stringify(sorted))

          /* 搜索：输入一个不可能出现的串，结果必须是 0 行；清空后恢复 */
          const searched = (await js(`(async () => {
            const el = document.querySelector('.proc .kw input')
            if (!el) return null
            const set = (v) => {
              el.value = v
              el.dispatchEvent(new Event('input', { bubbles: true }))
            }
            set('zzz-no-such-proc-zzz')
            await new Promise((r) => setTimeout(r, 300))
            const zero = document.querySelectorAll('.proc .row').length
            const empty = !!document.querySelector('.proc .empty')
            set('')
            await new Promise((r) => setTimeout(r, 300))
            return { zero, empty, back: document.querySelectorAll('.proc .row').length }
          })()`)) as { zero: number; empty: boolean; back: number } | null
          push(
            '搜索能过滤且清空后恢复',
            !!searched && searched.zero === 0 && searched.empty && searched.back > 5,
            JSON.stringify(searched)
          )

          await wait(400)
          await shot('thshell-procs.png')

          /**
           * 这台机器装了 htop，所以真实界面里看不到「缺 htop」那条提示。
           * 为了目检提示条长什么样（也为了以后改样式有个参照），临时插一条同结构的，
           * 截完就摘掉，不参与断言。
           */
          if (!ui.htopTip) {
            await js(`(() => {
              const box = document.querySelector('.proc')
              if (!box || document.querySelector('#htop-mock')) return 'skip'
              const div = document.createElement('div')
              div.className = 'htop-tip'
              div.id = 'htop-mock'
              // 动态插进来的元素没有 scoped 的 data-v 属性，组件里的样式管不到它，
              // 这里照抄一份内联样式，只为了截图看着跟真实一致
              div.style.cssText =
                'flex:none;display:flex;align-items:center;gap:8px;padding:6px 12px;font-size:11px;' +
                'color:var(--text-2);background:color-mix(in srgb, var(--accent) 8%, var(--bg-panel));' +
                'border-bottom:1px solid var(--border-soft)'
              div.innerHTML =
                '<span style="flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
                '这台机器没有 htop（Ubuntu 22.04.4 LTS），下面这张表是内置采集的。想要完整 htop：</span>' +
                '<code style="flex:none;padding:2px 8px;border-radius:4px;background:var(--bg-panel-2);' +
                'color:var(--text-1);font-size:11px;white-space:nowrap">sudo apt update &amp;&amp; sudo apt install -y htop</code>' +
                '<span style="flex:none;color:var(--accent);cursor:pointer">复制</span>' +
                '<span style="flex:none;color:var(--accent);cursor:pointer">重新检测</span>'
              box.insertBefore(div, box.firstChild)
              return 'ok'
            })()`)
            await wait(300)
            await shot('thshell-procs-htop-tip.png')
            await js(`document.querySelector('#htop-mock')?.remove()`)
          }

          /* 结束进程按钮：默认 opacity:0，悬停才出现 —— 别让它在默认态就占满一列 */
          const acts = (await js(`(() => {
            const act = document.querySelector('.proc .row .c-act')
            const row = document.querySelector('.proc .row')
            if (!act || !row) return null
            const before = getComputedStyle(act).opacity
            row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
            row.classList.add('hover')
            return { before, btns: act.querySelectorAll('button').length }
          })()`)) as { before: string; btns: number } | null
          push('行内有结束/强杀按钮且默认隐藏', acts?.before === '0' && acts?.btns === 2, JSON.stringify(acts))

          /**
           * 卡顿回归。进程页 400 行、每 3 秒整表刷新，之前踩过两个坑：
           * ① 每行两条百分比条都带 width 过渡 → 一次刷新 800 个动画同时跑；
           * ② 按实时值全量重排 → 行在鼠标底下来回窜（hover 按钮、title 提示跟着闪）。
           */
          const perf = (await js(`(() => {
            const rows = [...document.querySelectorAll('.proc .row')]
            const bar = document.querySelector('.proc .row .cell-bar .bar')
            const bcs = bar ? getComputedStyle(bar) : null
            const rcs = rows[0] ? getComputedStyle(rows[0]) : null
            return {
              rows: rows.length,
              cv: rcs ? rcs.contentVisibility || '' : '',
              cis: rcs ? rcs.containIntrinsicSize || rcs.containIntrinsicBlockSize || '' : '',
              trans: bcs ? bcs.transitionDuration : 'none',
              anim: bcs ? bcs.animationName : 'none'
            }
          })()`)) as { rows: number; cv: string; cis: string; trans: string; anim: string }
          push('屏外行不参与排版绘制（content-visibility）', perf.cv === 'auto', JSON.stringify(perf))
          push('行内百分比条没挂着过渡动画', perf.trans === '0s' && perf.anim === 'none', `${perf.trans}/${perf.anim}`)

          /* 自动刷新后表格不能整屏乱跳：同一批热点进程应该待在原位 */
          const orderOf = async (): Promise<string[]> =>
            (await js(
              `[...document.querySelectorAll('.proc .row .c-pid')].slice(0, 40).map((e) => e.textContent)`
            )) as string[]
          const stampOf = async (): Promise<string> =>
            (await js(`(document.querySelector('.proc .pfoot .mono')?.textContent || '').trim()`)) as string
          const s0 = await stampOf()
          const o0 = await orderOf()
          let s1 = s0
          for (let i = 0; i < 4 && s1 === s0; i++) {
            await wait(2500)
            s1 = await stampOf()
          }
          const o1 = await orderOf()
          /*
           * 只比"两轮都在"的那些进程的相对顺序：中途冒出来的新进程挤进前排，
           * 会让后面的名次整体位移一位，那不是"乱跳"，用它当指标会误报。
           */
          const common = o0.filter((pid) => o1.includes(pid))
          const commonAfter = o1.filter((pid) => o0.includes(pid))
          const moved = common.filter((pid, i) => commonAfter[i] !== pid).length
          push(
            '自动刷新后热点进程的相对顺序不乱跳',
            s1 !== s0 && moved <= 15,
            JSON.stringify({ refreshed: s1 !== s0, moved, keep: common.length, s1 })
          )
          push(
            '刷新间隔如实写在勾选框上',
            (await js(
              `[...document.querySelectorAll('.proc-bar .el-checkbox__label')].some((e) => /每 \\d+ 秒刷新/.test(e.textContent || ''))`
            )) === true,
            ''
          )
        }

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ': ' + detail : ''}`)
        }
        console.log(`[smoke] procs ${failed ? failed + ' 项失败' : '全部通过'}`)

        finish()
        return
      }

      // services 模式：systemd 服务列表（合并两份输出）+ 启停动作的边界。
      // 真机上**不点启动/停止/重启** —— 那是生产服务器，冒烟只验证解析和按钮在不在。
      if (mode === 'services') {
        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])

        const SEP = '\x1f'
        const canned = (units: string[], files: string[], init = 'systemd'): string =>
          [
            `${SEP}UNITS${SEP}`,
            ...units,
            `${SEP}FILES${SEP}`,
            ...files,
            `${SEP}VER${SEP}`,
            'systemd 249 (249.11-0ubuntu3.12)',
            `${SEP}INIT${SEP}`,
            init,
            `${SEP}END${SEP}`
          ].join('\n')

        const healthy = canned(
          [
            // 老版本 systemd 会给 failed 单元加个 ● 前缀，解析必须剥掉它
            '\u25CF nginx.service   loaded failed failed  A high performance web server',
            '  cron.service    loaded active running Regular background program processing daemon',
            '  ssh.service     loaded active running OpenBSD Secure Shell server',
            '  dbus.service    loaded inactive dead  D-Bus System Message Bus'
          ],
          [
            'cron.service        enabled  enabled',
            'dbus.service        static   -',
            'nginx.service       enabled  enabled',
            'redis.service       disabled disabled'
          ]
        )

        const snap = await collectServices(async () => ({ code: 0, stdout: healthy, stderr: '' }))
        const byName = (n: string) => snap.rows.find((r) => r.name === n)

        push(
          '两份输出按名字合并（4 个已加载 + 1 个只装在磁盘上）',
          snap.rows.length === 5 && !!byName('redis.service'),
          `${snap.rows.length} 条`
        )
        push(
          'failed 单元被识别并计数',
          byName('nginx.service')?.active === 'failed' && snap.stats.failed === 1,
          `active=${byName('nginx.service')?.active} failed=${snap.stats.failed}`
        )
        push(
          '● 前缀不影响服务名解析',
          byName('nginx.service')?.description.includes('high performance') === true,
          byName('nginx.service')?.description ?? '没解析出来'
        )
        push(
          '运行中数量按 active 统计',
          snap.stats.running === 2 && snap.stats.inactive === 1,
          `running=${snap.stats.running} inactive=${snap.stats.inactive}`
        )
        push(
          '开机自启态从 list-unit-files 回填到已加载的单元',
          byName('cron.service')?.enabled === 'enabled' && byName('dbus.service')?.enabled === 'static',
          `cron=${byName('cron.service')?.enabled} dbus=${byName('dbus.service')?.enabled}`
        )
        push(
          '只存在于 unit 文件里的服务标成「未加载」而不是「已停止」',
          byName('redis.service')?.loaded === false && byName('redis.service')?.enabled === 'disabled',
          `loaded=${byName('redis.service')?.loaded}`
        )

        /* 容器 / WSL：不是 systemd 就得说清楚，不能给一张空表 */
        const noSysd = canned(
          ["System has not been booted with systemd as init system (PID 1). Can't operate."],
          [],
          'tini'
        )
        const dockerLike = await collectServices(async () => ({ code: 0, stdout: noSysd, stderr: '' }))
        push(
          '没有 systemd 时给 available=false + 原因',
          !dockerLike.systemd.available &&
            dockerLike.systemd.init === 'tini' &&
            dockerLike.systemd.hint.includes('systemd'),
          `init=${dockerLike.systemd.init}`
        )

        /* ---- 动作：权限探测 / 命令拼装 / 白名单 ---- */
        const sent: string[] = []
        let rc = '0'
        const traceExec = async (command: string) => {
          sent.push(command)
          if (command === 'id -u 2>/dev/null') return { code: 0, stdout: '1000\n', stderr: '' }
          if (command.startsWith('sudo -n true')) return { code: 0, stdout: '', stderr: '' }
          return { code: 0, stdout: `rc=${rc}`, stderr: '' }
        }

        const okMsg = await serviceAction(traceExec, 'smoke-svc', 'nginx.service', 'restart')
        push(
          '非 root 时自动加 sudo -n 前缀，服务名单引号包裹',
          sent.some((c) => c.includes("sudo -n systemctl restart 'nginx.service'")),
          sent[sent.length - 1]?.slice(0, 60) ?? ''
        )
        push('成功的回执写的是中文动作', okMsg.includes('已重启'), okMsg)

        const before = sent.length
        await serviceAction(traceExec, 'smoke-svc', 'cron.service', 'start')
        push(
          '权限判断结果按会话缓存（同一会话不再跑 id -u）',
          sent.filter((c) => c === 'id -u 2>/dev/null').length === 1,
          `${sent.length - before} 条新命令`
        )

        rc = '5'
        let failMsg = ''
        try {
          await serviceAction(traceExec, 'smoke-svc', 'ghost.service', 'start')
        } catch (err) {
          failMsg = err instanceof Error ? err.message : String(err)
        }
        push('退出码非 0 时把 systemctl 的原话抛出来', failMsg.includes('rc') || failMsg.length > 0, failMsg)

        const guardBefore = sent.length
        let nameErr = ''
        try {
          // 服务名会拼进 shell：带分号的必须在校验阶段就被拦住，一条命令都不许发
          await serviceAction(traceExec, 'smoke-svc', 'nginx.service; rm -rf /', 'stop')
        } catch (err) {
          nameErr = err instanceof Error ? err.message : String(err)
        }        push(
          '非法服务名在发命令之前就被拦住',
          nameErr.includes('非法') && sent.length === guardBefore,
          `${nameErr} / 多发 ${sent.length - guardBefore} 条`
        )

        /* ---- 远端脚本一律交给 /bin/sh，别让 csh / fish 去解析 ---- */
        const wrappedQuote = shWrap(`stat -c '%a' -- '/a b'`)
        push(
          '脚本包 /bin/sh -c，登录 shell 不是 sh 也能跑',
          shWrap('echo hi') === `/bin/sh -c 'echo hi'` &&
            wrappedQuote.startsWith("/bin/sh -c '") &&
            wrappedQuote.endsWith("'") &&
            wrappedQuote.includes(`'\\''`),
          wrappedQuote
        )
        push(
          'sudo -n 在授权密码后改写成 sudo -S（密码走 stdin）',
          withPassword("sudo -n systemctl start 'x.service'") === `sudo -S -p "" systemctl start 'x.service'` &&
            withPassword('export A=1; sudo -n true') === 'export A=1; sudo -S -p "" true' &&
            withPassword('echo sudo is fine') === 'echo sudo is fine',
          withPassword('export A=1; sudo -n true')
        )

        /* ---- 开机自启：enable / disable 与启动/停止是两件事 ---- */
        rc = '0'
        const bootBefore = sent.length
        const bootOn = await serviceAction(traceExec, 'smoke-svc', 'nginx.service', 'enable')
        const bootOff = await serviceAction(traceExec, 'smoke-svc', 'nginx.service', 'disable')
        const bootCmds = sent
          .slice(bootBefore)
          .filter((c) => c.includes('systemctl'))
          .map((c) => c.replace('sudo -n ', ''))
        push(
          '开机自启：enable / disable 走 systemctl，回执是中文',
          bootCmds[0]?.includes("systemctl enable 'nginx.service'") === true &&
            bootCmds[1]?.includes("systemctl disable 'nginx.service'") === true &&
            bootOn.includes('已设为开机自启') &&
            bootOff.includes('已取消开机自启'),
          bootCmds.map((c) => c.slice(0, 40)).join(' | ')
        )

        clearServiceState('smoke-svc')

        /* ---- 日志：解析 / 增量去重 / sudo 回退（都在进程内验，不碰生产机） ---- */
        const journalRaw = [
          '-- Logs begin at Tue 2026-11-25 10:00:00 CST, end at Thu 2026-11-26 16:20:40 CST. --',
          '2026-11-26T16:20:31+0800 host systemd[1]: Starting nginx...',
          '2026-11-26T16:20:31+0800 host nginx[812]: started',
          '2026-11-26T16:20:32+0800 host systemd[1]: Started nginx.',
          'Hint: You are currently not seeing messages from other users and the system.'
        ].join('\n')

        const parsedLog = parseJournal(journalRaw)
        push(
          '页眉不算日志，Hint 单独拎出来当提示',
          parsedLog.lines.length === 3 &&
            !parsedLog.lines.some((l) => l.startsWith('-- Logs begin')) &&
            parsedLog.hint.includes('not seeing messages'),
          `${parsedLog.lines.length} 行 / hint=${parsedLog.hint.slice(0, 36)}`
        )

        /*
         * `--since` 是闭区间：上一轮最后一秒会被重吐一遍。
         * 按时间戳 `>` 过滤会丢掉同一秒后来的行（高频服务一秒几十条），
         * 所以要按「那一秒已经收过几条」精确跳过。
         */
        const deltaLog = dropSeen(parsedLog.lines, '2026-11-26 16:20:31', 1)
        push(
          '增量按「同秒已收条数」去重，同秒后来的行不会丢',
          deltaLog.length === 2 && deltaLog[0].includes('nginx[812]'),
          `${deltaLog.length} 行`
        )

        const logSent: string[] = []
        const logExec = async (command: string) => {
          logSent.push(command)
          if (command === 'id -u 2>/dev/null') return { code: 0, stdout: '0\n', stderr: '' }
          return { code: 0, stdout: journalRaw, stderr: '' }
        }

        const firstLog = await serviceLogs(logExec, 'smoke-log', 'nginx.service', { lines: 300 })
        push(
          '首屏用 journalctl -u + short-iso + 行数上限',
          !!logSent[0] &&
            logSent[0].includes("journalctl -u 'nginx.service'") &&
            logSent[0].includes('--no-pager') &&
            logSent[0].includes('-o short-iso') &&
            logSent[0].includes('-n 300'),
          logSent[0]?.slice(0, 96) ?? ''
        )
        push(
          '游标停在最后一行的秒上，并记下那一秒有几条',
          firstLog.cursor === '2026-11-26 16:20:32' && firstLog.cursorCount === 1,
          `${firstLog.cursor} / ${firstLog.cursorCount} 条`
        )

        logSent.length = 0
        const nextLog = await serviceLogs(logExec, 'smoke-log', 'nginx.service', {
          lines: 300,
          since: '2026-11-26 16:20:31',
          skip: 1
        })
        push(
          '增量只带 --since，不再从头拉',
          !!logSent[0] && logSent[0].includes("--since '2026-11-26 16:20:31'"),
          logSent[0]?.slice(0, 96) ?? ''
        )
        push('增量结果里没有重复行', nextLog.lines.length === 2, `${nextLog.lines.length} 行`)

        const sudoSent: string[] = []
        const sudoLog = await serviceLogs(
          async (command: string) => {
            sudoSent.push(command)
            if (command === 'id -u 2>/dev/null') return { code: 0, stdout: '1001\n', stderr: '' }
            if (command.startsWith('sudo -n true')) return { code: 0, stdout: '', stderr: '' }
            if (command.startsWith('sudo -n journalctl')) {
              return {
                code: 0,
                stdout: '2026-11-26T10:00:00+0800 host systemd[1]: Started cron.',
                stderr: ''
              }
            }
            return {
              code: 0,
              stdout: 'Hint: You are currently not seeing messages from other users and the system.\n',
              stderr: ''
            }
          },
          'smoke-log2',
          'cron.service',
          { lines: 100 }
        )
        push(
          '普通账号读不到系统日志且配了免密 sudo 时自动重试',
          sudoLog.source === 'sudo' &&
            sudoLog.lines.length === 1 &&
            sudoSent.some((c) => c.startsWith("sudo -n journalctl -u 'cron.service'")),
          `${sudoLog.source} / ${sudoLog.lines.length} 行`
        )
        clearServiceState('smoke-log2')

        const noSudoLog = await serviceLogs(
          async (command: string) => {
            if (command === 'id -u 2>/dev/null') return { code: 0, stdout: '1001\n', stderr: '' }
            if (command.startsWith('sudo -n true')) {
              return { code: 1, stdout: 'sudo: a password is required', stderr: '' }
            }
            return {
              code: 0,
              stdout: 'Hint: You are currently not seeing messages from other users and the system.\n',
              stderr: ''
            }
          },
          'smoke-log3',
          'cron.service',
          { lines: 100 }
        )
        push(
          '没有免密 sudo 时说清「为什么只看到一部分」',
          noSudoLog.source === 'user' && noSudoLog.note.includes('免密 sudo'),
          noSudoLog.note.slice(0, 52)
        )
        clearServiceState('smoke-log3')

        const logGuardBefore = logSent.length
        let logNameErr = ''
        try {
          await serviceLogs(logExec, 'smoke-log', 'nginx.service; reboot', { lines: 100 })
        } catch (err) {
          logNameErr = err instanceof Error ? err.message : String(err)
        }
        push(
          '日志接口同样在发命令之前拦住非法服务名',
          logNameErr.includes('非法') && logSent.length === logGuardBefore,
          logNameErr || '没报错'
        )
        clearServiceState('smoke-log')

        /* ---------- 真机：连上去看界面（不点启停，别动生产服务） ---------- */
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )

        let hasSeg = false
        for (let i = 0; i < 22; i++) {
          hasSeg = (await js(
            `(() => {
              const b = [...document.querySelectorAll('.seg-btn')].find((x) => x.textContent.includes('系统服务'))
              return !!b && !b.disabled
            })()`
          )) as boolean
          if (hasSeg) break
          await wait(1000)
        }
        push('「系统服务」页签在「系统」后面且可点', hasSeg)

        if (hasSeg) {
          const order = (await js(
            `[...document.querySelectorAll('.seg-btn')].map((b) => b.textContent.trim())`
          )) as string[]
          const iSys = order.findIndex((t) => t.includes('系统') && !t.includes('服务'))
          const iSvc = order.findIndex((t) => t.includes('系统服务'))
          push('页签顺序：系统 → 系统服务', iSys >= 0 && iSvc === iSys + 1, order.join(' | '))

          await js(
            `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('系统服务'))?.click()`
          )
          for (let i = 0; i < 30; i++) {
            const n = (await js(`document.querySelectorAll('.svc .row').length`)) as number
            if (n > 5) break
            await wait(500)
          }

          const ui = (await js(`(() => {
            const rows = [...document.querySelectorAll('.svc .row')]
            const first = rows[0]
            return {
              rows: rows.length,
              names: rows.slice(0, 3).map((r) => (r.querySelector('.c-name')?.textContent || '').trim()),
              dots: document.querySelectorAll('.svc .row .dot').length,
              filters: [...document.querySelectorAll('.svc .fbtn')].map((b) => (b.textContent || '').replace(/\\s+/g, ' ').trim()),
              hasSearch: !!document.querySelector('.svc .kw input'),
              noSystemd: !!document.querySelector('.svc .state'),
              firstActs: first ? first.querySelectorAll('.act').length : 0,
              lastAct: (first?.querySelectorAll('.act') || [])[0]?.textContent?.trim() || '',
              cv: first ? getComputedStyle(first).contentVisibility : ''
            }
          })()`)) as {
            rows: number
            names: string[]
            dots: number
            filters: string[]
            hasSearch: boolean
            noSystemd: boolean
            firstActs: number
            lastAct: string
            cv: string
          }

          push('真机服务表有数据', ui.rows > 5, `${ui.rows} 行${ui.noSystemd ? '（系统页提示：没有 systemd）' : ''}`)
          push('服务名带 .service 后缀', ui.names.every((n) => n.endsWith('.service')), ui.names.join(' / '))
          push('每行都有状态点', ui.dots >= ui.rows, `${ui.dots} 个`)
          push(
            '五个筛选项都带数量',
            ui.filters.length === 5 && ui.filters.every((t) => /\d/.test(t)),
            ui.filters.join(' | ')
          )
          /*
           * 分类必须互不重叠、加起来正好是全部：数字对不上时用户会以为漏了服务。
           * 从界面上读四个数字回来算，不依赖内部的 counts 实现。
           */
          const nums = ui.filters.map((t) => Number(/(\d+)\s*$/.exec(t)?.[1] ?? NaN))
          push(
            '筛选分类加起来等于总数',
            nums.length === 5 &&
              nums.every((n) => Number.isFinite(n)) &&
              nums[1] + nums[2] + nums[3] + nums[4] === nums[0],
            `${nums.join('+')}`
          )
          push('有搜索框', ui.hasSearch)
          push('屏外行不参与排版绘制（content-visibility）', ui.cv === 'auto', ui.cv)

          /* 点了一行才有按钮：默认 opacity:0，不能一直铺在表格里 */
          const act = (await js(`(() => {
            const row = document.querySelector('.svc .row')
            const box = row?.querySelector('.c-act')
            if (!box) return null
            const before = getComputedStyle(box).opacity
            return { before, btns: box.querySelectorAll('button').length, labels: [...box.querySelectorAll('button')].map((b) => b.textContent.trim()) }
          })()`)) as { before: string; btns: number; labels: string[] } | null
          push(
            '动作按钮默认隐藏，悬停才出现',
            act?.before === '0' && act.btns >= 1,
            JSON.stringify(act)
          )
          push(
            '「运行中」的服务给的是停止/重启',
            !!act && act.labels.includes('重启') && act.labels.includes('停止'),
            act?.labels.join(' / ') ?? ''
          )

          /* ---- sudo 授权入口：非 root 机器的救命按钮；root 会话必须整颗藏掉 ---- */
          const sudoSid = (await js(
            `window.__store?.tabs.find((t) => t.sessionId)?.sessionId || ''`
          )) as string
          const sudoUid = sudoSid
            ? ((await js(
                `window.api.ssh.exec(${JSON.stringify(sudoSid)}, 'id -u').then((r) => r.stdout.trim()).catch(() => '')`
              )) as string)
            : ''
          const sudoIsRoot = sudoUid === '0'
          const hasSudoBtn = (await js(`!!document.querySelector('.sudo-btn')`)) === true
          if (sudoIsRoot) {
            // 天天登录 root 的机器上，这颗按钮就是噪音：点进去只有一句「当前账号就是 root」
            push('root 会话不显示「提权」按钮', !hasSudoBtn, `uid=${sudoUid} btn=${hasSudoBtn}`)
          } else {
            await js(`document.querySelector('.sudo-btn')?.click()`)
            await wait(500)
            const sudoUi = (await js(`(() => {
              const dlg = document.querySelector('.sudo-dialog')
              if (!dlg) return null
              return {
                input: !!dlg.querySelector('input[type=password]'),
                submit: [...dlg.querySelectorAll('button')].some((b) => b.textContent.trim() === '授权')
              }
            })()`)) as { input: boolean; submit: boolean } | null
            push(
              '非 root 机器有「提权」入口，弹窗能开且有密码框',
              hasSudoBtn && !!sudoUi?.input && !!sudoUi?.submit,
              JSON.stringify({ uid: sudoUid, hasSudoBtn, sudoUi })
            )
            // 空密码提交：必须在前端就拦住，别把空串发给远端去跑 sudo -v
            await js(
              `[...document.querySelectorAll('.sudo-dialog button')].find((b) => b.textContent.trim() === '授权')?.click()`
            )
            await wait(300)
            const sudoErr = (await js(
              `document.querySelector('.sudo-dialog .sd-err')?.textContent ?? ''`
            )) as string
            push('授权弹窗空密码给出提示', sudoErr.includes('请输入密码'), sudoErr)
            await shot('thshell-sudo.png')
            await js(`document.querySelector('.sudo-dialog .el-dialog__headerbtn')?.click()`)
            await wait(300)
          }

          /*
           * 悬停显形的验证必须走真实鼠标输入。
           * CSS :hover 不会被 dispatchEvent 造出来的合成事件触发，
           * 用合成事件去测只会拿到 opacity:0 然后误判成"按钮没做出来"。
           */
          const hoverBox = (await js(`(() => {
            const row = document.querySelector('.svc .row')
            const btn = row?.querySelector('.c-act button')
            if (!row || !btn) return null
            const r = btn.getBoundingClientRect()
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
          })()`)) as { x: number; y: number } | null
          if (hoverBox) {
            mainWindow!.webContents.sendInputEvent({
              type: 'mouseMove',
              x: hoverBox.x,
              y: hoverBox.y
            })
            await wait(350)
            const hoverOpacity = (await js(
              `getComputedStyle(document.querySelector('.svc .row .c-act')).opacity`
            )) as string
            push('鼠标移到行上，操作按钮显形', hoverOpacity === '1', `opacity=${hoverOpacity}`)
            await shot('thshell-services-hover.png')
            // 移开，别让后面的截图带着一排按钮
            mainWindow!.webContents.sendInputEvent({
              type: 'mouseMove',
              x: Math.round(hoverBox.x / 3),
              y: 6
            })
            await wait(250)
          } else {
            push('鼠标移到行上，操作按钮显形', false, '没找到按钮')
          }

          /* 筛选：点「失败」后剩下的行状态必须全是失败 */
          const filtered = (await js(`(async () => {
            const pick = (t) => [...document.querySelectorAll('.svc .fbtn')].find((b) => b.textContent.includes(t))
            pick('失败')?.click()
            await new Promise((r) => setTimeout(r, 300))
            const rows = [...document.querySelectorAll('.svc .row')]
            const texts = rows.map((r) => (r.querySelector('.st')?.textContent || '').trim())
            const empty = !!document.querySelector('.svc .empty')
            // 「未运行」那一项的数量必须和列表实际行数一致（分类不能重叠也不能漏）
            const chip = Number(/(\\d+)\\s*$/.exec(pick('未运行')?.textContent || '')?.[1] ?? -1)
            pick('未运行')?.click()
            await new Promise((r) => setTimeout(r, 300))
            const stoppedRows = document.querySelectorAll('.svc .row').length
            // 「未加载」里的每一行状态都必须写「未加载」
            pick('未加载')?.click()
            await new Promise((r) => setTimeout(r, 300))
            const idleRows = [...document.querySelectorAll('.svc .row')]
            const idleTexts = idleRows.map((r) => (r.querySelector('.st')?.textContent || '').trim())
            pick('全部')?.click()
            await new Promise((r) => setTimeout(r, 300))
            return {
              n: rows.length,
              bad: texts.filter((t) => t !== '失败').length,
              empty,
              chip,
              stoppedRows,
              idleN: idleRows.length,
              idleBad: idleTexts.filter((t) => t !== '未加载').length,
              back: document.querySelectorAll('.svc .row').length
            }
          })()`)) as {
            n: number
            bad: number
            empty: boolean
            chip: number
            stoppedRows: number
            idleN: number
            idleBad: number
            back: number
          }
          push(
            '按「失败」筛选后只剩失败的服务，切回全部能恢复',
            filtered.bad === 0 && (filtered.n === 0 ? filtered.empty : true) && filtered.back > 5,
            JSON.stringify(filtered)
          )
          push(
            '「未运行」的条目数和筛选按钮上的数字一致',
            filtered.chip === filtered.stoppedRows,
            `${filtered.stoppedRows} 行 / 标签写 ${filtered.chip}`
          )
          push(
            '「未加载」里的行状态全部写「未加载」（不谎报成已停止）',
            filtered.idleBad === 0,
            `${filtered.idleN} 行`
          )

          /* 搜索：不存在的服务名 → 空态；清空 → 复原 */
          const searched = (await js(`(async () => {
            const el = document.querySelector('.svc .kw input')
            if (!el) return null
            const set = (v) => {
              el.value = v
              el.dispatchEvent(new Event('input', { bubbles: true }))
            }
            set('zzz-no-such-service-zzz')
            await new Promise((r) => setTimeout(r, 300))
            const zero = document.querySelectorAll('.svc .row').length
            const empty = (document.querySelector('.svc .empty')?.textContent || '').trim()
            set('')
            await new Promise((r) => setTimeout(r, 300))
            return { zero, empty, back: document.querySelectorAll('.svc .row').length }
          })()`)) as { zero: number; empty: string; back: number } | null
          push(
            '搜索能过滤且清空后恢复',
            !!searched && searched.zero === 0 && searched.empty.includes('zzz') && searched.back > 5,
            JSON.stringify(searched)
          )

          /* 开机自启：enabled / disabled 渲染成开关，static / indirect / masked 只能是标签 ——
           * 后几种 enable 会直接报错，给个能拨的开关等于骗人。 */
          const bootCells = (await js(`(() => {
            const rows = [...document.querySelectorAll('.svc .row')]
            const withSw = rows.filter((r) => r.querySelector('.c-boot .el-switch'))
            const withTag = rows.filter((r) => !r.querySelector('.c-boot .el-switch') && r.querySelector('.c-boot .boot'))
            return {
              switches: withSw.length,
              tags: withTag.length,
              tagTexts: [...new Set(withTag.map((r) => (r.querySelector('.boot')?.textContent || '').trim()))],
              // 开关得是活的：真正的 checkbox 带 role/aria-checked，且没被禁用
              live: withSw.filter((r) => {
                const el = r.querySelector('.el-switch')
                const input = el?.querySelector('.el-switch__input')
                return (
                  !!input?.getAttribute('aria-checked') &&
                  !el?.classList.contains('is-disabled')
                )
              }).length
            }
          })()`)) as {
            switches: number
            tags: number
            tagTexts: string[]
            live: number
          }
          // 标签只该出现在「本来就没有独立开关」的状态上
          const tagOk = bootCells.tagTexts.every((t) =>
            ['被依赖', '已屏蔽', '生成', '—', '临时启用'].includes(t)
          )
          push(
            '开机自启列：能切的用开关，不能切的用标签',
            bootCells.switches > 0 && bootCells.live === bootCells.switches && bootCells.tags > 0 && tagOk,
            JSON.stringify(bootCells)
          )

          /* 拨一下再取消：确认框必须出现，取消后开关要回弹 ——
           * 只验到「弹框 + 撤销」，不真发 enable/disable，冒烟不能改这台机器的开机配置 */
          const beforeClick = (await js(`(() => {
            const row = [...document.querySelectorAll('.svc .row')].find((r) => {
              const el = r.querySelector('.c-boot .el-switch')
              return el && !el.classList.contains('is-disabled')
            })
            const el = row?.querySelector('.c-boot .el-switch')
            if (!el) return null
            window.__bootName = (row.querySelector('.c-name')?.textContent || '').trim()
            el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
            return { name: window.__bootName, checked: el.classList.contains('is-checked') }
          })()`)) as { name: string; checked: boolean } | null
          await wait(600)
          const confirmBox = (await js(`(() => {
            const m = document.querySelector('.el-message-box')
            if (!m) return null
            const btns = [...m.querySelectorAll('.el-message-box__btns .el-button')]
            return {
              title: (m.querySelector('.el-message-box__title')?.textContent || '').trim(),
              msg: (m.querySelector('.el-message-box__message')?.textContent || '').trim(),
              buttons: btns.map((b) => (b.textContent || '').trim())
            }
          })()`)) as { title: string; msg: string; buttons: string[] } | null
          // 取消 = cancelButtonText「取消」那颗，别点错成会真执行的确认键
          await js(`(() => {
            const m = document.querySelector('.el-message-box')
            const b = [...(m?.querySelectorAll('.el-message-box__btns .el-button') || [])].find(
              (x) => (x.textContent || '').trim() === '取消'
            )
            b?.click()
          })()`)
          await wait(500)
          const afterCancel = (await js(`(() => {
            const row = [...document.querySelectorAll('.svc .row')].find(
              (r) => (r.querySelector('.c-name')?.textContent || '').trim() === window.__bootName
            )
            const el = row?.querySelector('.c-boot .el-switch')
            // MessageBox 关掉后节点仍然留在 body 里（v-show），所以不能只用 querySelector 判空，
            // 要看外层 overlay 是不是真的 display:none
            const mask = document.querySelector('.el-overlay.is-message-box')
            return {
              checked: !!el?.classList.contains('is-checked'),
              boxGone: !mask || getComputedStyle(mask).display === 'none'
            }
          })()`)) as { checked: boolean; boxGone: boolean } | null
          push(
            '拨开关会先问一句，取消后状态不变',
            !!beforeClick &&
              !!confirmBox &&
              /开机自启/.test(confirmBox.title) &&
              confirmBox.msg.includes(beforeClick.name) &&
              confirmBox.buttons.includes('取消') &&
              !!afterCancel &&
              afterCancel.boxGone &&
              afterCancel.checked === beforeClick.checked,
            JSON.stringify({ beforeClick, confirmBox, afterCancel })
          )

          await wait(300)
          await shot('thshell-services.png')

          /* ---------- 日志浮层：打开 → 有内容 → 可选中 → 关掉 ----------
           * 点哪个服务不确定这台机器哪个有日志，按 ssh → cron → 第一行的顺序试。
           * 只读操作，随便点没有副作用。 */
          const openLogOf = async (name: string) => {
            await js(`(() => {
              const rows = [...document.querySelectorAll('.svc .row')]
              const target = rows.find(
                (r) => (r.querySelector('.c-name')?.textContent || '').trim() === ${JSON.stringify(name)}
              ) || rows[0]
              target?.querySelector('.act.log')?.click()
              return (target?.querySelector('.c-name')?.textContent || '').trim()
            })()`)
            let state: { n: number; empty: boolean } | null = null
            for (let i = 0; i < 12; i++) {
              await wait(600)
              state = (await js(`(() => {
                const box = document.querySelector('.svc .lg')
                if (!box) return null
                return {
                  n: box.querySelectorAll('.ln').length,
                  empty: !!(box.querySelector('.lg-state') && !box.querySelector('.lg-state.bad'))
                }
              })()`)) as { n: number; empty: boolean } | null
              if (state && (state.n > 0 || state.empty)) return state
            }
            return null
          }

          let logProbe: { n: number; empty: boolean } | null = null
          let logName = ''
          for (const cand of ['ssh.service', 'cron.service', '']) {
            const got = await openLogOf(cand)
            if (got && got.n > 0) {
              logProbe = got
              break
            }
            // 没翻出日志就关掉换下一个，面板开着会挡住表格
            await js(`document.querySelector('.svc .lg-x')?.click()`)
            await wait(250)
          }
          push(
            '点「日志」能翻出对应服务的 journalctl 输出',
            !!logProbe && logProbe.n > 0,
            `${logProbe?.n ?? 0} 行${logProbe?.n ? '' : '（候选都没有日志）'}`
          )

          const logUi = (await js(`(() => {
            const box = document.querySelector('.svc .lg')
            if (!box) return null
            return {
              title: (box.querySelector('.lg-title')?.textContent || '').trim(),
              cmd: (box.querySelector('.lg-cmd')?.textContent || '').trim(),
              stamps: [...box.querySelectorAll('.ln .ts')].slice(0, 3).map((s) => (s.textContent || '').trim()),
              selectable: getComputedStyle(box.querySelector('.lg-body')).userSelect,
              live: !!box.querySelector('.el-checkbox input')?.checked,
              meta: (box.querySelector('.lg-meta')?.textContent || '').trim()
            }
          })()`)) as {
            title: string
            cmd: string
            stamps: string[]
            selectable: string
            live: boolean
            meta: string
          } | null
          push(
            '面板标题和命令行都是同一个服务',
            !!logUi && logUi.cmd.includes(`journalctl -u ${logUi.title}`),
            logUi ? `${logUi.title} / ${logUi.cmd}` : ''
          )
          push(
            'journalctl short-iso 的时间戳拆出来单独一层',
            !!logUi && logUi.stamps.length > 0 && logUi.stamps.every((s) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)),
            logUi?.stamps.join(' | ') ?? ''
          )
          push('日志正文可以选中（user-select:text）', logUi?.selectable === 'text', logUi?.selectable ?? '')
          push('实时跟随默认打开', !!logUi?.live, logUi?.meta ?? '')
          await shot('thshell-services-log.png')

          /*
           * 面板开着时直接点另一个服务的「日志」：浮层必须整个换成新服务的日志。
           * 这里吃过亏 —— 组件没挂 key 时 props 换了 state 还留着，
           * 标题写新服务、内容还是上一个的，用户一眼就看出"日志串了"。
           */
          const before2 = (await js(
            `(document.querySelector('.svc .lg .lg-title')?.textContent || '').trim()`
          )) as string
          const after2 = (await js(`(async () => {
            const rows = [...document.querySelectorAll('.svc .row')]
            const other = rows.find(
              (r) => (r.querySelector('.c-name')?.textContent || '').trim() !== ${JSON.stringify(before2)} &&
                r.querySelector('.act.log')
            )
            const name = (other?.querySelector('.c-name')?.textContent || '').trim()
            other?.querySelector('.act.log')?.click()
            await new Promise((res) => setTimeout(res, 1200))
            const box = document.querySelector('.svc .lg')
            return {
              name,
              title: (box?.querySelector('.lg-title')?.textContent || '').trim(),
              cmd: (box?.querySelector('.lg-cmd')?.textContent || '').trim(),
              n: box ? box.querySelectorAll('.ln').length : -1
            }
          })()`)) as { name: string; title: string; cmd: string; n: number }
          push(
            '开着 A 的日志点 B，浮层整个换成 B 的日志',
            !!after2 &&
              after2.name !== before2 &&
              after2.title === after2.name &&
              after2.cmd.includes(`journalctl -u ${after2.name}`) &&
              after2.n > 0,
            `${before2} → ${after2?.title ?? '没变化'} · ${after2?.n ?? 0} 行`
          )

          // 关掉后面板必须消失、表格还在 —— 浮层不能把服务表吞了
          await js(`document.querySelector('.svc .lg-x')?.click()`)
          await wait(300)
          push(
            '关掉日志面板后表格还在',
            (await js(
              `!document.querySelector('.svc .lg') && document.querySelectorAll('.svc .row').length > 5`
            )) as boolean,
            ''
          )

          /* 顺带把「启动」按钮长什么样也留一张：未运行的服务才会有它 */
          const started = (await js(`(async () => {
            const stopped = [...document.querySelectorAll('.svc .fbtn')].find((b) => b.textContent.includes('未运行'))
            stopped?.click()
            await new Promise((r) => setTimeout(r, 300))
            const labels = [...document.querySelectorAll('.svc .row .act')].map((b) => b.textContent.trim())
            return { n: document.querySelectorAll('.svc .row').length, labels: [...new Set(labels)] }
          })()`)) as { n: number; labels: string[] }
          push(
            '未运行的服务给的是「启动」',
            started.labels.includes('启动'),
            `${started.n} 行 · ${started.labels.join(' / ')}`
          )
          await shot('thshell-services-stopped.png')
        }

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ': ' + detail : ''}`)
        }
        console.log(`[smoke] services ${failed ? failed + ' 项失败' : '全部通过'}`)

        finish()
        return
      }


      // metrics 模式：拿一段真实格式的 /proc 输出喂给采集器，验证解析。
      // 这类"整段输出拼接 + split 取值"的代码最容易静默解析成 0，
      // 界面上只表现为「0 / 0 GB」，不报错，所以必须有一条固定的回归用例。
      if (mode === 'metrics') {
        const canned = [
          'cpu  120000 400 30000 900000 2000 0 800 0 0 0',
          '@@MEM@@',
          'MemTotal:       16333868 kB',
          'MemFree:          234567 kB',
          'MemAvailable:    8765432 kB',
          'Buffers:          123456 kB',
          'Cached:          4567890 kB',
          'SwapTotal:       8388604 kB',
          'SwapFree:        1048576 kB',
          '@@NET@@',
          'Inter-|   Receive                          |  Transmit',
          ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
          '    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0',
          '  eth0: 500000 500 0 0 0 0 0 0 250000 400 0 0 0 0 0 0',
          '@@LOAD@@',
          '0.52 0.41 0.38 2/345 6789',
          '@@UP@@',
          '123456.78 987654.32',
          '@@DISK@@',
          '/dev/vda1      41152736  12345678  26708058  32% /',
          '@@PS@@',
          '187'
        ].join('\n')

        clearMetricsState('smoke-metrics')
        const fakeExec = async () => ({ code: 0, stdout: canned, stderr: '' })
        const first = await collectMetrics('smoke-metrics', fakeExec)
        const second = await collectMetrics('smoke-metrics', fakeExec)

        const checks: [string, boolean, string][] = [
          ['内存总量', first?.memTotal === 15951, `${first?.memTotal} MB（期望 15951）`],
          ['内存已用', first?.memUsed === 7391, `${first?.memUsed} MB（期望 7391）`],
          ['Swap 总量', first?.swapTotal === 8192, `${first?.swapTotal} MB（期望 8192）`],
          ['磁盘总量', first?.diskTotal === 40188, `${first?.diskTotal} MB（期望 40188）`],
          ['磁盘已用', first?.diskUsed === 12056, `${first?.diskUsed} MB（期望 12056）`],
          ['运行时长', first?.uptime === 123457, `${first?.uptime}s（期望 123457）`],
          ['进程数', first?.processes === 187, `${first?.processes}（期望 187）`],
          ['负载 1 分钟', first?.load1 === 0.52, `${first?.load1}（期望 0.52）`],
          ['网络不计 lo', second?.netRx === 0, `rx=${second?.netRx} KB/s（同段数据应差 0）`]
        ]
        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`)
        }
        console.log(`[smoke] metrics ${failed ? failed + ' 项失败' : '全部通过'}`)
        clearMetricsState('smoke-metrics')

        finish()
        return
      }

      // tips 模式：逐个把指针移到文件管理里的图标按钮上，记录能不能弹出提示。
      // 提示是"有就有、没有也不会报错"的东西，靠肉眼一个个试太容易漏，
      // 干脆遍历一遍把"无提示"的点名出来。
      if (mode === 'tips') {
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(3000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(1800)

        // 窗口没拿到焦点时，sendInputEvent 的鼠标移动不一定被算作悬停，
        // 前几项会连着"无提示"（假失败）。先激活窗口再热一下指针。
        mainWindow!.focus()
        mainWindow!.webContents.sendInputEvent({ type: 'mouseMove', x: 600, y: 400 })
        await wait(400)

        // [名称, 栏序号, 选择器, 同选择器内的序号]
        const targets: [string, number, string, number][] = [          ['本地·上一级', 0, '.pane-bar .ic', 0],
          ['本地·打开目录', 0, '.pane-bar .ic', 1],
          ['本地·刷新', 0, '.pane-bar .ic', 2],
          ['远程·上一级', 1, '.pane-bar .ic', 0],
          ['远程·刷新', 1, '.pane-bar .ic', 1],
          ['本地·新建文件夹', 0, '.pane-foot .el-button', 0],
          ['本地·重命名', 0, '.pane-foot .el-button', 1],
          ['本地·删除', 0, '.pane-foot .el-button', 2],
          ['远程·新建文件夹', 1, '.pane-foot .el-button', 0],
          ['远程·删除', 1, '.pane-foot .el-button', 2],
          ['远程·编辑', 1, '.pane-foot .el-button', 3]
        ]

        let missing = 0
        for (const [name, paneIdx, selector, idx] of targets) {
          const expr = `(document.querySelectorAll('.fm .pane')[${paneIdx}] || {querySelectorAll: () => []})
                          .querySelectorAll(${JSON.stringify(selector)})[${idx}]`

          /**
           * 触发方式用合成的 mouseenter，而不是移动真指针。
           * 真指针依赖窗口焦点，冒烟实例常常不在前台，头几项会"无提示"（假失败）；
           * 而 el-tooltip 监听的是 mouseenter 事件本身，合成事件一样能展开。
           * （注意：CSS :hover 不认合成事件，所以"悬停底色"那条验证仍必须用真指针。）
           */
          const enter = () =>
            js(`(() => { const el = ${expr}; if (!el) return ''; el.dispatchEvent(new MouseEvent('mouseenter')); return 'ok' })()`)

          /**
           * 直接问"这个按钮"自己的提示，而不是在 body 里猜。
           * el-tooltip 展开时会给触发器写上 aria-describedby 指向自己的 popper，
           * 用这条关系取文案是确定的；按坐标猜"最近的气泡"会被还没关干净的
           * 上一个气泡骗到（出现过「刷新: 上一级」这种假通过）。
           */
          const readTip = () =>
            js(
              `(() => {
                 const el = ${expr}
                 if (!el) return ''
                 const id = el.getAttribute('aria-describedby')
                 if (!id) return ''
                 const tip = document.getElementById(id)
                 if (!tip) return ''
                 const r = tip.getBoundingClientRect()
                 if (!r.width || getComputedStyle(tip).visibility === 'hidden') return ''
                 return tip.textContent.trim()
               })()`
            )

          const leave = () => js(`(() => { const el = ${expr}; el && el.dispatchEvent(new MouseEvent('mouseleave')); return 'ok' })()`)

          if ((await enter()) !== 'ok') {
            console.log(`[smoke] SKIP ${name}: 找不到元素`)
            continue
          }
          // show-after 是 400ms，但相邻两个提示之间有开关动画，偶尔会慢半拍。
          // 轮询到出现为止（最多约 2.4s），比写死一个 wait 稳。
          let text = ''
          for (let i = 0; i < 8 && !text; i += 1) {
            await wait(300)
            text = ((await readTip()) as string) || ''
          }
          await leave()
          await wait(400)

          const ok = !!text
          if (!ok) missing += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'MISS'} ${name}: ${text || '无提示'}`)
        }
        console.log(`[smoke] tips ${missing ? missing + ' 处缺提示' : '全部有提示'}`)

        // 截图前把"刷新"的提示展开，留一张带气泡的图给人看
        await js(
          `(() => {
             const pane = document.querySelectorAll('.fm .pane')[1]
             const el = pane ? pane.querySelectorAll('.pane-bar .ic')[1] : null
             if (el) el.dispatchEvent(new MouseEvent('mouseenter'))
             return 'ok'
           })()`
        )
        await wait(900)

        await shot('thshell-tips.png')
        finish()
        return
      }

      // icons 模式：把各处图标的实际字号量出来。
      // "这个图标太大/太小"被反馈过三次了，靠截图目测永远说不清 ——
      // 直接把 computed fontSize 和 svg 的实际像素框打出来，比一句"看起来不对"有用。
      if (mode === 'icons') {
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(4000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(1800)

        const picked = (await js(`(() => {
          const box = (el) => {
            if (!el) return null
            const svg = el.tagName.toLowerCase() === 'svg' ? el : el.querySelector('svg')
            const r = (svg || el).getBoundingClientRect()
            return {
              fontSize: getComputedStyle(el).fontSize,
              w: Math.round(r.width),
              h: Math.round(r.height)
            }
          }
          return {
            tabs: box(document.querySelector('.seg-btn .el-icon')),
            pathBar: box(document.querySelector('.pane-bar .ic')),
            foot: box(document.querySelector('.pane-foot .el-button .el-icon')),
            footBtn: box(document.querySelector('.pane-foot .el-button')),
            link: box(document.querySelector('.connect-btn'))
          }
        })()`)) as Record<string, { fontSize: string; w: number; h: number } | null>

        let failed = 0
        for (const [name, v] of Object.entries(picked)) {
          console.log(`[smoke] ${name}: font=${v?.fontSize ?? '无'} 框=${v ? v.w + '×' + v.h : '无'}`)
        }
        // 用户的要求很具体：路径栏和底栏的图标要跟页签图标一样大
        const want = picked.tabs?.fontSize
        const same = (k: string) => !!want && picked[k]?.fontSize === want && (picked[k]?.w ?? 0) > 0
        for (const [label, key] of [
          ['路径栏图标与页签一致', 'pathBar'],
          ['底栏图标与页签一致', 'foot']
        ] as const) {
          const ok = same(key)
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${label}：${picked[key]?.fontSize ?? '无'}`)
        }
        console.log(`[smoke] icons ${failed ? failed + ' 项不一致' : '全部一致'}`)

        await shot('thshell-icons.png')
        finish()
        return
      }

      // quick 模式：终端底部的快捷命令栏 + 全部命令浮层。
      // 这类"工具条"的价值全在能不能找到东西，所以要同时验：数量、每条是否带说明、
      // 浮层有没有顶出窗格、fill 类命令是不是真的只写进提示符不回车。
      /**
       * local 模式：本地终端。
       *
       * 这条链路和 SSH 完全无关，专盯着 node-pty / ConPTY 那一层：
       * 真起了 shell 没有、字节双向通不通、本地特有的几个界面分支对不对。
       * 不需要任何服务器，所以在哪台机器上都能跑。
       */
      if (mode === 'local') {
        await wait(1500)

        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])

        /** 当前可见终端里最后 n 行非空文本 */
        const lastRows = async (n: number) =>
          (await js(`(() => {
            const pane = [...document.querySelectorAll('.session-pane')]
              .filter((p) => p.getBoundingClientRect().width > 0).pop()
            if (!pane) return []
            const rows = [...pane.querySelectorAll('.xterm-rows > div')]
              .map((d) => (d.textContent || '').replace(/\\u00a0/g, ' ').trimEnd())
              .filter((r) => r.trim())
            return rows.slice(-${n})
          })()`)) as string[]

        const tabTitles = async () =>
          (await js(
            `[...document.querySelectorAll('.tab-title')].map((t) => t.textContent.trim())`
          )) as string[]


        // 1. 按钮存在，且在「新建连接」左边（用户明确要求的位置）
        const layout = (await js(`(() => {
          const btns = [...document.querySelectorAll('.actions .el-button')]
          const local = btns.find((b) => b.textContent.includes('终端'))
          const remote = btns.find((b) => b.textContent.includes('新建连接'))
          if (!local || !remote) return { found: false }
          return {
            found: true,
            localLeft: Math.round(local.getBoundingClientRect().left),
            remoteLeft: Math.round(remote.getBoundingClientRect().left)
          }
        })()`)) as { found: boolean; localLeft?: number; remoteLeft?: number }
        push('标题栏有「终端」按钮', layout.found)
        if (layout.found) {
          push(
            '「终端」排在「新建连接」左边',
            (layout.localLeft ?? 0) < (layout.remoteLeft ?? 0),
            `${layout.localLeft} < ${layout.remoteLeft}`
          )
        }

        // 2. 点开一个本地终端
        const clickLocal = `[...document.querySelectorAll('.actions .el-button')]
          .find((b) => b.textContent.includes('终端'))?.click()`
        await js(clickLocal)
        /**
         * 派发一次 resize：新页签是插入的，xterm 的 FitAddon 依赖容器尺寸，
         * 偶尔拿到的是"插入前"的 0 宽，行就不渲染 —— 表现成"页签有了但终端是空的"。
         * 这一下不改变产品行为，只是让冒烟里的首次 fit 一定发生。
         */
        await wait(700)
        await js(`window.dispatchEvent(new Event('resize'))`)

        /**
         * 分两段等：先等页签出现（证明点击生效），再等提示符（证明 shell 真起来了）。
         * 合成一个"15 秒没提示符"的话，分不清是没点开、没 spawn 出来、还是输出没画到 DOM ——
         * 这三种原因排查方向完全不同。
         */
        let tabOpened = false
        for (let i = 0; i < 16; i += 1) {
          await wait(250)
          if ((await tabTitles()).some((t) => t.includes('本地终端'))) {
            tabOpened = true
            break
          }
        }
        push('点开后立刻出现「本地终端」页签', tabOpened, (await tabTitles()).join(' | '))

        // 拿 sessionId：从 store 里读，和 xterm 有没有渲染无关
        let sid = ''
        for (let i = 0; i < 20; i += 1) {
          await wait(250)
          sid = (await js(`(() => {
            const t = window.__store.tabs.filter((x) => x.kind === 'local').pop()
            return t ? t.sessionId : ''
          })()`)) as string
          if (sid) break
        }
        push('主进程给出了本地 sessionId', !!sid, sid ? sid.slice(0, 8) : '空')

        /**
         * "shell 活没活"看主进程侧的字节数：这是硬证据，跟窗口焦点、xterm 有没有
         * 把字符画进 DOM 全不相干。之前拿 DOM 行做判据，跑连组时偶尔会红 ——
         * 红的是"渲染时机"，不是 shell。
         */
        let shellAlive = false
        for (let i = 0; i < 40; i += 1) {
          await wait(250)
          if (sid && localShell.bytesOf(sid) > 0) {
            shellAlive = true
            break
          }
        }
        push(
          '本地 shell 真的活着（有输出字节）',
          shellAlive,
          sid ? `${localShell.bytesOf(sid)} 字节` : '没拿到 sessionId'
        )

        // 界面这一层单独一条：主进程有输出但 xterm 没画出来，是另一个性质的问题
        let painted = false
        for (let i = 0; i < 20; i += 1) {
          await wait(300)
          if ((await lastRows(3)).length > 0) {
            painted = true
            break
          }
        }
        push('提示符画到了界面上', painted, painted ? '' : '主进程有输出，但 xterm 里没有文本行')

        if (!shellAlive) {
          for (const [name, ok, detail] of checks)
            console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
          console.log('[smoke] local shell 没起来，后面的断言跳过')
          finish()
          return
        }

        /**
         * 0. 浅色主题下的 ANSI 配色必须还看得见。
         *
         * PowerShell 的 PSReadLine 用标准 16 色画语法高亮：命令名 93(brightYellow)、
         * 裸参数 37(white)、行内预测 97(brightWhite)。这三档原来是照深色底配的浅色，
         * 搬到白底上对比度只有 1~2:1 —— 表现就是"cd D: 里的 D: 怎么这么浅"。
         * 这里按 WCAG 算对比度，低于标准就不放过。
         */
        for (let i = 0; i < 20; i += 1) {
          if (await js(`!!window.__termTheme`)) break
          await wait(150)
        }
        const prevTheme = (await js(`window.__store.config.settings.theme`)) as string
        await js(`window.__store.config.settings.theme = 'light'`)
        await wait(600)

        const ratio = (await js(`(() => {
          const t = window.__termTheme
          if (!t) return null
          const lum = (hex) => {
            const n = parseInt(String(hex).slice(1), 16)
            return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
              .map((v) => {
                const s = v / 255
                return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
              })
              .reduce((a, v, k) => a + v * [0.2126, 0.7152, 0.0722][k], 0)
          }
          const cr = (a, b) => {
            const l1 = lum(a)
            const l2 = lum(b)
            return +(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2))
          }
          const bg = t.background
          return {
            bg,
            white: cr(t.white, bg),
            brightWhite: cr(t.brightWhite, bg),
            brightYellow: cr(t.brightYellow, bg),
            bright: ['brightRed', 'brightGreen', 'brightBlue', 'brightMagenta', 'brightCyan'].map(
              (k) => cr(t[k], bg)
            )
          }
        })()`)) as
          | { bg: string; white: number; brightWhite: number; brightYellow: number; bright: number[] }
          | null

        push(
          '浅色主题下 ANSI 白（37）在白底上读得清',
          !!ratio && ratio.white >= 4.5,
          ratio
            ? `${ratio.white}:1（背景 ${ratio.bg}）`
            : `没拿到配色 · ${JSON.stringify(
                await js(
                  `({ hasTheme: !!window.__termTheme, hasXterm: !!document.querySelector('.xterm'), theme: window.__store?.config?.settings?.theme })`
                )
              )}`
        )
        push(
          '浅色主题下命令名（93）读得清',
          !!ratio && ratio.brightYellow >= 4.5,
          ratio ? `${ratio.brightYellow}:1` : ''
        )
        push(
          '浅色主题下行内预测（97）读得清',
          !!ratio && ratio.brightWhite >= 3,
          ratio ? `${ratio.brightWhite}:1` : ''
        )
        push(
          '浅色主题下整套 bright 不糊进背景',
          !!ratio && ratio.bright.every((v) => v >= 3),
          ratio ? ratio.bright.map((v) => v + ':1').join(' / ') : ''
        )

        // 留一张浅色主题的实拍：敲 `cd D:`（不回车），让 PSReadLine 把语法高亮画出来，
        // 一眼就能看出 37 号色那截现在读不读得清
        await js(`window.api.shell.write(${JSON.stringify(sid)}, 'cd D:')`)
        await wait(600)
        await shot('thshell-local-light.png')
        // Ctrl+U 清掉这一行，别把后面的光标/尺寸断言搅了
        await js(`window.api.shell.write(${JSON.stringify(sid)}, '\\u0015')`)
        await wait(300)

        // 验完改回去，别把后面的截图变成浅色主题
        await js(`window.__store.config.settings.theme = ${JSON.stringify(prevTheme)}`)
        await wait(400)

        // 3. 本地终端不该带 SSH 的那几件套；但要有「终端 + Docker」两页的切换条
        const paneStats = (await js(`(() => {
          const panes = [...document.querySelectorAll('.session-pane')]
            .filter((p) => p.getBoundingClientRect().width > 0)
          const pane = panes[panes.length - 1]
          if (!pane) return { quick: -1, seg: -1, segBtns: [], status: '' }
          return {
            quick: pane.querySelectorAll('.quick-bar').length,
            seg: pane.querySelectorAll('.pane-head .seg').length,
            segBtns: [...pane.querySelectorAll('.pane-head .seg .seg-btn')]
              .map((b) => b.textContent.replace(/\\s+/g, ' ').trim()),
            status: (pane.querySelector('.status-text')?.textContent || '').trim()
          }
        })()`)) as { quick: number; seg: number; segBtns: string[]; status: string }
        push('本地终端不显示快捷命令栏', paneStats.quick === 0, `找到 ${paneStats.quick} 条`)
        push('本地终端切换条只有「终端 + Docker」两页',
          paneStats.seg === 1 && paneStats.segBtns.length === 2 &&
            paneStats.segBtns[0].includes('终端') && paneStats.segBtns[1].includes('Docker'),
          `${paneStats.seg} 条 / ${JSON.stringify(paneStats.segBtns)}`)
        push('状态显示「本地」', paneStats.status === '本地', paneStats.status || '空')

        // 本地 Docker 通道：用本地 sessionId 调 docker:probe，走的是 local-exec 而非 SSH。
        // 不假设机器一定装了 Docker —— 只要通道返回结构完整的探测结果（available 是布尔），
        // 就证明 POSIX 命令在本地真的跑通了、且没有去连不存在的 SSH 会话。
        const localProbe = await js(
          `window.api.docker.probe(${JSON.stringify(sid)}).then(r => ({ ok: true, available: r.available, hasVersion: typeof r.version === 'string' })).catch(e => ({ ok: false, err: String(e) }))`
        ) as { ok: boolean; available?: boolean; hasVersion?: boolean; err?: string }
        push('本地 Docker 命令通道可用（docker:probe 走本机 shell）',
          localProbe.ok && typeof localProbe.available === 'boolean' && localProbe.hasVersion === true,
          localProbe.ok ? `available=${localProbe.available}` : (localProbe.err || '').slice(0, 80))

        // 4. 双向通：往 PTY 写一条命令，看它原样回显并执行。
        //
        //    这里**不用** sendInputEvent 合成按键：那条路依赖窗口有焦点，
        //    连续跑几组冒烟时焦点常被前一个进程抢走，输入直接丢半截 ——
        //    表现成"命令没执行"，很容易被当成 PTY 的锅。
        //    改成走真实 IPC 写字节：xterm → IPC → PTY 的上行只差
        //    xterm 自己的键盘绑定（那部分由 xterm 保证），下行整条链都是真的。
        //    sessionId 用上面从 store 取到的那个，不再重复读 DOM。
        const runInShell = async (command: string) => {
          await js(
            `window.api.shell.write(${JSON.stringify(sid)}, ${JSON.stringify(command + '\r')})`
          )
        }

        await runInShell('echo THSHELL_LOCAL_OK')
        let echoed = false
        for (let i = 0; i < 20; i += 1) {
          await wait(300)
          const rows = await lastRows(6)
          if (rows.some((r) => r.includes('THSHELL_LOCAL_OK'))) {
            echoed = true
            break
          }
        }
        const tail = await lastRows(3)
        push('本机命令能执行（输出回到界面）', echoed, tail.join(' | ').slice(0, 80))
        if (!echoed) {
          // 一次把现场摊开：写给了哪个 sid、当前活动页签是哪个、可见终端里有什么行
          const dump = await js(`(() => {
            const panes = [...document.querySelectorAll('.session-pane')]
              .filter((p) => p.getBoundingClientRect().width > 0)
            const pane = panes[panes.length - 1]
            return JSON.stringify({
              active: window.__store.activeTabId,
              tabs: window.__store.tabs.map((t) => [t.title, t.sessionId.slice(0, 8)]),
              rows: pane
                ? [...pane.querySelectorAll('.xterm-rows > div')]
                    .map((d) => (d.textContent || '').replace(/\\u00a0/g, ' '))
                    .filter((x) => x.trim())
                    .slice(-8)
                : []
            })
          })()`)
          console.log('[smoke] echo 失败现场 ' + dump + ' / 写入 sid=' + sid.slice(0, 8))
        }

        /**
         * 中文编码：命令本身全 ASCII，让 shell 自己吐出中文来。
         * 这是 Windows 上最容易翻车的一处 —— PowerShell 5.1 默认按 GBK 往标准输出写，
         * xterm 按 UTF-8 解码，中文直接变问号。只测英文的话这个坑永远暴露不了。
         * pwsh / cmd 上这条语法不成立，跳过并注明。
         */
        const shellSub = (await js(`(() => {
          const t = window.__store.tabs.filter((x) => x.kind === 'local').pop()
          return t ? t.subtitle : ''
        })()`)) as string

        // 对齐 IDEA：Windows 上机器里有 PowerShell 就默认用 PowerShell，
        // 不许悄悄退回 cmd（cmd 没有 PowerShell 的管道/对象能力，用户会立刻察觉）。
        // 装了 pwsh 7 的还要优先于系统自带的 5.1。
        const hasPwsh =
          process.platform === 'win32' &&
          (fs.existsSync(
            path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe')
          ) ||
            fs.existsSync(
              path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'pwsh.exe')
            ))
        const hasWinPs =
          process.platform === 'win32' &&
          fs.existsSync(
            path.join(
              process.env.SystemRoot || 'C:\\Windows',
              'System32',
              'WindowsPowerShell',
              'v1.0',
              'powershell.exe'
            )
          )
        const isPowerShell = /pwsh|powershell/i.test(shellSub)
        push(
          '有 PowerShell 就默认用它（不落到 cmd）',
          !(hasPwsh || hasWinPs) || isPowerShell,
          shellSub || '空'
        )
        if (hasPwsh) push('装了 PowerShell 7 优先选它', /PowerShell 7/i.test(shellSub), shellSub || '空')

        if (isPowerShell) {
          const cnCmd = '[string][char]0x4E2D+[string][char]0x6587'
          await runInShell(cnCmd)
          let cnOk = false
          for (let i = 0; i < 20; i += 1) {
            await wait(300)
            if ((await lastRows(6)).some((r) => r.includes('中文'))) {
              cnOk = true
              break
            }
          }
          push('中文不乱码', cnOk, (await lastRows(2)).join(' | ').slice(0, 60))
        } else {
          push('中文不乱码', true, `跳过：当前 shell 是 ${shellSub || '未知'}`)
        }

        /**
         * 目录着色必须跟 PowerShell 原生长得一样：7.x 里 `$PSStyle.FileInfo.Directory`
         * 默认是「蓝底 + 粗体」（ESC[44;1m），和我们直接开一个 pwsh 窗口看到的一致。
         *
         * 这一条以前是反的 —— 启动时用 -Command 覆盖 $PSStyle，把蓝底改成前景蓝，
         * 为的是浅色主题下别把字压在蓝块上。用户要求还原成 PowerShell 原样，
         * 断言跟着翻过来：必须**有**背景色。哪天又有人往启动参数里塞 $PSStyle
         * 覆盖，这条会立刻红。
         *
         * 判据用 DOM 的 computed background：xterm 只用类名 xterm-bg-* 表达 ANSI 背景，
         * 比去猜字节流稳。5.1 默认不吐彩色，所以只在装了 pwsh 7 时断言。
         */
        if (hasPwsh) {
          await runInShell('ls')
          let listed = false
          let bgCells = 0
          let diag = ''
          for (let i = 0; i < 20; i += 1) {
            await wait(400)
            if ((await lastRows(20)).length < 5) continue
            listed = true
            const scan = (await js(`(() => {
              const panes = [...document.querySelectorAll('.session-pane')]
                .filter((p) => p.getBoundingClientRect().width > 0)
              const pane = panes[panes.length - 1]
              if (!pane) return { n: -1, samples: [] }
              let n = 0
              const samples = []
              for (const s of pane.querySelectorAll('.xterm-rows span')) {
                const bg = getComputedStyle(s).backgroundColor
                if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') n += 1
                if (samples.length < 6) {
                  samples.push((s.className || '-') + '|' + bg + '|' + (s.textContent || '').slice(0, 12))
                }
              }
              return { n, samples }
            })()`)) as { n: number; samples: string[] }
            bgCells = scan.n
            diag = scan.samples.join(' ;; ')
            if (bgCells > 0) break
          }
          push(
            '目录名保持 PowerShell 原生蓝底',
            listed && bgCells > 0,
            !listed
              ? 'ls 没出结果'
              : bgCells > 0
                ? `${bgCells} 个字符带背景色`
                : // 一个都没有时把头几个 span 的类名/背景色摊开：分得清是"没吐 ANSI"
                  // 还是"吐了但 xterm 没画"，这两种排查方向完全不同
                  `0 个字符带背景色 · ${diag}`
          )
        } else {
          push('目录名保持 PowerShell 原生蓝底', true, '跳过：没装 PowerShell 7')
        }

        /**
         * PTY 的行列必须和界面上严格一致。
         *
         * PowerShell 的 PSReadLine 重绘命令行时用的是**绝对光标定位**
         * （ESC[行;列H，行号按它自己那份窗口高度算）。两边只要差一行，
         * 敲下第一个字符时光标就画到提示符上面几行去 —— 用户看到的是"光标乱飞"，
         * 根子是 resize 没同步给 PTY。这条直接钉根因，比截图肉眼比对可靠。
         */
        const ptySize = sid ? localShell.sizeOf(sid) : null
        const uiSize = (await js(`(() => {
          const pane = [...document.querySelectorAll('.session-pane')]
            .filter((p) => p.getBoundingClientRect().width > 0).pop()
          if (!pane) return null
          const rows = pane.querySelectorAll('.xterm-rows > div').length
          const screen = pane.querySelector('.xterm-screen')
          const ta = pane.querySelector('.xterm-helper-textarea')
          const cell = ta ? parseFloat(ta.style.width) : 0
          const cols = screen && cell > 0
            ? Math.round(screen.getBoundingClientRect().width / cell)
            : 0
          return { rows, cols }
        })()`)) as { rows: number; cols: number } | null
        push(
          'PTY 尺寸跟界面一致（否则光标会错行）',
          !!ptySize && !!uiSize && ptySize.rows === uiSize.rows && ptySize.cols === uiSize.cols,
          ptySize && uiSize
            ? `PTY ${ptySize.cols}x${ptySize.rows} / 界面 ${uiSize.cols}x${uiSize.rows}`
            : '读不到尺寸'
        )

        /**
         * 用户报的现象本身：ls 之后敲 cd，光标得留在提示符这一行。
         * xterm 的隐藏输入框（.xterm-helper-textarea）就是按 buffer 光标定位的，
         * 拿它的 y 跟最后一行的 y 比 —— 错行的话这里立刻红。
         */
        const typeInShell = async (text: string) => {
          await js(`window.api.shell.write(${JSON.stringify(sid)}, ${JSON.stringify(text)})`)
        }
        await typeInShell('cd')
        await wait(900)
        const caret = (await js(`(() => {
          const pane = [...document.querySelectorAll('.session-pane')]
            .filter((p) => p.getBoundingClientRect().width > 0).pop()
          if (!pane) return null
          const rows = [...pane.querySelectorAll('.xterm-rows > div')]
          const last = rows[rows.length - 1]
          const ta = pane.querySelector('.xterm-helper-textarea')
          if (!last || !ta) return null
          return {
            lastY: Math.round(last.getBoundingClientRect().y),
            caretY: Math.round(ta.getBoundingClientRect().y),
            text: (last.textContent || '').replace(/\\u00a0/g, ' ')
          }
        })()`)) as { lastY: number; caretY: number; text: string } | null
        push(
          '敲字后光标留在提示符这一行',
          !!caret && caret.lastY === caret.caretY,
          caret ? `光标 y=${caret.caretY} / 末行 y=${caret.lastY}` : '读不到光标'
        )
        // 把刚敲的 cd 擦掉，后面截图里别留半截命令
        await typeInShell('\x7f\x7f')
        // 目录着色是纯视觉项，断言只能证明"有背景色"，观感（蓝块上的字糊不糊、
        // 深浅两套主题是不是都读得下去）还得看这张图。
        await shot('thshell-local-ls.png')

        // 5. 再点一次要新开一个，而不是复用第一个
        await js(clickLocal)
        let second = false
        for (let i = 0; i < 20; i += 1) {
          await wait(400)
          const t = await tabTitles()
          if (t.some((x) => x.includes('本地终端 2'))) {
            second = true
            break
          }
        }
        push('再点一次开第二个（编号 +1）', second, (await tabTitles()).join(' | '))

        // 6. Ctrl+` 也开一个（终端软件的通用习惯）
        const before = (await tabTitles()).length
        await js(
          `window.dispatchEvent(new KeyboardEvent('keydown', { key: '\`', ctrlKey: true, bubbles: true }))`
        )
        let byKey = false
        for (let i = 0; i < 20; i += 1) {
          await wait(400)
          if ((await tabTitles()).length > before) {
            byKey = true
            break
          }
        }
        push('Ctrl+` 能新开本地终端', byKey, `${before} → ${(await tabTitles()).length}`)

        // 7. 关页签要把主进程那份会话记录也收掉 —— 漏了就是每开一次留一个 pwsh 进程
        const closing = (await js(`(() => {
          const t = window.__store.tabs.filter((x) => x.kind === 'local').pop()
          return t ? { id: t.id, sid: t.sessionId } : null
        })()`)) as { id: string; sid: string } | null
        if (closing) {
          const known = localShell.has(closing.sid)
          await js(`window.__store.closeTab(${JSON.stringify(closing.id)})`)
          await wait(700)
          push(
            '关页签后主进程回收了本地 shell',
            known && !localShell.has(closing.sid),
            `${closing.sid.slice(0, 8)} ${known ? '开→关' : '（本来就没登记）'}`
          )
        } else {
          push('关页签后主进程回收了本地 shell', false, '没找到本地页签')
        }

        await wait(600)
        await shot('thshell-local.png')

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
        }
        console.log(`[smoke] local ${failed ? failed + ' 项失败' : '全部通过'}（${checks.length} 项）`)

        localShell.closeAll()
        finish()
        return
      }

      if (mode === 'quick') {
        await wait(1500)

        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])

        /** 终端当前可见的最后 n 行非空文本 */
        const lastRows = async (n: number) =>
          (await js(`(() => {
            const rows = [...document.querySelectorAll('.xterm-rows > div')]
              .map((d) => (d.textContent || '').replace(/\\u00a0/g, ' ').trimEnd())
              .filter((r) => r.trim())
            return rows.slice(-${n})
          })()`)) as string[]

        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        /**
         * 连接是异步的：握手 + 认证 + 起 PTY，内网机器偶尔要十几秒。
         * 原来固定等 4 秒，慢的时候终端根本没起来，后面每条行为断言都会红，
         * 而且报出来是"终端是空的"—— 把"没连上"伪装成了"命令没执行"。
         * 这里等到提示符出现为止，并单独占一条断言，失败点时一眼能看出卡在哪。
         */
        let ready = false
        for (let i = 0; i < 40; i += 1) {
          await wait(500)
          if ((await lastRows(3)).length > 0) {
            ready = true
            break
          }
        }
        push('终端已连上（有提示符）', ready, ready ? '' : '等了 20 秒终端还是空的，后面的行为断言没意义')
        if (!ready) {
          // 连都没连上，继续点命令只会得到一串同因的失败，不如直接把结论摊开
          for (const [name, ok, detail] of checks) console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
          console.log('[smoke] quick 终端都没起来，后面的断言跳过')
          finish()
          return
        }

        /**
         * 读某个元素的提示文案。
         * 用合成的 mouseenter 而不是移动真指针：冒烟实例常不在前台，真指针的 hover
         * 前几项会读成"无提示"（假失败）。el-tooltip 监听的是事件本身，合成事件一样能展开。
         * 文案按 aria-describedby 找自己的 popper，不在 body 里按坐标猜。
         */
        const tipOf = async (selector: string, idx: number) => {
          const expr = `document.querySelectorAll(${JSON.stringify(selector)})[${idx}]`
          await js(`(() => { const el = ${expr}; if (el) el.dispatchEvent(new MouseEvent('mouseenter')); })()`)
          let text = ''
          for (let i = 0; i < 8 && !text; i += 1) {
            await wait(300)
            text = (await js(`(() => {
              const el = ${expr}
              if (!el) return ''
              const id = el.getAttribute('aria-describedby')
              const tip = id ? document.getElementById(id) : null
              if (!tip) return ''
              if (!tip.getBoundingClientRect().width) return ''
              if (getComputedStyle(tip).visibility === 'hidden') return ''
              return tip.textContent.trim()
            })()`)) as string
          }
          await js(`(() => { const el = ${expr}; if (el) el.dispatchEvent(new MouseEvent('mouseleave')); })()`)
          await wait(320)
          return text
        }

        const bar = (await js(`(() => {
          const chips = [...document.querySelectorAll('.quick-chip')]
          return { n: chips.length, cmds: chips.map((c) => c.textContent.trim()) }
        })()`)) as { n: number; cmds: string[] }
        push('常驻一键命令', bar.n >= 6, `${bar.n} 条：${bar.cmds.join(' / ')}`)

        // 常驻栏每条都要有悬停说明
        const barNoTip: string[] = []
        for (let i = 0; i < bar.n; i += 1) {
          const t = await tipOf('.quick-chip', i)
          if (!t) barNoTip.push(bar.cmds[i])
          else if (i === 0) push('悬停显示命令说明', t.length > 0, t.replace(/\s+/g, ' ').slice(0, 40))
        }
        push('常驻栏全部有说明', barNoTip.length === 0, barNoTip.join(',') || '无缺失')

        // 打开全部命令浮层
        await js(`document.querySelector('.quick-label')?.click()`)
        await wait(500)
        const panel = (await js(`(() => {
          const p = document.querySelector('.quick-panel')
          if (!p) return { open: false }
          const items = [...p.querySelectorAll('.qp-chip')]
          const noDesc = items.filter((c) => !((c.querySelector('.qp-desc') || {}).textContent || '').trim())
          const r = p.getBoundingClientRect()
          // ✎ 是「这条点了只插入不执行」的唯一视觉标记。命令一长，省略号会先把它吃掉 ——
          // 元素还在 DOM 里，只是被父级 overflow 裁掉，所以只能比右边界和宽度。
          const editClipped = items.filter((c) => {
            const e = c.querySelector('.qp-edit')
            if (!e) return false
            const cr = c.getBoundingClientRect()
            const er = e.getBoundingClientRect()
            // 7px 是 10px 字的 ✎ 被压到看不清的分界；宽度不够等于白标
            return er.right > cr.right + 0.5 || er.width < 7
          }).length
          return {
            open: getComputedStyle(p).display !== 'none',
            groups: p.querySelectorAll('.qp-glabel').length,
            groupNames: [...p.querySelectorAll('.qp-glabel')].map((g) => g.textContent.trim()),
            items: items.length,
            noDesc: noDesc.length,
            fills: p.querySelectorAll('.qp-chip.fill').length,
            editClipped,
            top: Math.round(r.top),
            height: Math.round(r.height),
            viewH: window.innerHeight
          }
        })()`)) as {
          open: boolean
          groups: number
          groupNames: string[]
          items: number
          noDesc: number
          fills: number
          editClipped: number
          top: number
          height: number
          viewH: number
        }
        push('浮层能展开', panel.open, '')
        push('分组数', panel.groups >= 5, panel.groupNames.join(' / '))
        push('命令总数', panel.items >= 28, `${panel.items} 条`)
        push('每条都有说明文字', panel.noDesc === 0, panel.noDesc ? `${panel.noDesc} 条缺说明` : '')
        push('带占位参数的命令', panel.fills >= 2, `${panel.fills} 条`)
        push('fill 标记没被长命令挤掉', panel.editClipped === 0, panel.editClipped ? `${panel.editClipped} 张卡片的 ✎ 被裁掉了` : `${panel.fills} 张都完整`)
        // 浮层向上展开，顶边不能被顶出窗口
        push('浮层没有顶出窗格', panel.top >= 0 && panel.height > 100, `top=${panel.top} h=${panel.height} 窗高=${panel.viewH}`)

        /**
         * 搜索：命令表只会越来越长，靠翻是找不到的。
         * 直接改 input.value 再派发 input 事件 —— Vue 的 v-model 监听的就是它，
         * 不用模拟真实键盘（冒烟实例常不在前台，合成按键会丢）。
         */
        const typeQp = async (text: string) => {
          await js(`(() => {
            const inp = document.querySelector('.quick-panel .qs-input')
            if (!inp) return
            inp.value = ${JSON.stringify(text)}
            inp.dispatchEvent(new Event('input', { bubbles: true }))
          })()`)
          await wait(250)
        }

        const qpState = () =>
          js(`(() => {
            const p = document.querySelector('.quick-panel')
            if (!p) return null
            const q = ((p.querySelector('.qs-input') || {}).value || '').trim().toLowerCase()
            const groups = [...p.querySelectorAll('.qp-group')].map((g) => ({
              label: ((g.querySelector('.qp-glabel') || {}).textContent || '').trim(),
              texts: [...g.querySelectorAll('.qp-chip')].map((c) => (c.textContent || '').replace(/\\s+/g, ' '))
            }))
            const texts = groups.flatMap((g) => g.texts)
            // 卡片上、或它所在的分组名上，必须真能看见搜的那个词 —— 否则过滤看着像乱来
            const oddTexts = !q
              ? []
              : groups.flatMap((g) =>
                  g.label.toLowerCase().includes(q)
                    ? []
                    : g.texts.filter((t) => !t.toLowerCase().includes(q)).map((t) => g.label + '|' + t)
                )
            const odd = oddTexts.length
            return {
              n: texts.length,
              texts,
              odd,
              oddTexts,
              marks: p.querySelectorAll('.qp-hit').length,
              hint: (p.querySelector('.qp-hint')?.textContent || '').trim(),
              empty: !!p.querySelector('.qp-empty')
            }
          })()`) as Promise<{
            n: number
            texts: string[]
            odd: number
            oddTexts: string[]
            marks: number
            hint: string
            empty: boolean
          } | null>

        push('面板带搜索框', (await js(`!!document.querySelector('.quick-panel .qs-input')`)) as boolean, '')

        await typeQp('磁盘')
        const byWord = await qpState()
        push(
          '搜关键词能过滤',
          !!byWord &&
            byWord.n > 0 &&
            byWord.n < panel.items &&
            byWord.texts.some((t) => t.includes('df -i')) &&
            !byWord.texts.some((t) => t.includes('uptime')) &&
            /找到\s*\d+\s*条/.test(byWord.hint),
          byWord ? `${byWord.n}/${panel.items} 条 · ${byWord.hint}` : '搜索框没找到'
        )
        push(
          '命中的词都能在卡片或分组名上看见',
          !!byWord && byWord.odd === 0,
          byWord ? (byWord.odd ? byWord.oddTexts.join(' · ') : '全部对得上') : ''
        )

        await typeQp('docker')
        const byName = await qpState()
        push(
          '搜命令名也能过滤，命中处高亮',
          !!byName &&
            byName.n > 0 &&
            byName.n < panel.items &&
            byName.texts.some((t) => t.includes('docker ps -a')) &&
            byName.marks > 0,
          byName ? `${byName.n} 条 / ${byName.marks} 处高亮` : ''
        )
        // 留一张过滤态给人工目检：高亮的底色、卡片网格在被筛掉大半后是否还排得整齐
        await shot('thshell-quick-search.png')

        await typeQp('zzzz')
        const noHit = await qpState()
        push(
          '搜不到时给空态而不是空白',
          !!noHit && noHit.n === 0 && noHit.empty,
          noHit ? noHit.hint : ''
        )

        await typeQp('')
        const restored = await qpState()
        push(
          '清空搜索后回到全量列表',
          !!restored && restored.n === panel.items,
          restored ? `${restored.n} 条` : ''
        )

        // 浮层里的命令也要有悬停说明；顺便验 fill 类多一行"只插入不执行"
        const fillTip = await tipOf('.qp-chip.fill', 0)
        push('浮层命令有说明', !!fillTip, fillTip.replace(/\s+/g, ' ').slice(0, 50))
        push('fill 类提示了"只插入"', fillTip.includes('插入'), '')

        /**
         * 命令表会一直长（磁盘管理、网络诊断这批加完是 69 条），浮层靠 .qp-body 滚动。
         * 断言一下真能滚到底 —— 不然新加的分组排在最后，用户可能永远够不着。
         * 查完立刻滚回顶部，后面的截图还要用首屏。
         */
        const scrollCheck = (await js(`(() => {
          const b = document.querySelector('.quick-panel .qp-body')
          if (!b) return { ok: false, needs: false }
          const needs = b.scrollHeight > b.clientHeight + 4
          b.scrollTop = b.scrollHeight
          const atBottom = b.scrollTop + b.clientHeight >= b.scrollHeight - 4
          const labels = [...b.querySelectorAll('.qp-glabel')].map((g) => g.textContent.trim())
          b.scrollTop = 0
          return { ok: needs && atBottom, needs, first: labels[0], last: labels[labels.length - 1] }
        })()`)) as { ok: boolean; needs: boolean; first: string; last: string }
        push(
          '浮层能滚到最后一组',
          scrollCheck.ok,
          `${scrollCheck.first} → ${scrollCheck.last}${scrollCheck.needs ? '' : '（内容没超出，不需要滚动）'}`
        )

        /**
         * 行为验证：不截获 IPC，直接看终端里发生了什么。
         * contextBridge 暴露的对象是只读的，挂不了 spy，所以只能读屏幕：
         * - run 类点完应该真打出结果（df -h 的输出里有 Filesystem）
         * - fill 类点完应该只停在提示符上，最后一行是"提示符 + 命令"，没有输出
         * 先测 run 再测 fill，否则那条没回车的命令会被下一条命令拼在一起。
         */

        await js(`(() => {
          const chip = [...document.querySelectorAll('.quick-chip')].find((c) => c.textContent.includes('df -h'))
          chip?.click()
        })()`)
        /**
         * 轮询等结果，别固定 sleep 一刀切。
         * 写入是 ssh.write，从按键到远端回显要过网络 —— 连内网机器时 1.5 秒经常不够，
         * 读到的就是空屏，报出来像"命令没执行"，其实是"还没回来"。
         */
        const waitForRows = async (want: (rows: string[]) => boolean, tries = 14, step = 400) => {
          let rows: string[] = []
          for (let i = 0; i < tries; i += 1) {
            await wait(step)
            rows = await lastRows(40)
            if (want(rows)) break
          }
          return rows
        }

        // 不能断言 "Filesystem"：中文 locale 的机器上 df 表头是「文件系统」。
        // 使用率那一列（34% /）不受语言影响，拿它当判据。
        const hitDf = (rows: string[]) => rows.some((r) => /\d+%/.test(r) && r.includes('/'))
        const runTail = await waitForRows(hitDf)
        push('普通命令真的执行了', hitDf(runTail), runTail.slice(-2).join(' | ') || '终端是空的')

        const closedAfterRun = (await js(`(() => {
          const p = document.querySelector('.quick-panel')
          return p ? getComputedStyle(p).display === 'none' : false
        })()`)) as boolean
        push('执行后面板收起', closedAfterRun, '')

        // 重新打开浮层，点那条带占位端口的 lsof。
        // 按文本找而不是取第 0 个 fill —— 分组里一加命令索引就漂了，断言会无缘无故变红。
        await js(`document.querySelector('.quick-label')?.click()`)
        await wait(400)
        await js(`(() => {
          const c = [...document.querySelectorAll('.qp-chip.fill')].find((x) => x.textContent.includes('lsof -i:'))
          c?.click()
        })()`)
        const fillTail = await waitForRows((rows) => (rows.slice(-1)[0] ?? '').includes('lsof -i:8080'), 10, 300)
        const lastLine = fillTail.slice(-1)[0] ?? ''
        push('fill 类只插入不回车', lastLine.includes('lsof -i:8080'), lastLine.slice(-48))

        // 截图放到所有交互之后：capturePage 会让窗口短暂失焦，前面的断言会被打断
        await js(`(() => {
          const p = document.querySelector('.quick-panel')
          if (p && getComputedStyle(p).display === 'none') document.querySelector('.quick-label')?.click()
        })()`)
        // 真指针默认停在窗口中间，可能正好压住某张卡片弹出一个不属于本次验证的气泡。
        // 先把它挪到右下角状态栏，截图才只剩我主动触发的那个提示。
        const [cw, ch] = mainWindow!.getContentSize()
        mainWindow!.webContents.sendInputEvent({ type: 'mouseMove', x: cw - 8, y: ch - 8 })
        await wait(400)
        await shot('thshell-quick.png')

        // 再拍一张带气泡的：气泡的 max-width / 行距只在真实渲染下才看得出好不好读
        // 挑 `du -sh * | sort -h`，带 note，三行都齐。同样按文本找，不按下标
        await js(`(() => {
          const el = [...document.querySelectorAll('.qp-chip')].find((c) => c.textContent.includes('du -sh *'))
          if (el) el.dispatchEvent(new MouseEvent('mouseenter'))
        })()`)
        await wait(800)
        await shot('thshell-quick-tip.png')

        // 再拍一张滚到底的：磁盘管理、网络诊断这些新分组排在后面，
        // 只断言"能滚到"看不出排版对不对 —— 长命令撑破网格、✎ 被省略号吃掉，都得看眼睛。
        await js(`(() => {
          const b = document.querySelector('.quick-panel .qp-body')
          if (b) b.scrollTop = b.scrollHeight
        })()`)
        await wait(500)
        await shot('thshell-quick-bottom.png')

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
        }
        console.log(`[smoke] quick ${failed ? failed + ' 项失败' : '全部通过'}（${checks.length} 项）`)

        finish()
        return
      }

      // monitor 模式：连上真机后切到监控页，打印卡片布局的实际尺寸并截图。
      // 卡片被裁、圆环数字跑位这类问题肉眼只能看出"不对"，量一遍才知道是谁撑破了容器。
      if (mode === 'monitor') {
        // 窗口宽度可指定，用来复现"窄窗口下卡片被裁"这类只在特定宽度出现的问题
        const probeW = Number(process.env.THSHELL_SMOKE_W || 0)
        if (probeW > 0) mainWindow!.setContentSize(probeW, 823)
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(3000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('监控'))?.click()`
        )
        // 指标每秒一采，等几拍再去量，否则还是空态
        await wait(6500)

        const layout = await js(
          `(() => {
             const pick = (el) => {
               if (!el) return null
               const r = el.getBoundingClientRect()
               return { l: Math.round(r.left), w: Math.round(r.width), h: Math.round(r.height) }
             }
             const cards = [...document.querySelectorAll('.monitor .card')]
             const wrap = document.querySelector('.monitor')
             return JSON.stringify({
               dpr: window.devicePixelRatio,
               inner: window.innerWidth,
               scrollW: document.documentElement.scrollWidth,
               monitor: pick(wrap),
               monitorScrollW: wrap ? wrap.scrollWidth : null,
               grid: pick(document.querySelector('.monitor .cards')),
               cards: cards.map(pick),
               ringText: cards[0] ? pick(cards[0].querySelector('.ring-text')) : null
             }, null, 1)
           })()`
        )
        console.log('[smoke] layout', layout)
        await shot('thshell-monitor.png')

        await js(`document.documentElement.dataset.theme = 'light'`)
        await wait(700)
        await shot('thshell-monitor-light.png')

        finish()
        return
      }

      // jump 模式：验证路径栏的「跳转」下拉（常用位置 + 盘符）和远程常用目录
      if (mode === 'jump') {
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(3000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(2000)

        // 常用位置是从主进程现取的，顺便确认「桌面/下载/文档」都解析到了
        const places = await js(
          `window.api.local.places().then((p) => JSON.stringify(p.map((x) => x.label + '=' + x.path)))`
        )
        console.log('[smoke] places', places)

        await js(`document.querySelector('.pane-tag.local.jump')?.click()`)
        await wait(600)
        await shot('thshell-jump-local.png')

        const closeDropdown = () =>
          js(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
        await closeDropdown()
        await wait(300)

        await js(`document.querySelector('.pane-tag.remote.jump')?.click()`)
        await wait(600)
        await shot('thshell-jump-remote.png')

        // 点「根目录」应把远程栏切到 /
        await js(
          `[...document.querySelectorAll('.pl-dropdown .el-dropdown-menu__item')]` +
            `.find((e) => e.textContent.includes('根目录'))?.click()`
        )
        await wait(900)
        await shot('thshell-jump-remote-root.png')

        // 浅色主题下再看一眼：标签底色、caret、路径列对比度
        await js(`document.documentElement.dataset.theme = 'light'`)
        await wait(600)
        await js(`document.querySelector('.pane-tag.local.jump')?.click()`)
        await wait(600)
        await shot('thshell-jump-light.png')

        finish()
        return
      }

      // foot 模式：把鼠标"悬停"到文件管理底栏的三个图标按钮上，验证 hover 底色和
      // 原生 tooltip 的配色 —— 这两处最容易掉回 Element Plus 的浅色默认值（白块）。
      // 合成事件不会移动真实光标，所以用 mouseenter + 手动等 tooltip 的 show-after。
      if (mode === 'foot') {
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(3000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(1800)

        // 先选一行，否则重命名/删除是 disabled，hover 底色看不出来
        await js(
          `document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.rows .row')[3]?.click()`
        )
        await wait(400)

        // 窗口不在前台时，sendInputEvent 的移动不一定算作悬停，底色会读到透明（假失败）
        mainWindow!.focus()
        mainWindow!.webContents.sendInputEvent({ type: 'mouseMove', x: 600, y: 400 })
        await wait(350)

        // 合成的 mouseenter 只能触发 tooltip，触发不了 CSS :hover —— 要验悬停底色
        // 必须真的把指针移进去，走 sendInputEvent 让 Chromium 自己算 hit-test。
        const hoverFoot = async (index: number) => {
          const box = await js(
            `(() => {
               const b = document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.pane-foot .el-button')[${index}]
               if (!b) return ''
               const r = b.getBoundingClientRect()
               return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
             })()`
          )
          if (!box) return 'no-button'
          const point = JSON.parse(box as string)
          mainWindow!.webContents.sendInputEvent({
            type: 'mouseMove',
            x: Math.round(point.x),
            y: Math.round(point.y)
          })
          // 指针移动 → :hover 生效有延迟，轮询到"不再是透明"为止，别赌一个固定 wait
          let out = ''
          for (let i = 0; i < 6; i += 1) {
            await wait(200)
            out = (await js(
              `(() => {
                 const b = document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.pane-foot .el-button')[${index}]
                 if (!b) return 'gone'
                 const s = getComputedStyle(b)
                 const r = b.getBoundingClientRect()
                 return s.backgroundColor + '  ' + Math.round(r.width) + 'x' + Math.round(r.height)
               })()`
            )) as string
            if (!out.startsWith('rgba(0, 0, 0, 0)')) break
          }
          return out
        }

        console.log('[smoke] hover-rename', await hoverFoot(1))
        await wait(900)
        await shot('thshell-foot-hover.png')

        // 再悬停删除：应当转成红色而不是同一个灰底
        await js(
          `document.querySelectorAll('.fm .pane')[0]?.querySelectorAll('.pane-foot .el-button')[1]
             ?.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }))`
        )
        await wait(200)
        console.log('[smoke] hover-delete', await hoverFoot(2))
        await wait(900)
        await shot('thshell-foot-danger.png')

        // 提示气泡的"有没有 / 文案对不对"由 tips 模式负责，这里只看悬停底色，
        // 免得同一件事两套判定（两套就会有其中一套偶尔假失败）。
        // 同一个坑还会出现在别处的 text 按钮上（侧栏「添加服务器」），顺手确认一下
        const sideHint = await js(
          `(() => {
             const b = document.querySelector('.sidebar-foot .el-button')
             if (!b) return 'no-button'
             const r = b.getBoundingClientRect()
             return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
           })()`
        )
        if (sideHint) {
          const p = JSON.parse(sideHint as string)
          mainWindow!.webContents.sendInputEvent({
            type: 'mouseMove',
            x: Math.round(p.x),
            y: Math.round(p.y)
          })
          // 指针移动 → :hover 生效有延迟，轮询到变为止，别写死一个 wait 赌运气
          let bg = ''
          for (let i = 0; i < 6; i += 1) {
            await wait(220)
            bg = (await js(
              `getComputedStyle(document.querySelector('.sidebar-foot .el-button')).backgroundColor`
            )) as string
            if (bg && bg !== 'rgba(0, 0, 0, 0)') break
          }
          console.log('[smoke] hover-sidebar', bg)
          await shot('thshell-foot-sidebar.png')
        }

        // 浅色主题下再看一眼，确认 hover 底色不会糊成一片
        await js(`document.documentElement.dataset.theme = 'light'`)
        await wait(500)
        await hoverFoot(2)
        await wait(900)
        await shot('thshell-foot-light.png')

        finish()
        return
      }

      // clip 模式：验证文件剪贴板在菜单里的呈现 —— 复制/剪切后"粘贴"文案要跟着来源变，
      // 剪切的源要淡显。只点菜单不真的粘贴，避免往服务器写垃圾。
      if (mode === 'clip') {
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(3000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(1800)

        const rightClick = (paneIndex: number, rowIndex: number, x: number, y: number) =>
          js(
            `document.querySelectorAll('.fm .pane')[${paneIndex}]` +
              `?.querySelectorAll('.rows .row')[${rowIndex}]` +
              `?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: ${x}, clientY: ${y} }))`
          )
        const closeMenu = () =>
          js(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
        const clickItem = (label: string) =>
          js(
            `[...document.querySelectorAll('.ctx-item')]` +
              `.find((e) => e.querySelector('span')?.textContent.trim() === ${JSON.stringify(label)})?.click()`
          )

        // 远程复制 → 再右键，菜单里应出现「粘贴」和「粘贴（上传）」的分工
        await rightClick(1, 2, 620, 300)
        await wait(400)
        await shot('thshell-clip-1-menu.png')
        await clickItem('复制')
        await wait(500)

        await rightClick(1, 4, 620, 340)
        await wait(450)
        await shot('thshell-clip-2-remote-paste.png')

        // 本地剪切 → 源行应淡显，远程栏的粘贴应变成「粘贴（上传）」
        await closeMenu()
        await wait(250)
        await rightClick(0, 5, 300, 340)
        await wait(400)
        await clickItem('剪切')
        await wait(500)
        await shot('thshell-clip-3-cut-local.png')

        await rightClick(1, 4, 620, 340)
        await wait(450)
        await shot('thshell-clip-4-upload-label.png')

        finish()
        return
      }

      // update 模式：检查更新。
      // 在本机起一个临时 HTTP 服务当"更新源"，把 有新版本 / 已是最新 / JSON 坏了 / 404 /
      // 校验和对不上 这几条路都走一遍。不依赖外网，也不碰用户真实的配置文件。
      if (mode === 'update') {
        await wait(800)
        const http = await import('node:http')
        const cryptoMod = await import('node:crypto')

        // 假装是个 80KB 的安装包
        const payload = cryptoMod.randomBytes(80 * 1024)
        const goodSha = cryptoMod.createHash('sha256').update(payload).digest('hex')
        const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
        const format =
          process.platform === 'win32' ? 'exe' : process.platform === 'darwin' ? 'dmg' : 'deb'

        const manifestOf = (
          version: string,
          sha: string,
          extra: { url?: string; mirrors?: string[] } = {}
        ) => ({
          version,
          publishedAt: new Date().toISOString(),
          notes: '1. 新增检查更新\n2. 修复若干问题',
          assets: [
            {
              platform: process.platform,
              arch,
              format,
              // 故意用相对路径：客户端要能按 latest.json 的位置解析出来
              url: extra.url ?? `files/ThShell-${version}-${process.platform}.${format}`,
              mirrors: extra.mirrors,
              size: payload.length,
              sha256: sha
            }
          ]
        })

        // 慢速包用同一份字节：/slow.json 里的 sha256 和 /files/slow.bin 发的必须是同一份，
        // 否则下载完会卡在校验上，测出来的"失败"是假的。
        const slowPayload = cryptoMod.randomBytes(60 * 1024)
        const slowSha = cryptoMod.createHash('sha256').update(slowPayload).digest('hex')

        const server = http.createServer((req, res) => {
          const url = (req.url || '/').split('?')[0]
          // 慢速包：只给「后台下载」那组 UI 断言用。
          // 80KB 在本地瞬间就下完了，不制造一点延迟根本观察不到"下载中"这个状态。
          if (url === '/slow.json') {
            res.setHeader('content-type', 'application/json')
            res.end(
              JSON.stringify({
                version: '9.9.8',
                publishedAt: new Date().toISOString(),
                notes: '后台下载测试',
                assets: [
                  {
                    platform: process.platform,
                    arch,
                    format,
                    url: 'files/slow.bin',
                    size: slowPayload.length,
                    sha256: slowSha
                  }
                ]
              })
            )
            return
          }
          if (url === '/files/slow.bin') {
            res.setHeader('content-type', 'application/octet-stream')
            res.setHeader('content-length', String(slowPayload.length))
            let off = 0
            const timer = setInterval(() => {
              if (off >= slowPayload.length) {
                clearInterval(timer)
                res.end()
                return
              }
              res.write(slowPayload.subarray(off, off + 8 * 1024))
              off += 8 * 1024
            }, 130)
            req.on('close', () => clearInterval(timer))
            return
          }
          if (url === '/new.json') {
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify(manifestOf('9.9.9', goodSha)))
            return
          }
          if (url === '/same.json') {
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify(manifestOf(app.getVersion(), goodSha)))
            return
          }
          if (url === '/badsha.json') {
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify(manifestOf('9.9.9', '0'.repeat(64))))
            return
          }
          if (url === '/broken.json') {
            res.end('{ 这不是 JSON')
            return
          }
          // 主地址不存在、镜像好用 —— 测换源兜底（GitHub 下不动时的真实场景）
          if (url === '/mirror.json') {
            res.setHeader('content-type', 'application/json')
            res.end(
              JSON.stringify(
                manifestOf('9.9.9', goodSha, {
                  url: 'gone/ThShell-missing.bin',
                  mirrors: [`files/ThShell-9.9.9-${process.platform}.${format}`]
                })
              )
            )
            return
          }
          // 主地址和镜像全挂 —— 报错里要说清楚每一个源都试过了
          if (url === '/allgone.json') {
            res.setHeader('content-type', 'application/json')
            res.end(
              JSON.stringify(
                manifestOf('9.9.9', goodSha, {
                  url: 'gone/a.bin',
                  mirrors: ['gone/b.bin']
                })
              )
            )
            return
          }
          if (url.startsWith('/files/')) {
            res.setHeader('content-type', 'application/octet-stream')
            res.setHeader('content-length', String(payload.length))
            res.end(payload)
            return
          }
          res.statusCode = 404
          res.end('not found')
        })
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
        const port = (server.address() as { port: number }).port
        const base = `http://127.0.0.1:${port}`

        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])

        // 1. 版本比较：字符串比较会把 0.10 判成小于 0.9
        push('0.10.0 > 0.9.9', compareVersions('0.10.0', '0.9.9') === 1)
        push('0.1.0 = v0.1.0', compareVersions('v0.1.0', '0.1.0') === 0)
        push('0.1.0 < 0.1.1', compareVersions('0.1.0', '0.1.1') === -1)

        // 2. 有新版本
        const newer = await checkForUpdates(`${base}/new.json`)
        push('查到新版本', newer.hasUpdate && newer.latest === '9.9.9', `${newer.current} → ${newer.latest ?? '无'}${newer.error ? ' / ' + newer.error : ''}`)
        push('挑出了本平台的包', !!newer.asset, newer.asset ? `${newer.asset.platform}/${newer.asset.arch}/${newer.asset.format}` : '无')
        push('相对地址解析成了绝对地址', !!newer.asset?.url.startsWith(base), newer.asset?.url ?? '')

        // 3. 已是最新
        const same = await checkForUpdates(`${base}/same.json`)
        push('同版本时判定为已是最新', !same.hasUpdate && !same.error, same.latest ?? '')

        // 4. 更新源写坏了
        const broken = await checkForUpdates(`${base}/broken.json`)
        push('JSON 坏掉时给出可读的错误', !!broken.error, broken.error ?? '无')
        const missing = await checkForUpdates(`${base}/nope.json`)
        push('404 时把状态码带出来', (missing.error ?? '').includes('404'), missing.error ?? '无')

        // 内置候选：直连 + 两个国内加速镜像。空源会并发试这三条，
        // 冒烟里只验常量形态，不真去连 GitHub（那要等超时）
        push('内置三条更新通道', DEFAULT_UPDATE_FEEDS.length === 3, `${DEFAULT_UPDATE_FEEDS.length} 条`)
        push(
          '后两条是国内加速镜像',
          DEFAULT_UPDATE_FEEDS.slice(1).every((u) => /ghfast\.top|gh-proxy\.com/.test(u)),
          DEFAULT_UPDATE_FEEDS.slice(1).map((u) => u.split('/')[2]).join(' / ')
        )
        push(
          '每条都指向 releases/latest/download',
          DEFAULT_UPDATE_FEEDS.every((u) => u.endsWith('/releases/latest/download/latest.json'))
        )

        // 多通道并发：一个坏一个好，应该用好的那个，并把实际通道回报出来
        const multi = await checkForUpdates([`${base}/nope.json`, `${base}/new.json`])
        push('通道里有一个通就行', multi.hasUpdate && multi.latest === '9.9.9', `${multi.latest ?? '无'}`)
        push('回报了实际走通的那条', (multi.feed ?? '') === `${base}/new.json`, multi.feed ?? '无')

        // 下载地址自动补镜像：latest.json 里不写 mirrors 也能换道
        const direct = withFallbackUrls({
          platform: 'win32',
          arch: 'x64',
          format: 'exe',
          url: 'https://github.com/ElvisZhang0/ThShell/releases/latest/download/a.exe'
        })
        push(
          '直连地址自动补上镜像',
          (direct.mirrors?.length ?? 0) >= 2 && direct.mirrors!.every((u) => u.includes('github.com')),
          `${direct.mirrors?.length ?? 0} 条备用`
        )
        const fromMirror = withFallbackUrls({
          platform: 'win32',
          arch: 'x64',
          format: 'exe',
          url: 'https://ghfast.top/https://github.com/x/y/releases/download/v1/a.exe'
        })
        push(
          '镜像地址反推出直连',
          fromMirror.mirrors?.[0] === 'https://github.com/x/y/releases/download/v1/a.exe',
          fromMirror.mirrors?.[0] ?? '无'
        )

        // 5. 下载 + 校验和
        let lastPercent = 0
        const file = newer.asset
          ? await downloadUpdate(newer.asset, (p) => {
              lastPercent = p.percent
            })
          : null
        const size = file && fs.existsSync(file) ? fs.statSync(file).size : -1
        push('下载完成且大小一致', size === payload.length, `${size} 字节`)
        push('下载过程有进度上报', lastPercent > 0, `${lastPercent}%`)
        const got = file ? cryptoMod.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : ''
        push('sha256 与更新源一致', got === goodSha, got.slice(0, 12))
        const side = file ? fs.readFileSync(file + '.sha256', 'utf8') : '{}'
        push('下载后写下校验值旁文件', JSON.parse(side).sha256 === goodSha, side.slice(0, 40))

        // 5b. 安装前复校：下载完之后文件被换掉（大小分毫不差），必须在启动安装前拦住。
        // 不然 NSIS 会弹一句英文 integrity check has failed，用户无从下手。
        let recheckErr = ''
        if (file) {
          const before = fs.readFileSync(file)
          const tampered = Buffer.from(before)
          tampered[tampered.length - 1] ^= 0x01
          fs.writeFileSync(file, tampered)
          try {
            await installUpdate(file, { sha256: goodSha, size: payload.length })
          } catch (err) {
            recheckErr = err instanceof Error ? err.message : String(err)
          }
          // 失败时坏包已被删掉，写回正确内容，别影响后面的断言
          fs.writeFileSync(file, before)
        }
        push('安装前复校拦住被改动的包', recheckErr.includes('校验不通过'), recheckErr || '没有报错')

        // 6. 校验和对不上时必须拒绝（内网文件服务器放错版本就靠它兜底）
        const bad = await checkForUpdates(`${base}/badsha.json`)
        let badErr = ''
        if (bad.asset) {
          try {
            await downloadUpdate(bad.asset, () => {})
          } catch (err) {
            badErr = err instanceof Error ? err.message : String(err)
          }
        }
        push('校验不通过时拒绝安装包', badErr.includes('校验'), badErr || '没有报错')

        // 7. 结构校验：少 version 的 manifest 要当场说清楚
        let shapeErr = ''
        try {
          parseManifest({ assets: [] })
        } catch (err) {
          shapeErr = err instanceof Error ? err.message : String(err)
        }
        push('缺字段的 manifest 被拒绝', shapeErr.includes('version'), shapeErr)

        // 免安装版不能当更新包：拉起它只是又开一个实例，用户以为更新了其实没换
        const portablePick = pickAsset(
          parseManifest({
            version: '9.9.9',
            assets: [{ platform: process.platform, arch, format: 'portable', url: 'a.exe' }]
          })
        )
        push('免安装版不会被当成更新包', !portablePick, portablePick ? portablePick.format : '已排除')

        // 9. 镜像兜底：GitHub 下不动时靠它 —— 主地址 404 要自动换 mirrors
        const mirrored = await checkForUpdates(`${base}/mirror.json`)
        push(
          '镜像地址也按相对路径解析',
          !!mirrored.asset?.mirrors?.length && mirrored.asset.mirrors[0].startsWith(base),
          mirrored.asset?.mirrors?.[0] ?? '无'
        )
        let mirrorFile: string | null = null
        let mirrorErr = ''
        if (mirrored.asset) {
          try {
            mirrorFile = await downloadUpdate(mirrored.asset, () => {})
          } catch (err) {
            mirrorErr = err instanceof Error ? err.message : String(err)
          }
        }
        const mirrorSize = mirrorFile && fs.existsSync(mirrorFile) ? fs.statSync(mirrorFile).size : -1
        push('主源 404 时自动换镜像下完', mirrorSize === payload.length, mirrorErr || `${mirrorSize} 字节`)

        // 10. 全挂时要把每个源的失败原因都带出来，别只说"下载失败"
        const allGone = await checkForUpdates(`${base}/allgone.json`)
        let allErr = ''
        if (allGone.asset) {
          try {
            await downloadUpdate(allGone.asset, () => {})
          } catch (err) {
            allErr = err instanceof Error ? err.message : String(err)
          }
        }
        push(
          '所有源都失败时逐个说明',
          allErr.includes('所有下载地址') && allErr.includes('主源'),
          allErr.slice(0, 70)
        )

        // 11. 后台下载：关掉弹窗继续下、状态栏给进度、下完不自动装
        const prevFeed = (await js(`window.__store?.config.settings.updateFeed || ''`)) as string
        await js(
          `window.__store.config.settings.updateFeed = ${JSON.stringify(`${base}/slow.json`)}`
        )
        await js(`document.querySelectorAll('.actions .el-dropdown button')[0]?.click()`)
        await wait(500)
        await js(
          `[...document.querySelectorAll('.tb-dropdown .el-dropdown-menu__item')]
            .find((i) => i.textContent.includes('检查更新'))?.click()`
        )

        const dlgButton = (text: string) => `(() => {
          const d = [...document.querySelectorAll('.el-dialog')]
            .filter((el) => el.getBoundingClientRect().width > 0).pop()
          if (!d) return false
          return [...d.querySelectorAll('button')].some((b) => b.textContent.includes(${JSON.stringify(text)}))
        })()`

        let hasBg = false
        for (let i = 0; i < 16; i += 1) {
          await wait(250)
          hasBg = (await js(dlgButton('后台下载'))) as boolean
          if (hasBg) break
        }
        push('检查更新里有「后台下载」按钮', hasBg)

        await js(`(() => {
          const d = [...document.querySelectorAll('.el-dialog')]
            .filter((el) => el.getBoundingClientRect().width > 0).pop()
          if (d) [...d.querySelectorAll('button')].find((b) => b.textContent.includes('后台下载'))?.click()
        })()`)
        await wait(400)
        push(
          '点后台下载后弹窗关掉了',
          (await js(
            `[...document.querySelectorAll('.el-dialog')].filter((el) => el.getBoundingClientRect().width > 0).length === 0`
          )) as boolean
        )

        // 状态栏那颗 chip 是用户唯一的线索：没有它，关窗之后就彻底不知道下到哪儿了
        const chipOf = `document.querySelector('.statusbar .chip.upd')?.textContent?.trim() || ''`
        let chipText = ''
        for (let i = 0; i < 12; i += 1) {
          await wait(150)
          chipText = ((await js(chipOf)) as string) || ''
          if (/\d+%/.test(chipText)) break
        }
        push('状态栏显示后台下载进度', /\d+%/.test(chipText), chipText)
        await shot('thshell-update-bg.png')

        let readyText = chipText
        for (let i = 0; i < 40; i += 1) {
          await wait(250)
          readyText = ((await js(chipOf)) as string) || ''
          if (readyText.includes('已下载')) break
        }
        push('下完后状态栏提示可以安装', readyText.includes('已下载'), readyText)
        push(
          '下载完成时弹了通知',
          (await js(`!!document.querySelector('.el-notification')`)) as boolean
        )

        // 点状态栏那颗 chip 回到弹窗：已经下好的包不该再让人等一遍
        await js(`document.querySelector('.statusbar .chip.upd')?.click()`)
        await wait(800)
        const backText = ((await js(`(() => {
          const d = [...document.querySelectorAll('.el-dialog')]
            .filter((el) => el.getBoundingClientRect().width > 0).pop()
          return d ? (d.textContent || '') : ''
        })()`)) as string) || ''
        push(
          '再打开时认得已下载的包',
          backText.includes('已下载完成') && ((await js(dlgButton('安装'))) as boolean),
          backText.slice(0, 40)
        )

        // 收尾：重新检查会主动丢掉旧包，更新源还原成原值 —— 后面那段要打开弹窗
        // 看"检查更新"的界面，不能被这个本地地址带偏（server 马上要关）
        await js(`(() => {
          const d = [...document.querySelectorAll('.el-dialog')]
            .filter((el) => el.getBoundingClientRect().width > 0).pop()
          if (d) [...d.querySelectorAll('button')].find((b) => b.textContent.includes('重新检查'))?.click()
        })()`)
        await wait(900)
        await js(`window.__store.config.settings.updateFeed = ${JSON.stringify(prevFeed || '')}`)
        await js(`[...document.querySelectorAll('.el-dialog')]
          .filter((el) => el.getBoundingClientRect().width > 0)
          .pop()?.querySelector('.el-dialog__headerbtn')?.click()`)
        await wait(300)

        server.close()

        // 8. 界面上「检查更新」能打开（没配更新源时应该是引导去配置，而不是空白）
        await wait(400)
        await js(`document.querySelectorAll('.actions .el-dropdown button')[0]?.click()`)
        await wait(600)
        const items = (await js(
          `[...document.querySelectorAll('.tb-dropdown .el-dropdown-menu__item')].map((i) => i.textContent.trim())`
        )) as string[]
        push('下拉里有「检查更新」', items.some((t) => t.includes('检查更新')), items.join(' | '))

        await js(
          `[...document.querySelectorAll('.tb-dropdown .el-dropdown-menu__item')]
            .find((i) => i.textContent.includes('检查更新'))?.click()`
        )
        await wait(1500)
        // 取"最后打开的那个可见弹窗"的正文：比按标题匹配稳，
        // 弹窗的标题节点在 Element Plus 各版本里位置不一样
        const dlgText = (await js(`(() => {
          const ds = [...document.querySelectorAll('.el-dialog')]
            .filter((el) => el.getBoundingClientRect().width > 0)
          const d = ds[ds.length - 1]
          return d ? (d.textContent || '').trim() : ''
        })()`)) as string
        push('弹窗打开了', dlgText.length > 0, dlgText.slice(0, 40))
        // 更新源为空时现在会自动去查 GitHub —— 这条只断言"有反馈、不是空白"，
        // 不断言具体文案（联网结果取决于网络，不该让冒烟跟着飘）
        push(
          '查更新的瞬间就有反馈，不是空白',
          dlgText.includes('检查') || dlgText.includes('版本') || dlgText.includes('更新源'),
          dlgText.slice(0, 60)
        )
        await shot('thshell-update.png')
        await js(`[...document.querySelectorAll('.el-dialog')]
          .filter((el) => el.getBoundingClientRect().width > 0)
          .pop()?.querySelector('.el-dialog__headerbtn')?.click()`)

        for (const [name, ok, detail] of checks) {
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
        }
        const badCount = checks.filter((c) => !c[1]).length
        console.log(`[smoke] update ${badCount ? badCount + ' 项失败' : '全部通过'}（${checks.length} 项）`)
        finish()
        return
      }

      // bar 模式：标题栏菜单栏（收起侧边栏 + 关于下拉里的 关于/配置/使用说明）。
      // 这组不依赖 SSH —— 侧边栏和三个弹窗都跟服务器状态无关，所以能独立跑，
      // 连不上测试机时也能拿它验界面。
      if (mode === 'bar') {
        await wait(1200)

        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])

        // 打赏紧跟在关于后面，所以操作区最后一颗是打赏、倒数第二是「关于」下拉
        const actionsTail = (await js(`(() => {
          const box = document.querySelector('.actions')
          if (!box) return null
          const kids = [...box.children]
          return {
            last: kids[kids.length - 1]?.getAttribute('aria-label') || '',
            prev: (kids[kids.length - 2]?.className || '')
          }
        })()`)) as { last: string; prev: string } | null
        push(
          '「打赏」是操作区最后一个按钮',
          !!actionsTail && actionsTail.last.includes('打赏'),
          actionsTail ? actionsTail.last : '没有 .actions'
        )
        push(
          '它前面紧挨着「关于」',
          !!actionsTail && actionsTail.prev.includes('about-wrap'),
          actionsTail ? actionsTail.prev : ''
        )

        // 设置 / 关于 / 打赏这三个是纯图标按钮：描边必须是透明的，否则像浮在标题栏上的圆片
        const circleBorder = (await js(`(() => {
          const bs = [...document.querySelectorAll('.actions .el-button.is-circle')]
          return bs.length ? bs.map((b) => getComputedStyle(b).borderTopColor) : null
        })()`)) as string[] | null
        push(
          '设置 / 关于 / 打赏 三个圆按钮没有描边',
          !!circleBorder && circleBorder.length === 3 && circleBorder.every((c) => c === 'rgba(0, 0, 0, 0)'),
          circleBorder ? circleBorder.join(' / ') : '没找到圆按钮'
        )

        // 侧边栏开关键固定在标题栏：只有图标、没有文字，标题栏左侧才不至于被一串汉字占住
        const tbToggle = (await js(`(() => {
          const b = document.querySelector('.menubar .mb')
          if (!b) return null
          return {
            // 原生 title 已换成 el-tooltip，可访问名改挂 aria-label（系统白条不出现在产品里）
            title: b.getAttribute('aria-label') || '',
            text: (b.textContent || '').trim(),
            hasIcon: !!b.querySelector('.el-icon')
          }
        })()`)) as { title: string; text: string; hasIcon: boolean } | null
        push(
          '标题栏有侧边栏开关，且只有图标没有文字',
          !!tbToggle && tbToggle.hasIcon && !tbToggle.text && tbToggle.title.includes('收起侧边栏'),
          tbToggle ? `title=${tbToggle.title} 文字「${tbToggle.text}」` : '没有'
        )

        // 搜索行回到两个控件：输入框 + 新建分组（收起按钮已经搬回标题栏）
        const searchRow = (await js(`(() => {
          const row = document.querySelector('.sidebar .search-row')
          if (!row) return null
          const kids = [...row.children]
          const last = kids[kids.length - 1]
          return {
            n: kids.length,
            lastIsBtn: !!last && last.tagName === 'BUTTON' && last.classList.contains('is-circle')
          }
        })()`)) as { n: number; lastIsBtn: boolean } | null
        push('搜索行只有两个控件（输入框 + 新建分组）', !!searchRow && searchRow.n === 2, `${searchRow?.n ?? 0} 个`)
        push('最后一个按钮是「新建分组」', !!searchRow && searchRow.lastIsBtn, searchRow?.lastIsBtn ? '是按钮' : '不是按钮')

        // 收起是 v-show（display:none），量宽度比读 style 可靠
        const sideW = async () =>
          (await js(`(() => {
            const el = document.querySelector('.sidebar')
            if (!el) return -1
            if (getComputedStyle(el).display === 'none') return 0
            return Math.round(el.getBoundingClientRect().width)
          })()`)) as number

        const before = await sideW()
        push('侧边栏初始可见', before > 100, `${before}px`)

        // 收起 / 展开都点标题栏那一颗（同一颗按钮，图标和 title 跟着状态变）
        await js(`document.querySelector('.menubar .mb')?.click()`)
        await wait(450)
        const folded = await sideW()
        push('点标题栏的开关能收起', folded === 0, `${before} → ${folded}px`)

        const rescue = (await js(`(() => {
          const b = document.querySelector('.menubar .mb')
          if (!b) return null
          return {
            title: b.getAttribute('aria-label') || '',
            text: (b.textContent || '').trim(),
            hasIcon: !!b.querySelector('.el-icon')
          }
        })()`)) as { title: string; text: string; hasIcon: boolean } | null
        push(
          '收起后同一颗按钮换成「展开」',
          !!rescue && rescue.hasIcon && !rescue.text && rescue.title.includes('展开'),
          rescue ? `title=${rescue.title} 文字「${rescue.text}」` : '没有'
        )
        await shot('thshell-bar-folded.png')

        await js(`document.querySelector('.menubar .mb')?.click()`)
        await wait(450)
        const reopened = await sideW()
        push('再点一次展开回来', reopened > 100, `${reopened}px`)
        push(
          '展开后按钮回到「收起」，且没多出一颗',
          (await js(`(() => {
            const bs = [...document.querySelectorAll('.menubar .mb')]
            return bs.length === 1 && (bs[0].getAttribute('aria-label') || '').includes('收起侧边栏')
          })()`)) as boolean,
          ''
        )

        // Ctrl+B 走的是 App 里的同一个 keydown 监听；用合成事件，不碰真键盘
        const ctrlB = `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }))`
        await js(ctrlB)
        await wait(400)
        const byKey = await sideW()
        push('Ctrl+B 也能收起', byKey === 0, `${byKey}px`)
        await js(ctrlB)
        await wait(400)
        push('Ctrl+B 再按一次展开', (await sideW()) > 100)

        // 判断某个弹窗是不是真的开着：藏起来的 el-dialog 宽度是 0
        const dialogOpen = async (title: string) =>
          (await js(`(() => {
            const d = [...document.querySelectorAll('.el-dialog')]
              .filter((el) => el.getBoundingClientRect().width > 0)
              .find((el) => (el.querySelector('.el-dialog__title')?.textContent || '').includes(${JSON.stringify(title)}))
            return !!d
          })()`)) as boolean

        const closeDialog = () =>
          js(`[...document.querySelectorAll('.el-dialog')]
            .filter((el) => el.getBoundingClientRect().width > 0)
            .pop()?.querySelector('.el-dialog__headerbtn')?.click()`)

        const openAbout = async () => {
          await js(`document.querySelectorAll('.actions .el-dropdown button')[0]?.click()`)
          await wait(600)
        }
        const clickMenu = (text: string) =>
          js(`[...document.querySelectorAll('.tb-dropdown .el-dropdown-menu__item')]
            .find((i) => i.textContent.trim() === ${JSON.stringify(text)})?.click()`)

        await openAbout()
        const menuItems = (await js(
          `[...document.querySelectorAll('.tb-dropdown .el-dropdown-menu__item')].map((i) => i.textContent.trim())`
        )) as string[]
        push('关于下拉有三项', menuItems.length === 3, menuItems.join(' | '))
        push(
          '三项是 关于 / 检查更新 / 使用说明',
          menuItems.join('|') === '关于 ThShell|检查更新|使用说明',
          menuItems.join('|')
        )
        await shot('thshell-bar-about.png')

        // 下拉项的选中底色必须跟侧栏选中项是同一个 token（--accent-soft）。
        // EP 默认用 primary-light-9，深色主题下会浮出一层青绿，跟侧栏不是一套语言。
        // 用"把变量解析成实际颜色再比对"来断言，比写死 rgba 值耐主题切换。
        const tint = (await js(`(() => {
          const root = document.querySelector('.tb-dropdown')
          if (!root) return { same: false, why: '下拉没挂上 .tb-dropdown' }
          const item = [...root.querySelectorAll('.el-dropdown-menu__item')]
            .find((i) => i.textContent.includes('检查更新'))
          if (!item) return { same: false, why: '没找到检查更新那一项' }
          item.focus()
          const got = getComputedStyle(item).backgroundColor
          const raw = getComputedStyle(root).getPropertyValue('--accent-soft').trim()
          const probe = document.createElement('div')
          probe.style.backgroundColor = raw
          document.body.appendChild(probe)
          const want = getComputedStyle(probe).backgroundColor
          probe.remove()
          return { same: got === want, got, want }
        })()`)) as { same: boolean; got?: string; want?: string; why?: string }
        push(
          '下拉选中底色与侧栏选中项一致',
          tint.same,
          tint.why ?? `选中 ${tint.got} / 侧栏 ${tint.want}`
        )
        await shot('thshell-bar-dropdown-tint.png')

        // 「配置」已经从下拉里拿掉了 —— 齿轮就贴在旁边，重复一项只会让人多想一秒
        // 按 aria-label 精确定位：打赏按钮加进来后，操作区最后一颗不再是齿轮
        await js(`(() => {
          const b = [...document.querySelectorAll('.actions > button.el-button')]
            .find((x) => (x.getAttribute('aria-label') || '').includes('设置'))
          b?.click()
        })()`)
        await wait(700)
        push('齿轮按钮打开设置弹窗', await dialogOpen('设置'))
        // 更新源已经内置，设置里不该再冒出那个输入框 —— 加回来就等于又把选择推给用户
        const feedInput = (await js(`(() => {
          const d = [...document.querySelectorAll('.el-dialog')]
            .filter((el) => el.getBoundingClientRect().width > 0).pop()
          if (!d) return -1
          return [...d.querySelectorAll('input')].filter(
            (i) => /latest\\.json|releases\\/latest/.test(i.placeholder || '') ||
                   /^https:\\/\\/github/.test(i.value || '')
          ).length
        })()`)) as number
        push('设置里没有「更新源」输入框', feedInput === 0, feedInput < 0 ? '弹窗没找到' : `相关输入框 ${feedInput} 个`)
        await closeDialog()
        await wait(500)

        await openAbout()
        await clickMenu('使用说明')
        await wait(700)
        push('「使用说明」打开帮助弹窗', await dialogOpen('使用说明'))
        await shot('thshell-bar-help.png')
        await closeDialog()
        await wait(500)

        await openAbout()
        await clickMenu('关于 ThShell')
        await wait(700)
        push('「关于」打开关于弹窗', await dialogOpen('关于 ThShell'))
        const verText = (await js(`(() => {
          const d = [...document.querySelectorAll('.el-dialog')]
            .filter((el) => el.getBoundingClientRect().width > 0)
            .find((el) => (el.querySelector('.el-dialog__title')?.textContent || '').includes('关于 ThShell'))
          if (!d) return ''
          return [...d.querySelectorAll('.row')].map((r) => r.textContent.trim()).join(' / ')
        })()`)) as string
        // Electron / Chromium / Node 三个版本号必须真的取到，不能是占位的「—」
        push('版本档案取到了（不是占位符）', /\d+\.\d+\.\d+/.test(verText) && !verText.includes('—'), verText)
        await shot('thshell-bar-about-dialog.png')
        await closeDialog()
        await wait(400)

        // 打赏：标题栏最后一个圆按钮点了要弹收款码，图片必须真的加载出来（不是碎图）
        await js(`(() => {
          const b = [...document.querySelectorAll('.actions > button.el-button')]
            .find((x) => (x.getAttribute('aria-label') || '').includes('打赏'))
          b?.click()
        })()`)
        await wait(700)
        push('打赏按钮打开打赏弹窗', await dialogOpen('打赏'))
        const qr = (await js(`(() => {
          const d = [...document.querySelectorAll('.el-dialog')]
            .filter((el) => el.getBoundingClientRect().width > 0)
            .find((el) => (el.querySelector('.el-dialog__title')?.textContent || '').includes('打赏'))
          const img = d?.querySelector('.donate-dialog .qr, .qr')
          if (!img) return null
          return { loaded: img.complete && img.naturalWidth > 0, w: img.naturalWidth, src: img.getAttribute('src')?.slice(0, 40) }
        })()`)) as { loaded: boolean; w: number; src: string } | null
        push('收款二维码图片已加载', !!qr?.loaded, qr ? `naturalWidth=${qr.w} src=${qr.src}` : '没有图片')
        await shot('thshell-bar-donate.png')
        await closeDialog()
        await wait(400)

        for (const [name, ok, detail] of checks) {
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
        }
        const bad = checks.filter((c) => !c[1]).length
        console.log(`[smoke] bar ${bad ? bad + ' 项失败' : '全部通过'}（${checks.length} 项）`)
        finish()
        return
      }

      // menu 模式：连上第一台服务器 → 文件页 → 依次右键远程行、本地行、再点开属性，
      // 用来目检右键菜单的分组、图标、禁用态和边缘防溢出。
      if (mode === 'menu') {
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(3000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        await wait(1800)

        const rightClick = (paneIndex: number, rowIndex: number, x: number, y: number) =>
          js(
            `document.querySelectorAll('.fm .pane')[${paneIndex}]` +
              `?.querySelectorAll('.rows .row')[${rowIndex}]` +
              `?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: ${x}, clientY: ${y} }))`
          )

        const closeMenu = () =>
          js(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)

        // 远程文件 → 下载/编辑/在终端中打开那套
        await rightClick(1, 2, 620, 300)
        await wait(500)
        await shot('thshell-menu-remote.png')

        // 本地文件
        await closeMenu()
        await wait(250)
        await rightClick(0, 3, 300, 320)
        await wait(450)
        await shot('thshell-menu-local.png')

        // 属性面板
        await js(
          `[...document.querySelectorAll('.ctx-item')].find((e) => e.textContent.includes('属性'))?.click()`
        )
        await wait(700)
        await shot('thshell-props.png')

        // 关掉属性，右键远程栏空白处 → 当前目录那套菜单
        await js(`document.querySelector('.el-dialog__headerbtn')?.click()`)
        await wait(400)
        await js(
          `document.querySelectorAll('.fm .pane')[1]?.querySelector('.rows')` +
            `?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 700, clientY: 640 }))`
        )
        await wait(450)
        await shot('thshell-menu-blank.png')

        // 贴着窗口右下角右键 → 菜单应该自动翻到光标左上方，不被窗口切掉
        await closeMenu()
        await wait(250)
        const bounds = mainWindow!.getContentBounds()
        await js(
          `document.querySelectorAll('.fm .pane')[1]?.querySelector('.rows')` +
            `?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,` +
            ` clientX: ${bounds.width - 8}, clientY: ${bounds.height - 8} }))`
        )
        await wait(450)
        await shot('thshell-menu-edge.png')

        // 验证「在终端中打开」：右键远程目录 → 点菜单 → 终端里应出现 cd 命令
        await closeMenu()
        await wait(250)
        await rightClick(1, 0, 620, 240)
        await wait(400)
        await js(
          `[...document.querySelectorAll('.ctx-item')].find((e) => e.textContent.includes('在终端中打开'))?.click()`
        )
        await wait(900)
        await shot('thshell-terminal-cd.png')

        // 侧栏服务器行的「连接」按钮只在悬停时出现，得真的把指针移过去才能看到尺寸
        const row = (await js(`(() => {
          const el = document.querySelector('.server-item')
          if (!el) return null
          const r = el.getBoundingClientRect()
          return { x: Math.round(r.right - 18), y: Math.round(r.top + r.height / 2) }
        })()`)) as { x: number; y: number } | null
        if (row) {
          mainWindow!.focus()
          mainWindow!.webContents.sendInputEvent({ type: 'mouseMove', x: row.x, y: row.y })
          await wait(700)
          await shot('thshell-sidebar-hover.png')
        }

        /* 原生菜单栏必须不存在：Electron 默认那份是英文的 File / Edit / View / Window / Help，
           平时 autoHideMenuBar 藏着，但按一下 Alt 就冒出来，还把自绘标题栏顶下去一截。
           菜单栏画在原生框上，capturePage 截不到，所以只能在主进程直接看有没有 */
        const appMenu = Menu.getApplicationMenu()
        const menuOk =
          process.platform === 'darwin'
            ? !!appMenu // macOS 不能没有菜单，否则 Cmd+C / Cmd+Q 全废
            : appMenu === null
        const failed = menuOk ? 0 : 1
        console.log(
          `[smoke] ${menuOk ? 'PASS' : 'FAIL'} 没有原生菜单栏（按 Alt 不会冒出 File/Edit/…）：${
            appMenu ? appMenu.items.map((i) => i.label || i.role).join(' / ') : 'null'
          }`
        )
        console.log(`[smoke] menu ${failed ? '1 项失败' : '全部通过'}（另出 9 张目检截图）`)

        finish()
        return
      }

      // transfer 模式：连上第一台服务器 → 切到文件页 → 灌几条假进度，
      // 专门用来目检传输行与底部传输面板的排版，不用真传文件。
      if (mode === 'transfer') {
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(3000)
        await js(
          `[...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes('文件'))?.click()`
        )
        // 等文件页把目录列出来，list 的入参就是当前标签页真实的 sessionId
        await wait(1800)

        const checks: [string, boolean, string][] = []
        const push = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])

        const MB = 1024 * 1024
        const base = { sessionId: lastSessionId, elapsed: 12_000 }
        const rows = [
          {
            transferId: 'smoke-up',
            direction: 'upload',
            filename: 'database-2026-11-09.tar.gz',
            from: 'D:\\backup\\2026-11-09\\database-2026-11-09.tar.gz',
            to: '/data/backup/database-2026-11-09.tar.gz',
            transferred: 512 * MB,
            total: 1434 * MB,
            speed: Math.round(12.4 * MB),
            done: false
          },
          {
            transferId: 'smoke-dir',
            direction: 'download',
            filename: 'dmbak（1284 个文件）',
            from: '/home/oracle/dmbak',
            to: 'C:\\Users\\admin\\Downloads\\dmbak',
            dir: true,
            transferred: 2140 * MB,
            total: 8602 * MB,
            speed: Math.round(6.8 * MB),
            fileCount: 1284,
            fileDone: 372,
            done: false
          }
        ]
        for (const row of rows) mainWindow!.webContents.send('sftp:progress', { ...base, ...row })
        await wait(400)

        // 展开/收起状态是记在 localStorage 的，上一次跑完可能还是展开的 ——
        // 先把状态归一化成"收起"，再断言收起态，否则这一组能不能过取决于上一次跑成什么样
        if (await js(`!!document.querySelector('.dock .dock-list')`)) {
          await js(`document.querySelector('.dock .head')?.click()`)
          await wait(300)
        }

        // 底部的传输面板默认是收起的：先断言"收起时不占地方"，再点开看内容
        const collapsed = (await js(`(() => {
          const dock = document.querySelector('.dock')
          if (!dock) return { ok: false, h: 0, head: '' }
          return {
            ok: !dock.querySelector('.dock-list'),
            h: Math.round(dock.getBoundingClientRect().height),
            head: dock.querySelector('.head')?.textContent?.replace(/\\s+/g, ' ').trim() || ''
          }
        })()`)) as { ok: boolean; h: number; head: string }
        push('底部有传输面板', collapsed.h > 0, `高 ${collapsed.h}px`)
        push('默认收起（不占主区域）', collapsed.ok && collapsed.h <= 36, `高 ${collapsed.h}px`)
        push('收起时也显示「N 个进行中」', collapsed.head.includes('个进行中'), collapsed.head.slice(0, 60))

        await js(`document.querySelector('.dock .head')?.click()`)
        await wait(500)

        const expanded = (await js(`(() => {
          const dock = document.querySelector('.dock')
          const rows = dock ? [...dock.querySelectorAll('.row')] : []
          const text = rows.map((r) => r.textContent.replace(/\\s+/g, ' ').trim())
          const path = rows[0]?.querySelector('.path')?.textContent?.replace(/\\s+/g, ' ').trim() || ''
          return {
            open: !!dock?.querySelector('.dock-list'),
            n: rows.length,
            path,
            text,
            h: Math.round(dock?.getBoundingClientRect().height || 0)
          }
        })()`)) as { open: boolean; n: number; path: string; text: string[]; h: number }
        push('点一下能展开', expanded.open && expanded.h > 36, `高 ${expanded.h}px`)
        push('进行中的任务都在列表里', expanded.n >= 2, `${expanded.n} 行`)
        push(
          '每行都有「源 → 目标」',
          expanded.n >= 2 && expanded.text.every((t) => t.includes('→')),
          expanded.path.slice(0, 70)
        )
        // 两个方向的路径都要原样保留：上传的本地路径带反斜杠和盘符，最容易被转义吃掉
        push(
          '上传的源路径是原始本地路径',
          expanded.text.some((t) => t.includes('D:\\backup\\2026-11-09')),
          expanded.text.find((t) => t.includes('D:\\backup'))?.slice(0, 80) || '没找到'
        )

        /**
         * 拖动标题栏改记录区高度。
         *
         * 合成 PointerEvent 是能跑到 window 上的监听里的（我们的 move/up 就挂在 window），
         * 只是浏览器不会为合成事件补 click —— 所以"拖完紧跟一次 click 不能收起面板"
         * 这条得自己 dispatch 一下才验得到。
         * 数值断言用的是行内的 --dock-h：max-height 是"上限"，内容不足时量渲染高度看不出变化。
         */
        const dockSize = async () =>
          (await js(`(() => {
            const l = document.querySelector('.dock .dock-list')
            if (!l) return { v: 0, rect: 0, stored: 0 }
            return {
              v: Math.round(parseFloat(l.style.getPropertyValue('--dock-h')) || 0),
              rect: Math.round(l.getBoundingClientRect().height),
              stored: Math.round(Number(localStorage.getItem('thshell.transferDock.height')) || 0)
            }
          })()`)) as { v: number; rect: number; stored: number }

        /**
         * dy > 0 是往下拖（变矮），dy < 0 是往上拖（变高）。
         *
         * 这里必须走 sendInputEvent，不能用合成 PointerEvent：
         * 合成事件是直接 dispatch 到监听器上的，绕过了 Chromium 的 hit-test，
         * 于是"元素被别的层盖住、或者压根没接到 pointerdown"这类问题一条都验不出来 ——
         * 之前就是这么放过去的（真实鼠标拖不动，冒烟却全绿）。
         */
        const dragHead = async (dy: number) => {
          const box = (await js(`(() => {
            const h = document.querySelector('.dock .head')
            if (!h) return null
            const r = h.getBoundingClientRect()
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), bottom: window.innerHeight - 2 }
          })()`)) as { x: number; y: number; bottom: number } | null
          if (!box) throw new Error('拖拽手柄不在')
          const wc = mainWindow!.webContents
          // 起点别落在「清空」按钮上
          const x = Math.round(box.x * 0.35)
          wc.sendInputEvent({ type: 'mouseMove', x, y: box.y })
          await wait(60)
          wc.sendInputEvent({ type: 'mouseDown', x, y: box.y, button: 'left', clickCount: 1 })
          await wait(60)
          // 真实拖动是一串 move，不是一步到位；分 8 步走，每步让一帧
          const target = Math.max(2, Math.min(box.bottom, box.y + dy))
          const steps = 8
          for (let i = 1; i <= steps; i++) {
            const y = Math.round(box.y + ((target - box.y) * i) / steps)
            wc.sendInputEvent({ type: 'mouseMove', x, y, button: 'left' })
            await wait(24)
          }
          wc.sendInputEvent({ type: 'mouseUp', x, y: target, button: 'left', clickCount: 1 })
          await wait(260)
        }

        const headCursor = (await js(
          `getComputedStyle(document.querySelector('.dock .head')).cursor`
        )) as string
        push('展开时标题栏是上下拖拽的手柄', headCursor === 'ns-resize', headCursor)
        // 右侧箭头是点击收起的按钮，不能跟着标题栏变成 ns-resize
        const chevCursor = (await js(
          `getComputedStyle(document.querySelector('.dock .h-chev')).cursor`
        )) as string
        push('展开时收起箭头是指针光标', chevCursor === 'pointer', chevCursor)

        // 往下狠拖：变矮，而且要真的落在列表的渲染高度上
        await dragHead(600)
        const lowest = await dockSize()
        push(
          '往下拖真的变矮（作用到渲染高度，不只是改了个变量）',
          lowest.v < 260 && lowest.rect === lowest.v,
          `上限 ${lowest.v}px / 实测 ${lowest.rect}px`
        )

        /* 用户报的"拖不动"就出在这：以前 --dock-h 只当 max-height 用，
         * 记录只有两三条时内容本来就撑不满上限，往上拖把 260 改成 400
         * 界面上一点变化都没有。现在拖过一次就锁成固定高度，拖多少就是多少。 */
        const sizing = (await js(`(() => {
          const l = document.querySelector('.dock .dock-list')
          const cs = getComputedStyle(l)
          return { h: cs.height, max: cs.maxHeight, manual: l.classList.contains('manual') }
        })()`)) as { h: string; max: string; manual: boolean }
        push(
          '拖过之后列表是固定高度，不再只是"上限"',
          sizing.manual && sizing.max === 'none' && Math.round(parseFloat(sizing.h)) === lowest.v,
          `height=${sizing.h} max-height=${sizing.max}`
        )

        // 浏览器在真实拖动后一定会补一个 click，不能让它把面板收起来
        await js(`document.querySelector('.dock .head').click()`)
        await wait(200)
        push(
          '拖完紧跟的那次点击不会把面板收起',
          (await js(`!!document.querySelector('.dock .dock-list')`)) as boolean,
          ''
        )

        // 窗口够高时一次就拖到底了；不够高再往上顶一次补到最小高度
        if (lowest.v > 56) await dragHead(-(lowest.v - 56 + 30))
        const floor = await dockSize()
        push('能压到最小高度（56 = 一条记录）', floor.v === 56 && floor.rect === 56, `${lowest.v} → ${floor.v}px`)

        // 再往上拖 90px：像素级跟着走，并且记进 localStorage
        await dragHead(-90)
        const taller = await dockSize()
        push('往上拖按像素长高', taller.v === 146 && taller.rect === 146, `${floor.v} → ${taller.v}px`)
        push('高度记在本机（下次打开还是这个高度）', taller.stored === 146, `localStorage=${taller.stored}`)

        // 恢复默认高度，后面的截图和排版断言按 260 来（dy 为正 = 往下拖 = 变矮）
        await dragHead(taller.v - 260)
        push('可以再拖回默认高度', (await dockSize()).v === 260, `${taller.v} → 260px`)

        // 暂停 / 取消按钮：进行中的行必须各有两个，且提示文案对得上
        const btns = (await js(`(() => {
          const rows = [...document.querySelectorAll('.dock .row.live')]
          return {
            rows: rows.length,
            counts: rows.map((r) => r.querySelectorAll('.ctl .c-btn').length),
            titles: rows.flatMap((r) =>
              // 提示已经换成 el-tooltip（原生 title 是系统白条），可访问名挂在 aria-label 上
              [...r.querySelectorAll('.ctl .c-btn')].map((b) => b.getAttribute('aria-label') || '')
            )
          }
        })()`)) as { rows: number; counts: number[]; titles: string[] }
        push(
          '进行中的任务有暂停 + 取消两个按钮',
          btns.rows >= 2 && btns.counts.every((n) => n === 2),
          `${btns.rows} 行 / 按钮数 ${btns.counts.join('、')}`
        )
        push(
          '按钮提示文案正确',
          btns.titles.includes('暂停传输') && btns.titles.includes('取消传输'),
          btns.titles.join(' ')
        )

        // 暂停态：状态列和按钮都要跟着翻。主进程暂停时会强推一帧，这里直接模拟那一帧
        mainWindow!.webContents.send('sftp:progress', { ...base, ...rows[0], paused: true, speed: 0 })
        await wait(400)
        const pausedRow = (await js(`(() => {
          // 按文件名找那一行：列表按"最新的在最上面"排，位置不固定
          const row = [...document.querySelectorAll('.dock .row.live')]
            .find((r) => r.textContent.includes('database-2026-11-09.tar.gz'))
          return {
            text: (row?.textContent || '').replace(/\\s+/g, ' ').trim(),
            title: row?.querySelector('.ctl .c-btn')?.getAttribute('aria-label') || ''
          }
        })()`)) as { text: string; title: string }
        push('暂停后状态显示「已暂停」', pausedRow.text.includes('已暂停'), pausedRow.text.slice(0, 60))
        push('暂停后按钮变成「继续传输」', pausedRow.title === '继续传输', pausedRow.title)

        // 记录是主进程写的：塞两条假的，等它推 transfer:changed 让界面重拉
        const now = Date.now()
        const fake = [
          {
            id: 'smoke-rec-ok',
            direction: 'download' as const,
            filename: 'dmbak（1284 个文件）',
            from: '/home/oracle/dmbak',
            to: 'C:\\Users\\admin\\Downloads\\dmbak',
            name: 'dmbak',
            dir: true,
            size: 8602 * MB,
            at: now - 60_000,
            ms: 214_000
          },
          {
            id: 'smoke-rec-fail',
            direction: 'upload' as const,
            filename: 'qc_data.csv',
            from: 'D:\\export\\qc_data.csv',
            to: '/database/qc_data.csv',
            name: 'qc_data.csv',
            size: 32 * MB,
            at: now - 3_600_000,
            ms: 1_200,
            error: '权限不足：/database/qc_data.csv'
          },
          /**
           * 手动取消的那条：主进程写的是 canceled 而不是 error。
           * 曾经界面只认 error，于是取消的记录被显示成绿色的「已完成」——
           * 用户明明点了取消，界面却说他传完了。
           */
          {
            id: 'smoke-rec-canceled',
            direction: 'upload' as const,
            filename: 'db-dump.sql',
            from: 'D:\\dump\\db-dump.sql',
            to: '/database/db-dump.sql',
            name: 'db-dump.sql',
            size: 1_800 * MB,
            at: now - 7_200_000,
            ms: 8_400,
            canceled: true
          },
          /** 专门给右键菜单用：验完就删掉，不留给用户 */
          {
            id: 'smoke-rec-delete',
            direction: 'download' as const,
            filename: 'delete-me.tar.gz',
            from: '/tmp/delete-me.tar.gz',
            to: 'C:\\Users\\admin\\Downloads\\delete-me.tar.gz',
            name: 'delete-me.tar.gz',
            size: 12 * MB,
            at: now - 30_000,
            ms: 3_000
          }
        ]
        for (const rec of fake) appendTransfer(rec)
        mainWindow!.webContents.send('transfer:changed')
        await wait(600)

        const withHistory = (await js(`(() => {
          const dock = document.querySelector('.dock')
          const rows = dock ? [...dock.querySelectorAll('.row')] : []
          const text = rows.map((r) => r.textContent.replace(/\\s+/g, ' ').trim())
          return { n: rows.length, text, fail: text.filter((t) => t.includes('失败')).length }
        })()`)) as { n: number; text: string[]; fail: number }
        push('历史记录进了同一个列表', withHistory.n >= 4, `${withHistory.n} 行`)
        push('记下了源目录', withHistory.text.some((t) => t.includes('/home/oracle/dmbak')), '')
        push('记下了目标目录', withHistory.text.some((t) => t.includes('Downloads\\dmbak')), '')
        push('目录传输标了「文件夹」', withHistory.text.some((t) => t.includes('文件夹')), '')
        push('失败的那条显示原因', withHistory.fail === 1, `${withHistory.fail} 行失败`)
        // 取消 ≠ 失败：既不能标成「已完成」（那是骗人），也不能标红（用户自己点的）
        push(
          '手动取消的那条显示「已取消」',
          withHistory.text.some((t) => t.includes('已取消')),
          ''
        )

        /**
         * 「清空」按钮必须真的能弹出确认气泡。
         *
         * 这里出过事故：为了把原生 title 统一换成 el-tooltip，按钮外面套了一层 tooltip，
         * 而 el-popconfirm 要求 #reference 是**真实 DOM 元素** —— 中间隔一层组件后它拿不到
         * 触发元素，点下去什么都不发生（气泡不出来、也没有报错，全靠肉眼发现）。
         * 用真实点击而不是合成 click：连"按钮有没有被别的层盖住"一起验。
         */
        const clearBtn = (await js(`(() => {
          const b = document.querySelector('.dock .h-btn')
          if (!b) return null
          const r = b.getBoundingClientRect()
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
        })()`)) as { x: number; y: number } | null
        let confirmShown = false
        if (clearBtn) {
          const wc = mainWindow!.webContents
          wc.sendInputEvent({ type: 'mouseMove', x: clearBtn.x, y: clearBtn.y })
          await wait(80)
          wc.sendInputEvent({ type: 'mouseDown', x: clearBtn.x, y: clearBtn.y, button: 'left', clickCount: 1 })
          await wait(40)
          wc.sendInputEvent({ type: 'mouseUp', x: clearBtn.x, y: clearBtn.y, button: 'left', clickCount: 1 })
          await wait(600)
          confirmShown = (await js(`(() => {
            const poppers = [...document.querySelectorAll('.el-popper')]
            return poppers.some(
              (p) => p.offsetParent !== null && p.textContent.includes('清空全部传输记录')
            )
          })()`)) as boolean
          // 点「取消」收场：记录还在，后面的排版断言不受影响
          await js(`(() => {
            const btn = [...document.querySelectorAll('.el-popper button')]
              .find((b) => b.textContent.trim() === '取消')
            btn?.click()
            return !!btn
          })()`)
          await wait(350)
        }
        push('点「清空」弹出确认气泡', !!clearBtn && confirmShown, clearBtn ? '' : '按钮不在')

        // 排版这种事用眼睛看每回说法都不一样，直接量：进度条和它那行的数字中心对不上，
        // 就说明 flex 被挤换行了（数字掉到条下面，一行变两行）
        // 「不用滚」只能量前 4 行：用户真实历史攒到十几条时整块本来就该滚，
        // 拿 scrollHeight 去比会把"记录多了"错判成"行变高了"
        const geom = (await js(`(() => {
          const dock = document.querySelector('.dock')
          const list = dock?.querySelector('.dock-list')
          const live = [...(dock?.querySelectorAll('.row.live') || [])]
            .find((r) => r.textContent.includes('database-2026-11-09'))
          if (!list || !live) return { sameLine: false, barW: 0, first4: false, overflow: 999, rows: 0 }
          const bar = live.querySelector('.bar').getBoundingClientRect()
          const bytes = live.querySelector('.bytes').getBoundingClientRect()
          const rows = [...list.querySelectorAll('.row')]
          const box = list.getBoundingClientRect()
          const fourth = rows[3]?.getBoundingClientRect()
          return {
            sameLine: Math.abs(bar.top + bar.height / 2 - (bytes.top + bytes.height / 2)) < 8,
            barW: Math.round(bar.width),
            first4: rows.length >= 4 && !!fourth && fourth.bottom <= box.bottom + 1,
            overflow: list.scrollHeight - list.clientHeight,
            rows: dock.querySelectorAll('.row').length
          }
        })()`)) as { sameLine: boolean; barW: number; first4: boolean; overflow: number; rows: number }
        push('进度条和数字在同一行', geom.sameLine, `条宽 ${geom.barW}px`)
        push('进度条还有宽度（没被数字挤没）', geom.barW > 200, `条宽 ${geom.barW}px`)
        push('前四行装得进面板，不用滚', geom.first4, `${geom.rows} 行，整块溢出 ${geom.overflow}px`)

        // 记在文件里（重启还在），不是只活在内存
        const persisted = loadTransferLog().filter((r) => r.id.startsWith('smoke-rec-'))
        push('记录落盘且带双端路径', persisted.length === 4 && !!persisted[0].from && !!persisted[0].to, `${persisted.length} 条`)

        /** 右键菜单：下载记录能定位本地产物、也能删记录；上传记录只给删记录 */
        const menuFor = async (needle: string) => {
          const opened = (await js(`(() => {
            const row = [...document.querySelectorAll('.dock .row.done')]
              .find((r) => r.textContent.includes('${needle}'))
            if (!row) return false
            row.dispatchEvent(new MouseEvent('contextmenu', {
              bubbles: true, cancelable: true, clientX: 300, clientY: 400
            }))
            return true
          })()`)) as boolean
          await wait(200)
          const items = (await js(`[...document.querySelectorAll('body > .ctx-menu .ctx-item')]
            .map((e) => e.textContent.trim())`)) as string[]
          // 连分隔线一起取：只有一项的菜单顶上不该出现一条横线
          const parts = (await js(`[...(document.querySelector('body > .ctx-menu')?.children || [])]
            .map((e) => e.className)`)) as string[]
          return { opened, items, parts }
        }

        const dlMenu = await menuFor('delete-me.tar.gz')
        push(
          '下载记录右键有「在资源管理器中打开」',
          dlMenu.opened && dlMenu.items.some((t) => t.includes('在资源管理器中打开')),
          dlMenu.items.join(' | ')
        )
        push(
          '历史记录右键有「删除这条记录」',
          dlMenu.items.some((t) => t.includes('删除记录')),
          dlMenu.items.join(' | ')
        )
        const upMenu = await menuFor('qc_data.csv')
        push(
          '上传记录不显示「在资源管理器中打开」',
          upMenu.opened && !upMenu.items.some((t) => t.includes('在资源管理器中打开')),
          upMenu.items.join(' | ')
        )
        // 只有一个菜单项时最容易露馅：DOM 里如果留着前置的 .ctx-sep，
        // 菜单顶上就会凭空多一道横线（除了一行字什么都没有）
        push(
          '只有一项的菜单不留空分隔线',
          upMenu.parts.length === 1 && upMenu.parts[0].includes('ctx-item'),
          upMenu.parts.join(' | ')
        )

        // 菜单跟着最近一次右键的行走，删之前要重新右键目标行
        await menuFor('delete-me.tar.gz')

        // 真点一次删除：UI 和落盘都要少一条，但绝不碰本地文件（这里只删历史）
        await js(`(() => {
          const item = [...document.querySelectorAll('body > .ctx-menu .ctx-item')]
            .find((e) => e.textContent.includes('删除记录'))
          item?.click()
          return !!item
        })()`)
        await wait(450)
        const afterDelete = (await js(`(() => ({
          ui: [...document.querySelectorAll('.dock .row.done')]
            .some((r) => r.textContent.includes('delete-me.tar.gz')),
          menu: !!document.querySelector('body > .ctx-menu')
        }))()`)) as { ui: boolean; menu: boolean }
        push('点「删除这条记录」后该行消失、菜单收起', !afterDelete.ui && !afterDelete.menu, '')
        push(
          '删除只落盘到记录文件',
          !loadTransferLog().some((r) => r.id === 'smoke-rec-delete'),
          ''
        )

        /**
         * 拖高的效果得拿"记录比默认高度还多"的画面才看得出来：
         * 现在的假记录只有 5 行、内容撑不满 260，拖到 420 只会多出一片空白。
         * 所以临时塞 6 条长名字的记录，拖高、截图，再按 id 清掉（不碰用户真实历史）。
         */
        const extras = Array.from({ length: 6 }, (_, i) => ({
          id: `smoke-extra-${i}`,
          direction: (i % 2 ? 'download' : 'upload') as 'upload' | 'download',
          filename: `backup-part-${i + 1}.tar.gz`,
          from: i % 2 ? `/data/backup/backup-part-${i + 1}.tar.gz` : `D:\\backup\\backup-part-${i + 1}.tar.gz`,
          to: i % 2 ? `C:\\Users\\admin\\Downloads\\backup-part-${i + 1}.tar.gz` : `/data/backup/backup-part-${i + 1}.tar.gz`,
          name: `backup-part-${i + 1}.tar.gz`,
          size: (900 + i * 40) * MB,
          at: now - 86_400_000 - i * 3_600_000,
          ms: 40_000 + i * 9_000
        }))
        for (const rec of extras) appendTransfer(rec)
        mainWindow!.webContents.send('transfer:changed')
        await wait(600)

        await dragHead(-300)
        const tall = await dockSize()
        push('能拖到比默认更高的位置', tall.v > 260, `${tall.v}px`)
        await shot('thshell-transfer-tall.png')

        // 把临时记录清掉、高度拖回 260，再出正式截图
        removeTransfer(extras.map((r) => r.id))
        mainWindow!.webContents.send('transfer:changed')
        await wait(500)
        await dragHead(tall.v - 260)
        await wait(200)

        await shot('thshell-transfer.png')

        // 顺手验一下另一套皮下的对比度（进度条轨道、路径灰）。
        // 不能写死"设成 light 再看变没变"：用户配置本来就是浅色时什么都没发生，
        // 断言会假失败。所以按当前主题反过来切一次，断言"切了之后底色真的变了"。
        const current = (await js(`document.documentElement.dataset.theme || 'dark'`)) as string
        const flipped = current === 'light' ? 'dark' : 'light'
        const bgBefore = (await js(`getComputedStyle(document.body).backgroundColor`)) as string
        await js(`document.documentElement.dataset.theme = '${flipped}'`)
        await wait(500)
        const bgAfter = (await js(`getComputedStyle(document.body).backgroundColor`)) as string
        push('主题切换真的生效', bgAfter !== bgBefore, `${current}→${flipped} ${bgBefore}→${bgAfter}`)

        // 第二张统一出浅色皮（深色那张上面已经截过了）
        await js(`document.documentElement.dataset.theme = 'light'`)
        await wait(600)
        await shot('thshell-transfer-light.png')

        // 自己造的假记录要清掉，不能留在用户真实的传输历史里
        removeTransfer(fake.map((r) => r.id))

        // 面板是记在 localStorage 的，冒烟点开了就会一直开着。
        // 冒烟结束收回收起态，别让用户下次开应用看到一条莫名其妙展开的底栏
        if (await js(`!!document.querySelector('.dock .dock-list')`)) {
          await js(`document.querySelector('.dock .head')?.click()`)
          await wait(300)
        }
        push('冒烟结束把面板收回了收起态', !(await js(`!!document.querySelector('.dock .dock-list')`)), '')

        let failed = 0
        for (const [name, ok, detail] of checks) {
          if (!ok) failed += 1
          console.log(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '：' + detail : ''}`)
        }
        console.log(`[smoke] transfer ${failed ? failed + ' 项失败' : '全部通过'}（${checks.length} 项）`)

        finish()
        return
      }

      // connect 模式：自动双击侧栏第一台服务器，验证「配置读取 → IPC → SSH → 终端」整条链路
      if (mode === 'connect') {
        await wait(1500)
        await js(
          `document.querySelector('.server-item')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`
        )
        await wait(5000)
        await shot('thshell-connect.png')

        // 顺带看一眼终端右键菜单（样式和文件管理的菜单共用一套全局类）
        await js(
          `document.querySelector('.term-host')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 420, clientY: 300 }))`
        )
        await wait(500)
        await shot('thshell-term-menu.png')

        // 真页签上再验一遍右键菜单：假页签没有 sessionId，走不到"关闭时断开 SSH"那条路径
        await js(
          `document.querySelector('.tabbar .tab')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 60 }))`
        )
        await wait(600)
        await shot('thshell-tab-menu-real.png')
        const closed = await js(`(() => {
          const el = [...document.querySelectorAll('.ctx-menu .ctx-item')]
            .find((e) => e.textContent.includes('关闭当前'))
          if (!el) return 'no-item'
          el.click()
          return 'ok'
        })()`)
        await wait(800)
        const left = await js(`document.querySelectorAll('.tabbar .tab').length`)
        console.log(
          `[smoke] ${closed === 'ok' && left === 0 ? 'PASS' : 'FAIL'} 真页签右键关闭: ${closed} / 剩余 ${left} 个页签`
        )

        finish()
        return
      }

      await wait(2200)
      await shot('thshell-smoke-1.png')

      // 弹窗（深色）
      await js(`document.querySelectorAll('.actions button')[0]?.click()`)
      await wait(800)
      await shot('thshell-smoke-2.png')

      // 关弹窗，切浅色主题，再各截一张 —— 一套冒烟覆盖两种主题
      await js(`document.querySelector('.el-dialog__headerbtn')?.click()`)
      await wait(500)
      await js(`document.documentElement.dataset.theme = 'light'`)
      await wait(700)
      await shot('thshell-smoke-3.png')
      await js(`document.querySelectorAll('.actions button')[0]?.click()`)
      await wait(800)
      await shot('thshell-smoke-4.png')

      finish()
    })
  }

  if (process.env.VITE_DEV_SERVER_URL) {
    const devUrl = new URL(process.env.VITE_DEV_SERVER_URL)
    // 冒烟时带 ?smoke=1，渲染层据此挂出测试用的 store 后门
    if (process.env.THSHELL_SMOKE) devUrl.searchParams.set('smoke', '1')
    mainWindow.loadURL(devUrl.toString())
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'), {
      search: process.env.THSHELL_SMOKE ? 'smoke=1' : undefined
    })
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

// ---------- 单实例：第二次启动时聚焦已有窗口 ----------
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    // 二次启动要把藏进托盘的窗口唤回，而不是只 focus 一个隐藏的窗口
    showWindow()
  })

  app.whenReady().then(() => {
    app.setAppUserModelId('com.meng.thshell')
    setupAppMenu()
    registerIpc()
    createWindow()
    createTray()

    app.on('activate', () => {
      // macOS 点 Dock 图标 / Windows 任务栏恢复：窗口在就唤回，不在就重建
      showWindow()
    })
  })
}

app.on('window-all-closed', () => {
  ssh.disconnectAll()
  // 本地 shell 是真正的子进程，不主动 kill 的话关窗后会留下 ConPTY 宿主残留
  localShell.closeAll()
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  // 系统级退出（任务管理器结束、注销等）也走这里，打开发行旗标让 close 放行
  isQuitting = true
  ssh.disconnectAll()
  localShell.closeAll()
})

function registerIpc(): void {
  // ---------- 配置 ----------
  register('version:catalog', (force?: boolean) => loadVersionCatalog(!!force))
  register('version:inventory', () => bundledInventory())
  register('config:load', () => store.load())
  register('config:save', (config) => store.save(config))

  // ---------- 原生窗口主题 ----------
  // 应用内的浅色只改 <html data-theme>，Windows 的原生标题栏跟的是系统深色模式，
  // 界面切浅色后标题栏还是黑的。nativeTheme.themeSource 会写 DWMWA_USE_IMMERSIVE_DARK_MODE，
  // 把标题栏一起带上（system = 还给系统设置）。
  register('theme:set', (theme: 'light' | 'dark' | 'system') => {
    nativeTheme.themeSource = theme
  })

  register('config:export', async () => {
    const result = await dialog.showSaveDialog({
      title: '导出连接配置',
      defaultPath: 'thshell-servers.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (result.canceled || !result.filePath) return null
    fs.writeFileSync(result.filePath, JSON.stringify(store.exportSanitized(), null, 2), 'utf-8')
    return result.filePath
  })

  register('config:import', async () => {
    const result = await dialog.showOpenDialog({
      title: '导入连接配置',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (result.canceled || !result.filePaths[0]) return null
    const raw = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf-8'))
    if (!Array.isArray(raw.servers)) throw new Error('文件格式不正确：缺少 servers 数组')
    return raw
  })

  // ---------- SSH ----------
  // docker logs -f 长连接日志流的登记表与清理函数在模块顶层（dockerLogStreams / clearDockerLogStreams），
  // 因为 ssh:disconnect 注册、Docker IPC 注册、docker 冒烟断言三处都要访问。
  register('ssh:connect', (config: ServerConfig, cols: number, rows: number) =>
    ssh.connect(config, cols, rows)
  )
  register('ssh:disconnect', (sessionId: string) => {
    ssh.disconnect(sessionId)
    clearMetricsState(sessionId)
    clearProcState(sessionId)
    clearServiceState(sessionId)
    clearDockerLogStreams(sessionId)
  })
  ipcMain.on('ssh:write', (_e, sessionId: string, data: string) => ssh.write(sessionId, data))
  ipcMain.on('ssh:resize', (_e, sessionId: string, cols: number, rows: number) =>
    ssh.resize(sessionId, cols, rows)
  )
  register('ssh:exec', (sessionId: string, command: string) => ssh.exec(sessionId, command))
  register('ssh:metrics', (sessionId: string) =>
    collectMetrics(sessionId, (command) => ssh.exec(sessionId, command))
  )
  register('ssh:sysinfo', (sessionId: string) =>
    collectSystemInfo((command) => ssh.exec(sessionId, command))
  )

  // ---------- 进程监控（htop 那一页） ----------
  register('ssh:procs', (sessionId: string) =>
    collectProcesses(sessionId, (command) => ssh.exec(sessionId, command))
  )
  register('ssh:proc-kill', (sessionId: string, pid: number, force: boolean) =>
    killProcess((command) => ssh.exec(sessionId, command), pid, force)
  )

  /**
   * sudo 授权：密码只在主进程内存里留一份，用于「免密 sudo 不通」的机器。
   *
   * 交互式终端里敲 `sudo -v` 也能达到同样效果（时间戳共享），但那要求用户自己想到；
   * 这里给一个显式入口，验证成功后本次会话内的所有提权操作都能直接过。
   */
  register('ssh:sudo-state', async (sessionId: string) => ({
    // root 会话不需要提权入口（进去也只会看到「当前账号就是 root」），
    // 界面据此把这颗按钮整个藏掉，别让它常驻在那儿占地方
    isRoot: await ssh.isRoot(sessionId),
    granted: ssh.hasSudoPassword(sessionId)
  }))
  register('ssh:sudo-grant', (sessionId: string, password: string) => {
    const pw = String(password ?? '')
    if (!pw) {
      ssh.setSudoPassword(sessionId, '')
      return { ok: false, message: '密码不能为空' }
    }
    const r = ssh.verifySudo(sessionId, pw)
    // 服务页把「没有免密 sudo」缓存过一次，授权成功后必须让缓存失效，否则还是点不动
    void r.then((res) => {
      if (res.ok) clearServiceState(sessionId)
    })
    return r
  })

  // ---------- 系统页上的写操作：挂盘 / 配网 ----------
  /**
   * mount 一个卡住的设备（网络盘、坏道盘）会让 exec 永远不回话，
   * 给它一个上限，别让界面一直转圈、用户以为点丢了。
   */
  const raceTimeout = <T>(task: Promise<T>, ms: number, what: string): Promise<T> =>
    Promise.race([
      task,
      new Promise<T>((_resolve, reject) =>
        setTimeout(() => reject(new Error(`${what} 超过 ${Math.round(ms / 1000)} 秒没有返回`)), ms)
      )
    ])

  register('syscfg:disks', (sessionId: string) =>
    listUnmountedDisks((command) => ssh.exec(sessionId, command))
  )
  register('syscfg:mount', (sessionId: string, req: MountRequest) =>
    raceTimeout(mountDisk((command) => ssh.exec(sessionId, command), req), 30_000, '挂载')
  )
  register('syscfg:netconfig', (sessionId: string, device: string) =>
    readNetConfig((command) => ssh.exec(sessionId, command), device)
  )
  register('syscfg:netapply', (sessionId: string, req: NetConfigApply) =>
    raceTimeout(applyNetConfig((command) => ssh.exec(sessionId, command), req), 20_000, '保存网络配置')
  )

  // ---------- 系统服务（systemctl） ----------
  register('services:list', (sessionId: string) =>
    raceTimeout(collectServices((command) => ssh.exec(sessionId, command)), 20_000, '读取服务列表')
  )
  /*
   * stop 一个卡住的 unit（比如 NFS 客户端、正在等 IO 的服务）systemctl 会阻塞，
   * 30 秒还不回话就报错退出，别让界面一直转圈。
   */
  register('services:action', (sessionId: string, name: string, action: ServiceAction) =>
    raceTimeout(
      serviceAction((command) => ssh.exec(sessionId, command), sessionId, name, action),
      30_000,
      `${name} 操作`
    )
  )
  /*
   * 日志量可以很大（-n 2000），但 journalctl 是本地读文件，正常几秒就回。
   * 超时不是「卡住」而是远端 IO 真的慢，如实报错比无限转圈好。
   */
  register('services:logs', (sessionId: string, name: string, query: ServiceLogQuery) =>
    raceTimeout(
      serviceLogs((command) => ssh.exec(sessionId, command), sessionId, name, query),
      20_000,
      `${name} 日志`
    )
  )

  // ---------- 本地终端 ----------
  register('shell:open', (cols: number, rows: number) => localShell.open(cols, rows))
  register('shell:close', (sessionId: string) => localShell.close(sessionId))
  ipcMain.on('shell:write', (_e, sessionId: string, data: string) =>
    localShell.write(sessionId, data)
  )
  ipcMain.on('shell:resize', (_e, sessionId: string, cols: number, rows: number) =>
    localShell.resize(sessionId, cols, rows)
  )

  // ---------- Docker ----------
  /**
   * 统一绑一条 exec 出来，模块里只关心命令本身，不碰会话管理。
   *
   * 本地终端的 sessionId 属于 localShell，没有 SSH 连接；按 id 分流到本机 POSIX 通道，
   * docker 命令（export / command -v / 2>/dev/null 那一套）在两边解释方式完全一致。
   * 判断用 localShell.has 而不是字符串前缀：SSH sessionId 由 ssh-manager 生成，
   * 本地由 randomUUID 生成，两者不可能撞，但语义上还是显式问本地池最稳。
   */
  const isLocalSession = (sessionId: string) => localShell.has(sessionId)
  const dock = (sessionId: string) => (command: string) =>
    isLocalSession(sessionId) ? execLocal(command) : ssh.exec(sessionId, command)

  /**
   * 长连接 exec（docker logs -f）：本地/远端按 sessionId 分流。
   * 回调形参刻意和 ssh.execFollow 一致，下面 handler 不用分两套。
   */
  const execFollowFor = (
    sessionId: string,
    command: string,
    onData: (text: string) => void,
    onEnd: (info: { code: number; error?: string }) => void
  ): { stop: () => void } =>
    isLocalSession(sessionId)
      ? execLocalFollow(command, onData, onEnd)
      : ssh.execFollow(sessionId, command, onData, onEnd)

  /** 双向字节流 exec（镜像导入导出 / registry push）：本地/远端按 sessionId 分流 */
  const openExecFor = (sessionId: string, command: string) =>
    isLocalSession(sessionId) ? openLocalExec(command) : ssh.openExec(sessionId, command)

  /** 单引号 shell 转义，给本地 cp 拼命令用（路径里的 ' 都不能被 shell 解释） */
  const sq = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`

  /**
   * 本地会话的「上传」= 在本机把归档复制到一个 POSIX 临时路径。
   * 远端语义下 SFTP 把包送到对方 /tmp；本地就是同一台机器，用 sh 的 cp 落到 /tmp，
   * 后续解包命令也在同一个 POSIX shell 里跑，路径两边一致。
   */
  const localUpload = async (from: string, to: string): Promise<void> => {
    const r = await execLocal(`mkdir -p ${sq(path.posix.dirname(to))} && cp -f ${sq(from)} ${sq(to)}`)
    if (r.code !== 0) throw new Error(`复制归档失败：${(r.stderr || r.stdout).trim().slice(0, 300)}`)
  }
  register('docker:probe', (sessionId: string) => probeDocker(dock(sessionId)))
  register('docker:overview', (sessionId: string) => dockerOverview(dock(sessionId)))
  register('docker:dataroot', (sessionId: string, req: DockerDataRootRequest) =>
    changeDataRoot(dock(sessionId), req, (step, message) =>
      safeSend('docker:dataroot-step', { sessionId, step, message })
    )
  )
  register('docker:registry-config-read', (sessionId: string) =>
    readRegistryConfig(dock(sessionId))
  )
  register('docker:registry-config-apply', (sessionId: string, req: any) =>
    applyRegistryConfig(dock(sessionId), req, (step, message) =>
      safeSend('docker:registry-config-step', { sessionId, step, message })
    )
  )
  register('docker:install-probe', (sessionId: string, source?: DockerInstallSource) =>
    probeInstall(dock(sessionId), source)
  )
  register('docker:latest-version', (sessionId: string, source?: DockerInstallSource) =>
    latestVersionFromSource(dock(sessionId), source || 'bundled')
  )
  register(
    'docker:install',
    async (
      sessionId: string,
      allowReplace?: boolean,
      source?: DockerInstallSource,
      version?: string
    ) => {
      const local = isLocalSession(sessionId)
      // 本地终端没有 SFTP：内置包模式要把包传到对方 /tmp，那是远端语义。
      // 本地安装请走联网模式（纯 shell 下载）或用系统自带的 Docker Desktop。
      if (local && (!source || source === 'bundled')) {
        throw new Error('本地终端安装 Docker 请选择联网模式；内置离线包仅用于远程服务器。')
      }
      // 联网模式只下载不上传，没必要为它开 SFTP
      const sftp = local || (source && source !== 'bundled') ? null : await ssh.getSftp(sessionId)
      const ctl = beginInstall(sessionId)
      try {
        return await installDocker(
          (command) =>
            local ? execLocal(command, ctl.signal) : ssh.exec(sessionId, command, ctl.signal),
          sftp
            ? (localPath, remotePath, transferId, onProgress) =>
                // 同一帧进度两处用：底部「传输」面板照常落盘，同时回传安装弹窗的日志行
                uploadLocal(
                  sftp,
                  localPath,
                  remotePath,
                  (p) => {
                    emitProgress(p)
                    onProgress?.(p.transferred, p.total)
                  },
                  sessionId,
                  transferId
                ).then(() => undefined)
            : async () => {
                throw new Error('联网模式不应上传文件')
              },
          (step, message, percent, fileKey, bytes) =>
            safeSend('docker:install-step', { sessionId, step, message, percent, fileKey, bytes }),
          {
            allowReplace: allowReplace === true,
            source,
            version,
            signal: ctl.signal,
            onCanceled: () => ctl.release(),
            execStream: streamExecFor(sessionId, ctl)
          }
        )
      } finally {
        endInstall(sessionId, ctl)
      }
    }
  )
  register('docker:containers', (sessionId: string) => dockerContainers(dock(sessionId)))
  register('docker:container-action', (sessionId: string, id: string, action: any, force?: boolean) =>
    dockerContainerAction(dock(sessionId), id, action, force)
  )
  register(
    'docker:container-restart-policy',
    (sessionId: string, id: string, policy: any, retries?: number) =>
      dockerUpdateRestart(dock(sessionId), id, policy, retries)
  )
  register('docker:compose-origin', (sessionId: string, id: string) =>
    dockerComposeOrigin(dock(sessionId), id)
  )
  register(
    'docker:apply-restart',
    (
      sessionId: string,
      id: string,
      policy: any,
      retries?: number,
      opts?: { writeConfig?: boolean; recreate?: boolean }
    ) =>
      dockerApplyRestart(dock(sessionId), id, policy, retries, {
        writeConfig: opts?.writeConfig === true,
        recreate: opts?.recreate === true
      })
  )
  register('docker:container-logs', (sessionId: string, id: string, tail?: number, since?: string) =>
    dockerContainerLogs(dock(sessionId), id, tail, since)
  )

  // ---------- docker logs -f 长连接日志流 ----------
  // 一条 streamId 对应一个常驻 SSH exec 通道。新日志由 ssh 数据事件推给渲染层，
  // 不再轮询 --since —— 轮询在容器重启/重建场景会跟丢（旧游标、旧容器 ID）。
  // 登记表 dockerLogStreams 定义在 SSH 区（ssh:disconnect 清理要用）。
  register('docker:logs-follow', (sessionId: string, ref: string, tail: number) => {
    const streamId = randomUUID()
    // 刷屏容器（日志洪流）每秒能吐几十上百个 data 块。逐个发 IPC 会让渲染进程
    // 每块都做一次「格式检测 + 全量着色 + DOM diff + 强制滚动」，直接卡死。
    // 这里做背压：攒 100ms 或到 64KB 才发一次，把 IPC 频率压到 ~10 次/秒。
    // 收尾必须先 flush 干净再发 logstate，否则最后一段日志会丢。
    let buf = ''
    let flushTimer: NodeJS.Timeout | undefined
    let ended = false
    const flush = () => {
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = undefined
      }
      if (!buf) return
      const chunk = buf
      buf = ''
      safeSend('docker:logdata', { streamId, data: chunk })
    }
    const follow = execFollowFor(
      sessionId,
      dockerLogsFollowCommand(ref, tail),
      (data) => {
        if (ended) return
        buf += data
        if (buf.length >= 64 * 1024) flush()
        else if (!flushTimer) flushTimer = setTimeout(flush, 100)
      },
      ({ code, error }) => {
        ended = true
        flush()
        dockerLogStreams.delete(streamId)
        safeSend('docker:logstate', {
          streamId,
          status: error ? 'error' : 'ended',
          message: error ?? (code !== 0 ? `docker logs 退出码 ${code}` : undefined)
        })
      }
    )
    dockerLogStreams.set(streamId, {
      sessionId,
      stop: () => {
        ended = true
        flush()
        follow.stop()
      }
    })
    return streamId
  })
  register('docker:logs-follow-stop', (streamId: string) => {
    dockerLogStreams.get(streamId)?.stop()
    dockerLogStreams.delete(streamId)
  })
  register('docker:container-detail', (sessionId: string, id: string) =>
    dockerContainerDetail(dock(sessionId), id)
  )
  register('docker:images', (sessionId: string) => dockerImages(dock(sessionId)))
  register('docker:pull-image', (sessionId: string, ref: string) =>
    dockerPullImage(dock(sessionId), ref)
  )
  register('docker:remove-image', (sessionId: string, ref: string, force?: boolean) =>
    dockerRemoveImage(dock(sessionId), ref, force)
  )

  // ---------- 镜像仓库源 ----------
  // 按 id 从配置里取（密码已在 ConfigStore.load 里解密）；找不到就明确报错，
  // 不把 undefined 传下去变成难懂的 "Cannot read property host"。
  const findRegistry = (id: string) => {
    const reg = store.load().registries?.find((r) => r.id === id)
    if (!reg) throw new Error('仓库源不存在，请先在「仓库」里保存')
    return reg
  }
  register('docker:registry-login', async (sessionId: string, registryId: string) =>
    registryLogin(openExecFor, sessionId, findRegistry(registryId))
  )
  register(
    'docker:registry-push',
    async (sessionId: string, ref: string, registryId: string, targetName: string) =>
      registryPush(
        openExecFor,
        dock(sessionId),
        sessionId,
        ref,
        findRegistry(registryId),
        targetName
      )
  )

  /**
   * 镜像导入/导出只在底部「传输」里显示一条进度。
   *
   * 远程不再落 /tmp：导出 = docker save 的 stdout 直接写本地 .part，
   * 导入 = 本地 tar 直接喂给 docker load 的 stdin。进度、暂停/继续/取消、
   * 落盘记录全部复用 SFTP 那套 reporter + TransferControl，只是数据通道换了。
   *
   * 点击先发一帧占位进度：大镜像 save 的头几秒还没有字节流动，
   * 不发这帧底部会像没反应，同时导两个也只看得见先出字节的那个。
   * 流真正起来后 reporter 复用同一个 transferId，不会出现两条记录。
   */
  const imageStageProgress = (
    transferId: string,
    sessionId: string,
    filename: string,
    from: string,
    to: string,
    direction: TransferProgress['direction'] = 'download'
  ): TransferProgress => ({
    transferId,
    sessionId,
    direction,
    filename,
    from,
    to,
    transferred: 0,
    total: 0,
    speed: 0,
    elapsed: 0,
    done: false
  })

  register('docker:image-export', async (sessionId: string, ref: string, localPath: string) => {
    const transferId = `img-${randomUUID().replace(/-/g, '')}`
    const label = `正在导出镜像 ${ref}…`
    const doneLabel = `已导出镜像 ${ref}`
    const stage = imageStageProgress(transferId, sessionId, label, `docker save ${ref}`, localPath)
    emitProgress(stage)
    let streamStarted = false
    try {
      const command = dockerImageSaveStreamCommand(ref)
      // inspect 只为进度条拿个分母；拿不到按"未知总量"传，不挡住导出
      const total = await dockerImageSize(dock(sessionId), ref)
      streamStarted = true
      await exportImageStream({
        sessionId,
        transferId,
        filename: label,
        doneLabel,
        from: `docker save ${ref}`,
        to: localPath,
        direction: 'download',
        total,
        localPath,
        command,
        openExec: openExecFor,
        onProgress: emitProgress
      })
      return localPath
    } catch (err) {
      // 流还没建起来时（非法镜像名 / 会话断开）没人收口，补一帧失败
      if (!streamStarted) {
        emitProgress({ ...stage, done: true, error: err instanceof Error ? err.message : String(err) })
      }
      if (err instanceof TransferCanceled) return ''
      throw err
    }
  })

  register('docker:image-import', async (sessionId: string, localPath: string) => {
    const name = path.basename(localPath)
    // 最常见的一次误操作：把 Compose 项目的导出包（files/ + restore.sh + images.tar）
    // 当成镜像包丢进来。docker load 只会抛一句英文路径错，看不出是选错了文件，
    // 这里提前认出来，直接告诉用户该走 restore.sh。
    if (inspectImageArchive(localPath) === 'compose') {
      throw new Error(
        '这是 Compose 项目的导出包，不是镜像包（里面是 compose 文件和 restore.sh）。' +
          '请用「文件」页签把 tar.gz 上传到目标机，解压后执行 sh restore.sh —— ' +
          '它会先 docker load 里面的 images.tar，再按原项目名把容器起起来。'
      )
    }
    const transferId = `img-${randomUUID().replace(/-/g, '')}`
    const label = `正在导入镜像 ${name}…`
    const doneLabel = `已导入镜像 ${name}`
    const stage = imageStageProgress(transferId, sessionId, label, localPath, 'docker load', 'upload')
    emitProgress(stage)
    let total = 0
    try {
      total = fs.statSync(localPath).size
    } catch {
      /* 文件在选完之后被删了，交给下面的 openExec / createReadStream 报错 */
    }
    try {
      const out = await importImageStream({
        sessionId,
        transferId,
        filename: label,
        doneLabel,
        from: localPath,
        to: 'docker load',
        direction: 'upload',
        total,
        localPath,
        command: dockerImageLoadStreamCommand(),
        openExec: openExecFor,
        onProgress: emitProgress
      })
      return out || '镜像已导入'
    } catch (err) {
      if (err instanceof TransferCanceled) return ''
      throw err
    }
  })

  register('docker:networks', (sessionId: string) => dockerNetworks(dock(sessionId)))
  register('docker:volumes', (sessionId: string) => dockerVolumes(dock(sessionId)))
  register('docker:remove-network', (sessionId: string, id: string) =>
    dockerRemoveNetwork(dock(sessionId), id)
  )
  register('docker:remove-volume', (sessionId: string, name: string) =>
    dockerRemoveVolume(dock(sessionId), name)
  )
  register('docker:compose', (sessionId: string) => dockerCompose(dock(sessionId)))
  register('docker:compose-services', (sessionId: string, project: string) =>
    dockerComposeServices(dock(sessionId), project)
  )
  register(
    'docker:compose-action',
    (sessionId: string, req: { name: string; configFiles: string[]; action: any }) =>
      dockerComposeAction(dock(sessionId), {
        name: String(req?.name || ''),
        configFiles: Array.isArray(req?.configFiles) ? req.configFiles.map(String) : [],
        action: req?.action
      })
  )

  /** 导出前探测：这个项目用了哪些镜像、共多大、有没有配置文件不在服务器上 */
  register(
    'docker:compose-info',
    async (sessionId: string, name: string, configFiles: string) =>
      composeProjectInfo(dock(sessionId), name, configFiles || '')
  )

  /**
   * 导出一个 Compose 项目。
   *
   * 三段：远程 /tmp 拼目录 → `tar -czf` 落一份包（`wc -c` 拿真实字节）→ SFTP 下载。
   * 落盘这一步是为了让进度条有真分母：gzip 压完才知道最终多大，压与传重叠时没法报百分比。
   * /tmp 放不下整包时退回 `tar -czf -` 边压边传，总量未知但至少能导出来。
   * docker save 与打包阶段没有字节流动，靠心跳帧把「在做什么」写到进度条上，
   * 否则用户看到的是 0% 静止好几分钟。
   */
  register(
    'docker:compose-export',
    async (
      sessionId: string,
      req: { name: string; configFiles: string; status?: string; includeImages?: boolean },
      localPath: string
    ) => {
      const transferId = `cmp-${randomUUID().replace(/-/g, '')}`
      const label = `正在导出 Compose 项目 ${req.name}…`
      const doneLabel = `已导出 Compose 项目 ${req.name}`
      const stage = imageStageProgress(
        transferId,
        sessionId,
        label,
        `docker compose ${req.name}`,
        localPath
      )
      emitProgress(stage)

      const startedAt = Date.now()
      let phase = '收集项目文件'
      let plan: ComposeBundlePlan | undefined
      let streamStarted = false
      const heartbeat = setInterval(() => {
        const secs = Math.round((Date.now() - startedAt) / 1000)
        emitProgress({ ...stage, filename: `${label.replace(/…$/, '')} · ${phase}（${secs}s）` })
      }, 1500)

      try {
        plan = await prepareComposeBundle(dock(sessionId), req, {
          includeImages: !!req.includeImages,
          onStep: (_step, message) => {
            phase = message
          }
        })

        /*
         * 先在服务器上把整包打出来，拿到真实字节数再下载。
         *
         * 之前是 `tar -czf -` 直连 stdout，压缩与下载重叠，总量无从得知，只能显示
         * 「已传多少 + 速度」。现在牺牲一份 /tmp 空间换真实百分比：压完 `wc -c`，
         * 这个字节数就是下载进度条的分母。空间不够时 packComposeBundle 返回 null，
         * 退回流式，不让导出直接失败。
         */
        phase = '打包归档（tar.gz）'
        const packed = await packComposeBundle(dock(sessionId), plan.dir, plan.estimatedBytes)
        clearInterval(heartbeat)

        // 本地会话没有 SFTP：打包好的 /tmp 归档没法走 downloadRemote，
        // 直接退到下面那条 openExec 流式下载（本地走 openLocalExec），字节一致、只是总量未知
        if (packed && !isLocalSession(sessionId)) {
          // 取 sftp 也可能失败（会话刚断），这时 streamStarted 还是 false，
          // catch 里会补一帧失败 —— 否则底部会留一条永远转圈的记录
          const sftp = await ssh.getSftp(sessionId)
          streamStarted = true
          // 先发一帧带真实总量：下载刚起步界面就有 0/N，不会先走条纹再跳成百分比
          emitProgress({
            ...stage,
            total: packed.bytes,
            filename: `${label.replace(/…$/, '')} · ${formatBundleBytes(packed.bytes)}`
          })
          await downloadRemote(
            sftp,
            packed.archive,
            localPath,
            (p) =>
              emitProgress({
                ...p,
                filename: p.done ? doneLabel : label,
                // 记录里不要出现 /tmp/thshell-compose-xxxx.tar.gz 这种临时路径
                from: `compose ${req.name}`
              }),
            sessionId,
            transferId
          )
          return localPath
        }

        // /tmp 放不下整包：退回边压边传，总量未知（界面显示条纹 + 已传字节）
        streamStarted = true
        await exportImageStream({
          sessionId,
          transferId,
          filename: label,
          doneLabel,
          from: `compose ${req.name}`,
          to: localPath,
          direction: 'download',
          total: 0,
          localPath,
          command: plan.streamCommand,
          openExec: openExecFor,
          onProgress: emitProgress
        })
        return localPath
      } catch (err) {
        clearInterval(heartbeat)
        if (!streamStarted) {
          emitProgress({
            ...stage,
            filename: `${label.replace(/…$/, '')} · 失败`,
            done: true,
            error: err instanceof Error ? err.message : String(err)
          })
        }
        if (err instanceof TransferCanceled) return ''
        throw err
      } finally {
        clearInterval(heartbeat)
        // 大文件全在这里清：失败/取消也要删，否则 /tmp 会留下十几 GB 的 images.tar
        if (plan) {
          try {
            await dock(sessionId)(plan.cleanup)
          } catch {
            /* 会话已断，远端目录留给下次同机清理 */
          }
        }
      }
    }
  )
  /**
   * 导入 Compose 项目。
   *
   * 归档经 SFTP 落到远端 /tmp，再由 compose-import.ts 解包 → 还原文件 → docker load →
   * docker compose up -d → 查容器。上传走统一传输通道（底部「传输」有进度、可取消），
   * 步骤回执另走 docker:compose-import-step，界面用同一条 Steps 显示走到哪一步。
   */
  register(
    'docker:compose-import',
    async (sessionId: string, req: { localPath: string; targetDir?: string }) => {
      const localPath = String(req?.localPath || '')
      if (!localPath) throw new Error('没有选择要导入的归档')
      const local = isLocalSession(sessionId)
      const sftp = local ? null : await ssh.getSftp(sessionId)
      const transferId = `cmpimp-${randomUUID().replace(/-/g, '')}`
      try {
        return await importComposeProject(dock(sessionId), localPath, {
          targetDir: req?.targetDir ? String(req.targetDir) : '',
          onStep: (step, message) =>
            safeSend('docker:compose-import-step', { sessionId, step, message }),
          upload: async (from, to) => {
            if (local) {
              await localUpload(from, to)
              return
            }
            await uploadLocal(sftp!, from, to, emitProgress, sessionId, transferId)
          }
        })
      } catch (err) {
        if (err instanceof TransferCanceled) throw new Error('已取消导入')
        throw err
      }
    }
  )

  register('docker:prune', (sessionId: string, target: any) => dockerPrune(dock(sessionId), target))

  // ---------- SFTP ----------
  /**
   * 进度广播 + 落盘记录。
   *
   * 记录在这里写（而不是渲染层）有三点好处：路径只有主进程有原件，
   * 窗口关掉/刷新时记账不会丢，而且成功和失败走的是同一个收口 ——
   * 结束事件只发一次 done，两边不各记一份就不会出现"界面有、文件里没有"。
   */
  const emitProgress = (p: TransferProgress) => {
    if (p.done) {
      appendTransfer({
        id: p.transferId,
        direction: p.direction,
        filename: p.filename,
        from: p.from,
        to: p.to,
        // 名字去掉「（N 个文件）」后缀，列表里这一列要短
        name: p.filename.replace(/（\d+ 个文件）$/, ''),
        dir: p.dir,
        // 实际传输字节优先：total 可能是估算的分母（Compose 导出按镜像原始大小估，
        // 而落盘的是 gzip 包），拿它当文件大小会跟资源管理器差好几倍
        size: p.transferred || p.total,
        at: Date.now(),
        ms: p.elapsed,
        error: p.error,
        canceled: p.canceled
      })
      // 让界面重新拉一次列表：记录是主进程写的，渲染层只能被动知道
      safeSend('transfer:changed', null)
    }
    safeSend('sftp:progress', p)
  }

  register('transfer:list', () => loadTransferLog())
  register('transfer:clear', () => clearTransferLog())

  /**
   * 右键菜单只删"记录"，不碰本地文件。
   * 删完广播一次：别的地方如果也开着传输列表，能同步少一行。
   */
  register('transfer:remove', (id: string) => {
    const list = removeTransfer([id])
    safeSend('transfer:changed', null)
    return list
  })

  /**
   * 从下载记录定位到本地产物。
   *
   * 目录用 openPath 直接展开，文件用 showItemInFolder 在资源管理器里选中 ——
   * 目录走 showItemInFolder 只会选中父窗口里的文件夹，还得再双击一次。
   * 目标不存在要报错：Electron 的 showItemInFolder 对不存在的路径是静默 no-op，
   * 用户点了菜单却什么都没发生，只会以为功能坏了。
   */
  register('transfer:reveal', async (id: string) => {
    const rec = loadTransferLog().find((r) => r.id === id)
    if (!rec) throw new Error('这条传输记录已经不存在了')
    if (rec.direction !== 'download') throw new Error('上传记录没有本地目标可以打开')
    const target = rec.to
    if (!target || !fs.existsSync(target)) {
      throw new Error(`本地目标已不存在：${target || '（空路径）'}`)
    }
    if (rec.dir) {
      const err = await shell.openPath(target)
      if (err) throw new Error(err)
    } else {
      shell.showItemInFolder(target)
    }
  })

  /**
   * 传输的三个控制动作。
   *
   * 界面只知道 transferId（从进度事件里拿的），所以这里必须靠 id 去注册表里找回控制对象 ——
   * 找不到说明这一条刚结束，返回 false 让按钮自然失效，不要报错。
   */
  register('transfer:pause', (id: string) => pauseTask(id))
  register('transfer:resume', (id: string) => resumeTask(id))
  register('transfer:cancel', (id: string) => cancelTask(id))
  /** 取消正在进行的安装（Docker）；没有进行中的安装时返回 false */
  register('install:cancel', (sessionId: string) => {
    const ctl = installControllers.get(sessionId)
    if (!ctl || ctl.canceled) return false
    ctl.cancel()
    return true
  })

  register('sftp:list', async (sessionId: string, remotePath: string) => {
    // 冒烟模式要知道当前标签页的真实 sessionId 才能灌假进度，顺手记一下
    lastSessionId = sessionId
    const sftp = await ssh.getSftp(sessionId)
    // 身份只问一次（SshManager 内部缓存），拿不到就传 undefined —— 权限列照样显示，只是不标红
    const who = await ssh.getIdentity(sessionId)
    return listRemote(sftp, remotePath, who)
  })
  register('sftp:download', async (sessionId: string, remotePath: string, localPath: string) => {
    const sftp = await ssh.getSftp(sessionId)
    try {
      return await downloadRemote(sftp, remotePath, localPath, emitProgress, sessionId)
    } catch (err) {
      // 用户主动取消不算错误：界面已经收到"已取消"，这里再往上抛只会多弹一个红框
      if (err instanceof TransferCanceled) return ''
      throw err
    }
  })
  register('sftp:downloadDir', async (sessionId: string, remotePath: string, localPath: string) => {
    const sftp = await ssh.getSftp(sessionId)
    return downloadDirectory(sftp, remotePath, localPath, emitProgress, sessionId)
  })
  register('sftp:upload', async (sessionId: string, localPath: string, remotePath: string) => {
    const sftp = await ssh.getSftp(sessionId)
    try {
      return await uploadLocal(sftp, localPath, remotePath, emitProgress, sessionId)
    } catch (err) {
      if (err instanceof TransferCanceled) return ''
      throw err
    }
  })
  register('sftp:uploadDir', async (sessionId: string, localDir: string, remotePath: string) => {
    const sftp = await ssh.getSftp(sessionId)
    return uploadDirectory(sftp, localDir, remotePath, emitProgress, sessionId)
  })
  register('sftp:mkdir', async (sessionId: string, remotePath: string) => {
    const sftp = await ssh.getSftp(sessionId)
    await mkdirRemote(sftp, remotePath)
  })
  register(
    'sftp:remove',
    async (sessionId: string, remotePath: string, isDir: boolean, batchId?: string) => {
      const sftp = await ssh.getSftp(sessionId)
      await removeRemote(
        sftp,
        remotePath,
        isDir,
        () => {
          // 发「删掉了 1 个」的增量信号，前端按 batchId 累加。
          // 一批可能删多个顶层目标，各自从 0 数，累加才能反映整批进度。
          if (batchId) safeSend('sftp:remove-progress', { batchId, count: 1 })
        },
        (command) => ssh.exec(sessionId, command)
      )
    }
  )
  register('sftp:rename', async (sessionId: string, oldPath: string, newPath: string) => {
    const sftp = await ssh.getSftp(sessionId)
    await renameRemote(sftp, oldPath, newPath)
  })
  // 办公文档预览：原始字节走 base64（readFile 会 UTF-8 解码 + 拦二进制）
  register('sftp:readBinary', async (sessionId: string, remotePath: string) => {
    const sftp = await ssh.getSftp(sessionId)
    return readRemoteBinary(sftp, remotePath)
  })
  register('sftp:readFile', async (sessionId: string, remotePath: string) => {
    const sftp = await ssh.getSftp(sessionId)
    return readRemoteFile(sftp, remotePath)
  })
  // 日志：只读末尾 N 行，不整份传回来
  register('sftp:readTail', async (sessionId: string, remotePath: string, lines?: number) => {
    const sftp = await ssh.getSftp(sessionId)
    return readRemoteTail(sftp, remotePath, lines)
  })
  register(
    'sftp:writeFile',
    async (
      sessionId: string,
      remotePath: string,
      content: string,
      encoding?: TextEncoding,
      bom?: boolean
    ) => {
      const sftp = await ssh.getSftp(sessionId)
      await writeRemoteFile(sftp, remotePath, content, encoding, bom)
    }
  )
  // 写权限探测：探测本身失败（网络抖动 / 会话掉了）时按「可写」处理，
  // 让用户还能点保存 —— 真正的失败由 writeFile 报错，不要因为探测误判把人挡在门外
  register('sftp:canWrite', async (sessionId: string, remotePath: string) => {
    try {
      return await checkRemoteWritable((cmd) => ssh.exec(sessionId, cmd), remotePath)
    } catch {
      return true
    }
  })

  // ---------- 远端权限（属性 → 安全 的 Linux 版） ----------
  register('sftp:perm-info', async (sessionId: string, remotePath: string) => {
    const sftp = await ssh.getSftp(sessionId)
    return readRemotePerm((cmd) => ssh.exec(sessionId, cmd), remotePath, sftp)
  })
  register('sftp:perm-apply', async (sessionId: string, req: any) => {
    const sftp = await ssh.getSftp(sessionId)
    return applyRemotePerm(
      (cmd) => ssh.exec(sessionId, cmd),
      {
        path: String(req?.path || ''),
        mode: req?.mode === undefined || req?.mode === null ? undefined : req.mode,
        owner: req?.owner === undefined ? undefined : String(req.owner),
        group: req?.group === undefined ? undefined : String(req.group),
        recursive: req?.recursive === true
      },
      sftp
    )
  })
  // 属主 / 属组下拉候选：读 /etc/passwd、/etc/group，读不到就空列表（前端退回纯输入）
  register('sftp:ids', async (sessionId: string) =>
    listRemoteIds((cmd) => ssh.exec(sessionId, cmd))
  )

  // ---------- 本地文件 ----------
  register('local:home', () => localHome())
  register('local:list', (dirPath: string) => listLocal(dirPath))
  register('local:dirSize', (dirPath: string) => dirSizeLocal(dirPath))
  register('local:mkdir', (dirPath: string) => mkdirLocal(dirPath))
  register('local:remove', (targetPath: string) => removeLocal(targetPath))
  register('local:rename', (oldPath: string, newPath: string) => renameLocal(oldPath, newPath))
  register('local:readFile', (filePath: string) => readLocalFile(filePath))
  // 日志：只读末尾 N 行。几百 MB 的 .log 双击也能秒开
  register('local:readTail', (filePath: string, lines?: number) => readLocalTail(filePath, lines))
  register('local:readBinary', (filePath: string) => readLocalBinary(filePath))
  register(
    'local:writeFile',
    (filePath: string, content: string, encoding?: TextEncoding, bom?: boolean) =>
      writeLocalFile(filePath, content, encoding, bom)
  )
  register('local:canWrite', (filePath: string) => isLocalWritable(filePath))
  register('local:openPath', (targetPath: string) => openLocalPath(targetPath))
  // 在资源管理器中定位：path 不存在时 showItemInFolder 是静默 no-op，不会抛
  register('local:reveal', (targetPath: string) => {
    shell.showItemInFolder(targetPath)
  })
  register('local:drives', () => localDrives())
  register('local:places', () => localPlaces())

  // 文件剪贴板的落地动作：同栏直接复制/移动，跨栏由渲染层拆成上传/下载
  register('local:paste', (srcPaths: string[], destDir: string, mode: PasteMode) =>
    mode === 'cut' ? moveLocal(srcPaths, destDir) : copyLocal(srcPaths, destDir)
  )
  register(
    'remote:paste',
    (sessionId: string, srcPaths: string[], destDir: string, mode: PasteMode) =>
      pasteRemote(ssh, sessionId, srcPaths, destDir, mode)
  )

  // ---------- 系统对话框 ----------
  register('dialog:pickFiles', async (filters?: { name: string; extensions: string[] }[]) => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile', 'multiSelections'],
      // 导入镜像只想看到 tar；不传 filters 的其它调用方行为不变
      filters: filters?.length ? filters : undefined
    })
    return result.canceled ? [] : result.filePaths
  })
  register('dialog:pickDir', async (defaultPath?: string) => {
    const result = await dialog.showOpenDialog({
      // 不传 defaultPath 的话对话框每次都从「上次访问位置」开始，跨盘跳转很别扭
      defaultPath: defaultPath || undefined,
      properties: ['openDirectory'],
      title: '选择目录'
    })
    return result.canceled ? null : result.filePaths[0]
  })
  register('dialog:pickSave', async (defaultName: string) => {
    const result = await dialog.showSaveDialog({ defaultPath: defaultName })
    return result.canceled ? null : result.filePath
  })

  // ---------- 应用 ----------
  register('app:version', () => app.getVersion())
  register('app:platform', () => process.platform)
  // 「关于」弹窗的版本档案：应用版本 + Electron / Chromium / Node。
  // 后面三个渲染进程也能从 userAgent 里抠，但抠出一堆不准确的字符串不如直接问；
  // app.getVersion() 必须走主进程，preload 里拿不到。
  register(
    'app:info',
    () =>
      ({
        name: 'ThShell',
        version: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
        platform: process.platform,
        arch: process.arch
      }) satisfies AppInfo
  )
  ipcMain.on('app:minimize', () => mainWindow?.minimize())
  ipcMain.on('app:toggleMaximize', () => {
    if (!mainWindow) return
    mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize()
  })
  ipcMain.on('app:close', () => mainWindow?.close())

  // ---------- 检查更新 ----------
  register('update:check', (feed: string) => checkForUpdates(feed))
  register('update:download', async (asset: UpdateAsset) => {
    const filePath = await downloadUpdate(asset, (progress) => {
      mainWindow?.webContents.send('update:progress', progress)
    })
    // null = 用户取消，不是错误
    return filePath ? { path: filePath } : null
  })
  ipcMain.on('update:cancel', () => cancelDownload())
  register('update:install', (filePath: string, expected?: { sha256?: string; size?: number }) =>
    installUpdate(filePath, expected)
  )
}
