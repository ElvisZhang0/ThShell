/**
 * 远端路径的权限与属主（相当于 Windows「属性 → 安全」那一页的 Linux 版）。
 *
 * 为什么走 exec 而不是纯 SFTP：
 *   SFTP 协议只给数字 uid/gid，要把它们翻成 root:root 还得自己解析 /etc/passwd；
 *   而 POSIX ACL（getfacl）SFTP 根本读不到。一次 `stat -c` 就把名字、八进制、类型
 *   全拿到了，落地更简单。SFTP stat 留作兜底（stat 不可用的精简系统）。
 *
 * 改权限的顺序是 chown → chmod：
 *   chown 会顺手清掉 setuid / setgid 位，先 chmod 再 chown 等于白设。
 *   同时 chmod 只写 0o777 里的位、保留原来的特殊位（`(old & 0o7000) | bits`），
 *   否则改一次基础权限就把 s/t 位悄悄抹掉了。
 */
import type { SFTPWrapper } from 'ssh2'
import type { ExecFn } from './metrics'
import { permText } from './sftp-service'

/**
 * 当前登录账号对这个路径能做什么。
 *
 * 判断依据是服务器上的真实 uid，不是用户名：SSH 账号名和文件属主名都可能被改过
 * （容器里 /etc/passwd 跟宿主机不一样），只有 uid 是硬的。
 * 界面上据此把改不了的控件灰掉，省得勾完九宫格点「应用」才弹红字。
 */
export interface RemoteAccess {
  /** 当前 SSH 登录用户 */
  user: string
  uid: number
  isRoot: boolean
  /** 能改权限位：root 或文件属主本人 */
  canChmod: boolean
  /** 能改属主 / 属组：只有 root（非 root 连 chgrp 到别人的组都不行） */
  canChown: boolean
  /** 服务器上读不到 id（极简镜像 / busybox），判定不了就一律放行，让后端报错兜底 */
  unknown?: boolean
}

export interface RemotePermInfo {
  path: string
  /** 含特殊位（0o7777） */
  mode: number
  modeText: string
  owner: string
  group: string
  uid: number
  gid: number
  isDir: boolean
  /** getfacl 去掉注释后的条目，没有 ACL 支持时为空 */
  acl: string
  /** 除基础三项外还有具名用户 / 组的 ACL 条目 */
  hasAcl: boolean
  /** stat 不可用时的提示：属主/属组只有数字，界面上要说一声 */
  degraded?: boolean
  /** 当前账号的写权限预判 */
  access: RemoteAccess
}

export interface RemotePermApply {
  path: string
  /** 要设的权限位（0o777）；不传则不动 */
  mode?: number
  /** 空串 / undefined = 不改 */
  owner?: string
  group?: string
  /** 目录才生效：连同子项一起改 */
  recursive?: boolean
}

function sq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function firstLine(raw: string): string {
  return (
    (raw || '')
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) || ''
  )
}

/** 用户名 / 组名白名单：进 chown 的参数，不能让空格、冒号、分号混进来 */
function safeId(value: string, what: string): string {
  const v = (value || '').trim()
  if (!v) return ''
  if (!/^[A-Za-z0-9._-]+$/.test(v)) {
    throw new Error(`非法的${what}：${value}`)
  }
  return v
}

/** 权限位校验：接受 0–7777 的八进制（4 位时连特殊位一起设） */
export function normalizeMode(input: unknown): number {
  const n = typeof input === 'string' ? parseInt(input, 8) : Number(input)
  if (!Number.isFinite(n) || n < 0 || n > 0o7777) {
    throw new Error(`非法的权限位：${String(input)}（应为 0–7777 的八进制）`)
  }
  return Math.floor(n)
}

function parseAcl(raw: string): { acl: string; hasAcl: boolean } {
  const lines = (raw || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => !!l && !l.startsWith('#'))
  return {
    acl: lines.join('\n'),
    // user::rwx / group::r-x 是基础三项；带名字的才是额外 ACL
    hasAcl: lines.some((l) => /^(user|group):[^:]+:/.test(l))
  }
}

function fallbackStat(sftp: SFTPWrapper, remotePath: string): Promise<{
  mode: number
  uid: number
  gid: number
  isDir: boolean
}> {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (err, st) => {
      if (err) return reject(err)
      resolve({
        mode: st.mode ?? 0,
        uid: st.uid ?? -1,
        gid: st.gid ?? -1,
        isDir: st.isDirectory()
      })
    })
  })
}

/**
 * 当前登录身份。`id -u; id -un` 一次拿两个（uid 在第一行）。
 * 有的精简系统没有 `id`，那就返回 uid=-1，由调用方按「判定不了就放行」处理。
 */
async function readIdentity(exec: ExecFn): Promise<{ user: string; uid: number }> {
  const r = await exec('id -u 2>/dev/null; id -un 2>/dev/null')
  const lines = (r.stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const uid = Number(lines[0])
  return {
    uid: Number.isInteger(uid) && uid >= 0 ? uid : -1,
    user: lines[1] || (uid === 0 ? 'root' : '')
  }
}

/** 用登录 uid 和文件 uid 比：root 全通，属主能改权限位，其余只能看 */
function judgeAccess(
  ident: { user: string; uid: number },
  fileUid: number
): RemoteAccess {
  // 任何一边是未知（id 读不到 / SFTP 兜底也拿不到）就先放行，别替用户做主
  if (ident.uid < 0 || fileUid < 0) {
    return {
      user: ident.user,
      uid: ident.uid,
      isRoot: ident.uid === 0,
      canChmod: true,
      canChown: true,
      unknown: true
    }
  }
  const isRoot = ident.uid === 0
  return {
    user: ident.user || (isRoot ? 'root' : `uid:${ident.uid}`),
    uid: ident.uid,
    isRoot,
    canChmod: isRoot || ident.uid === fileUid,
    canChown: isRoot
  }
}

export async function readRemotePerm(
  exec: ExecFn,
  remotePath: string,
  sftp?: SFTPWrapper
): Promise<RemotePermInfo> {
  const st = await exec(`stat -c '%a|%U|%G|%u|%g|%F' -- ${sq(remotePath)} 2>&1`)
  let mode = 0
  let owner = ''
  let group = ''
  let uid = -1
  let gid = -1
  let isDir = false
  let degraded = false

  if (st.code === 0 && st.stdout.includes('|')) {
    const [oct, o, g, u, gi, kind] = st.stdout.trim().split('|')
    mode = parseInt(oct, 8)
    owner = o || ''
    group = g || ''
    uid = Number(u)
    gid = Number(gi)
    isDir = kind === 'directory'
  } else if (sftp) {
    // 精简系统 / 非 GNU stat：退回 SFTP，名字只能给数字
    const fs = await fallbackStat(sftp, remotePath)
    mode = fs.mode
    uid = fs.uid
    gid = fs.gid
    isDir = fs.isDir
    owner = uid >= 0 ? String(uid) : ''
    group = gid >= 0 ? String(gid) : ''
    degraded = true
  } else {
    throw new Error(`读取权限失败：${firstLine(st.stdout) || '这台机器读不到权限信息'}`)
  }

  // ACL 与登录身份互不依赖，并行发出去，少一个来回
  const [aclRes, ident] = await Promise.all([
    exec(`getfacl -p -- ${sq(remotePath)} 2>/dev/null || true`),
    readIdentity(exec)
  ])
  const { acl, hasAcl } = parseAcl(aclRes.stdout)

  return {
    path: remotePath,
    mode: mode & 0o7777,
    modeText: permText(mode),
    owner,
    group,
    uid,
    gid,
    isDir,
    acl,
    hasAcl,
    ...(degraded ? { degraded: true } : {}),
    access: judgeAccess(ident, uid)
  }
}

/** 把 chown / chmod 的英文报错翻成人话；认不出来就原样给最后一行 */
function explain(raw: string, step: 'chown' | 'chmod'): string {
  const text = (raw || '').trim()
  const line = firstLine(text) || text
  if (/Operation not permitted|Permission denied/i.test(text)) {
    return step === 'chown'
      ? '权限不足：改变属主 / 属组需要 root 账号'
      : '权限不足：只有属主或 root 能改权限'
  }
  if (/Read-only file system/i.test(text)) return '这个文件系统是只读挂载，改不了'
  if (/No such file or directory/i.test(text)) return '路径已经不存在了，刷新后再试'
  if (/Invalid user|invalid user name/i.test(text)) return '服务器上没有这个用户'
  if (/Invalid group|invalid group name/i.test(text)) return '服务器上没有这个组'
  if (/not permitted/i.test(text)) return '权限不足'
  return line || '未知错误'
}

export async function listRemoteIds(exec: ExecFn): Promise<{ users: string[]; groups: string[] }> {
  const u = await exec('cut -d: -f1 /etc/passwd 2>/dev/null | head -n 800 || true')
  const g = await exec('cut -d: -f1 /etc/group 2>/dev/null | head -n 800 || true')
  const split = (raw: string) =>
    raw
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => !!s && /^[A-Za-z0-9._-]+$/.test(s))
  return { users: split(u.stdout), groups: split(g.stdout) }
}

export async function applyRemotePerm(
  exec: ExecFn,
  req: RemotePermApply,
  sftp?: SFTPWrapper
): Promise<RemotePermInfo> {
  const path = String(req.path || '')
  if (!path.startsWith('/')) throw new Error('只支持绝对路径')
  const owner = safeId(req.owner || '', '属主')
  const group = safeId(req.group || '', '属组')
  if (!owner && !group && req.mode === undefined) {
    throw new Error('没有要修改的内容')
  }

  const prev = await readRemotePerm(exec, path, sftp)
  const flag = req.recursive && prev.isDir ? '-R ' : ''

  if (owner || group) {
    // 只改组要写成 `:group`；只改属主不能写成 `owner:`（那是"改成 owner 的登录组"）
    const spec = owner && group ? `${sq(owner)}:${sq(group)}` : owner ? sq(owner) : `:${sq(group)}`
    const r = await exec(`chown ${flag}${spec} -- ${sq(path)} 2>&1`)
    if (r.code !== 0) throw new Error(`改属主失败：${explain(r.stdout, 'chown')}`)
  }

  if (req.mode !== undefined) {
    const bits = normalizeMode(req.mode)
    // 只给 3 位时保留原来的 setuid / setgid / sticky；给 4 位就以用户填的为准
    const next = bits > 0o777 ? bits : (prev.mode & 0o7000) | bits
    const r = await exec(`chmod ${flag}${next.toString(8)} -- ${sq(path)} 2>&1`)
    if (r.code !== 0) throw new Error(`改权限失败：${explain(r.stdout, 'chmod')}`)
  }

  return readRemotePerm(exec, path, sftp)
}
