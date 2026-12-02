import { Client, type ClientChannel, type SFTPWrapper } from 'ssh2'
import { SocksClient } from 'socks'
import type { Socket } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { randomUUID } from 'node:crypto'
import type { ExecResult, RemoteIdentity, Socks5Proxy, ServerConfig, SessionState } from '../types'

interface Session {
  id: string
  config: ServerConfig
  client: Client
  /** 跳板机链上的中间连接（不含最终目标），会话结束时逆序关闭 */
  hops: Client[]
  shell?: ClientChannel
  sftpPromise?: Promise<SFTPWrapper>
  /** `id -u; id -G` 的结果，只问一次 */
  identityPromise?: Promise<RemoteIdentity | undefined>
  decoder: StringDecoder
  /** 断线后自动重连的标记，避免手动关闭时误触发 */
  intentionalClose: boolean
}

type DataHandler = (payload: { sessionId: string; data: string }) => void
type StateHandler = (payload: SessionState) => void

/**
 * SSH 连接池。
 *
 * 一个 session = 一条 SSH 连接 + 一个交互式 shell + 一个 SFTP 通道。
 * 主进程持有所有连接，渲染进程只拿 sessionId，避免密码/密钥泄漏到页面里。
 *
 * 支持两种进入内网的方式，可叠加（代理 → 跳板机 → 目标）：
 * - SOCKS5 代理（config.proxy）：连接先过代理再握手 SSH，适配本机起了
 *   tun/本地代理的零信任客户端（EasyConnect、iOA 之类）；
 * - 跳板机（config.via）：先 SSH 登上跳板机，再用 direct-tcpip 转发到目标的
 *   22 端口做第二次 SSH 握手（等价 OpenSSH ProxyJump）。shell 和 SFTP 全部
 *   跑在最里层连接上，上层的功能（文件管理、监控采集）无感知。
 */
export class SshManager {
  private sessions = new Map<string, Session>()

  /**
   * 按 id 找跳板机配置。由 main.ts 注入（查 ConfigStore），冒烟里注入测试数据。
   * 不注入时 config.via 会直接报"跳板机不存在"。
   */
  resolveVia: (id: string) => ServerConfig | undefined = () => undefined

  constructor(
    private onData: DataHandler,
    private onState: StateHandler
  ) {}

  listSessions(): string[] {
    return [...this.sessions.keys()]
  }

  getSessionConfig(sessionId: string): ServerConfig | undefined {
    return this.sessions.get(sessionId)?.config
  }

  /**
   * 解析跳板链。返回 [目标, ..., 最外层跳板]：连接时从数组末尾（最外层）往里建。
   * 跳板机可以再经由跳板机（链式），但成环直接报错，深度限 4 层防止配置错误拖死进程。
   * 注意语义：每台机器自己的 proxy 指"从外面连我这一跳时用的代理"，只有最外层生效 ——
   * 内层的连接都从上一跳转发出来，物理上不经过外部网络。
   */
  private buildChain(config: ServerConfig): ServerConfig[] {
    const chain: ServerConfig[] = [config]
    const seen = new Set<string>([config.id])
    let cur = config
    while (cur.via) {
      if (chain.length > 4) throw new Error('跳板链超过 4 层，多半是配置成环，请检查「经由跳板机」设置')
      const hop = this.resolveVia(cur.via)
      if (!hop) throw new Error('跳板机不存在或已被删除，请检查「经由跳板机」设置')
      if (seen.has(hop.id)) throw new Error('跳板机配置成环（A 经由 B、B 又经由 A），请检查「经由跳板机」设置')
      seen.add(hop.id)
      chain.push(hop)
      cur = hop
    }
    return chain
  }

  /** 一跳的 ssh2 connect 配置。sock 存在时连接走 sock，host/port 留给错误信息 */
  private baseOptions(node: ServerConfig, sock?: Socket) {
    return {
      sock,
      host: sock ? undefined : node.host,
      port: sock ? undefined : node.port || 22,
      username: node.username,
      password: node.authType === 'password' ? node.password : undefined,
      privateKey: node.authType === 'key' ? node.privateKey : undefined,
      passphrase: node.authType === 'key' ? node.passphrase : undefined,
      readyTimeout: 20000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 4,
      // 老服务器（CentOS 6 / 老旧交换机）经常只用 ssh-rsa，ssh2 v1 默认已禁用，
      // 这里显式放开常见 legacy 算法，现代服务器不受影响。
      algorithms: {
        serverHostKey: [
          'ssh-ed25519',
          'ecdsa-sha2-nistp256',
          'rsa-sha2-512',
          'rsa-sha2-256',
          'ssh-rsa'
        ]
      }
    }
  }

  /** SOCKS5 建连：握手完成后把裸 socket 交给 ssh2 做 SSH 握手 */
  private socksConnect(destHost: string, destPort: number, proxy: Socks5Proxy): Promise<Socket> {
    return SocksClient.createConnection({
      proxy: {
        host: proxy.host,
        port: proxy.port || 1080,
        type: 5,
        userId: proxy.username,
        password: proxy.password
      },
      command: 'connect',
      destination: { host: destHost, port: destPort },
      timeout: 20000
    }).then((info) => info.socket).catch((err: Error) => {
      throw new Error(`SOCKS5 代理连接失败：${err.message}`)
    })
  }

  /** 在已有 SSH 连接上开 direct-tcpip 通道，作为下一跳的底层 socket */
  private forwardOut(client: Client, host: string, port: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      client.forwardOut('127.0.0.1', 0, host, port, (err, stream) => {
        if (err) return reject(new Error(`经跳板机建立通道失败：${err.message}`))
        resolve(stream as unknown as Socket)
      })
    })
  }

  private awaitReady(client: Client, node: ServerConfig, sock?: Socket): Promise<void> {
    return new Promise((resolve, reject) => {
      const onReady = () => {
        client.removeListener('error', onError)
        resolve()
      }
      const onError = (err: Error) => {
        client.removeListener('ready', onReady)
        reject(err)
      }
      client.once('ready', onReady)
      client.once('error', onError)
      try {
        client.connect(this.baseOptions(node, sock))
      } catch (err) {
        reject(err as Error)
      }
    })
  }

  async connect(config: ServerConfig, cols = 100, rows = 30): Promise<string> {
    const sessionId = randomUUID()
    this.onState({ sessionId, serverId: config.id, status: 'connecting' })

    /** 链路 [目标, ..., 最外层]；chainClients 里全是已连上的，出错了要整条拆掉 */
    let chain: ServerConfig[]
    const chainClients: Client[] = []
    try {
      chain = this.buildChain(config)
      let prev: Client | undefined
      for (let i = chain.length - 1; i >= 0; i--) {
        const node = chain[i]
        const client = new Client()
        // 最外层：有代理走 SOCKS5，没有就直连；内层：全部从上一跳的 forwardOut 进去
        const sock =
          i === chain.length - 1 && node.proxy
            ? await this.socksConnect(node.host, node.port || 22, node.proxy)
            : prev
              ? await this.forwardOut(prev, node.host, node.port || 22)
              : undefined
        await this.awaitReady(client, node, sock)
        chainClients.push(client)
        prev = client
      }
    } catch (err) {
      for (const c of chainClients) {
        try { c.end() } catch { /* 尽力关 */ }
      }
      const message = humanizeSshError(err as Error)
      this.onState({ sessionId, serverId: config.id, status: 'error', message })
      throw new Error(message)
    }

    // buildChain 成功则 chainClients 至少 1 个；最后一个连上的就是目标
    const client = chainClients[chainClients.length - 1]
    const hops = chainClients.slice(0, -1)

    const session: Session = {
      id: sessionId,
      config,
      client,
      hops,
      decoder: new StringDecoder('utf8'),
      intentionalClose: false
    }
    this.sessions.set(sessionId, session)
    this.onState({ sessionId, serverId: config.id, status: 'connected' })

    // 交互式 shell：xterm-256color 才能正确显示颜色和光标控制序列
    const shell = await new Promise<ClientChannel>((resolve, reject) => {
      client.shell({ term: 'xterm-256color', cols, rows }, (err, stream) => {
        if (err) return reject(err)
        resolve(stream)
      })
    }).catch((err: Error) => {
      client.end()
      for (const hop of hops) {
        try { hop.end() } catch { /* 尽力关 */ }
      }
      this.sessions.delete(sessionId)
      this.onState({
        sessionId,
        serverId: config.id,
        status: 'error',
        message: '打开终端失败：' + err.message
      })
      throw err
    })

    session.shell = shell
    shell.on('data', (chunk: Buffer) => {
      // 多字节中文/emoji 会被 TCP 分片切断，必须交给 StringDecoder 缓冲
      const text = session.decoder.write(chunk)
      if (text) this.onData({ sessionId, data: text })
    })
    shell.stderr?.on('data', (chunk: Buffer) => {
      const text = session.decoder.write(chunk)
      if (text) this.onData({ sessionId, data: text })
    })
    shell.on('close', () => {
      this.onState({ sessionId, serverId: config.id, status: 'closed' })
    })

    client.on('close', () => {
      // 目标断了，跳板上的通道也没有存在意义，整条链一起收
      for (const hop of session.hops) {
        try { hop.end() } catch { /* 尽力关 */ }
      }
      this.sessions.delete(sessionId)
      this.onState({ sessionId, serverId: config.id, status: 'closed' })
    })
    client.on('error', (err: Error) => {
      this.onState({
        sessionId,
        serverId: config.id,
        status: 'error',
        message: humanizeSshError(err)
      })
    })

    return sessionId
  }

  write(sessionId: string, data: string): void {
    this.sessions.get(sessionId)?.shell?.write(data)
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const shell = this.sessions.get(sessionId)?.shell
    // setWindow(rows, cols, height, width)
    shell?.setWindow(rows, cols, 0, 0)
  }

  async exec(sessionId: string, command: string): Promise<ExecResult> {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error('会话已断开')
    return new Promise<ExecResult>((resolve, reject) => {
      session.client.exec(command, (err, stream) => {
        if (err) return reject(err)
        const outDecoder = new StringDecoder('utf8')
        const errDecoder = new StringDecoder('utf8')
        let stdout = ''
        let stderr = ''
        let code = 0
        stream.on('data', (chunk: Buffer) => {
          stdout += outDecoder.write(chunk)
        })
        stream.stderr.on('data', (chunk: Buffer) => {
          stderr += errDecoder.write(chunk)
        })
        stream.on('exit', (exitCode: number) => {
          code = exitCode ?? 0
        })
        stream.on('close', () => {
          stdout += outDecoder.end()
          stderr += errDecoder.end()
          resolve({ code, stdout, stderr })
        })
      })
    })
  }

  /**
   * 原始 exec 通道：给镜像导入/导出这类**二进制流**用。
   *
   * exec() 会把 stdout 按 UTF-8 解成字符串，tar 包里的任意字节经过那层解码
   * 就废了；execFollow() 又只推字符串、没有 stdin。这里直接把 ssh2 的
   * ClientChannel 交出去：调用方自己 `src.pipe(channel)` 或 `channel.pipe(sink)`，
   * stderr 仍是独立的 Readable，不会混进 tar 数据里。
   */
  openExec(sessionId: string, command: string): Promise<ClientChannel> {
    const session = this.sessions.get(sessionId)
    if (!session) return Promise.reject(new Error('会话已断开'))
    return new Promise<ClientChannel>((resolve, reject) => {
      session.client.exec(command, (err, stream) => {
        if (err) reject(err)
        else resolve(stream)
      })
    })
  }

  /**
   * 长连接 exec：跑一条不会自己退出的命令（docker logs -f / tail -f），持续把输出推给调用方。
   *
   * 与 exec() 的一次性聚合不同 —— 那种要等命令退出才 resolve，对 `-f` 这类常驻命令等于死等。
   * 这里数据一块一块推（StringDecoder 防 UTF-8 多字节被 TCP 分片切断）。
   * 返回 stop()：主动断流。渲染层关面板/换容器时必须调，否则这条通道一直占着 MaxSessions。
   */
  execFollow(
    sessionId: string,
    command: string,
    onData: (text: string) => void,
    onEnd: (info: { code: number; error?: string }) => void
  ): { stop: () => void } {
    const session = this.sessions.get(sessionId)
    if (!session) {
      onEnd({ code: -1, error: '会话已断开' })
      return { stop: () => {} }
    }
    let closed = false
    let streamRef: { close(): void } | undefined
    session.client.exec(command, (err, stream) => {
      if (err) {
        closed = true
        onEnd({ code: -1, error: err.message })
        return
      }
      streamRef = stream
      const decoder = new StringDecoder('utf8')
      let code = 0
      stream.on('data', (chunk: Buffer) => {
        if (closed) return
        const text = decoder.write(chunk)
        if (text) onData(text)
      })
      // docker logs 的报错走 stderr，也推给前端展示（比如容器被删后 -f 报 No such container）
      stream.stderr?.on('data', (chunk: Buffer) => {
        if (closed) return
        const text = decoder.write(chunk)
        if (text) onData(text)
      })
      stream.on('exit', (exitCode: number) => {
        code = exitCode ?? 0
      })
      const finish = (error?: string) => {
        if (closed) return
        closed = true
        // 流结束时要 flush decoder：残行可能停在多字节字符中间
        const tail = decoder.end()
        if (tail) onData(tail)
        onEnd({ code, error })
      }
      stream.on('close', () => finish())
      stream.on('error', (e: Error) => finish(e.message))
    })
    return {
      stop: () => {
        if (closed) return
        closed = true
        try {
          streamRef?.close()
        } catch {
          /* 通道已断 */
        }
      }
    }
  }

  /**
   * 当前登录用户是谁（uid + 所有 gid）。
   *
   * 判定"这个文件我能不能写"必须用 uid/gid 比，不能拿用户名比：
   * 同一个用户名在不同机器上 uid 可能不同，而容器/共享存储里同名不同 uid 很常见。
   * 一次会话只问一次（`id -u` + `id -G` 一条命令搞定），后面列目录直接用缓存 ——
   * 每个目录都多跑一次 exec 会让翻目录明显变慢。
   */
  async getIdentity(sessionId: string): Promise<RemoteIdentity | undefined> {
    const session = this.sessions.get(sessionId)
    if (!session) return undefined
    if (!session.identityPromise) {
      session.identityPromise = (async () => {
        try {
          // -u 是数字 uid，-G 是所有组（数字）；两行输出，第一行一个数，第二行一串
          const { stdout } = await this.exec(sessionId, 'id -u; id -G')
          const lines = stdout.trim().split(/\r?\n/)
          const uid = Number.parseInt((lines[0] || '').trim(), 10)
          const gids = (lines[1] || '')
            .trim()
            .split(/\s+/)
            .map((g) => Number.parseInt(g, 10))
            .filter((g) => Number.isFinite(g))
          if (!Number.isFinite(uid)) return undefined
          if (!gids.includes(uid) && gids.length === 0) gids.push(uid)
          return { uid, gids, username: session.config.username } satisfies RemoteIdentity
        } catch {
          // 拿不到就当"不知道"：权限列照样显示，只是不标红，别把界面拖坏
          return undefined
        }
      })()
    }
    return session.identityPromise
  }

  async getSftp(sessionId: string): Promise<SFTPWrapper> {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error('会话已断开')
    if (!session.sftpPromise) {
      session.sftpPromise = new Promise<SFTPWrapper>((resolve, reject) => {
        session.client.sftp((err, sftp) => {
          if (err) return reject(err)
          resolve(sftp)
        })
      })
      // 失败要清掉缓存，否则后续重试一直拿到 rejected promise
      session.sftpPromise.catch(() => {
        session.sftpPromise = undefined
      })
    }
    return session.sftpPromise
  }

  disconnect(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    session.intentionalClose = true
    try {
      session.shell?.close()
      session.client.end()
    } catch {
      /* 已断开 */
    }
    // 跳板机链从最外层往里收，逆序关干净；不关的话堡垒机上会留下僵尸会话
    for (const hop of [...session.hops].reverse()) {
      try { hop.end() } catch { /* 已断开 */ }
    }
    this.sessions.delete(sessionId)
  }

  disconnectAll(): void {
    for (const id of [...this.sessions.keys()]) this.disconnect(id)
  }
}

/** 把 ssh2 抛出的英文错误翻译成能看懂的中文 */
function humanizeSshError(err: Error): string {
  const msg = err?.message ?? String(err)
  if (/All configured authentication methods failed/i.test(msg)) {
    return '认证失败：用户名、密码或密钥不正确'
  }
  if (/ECONNREFUSED/i.test(msg)) return '连接被拒绝：目标端口未开放或 SSH 服务未启动'
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return '主机名无法解析，请检查地址'
  if (/ETIMEDOUT|Timed out while waiting/i.test(msg)) {
    return '连接超时：检查网络、防火墙或安全组规则'
  }
  if (/EHOSTUNREACH|ENETUNREACH/i.test(msg)) return '网络不可达，请检查 IP 与路由'
  if (/Cannot parse privateKey/i.test(msg)) return '私钥格式无法解析，请确认是 OpenSSH 或 PEM 格式'
  return msg
}
