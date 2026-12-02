/**
 * 镜像仓库源：在远端服务器执行 docker login / tag / push。
 *
 * 凭证处理是这里唯一的重点：
 * - 密码只从本地加密配置解密到内存，经 SSH exec 的 stdin 喂给 `docker login --password-stdin`；
 * - 不进命令行（ps / shell history 都看不到），也不在本地或远端落任何临时文件；
 * - login 态留在远端 ~/.docker/config.json，由 Docker 自己管理，多台服务器互不串台。
 */
import { StringDecoder } from 'node:string_decoder'
import type { ClientChannel } from 'ssh2'
import type { DockerRegistry } from '../types'
import { dockerLoginCommand, dockerPushCommand, dockerTagCommand, withRegistryHost } from './docker'
import type { ExecFn } from './metrics'

type OpenExec = (sessionId: string, command: string) => Promise<ClientChannel>

/**
 * 远端 docker login。`openExec` 由调用方注入，避免本模块直接依赖 SshManager 实例。
 */
export async function registryLogin(
  openExec: OpenExec,
  sessionId: string,
  reg: DockerRegistry
): Promise<string> {
  if (!reg.host?.trim()) throw new Error('仓库地址不能为空')
  if (!reg.username?.trim()) throw new Error('请填写仓库用户名')
  if (!reg.password) throw new Error('请填写仓库密码')

  const channel = await openExec(sessionId, dockerLoginCommand(reg.host, reg.username))
  const outDecoder = new StringDecoder('utf8')
  const errDecoder = new StringDecoder('utf8')
  let stdout = ''
  let stderr = ''
  let code = 0

  // 先挂监听器再写 stdin：login 很快时响应可能先于监听器抵达
  channel.on('data', (chunk: Buffer) => {
    stdout += outDecoder.write(chunk)
  })
  channel.stderr.on('data', (chunk: Buffer) => {
    stderr += errDecoder.write(chunk)
  })
  channel.on('exit', (c: number | null) => {
    code = c ?? 0
  })
  const closed = new Promise<void>((resolve) => {
    channel.on('close', () => {
      stdout += outDecoder.end()
      stderr += errDecoder.end()
      resolve()
    })
    channel.on('error', (err: Error) => {
      stderr += err.message
      code = -1
      resolve()
    })
  })

  try {
    channel.stdin.write(`${reg.password}\n`)
    channel.stdin.end()
    await closed
  } catch (err) {
    try {
      channel.close()
    } catch {
      /* 通道可能已自己关闭 */
    }
    throw err
  }

  if (code !== 0) {
    throw new Error(stderr.trim() || stdout.trim() || `登录失败（退出码 ${code}）`)
  }
  return stdout.trim().split('\n').filter(Boolean).slice(-1)[0] || '登录成功'
}

/**
 * 推送镜像：先 login 确保凭证有效 → tag 到目标仓库 → push。
 * 每次都 login（而不是 trusting 远端已有登录态），这样"测试连接"和"推送"走同一条路径，
 * 换了密码也不会出现本地显示成功、远端其实用的旧凭证的情况。
 */
export async function registryPush(
  openExec: OpenExec,
  exec: ExecFn,
  sessionId: string,
  ref: string,
  reg: DockerRegistry,
  targetName: string
): Promise<string> {
  await registryLogin(openExec, sessionId, reg)
  const target = withRegistryHost(reg.host, targetName)
  const tagged = await exec(dockerTagCommand(ref, target))
  if (tagged.code !== 0) {
    throw new Error(tagged.stderr.trim() || tagged.stdout.trim() || `tag 失败：${ref} → ${target}`)
  }
  const pushed = await exec(dockerPushCommand(target))
  if (pushed.code !== 0) {
    throw new Error(pushed.stderr.trim() || pushed.stdout.trim() || `推送失败：${target}`)
  }
  const tail = pushed.stdout.trim().split('\n').filter(Boolean).slice(-3).join('\n')
  return `${target}\n${tail}`
}
