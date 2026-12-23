import { clipboard, contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  AppConfig,
  ConfigResult,
  DockerComposeImportStep,
  DockerDataRootRequest,
  DockerDataRootStep,
  DockerInstallSource,
  DockerInstallStep,
  DockerRegistryConfigStep,
  DockerLogEvent,
  DockerLogState,
  ExecResult,
  FileEntry,
  MetricSnapshot,
  MountRequest,
  NetConfigApply,
  NetConfigInfo,
  ProcSnapshot,
  ServerConfig,
  ServiceAction,
  ServiceLogQuery,
  ServiceLogResult,
  ServiceSnapshot,
  SessionState,
  SystemInfo,
  ThShellApi,
  TransferProgress,
  TransferRecord,
  UnmountedDisk,
  UpdateProgress
} from './types'

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: T) => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: ThShellApi = {
  installCancel: (sessionId: string) => ipcRenderer.invoke('install:cancel', sessionId),
  config: {
    load: () => ipcRenderer.invoke('config:load'),
    save: (config: AppConfig) => ipcRenderer.invoke('config:save', config),
    exportConfig: () => ipcRenderer.invoke('config:export'),
    importConfig: () => ipcRenderer.invoke('config:import')
  },
  version: {
    catalog: (force?: boolean) => ipcRenderer.invoke('version:catalog', force),
    inventory: () => ipcRenderer.invoke('version:inventory')
  },
  theme: {
    set: (theme: 'light' | 'dark' | 'system') => ipcRenderer.invoke('theme:set', theme)
  },
  ssh: {
    connect: (config: ServerConfig, cols = 100, rows = 30) =>
      ipcRenderer.invoke('ssh:connect', config, cols, rows),
    disconnect: (sessionId: string) => ipcRenderer.invoke('ssh:disconnect', sessionId),
    write: (sessionId: string, data: string) => ipcRenderer.send('ssh:write', sessionId, data),
    resize: (sessionId: string, cols: number, rows: number) =>
      ipcRenderer.send('ssh:resize', sessionId, cols, rows),
    exec: (sessionId: string, command: string): Promise<ExecResult> =>
      ipcRenderer.invoke('ssh:exec', sessionId, command),
    metrics: (sessionId: string): Promise<MetricSnapshot | null> =>
      ipcRenderer.invoke('ssh:metrics', sessionId),
    sysinfo: (sessionId: string): Promise<SystemInfo | null> =>
      ipcRenderer.invoke('ssh:sysinfo', sessionId),
    procs: (sessionId: string): Promise<ProcSnapshot> =>
      ipcRenderer.invoke('ssh:procs', sessionId),
    killProc: (sessionId: string, pid: number, force: boolean): Promise<string> =>
      ipcRenderer.invoke('ssh:proc-kill', sessionId, pid, force),
    sudoState: (sessionId: string): Promise<{ isRoot: boolean; granted: boolean }> =>
      ipcRenderer.invoke('ssh:sudo-state', sessionId),
    grantSudo: (sessionId: string, password: string): Promise<{ ok: boolean; message: string }> =>
      ipcRenderer.invoke('ssh:sudo-grant', sessionId, password),
    onData: (cb) => subscribe<{ sessionId: string; data: string }>('ssh:data', cb),
    onState: (cb) => subscribe<SessionState>('ssh:state', cb)
  },
  syscfg: {
    disks: (sessionId: string): Promise<UnmountedDisk[]> =>
      ipcRenderer.invoke('syscfg:disks', sessionId),
    mount: (sessionId: string, req: MountRequest): Promise<ConfigResult> =>
      ipcRenderer.invoke('syscfg:mount', sessionId, req),
    netConfig: (sessionId: string, device: string): Promise<NetConfigInfo> =>
      ipcRenderer.invoke('syscfg:netconfig', sessionId, device),
    netApply: (sessionId: string, req: NetConfigApply): Promise<ConfigResult> =>
      ipcRenderer.invoke('syscfg:netapply', sessionId, req)
  },
  services: {
    list: (sessionId: string): Promise<ServiceSnapshot> =>
      ipcRenderer.invoke('services:list', sessionId),
    action: (sessionId: string, name: string, action: ServiceAction): Promise<string> =>
      ipcRenderer.invoke('services:action', sessionId, name, action),
    logs: (sessionId: string, name: string, query: ServiceLogQuery): Promise<ServiceLogResult> =>
      ipcRenderer.invoke('services:logs', sessionId, name, query)
  },
  shell: {
    open: (cols = 120, rows = 30) => ipcRenderer.invoke('shell:open', cols, rows),
    close: (sessionId: string) => ipcRenderer.invoke('shell:close', sessionId),
    write: (sessionId: string, data: string) => ipcRenderer.send('shell:write', sessionId, data),
    resize: (sessionId: string, cols: number, rows: number) =>
      ipcRenderer.send('shell:resize', sessionId, cols, rows),
    onData: (cb) => subscribe<{ sessionId: string; data: string }>('shell:data', cb),
    onExit: (cb) =>
      subscribe<{ sessionId: string; exitCode: number; signal?: number }>('shell:exit', cb)
  },
  sftp: {
    list: (sessionId: string, remotePath: string): Promise<FileEntry[]> =>
      ipcRenderer.invoke('sftp:list', sessionId, remotePath),
    download: (sessionId, remotePath, localPath) =>
      ipcRenderer.invoke('sftp:download', sessionId, remotePath, localPath),
    downloadDir: (sessionId, remotePath, localPath) =>
      ipcRenderer.invoke('sftp:downloadDir', sessionId, remotePath, localPath),
    upload: (sessionId, localPath, remotePath) =>
      ipcRenderer.invoke('sftp:upload', sessionId, localPath, remotePath),
    uploadDir: (sessionId, localDir, remotePath) =>
      ipcRenderer.invoke('sftp:uploadDir', sessionId, localDir, remotePath),
    mkdir: (sessionId, remotePath) => ipcRenderer.invoke('sftp:mkdir', sessionId, remotePath),
    remove: (sessionId, remotePath, isDir, batchId?) =>
      ipcRenderer.invoke('sftp:remove', sessionId, remotePath, isDir, batchId),
    onRemoveProgress: (cb: (p: { batchId: string; count: number }) => void) =>
      subscribe('sftp:remove-progress', cb),
    rename: (sessionId, oldPath, newPath) =>
      ipcRenderer.invoke('sftp:rename', sessionId, oldPath, newPath),
    readFile: (sessionId, remotePath) => ipcRenderer.invoke('sftp:readFile', sessionId, remotePath),
    readTail: (sessionId, remotePath, lines) =>
      ipcRenderer.invoke('sftp:readTail', sessionId, remotePath, lines),
    readBinary: (sessionId, remotePath) =>
      ipcRenderer.invoke('sftp:readBinary', sessionId, remotePath),
    writeFile: (sessionId, remotePath, content, encoding, bom) =>
      ipcRenderer.invoke('sftp:writeFile', sessionId, remotePath, content, encoding, bom),
    canWrite: (sessionId: string, remotePath: string) =>
      ipcRenderer.invoke('sftp:canWrite', sessionId, remotePath),
    permInfo: (sessionId: string, remotePath: string) =>
      ipcRenderer.invoke('sftp:perm-info', sessionId, remotePath),
    permApply: (sessionId: string, req: unknown) =>
      ipcRenderer.invoke('sftp:perm-apply', sessionId, req),
    ids: (sessionId: string) => ipcRenderer.invoke('sftp:ids', sessionId),
    paste: (sessionId, srcPaths, destDir, mode) =>
      ipcRenderer.invoke('remote:paste', sessionId, srcPaths, destDir, mode),
    onProgress: (cb) => subscribe<TransferProgress>('sftp:progress', cb)
  },
  transfer: {
    /** 已结束的传输记录（新的在前），重启后还在 */
    list: (): Promise<TransferRecord[]> => ipcRenderer.invoke('transfer:list'),
    clear: (): Promise<TransferRecord[]> => ipcRenderer.invoke('transfer:clear'),
    remove: (id: string): Promise<TransferRecord[]> => ipcRenderer.invoke('transfer:remove', id),
    reveal: (id: string): Promise<void> => ipcRenderer.invoke('transfer:reveal', id),
    /** 主进程写完一条记录就通知一次，界面重新拉列表 */
    onChanged: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('transfer:changed', handler)
      return () => ipcRenderer.removeListener('transfer:changed', handler)
    },
    pause: (transferId: string): Promise<boolean> =>
      ipcRenderer.invoke('transfer:pause', transferId),
    resume: (transferId: string): Promise<boolean> =>
      ipcRenderer.invoke('transfer:resume', transferId),
    cancel: (transferId: string): Promise<boolean> =>
      ipcRenderer.invoke('transfer:cancel', transferId)
  },
  local: {
    home: () => ipcRenderer.invoke('local:home'),
    list: (dirPath: string) => ipcRenderer.invoke('local:list', dirPath),
    dirSize: (dirPath: string) => ipcRenderer.invoke('local:dirSize', dirPath),
    mkdir: (dirPath: string) => ipcRenderer.invoke('local:mkdir', dirPath),
    remove: (targetPath: string) => ipcRenderer.invoke('local:remove', targetPath),
    rename: (oldPath: string, newPath: string) =>
      ipcRenderer.invoke('local:rename', oldPath, newPath),
    readFile: (filePath: string) => ipcRenderer.invoke('local:readFile', filePath),
    readTail: (filePath: string, lines) => ipcRenderer.invoke('local:readTail', filePath, lines),
    readBinary: (filePath: string) => ipcRenderer.invoke('local:readBinary', filePath),
    writeFile: (filePath: string, content: string, encoding, bom) =>
      ipcRenderer.invoke('local:writeFile', filePath, content, encoding, bom),
    canWrite: (filePath: string) => ipcRenderer.invoke('local:canWrite', filePath),
    openPath: (targetPath: string) => ipcRenderer.invoke('local:openPath', targetPath),
    reveal: (targetPath: string) => ipcRenderer.invoke('local:reveal', targetPath),
    drives: () => ipcRenderer.invoke('local:drives'),
    places: () => ipcRenderer.invoke('local:places'),
    paste: (srcPaths, destDir, mode) => ipcRenderer.invoke('local:paste', srcPaths, destDir, mode)
  },
  dialog: {
    pickFiles: (filters?: { name: string; extensions: string[] }[]) =>
      ipcRenderer.invoke('dialog:pickFiles', filters),
    pickDir: (defaultPath?: string) => ipcRenderer.invoke('dialog:pickDir', defaultPath),
    pickSave: (defaultName: string) => ipcRenderer.invoke('dialog:pickSave', defaultName)
  },
  // 剪贴板走主进程：file:// 协议下 navigator.clipboard 会被 Chromium 禁用
  clipboard: {
    read: () => Promise.resolve(clipboard.readText()),
    write: (text: string) => {
      clipboard.writeText(text)
      return Promise.resolve()
    },
    onCopyRequest: (cb) => subscribe<void>('clipboard:copy-request', cb)
  },
  app: {
    version: () => ipcRenderer.invoke('app:version'),
    platform: () => ipcRenderer.invoke('app:platform'),
    info: () => ipcRenderer.invoke('app:info'),
    minimize: () => ipcRenderer.send('app:minimize'),
    toggleMaximize: () => ipcRenderer.send('app:toggleMaximize'),
    close: () => ipcRenderer.send('app:close')
  },
  update: {
    check: (feed: string) => ipcRenderer.invoke('update:check', feed),
    download: (asset) => ipcRenderer.invoke('update:download', asset),
    cancel: () => ipcRenderer.send('update:cancel'),
    install: (filePath: string, expected?: { sha256?: string; size?: number }) =>
      ipcRenderer.invoke('update:install', filePath, expected),
    onProgress: (cb) => subscribe<UpdateProgress>('update:progress', cb)
  },
  docker: {
    probe: (sessionId: string) => ipcRenderer.invoke('docker:probe', sessionId),
    overview: (sessionId: string) => ipcRenderer.invoke('docker:overview', sessionId),
    dataRoot: (sessionId: string, req: DockerDataRootRequest) =>
      ipcRenderer.invoke('docker:dataroot', sessionId, req),
    onDataRootStep: (cb) => subscribe<DockerDataRootStep>('docker:dataroot-step', cb),
    registryConfigRead: (sessionId: string) =>
      ipcRenderer.invoke('docker:registry-config-read', sessionId),
    registryConfigApply: (sessionId: string, req: any) =>
      ipcRenderer.invoke('docker:registry-config-apply', sessionId, req),
    onRegistryConfigStep: (cb) =>
      subscribe<DockerRegistryConfigStep>('docker:registry-config-step', cb),
    installProbe: (sessionId: string, source?: DockerInstallSource) =>
      ipcRenderer.invoke('docker:install-probe', sessionId, source),
    latestVersion: (sessionId: string, source?: DockerInstallSource) =>
      ipcRenderer.invoke('docker:latest-version', sessionId, source),
    installDocker: (
      sessionId: string,
      allowReplace?: boolean,
      source?: DockerInstallSource,
      version?: string
    ) => ipcRenderer.invoke('docker:install', sessionId, allowReplace, source, version),
    onInstallStep: (cb) => subscribe<DockerInstallStep>('docker:install-step', cb),
    containers: (sessionId: string) => ipcRenderer.invoke('docker:containers', sessionId),
    containerAction: (
      sessionId: string,
      id: string,
      action: 'start' | 'stop' | 'restart' | 'pause' | 'unpause' | 'kill' | 'remove',
      force?: boolean
    ) => ipcRenderer.invoke('docker:container-action', sessionId, id, action, force),
    /** 改重启策略：只影响以后的启动行为，不动当前运行状态 */
    containerRestartPolicy: (
      sessionId: string,
      id: string,
      policy: 'no' | 'always' | 'unless-stopped' | 'on-failure',
      retries?: number
    ) => ipcRenderer.invoke('docker:container-restart-policy', sessionId, id, policy, retries),
    composeOrigin: (sessionId: string, id: string) =>
      ipcRenderer.invoke('docker:compose-origin', sessionId, id),
    applyRestart: (
      sessionId: string,
      id: string,
      policy: 'no' | 'always' | 'unless-stopped' | 'on-failure',
      retries?: number,
      opts?: { writeConfig?: boolean; recreate?: boolean }
    ) => ipcRenderer.invoke('docker:apply-restart', sessionId, id, policy, retries, opts),
    containerLogs: (sessionId: string, id: string, tail?: number, since?: string) =>
      ipcRenderer.invoke('docker:container-logs', sessionId, id, tail, since),
    logsFollow: (sessionId: string, ref: string, tail: number) =>
      ipcRenderer.invoke('docker:logs-follow', sessionId, ref, tail),
    logsFollowStop: (streamId: string) => ipcRenderer.invoke('docker:logs-follow-stop', streamId),
    onLogData: (cb) => subscribe<DockerLogEvent>('docker:logdata', cb),
    onLogState: (cb) => subscribe<DockerLogState>('docker:logstate', cb),
    containerDetail: (sessionId: string, id: string) =>
      ipcRenderer.invoke('docker:container-detail', sessionId, id),
    images: (sessionId: string) => ipcRenderer.invoke('docker:images', sessionId),
    pullImage: (sessionId: string, ref: string) =>
      ipcRenderer.invoke('docker:pull-image', sessionId, ref),
    removeImage: (sessionId: string, ref: string, force?: boolean) =>
      ipcRenderer.invoke('docker:remove-image', sessionId, ref, force),
    registryLogin: (sessionId: string, registryId: string) =>
      ipcRenderer.invoke('docker:registry-login', sessionId, registryId),
    registryPush: (sessionId: string, ref: string, registryId: string, targetName: string) =>
      ipcRenderer.invoke('docker:registry-push', sessionId, ref, registryId, targetName),
    imageExport: (sessionId: string, ref: string, localPath: string) =>
      ipcRenderer.invoke('docker:image-export', sessionId, ref, localPath),
    imageImport: (sessionId: string, localPath: string) =>
      ipcRenderer.invoke('docker:image-import', sessionId, localPath),
    networks: (sessionId: string) => ipcRenderer.invoke('docker:networks', sessionId),
    volumes: (sessionId: string) => ipcRenderer.invoke('docker:volumes', sessionId),
    removeNetwork: (sessionId: string, id: string) =>
      ipcRenderer.invoke('docker:remove-network', sessionId, id),
    removeVolume: (sessionId: string, name: string) =>
      ipcRenderer.invoke('docker:remove-volume', sessionId, name),
    compose: (sessionId: string) => ipcRenderer.invoke('docker:compose', sessionId),
    composeInfo: (sessionId: string, name: string, configFiles: string) =>
      ipcRenderer.invoke('docker:compose-info', sessionId, name, configFiles),
    composeExport: (sessionId: string, req: unknown, localPath: string) =>
      ipcRenderer.invoke('docker:compose-export', sessionId, req, localPath),
    composeImport: (sessionId: string, req: unknown) =>
      ipcRenderer.invoke('docker:compose-import', sessionId, req),
    onComposeImportStep: (cb) =>
      subscribe<DockerComposeImportStep>('docker:compose-import-step', cb),
    composeAction: (sessionId: string, req: unknown) =>
      ipcRenderer.invoke('docker:compose-action', sessionId, req),
    composeServices: (sessionId: string, project: string) =>
      ipcRenderer.invoke('docker:compose-services', sessionId, project),
    prune: (sessionId: string, target: 'container' | 'image' | 'volume' | 'builder' | 'all') =>
      ipcRenderer.invoke('docker:prune', sessionId, target)
  },
}

contextBridge.exposeInMainWorld('api', api)
