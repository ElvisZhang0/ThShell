import type {
  CronJob,
  DiskMount,
  FirewallInfo,
  FirewallRule,
  LoginSession,
  NetInterface,
  SystemInfo
} from '../types'
import type { ExecFn } from './metrics'

/**
 * 服务器档案采集（系统信息页）。
 *
 * 和 metrics 的区别：那个是每 3 秒一次的"曲线"，这个是"进来看一眼"的静态档案，
 * 所以不做差分、不留状态、也不轮询，一次 exec 全拿回来。
 *
 * 命令都挑各发行版都有的实现（POSIX sh + coreutils + iproute2），
 * 老到 CentOS 6、新到 Ubuntu 24 都能跑；Windows 主机则整段失败，返回 null 由界面提示不支持。
 */
const SCRIPT = [
  'export LC_ALL=C',
  // 发行版：优先 os-release（systemd 系），退回 redhat-release / debian_version
  'echo @@OS@@; (cat /etc/os-release 2>/dev/null || cat /etc/redhat-release 2>/dev/null || cat /etc/debian_version 2>/dev/null)',
  'echo @@KERNEL@@; uname -srm 2>/dev/null',
  'echo @@HOST@@; hostname 2>/dev/null',
  'echo @@CPU@@; (grep -m1 "model name" /proc/cpuinfo 2>/dev/null; grep -m1 Hardware /proc/cpuinfo 2>/dev/null; grep -c "^processor" /proc/cpuinfo 2>/dev/null)',
  'echo @@MEM@@; head -n 3 /proc/meminfo 2>/dev/null',
  'echo @@UP@@; cat /proc/uptime 2>/dev/null',
  'echo @@LOAD@@; cat /proc/loadavg 2>/dev/null',
  'echo @@PROC@@; ps -e 2>/dev/null | tail -n +2 | wc -l',
  'echo @@DATE@@; date "+%Y-%m-%d %H:%M:%S %Z %z" 2>/dev/null',
  'echo @@VIRT@@; (command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt 2>/dev/null)',
  'echo @@DISK@@; (df -hPT 2>/dev/null || df -hP 2>/dev/null || df -h 2>/dev/null) | tail -n +2',
  'echo @@INODE@@; (df -iPT 2>/dev/null || df -iP 2>/dev/null || df -i 2>/dev/null) | tail -n +2',
  // ip -o 每行一条，比解析 ip addr 的多行缩进稳得多；没有 iproute2 / BusyBox 版 ip 不认 -o 时，
  // 退回普通 `ip link`（属主名之类后面还有一行 link/ether，解析器会接住）
  'echo @@LINK@@; (ip -o link 2>/dev/null || ip link 2>/dev/null)',
  'echo @@ADDR@@; (ip -o addr 2>/dev/null || ip addr 2>/dev/null)',
  'echo @@ROUTE@@; ip route 2>/dev/null',
  'echo @@DNS@@; grep -E "^nameserver" /etc/resolv.conf 2>/dev/null',
  'echo @@WHO@@; who 2>/dev/null',
  // 定时任务：三处来源一次拿齐。
  // 块与块之间用 ###SRC:u:<来源> / ###SRC:f:<文件> 分隔 —— 别用 @@，整段输出要按 @@ 切分；
  // ### 开头在 cron 文件里只会出现在注释里，叫这个名字不会撞上真实内容
  'echo @@CRON@@; ('
  + 'for u in $(cut -d: -f1 /etc/passwd 2>/dev/null); do '
  + 'c=$(crontab -l -u "$u" 2>/dev/null); [ -n "$c" ] && printf \'###SRC:u:%s\\n%s\\n\' "$u" "$c"; done; '
  + 'for f in /etc/crontab /etc/anacrontab; do [ -r "$f" ] && printf \'###SRC:f:%s\\n\' "$f" && cat "$f"; done; '
  + 'for f in /etc/cron.d/*; do [ -r "$f" ] && printf \'###SRC:f:%s\\n\' "$f" && cat "$f"; done)',
  /**
   * 防火墙。四种实现按「前端 → 裸后端」的顺序采，谁装了采谁：
   * - firewalld / ufw 是面向人的前端，也是运维实际会去点的那层；
   * - nftables / iptables 只取「首行 + 条数」—— 明细在 docker 宿主机上能到上千行，
   *   整段搬回来既占 IPC 又没人看，首行还能用来区分「有规则」和「没权限」。
   *
   * 每段用 `###FW:<名字>` 开头，后续行都算该段内容；段名不用 @@ 是因为整段要按 @@ 切分。
   */
  'echo @@FW@@; ('
  + 'if command -v firewall-cmd >/dev/null 2>&1; then '
  + 'echo "###FW:firewalld"; st=$(firewall-cmd --state 2>&1 | head -n 1); echo "$st"; '
  + 'echo "###FW:zone"; firewall-cmd --get-default-zone 2>/dev/null | head -n 1; '
  // 运行中直接问 daemon；停着就用 offline 模式读 /etc/firewalld 的配置 ——
  // 「装了但没开」的机器很常见，这时更要紧的是「开了之后会放开什么」
  + 'echo "###FW:list"; '
  + 'if [ "$st" = "running" ]; then firewall-cmd --list-all 2>/dev/null | head -n 80; '
  + 'elif command -v firewall-offline-cmd >/dev/null 2>&1; then firewall-offline-cmd --list-all 2>/dev/null | head -n 80; fi; '
  + 'fi; '
  + 'if command -v ufw >/dev/null 2>&1; then '
  + 'echo "###FW:ufw"; ufw status verbose 2>&1 | head -n 80; '
  + 'fi; '
  + 'if command -v nft >/dev/null 2>&1; then '
  + 'echo "###FW:nft"; nft list ruleset 2>&1 | head -n 1; nft list ruleset 2>/dev/null | wc -l; '
  + 'fi; '
  + 'if command -v iptables >/dev/null 2>&1; then '
  + 'echo "###FW:ipt"; iptables -S 2>&1 | head -n 1; iptables -S 2>/dev/null | wc -l; '
  + 'fi; '
  // 监听端口：和放通规则做对照，直接回答「服务在跑、外网连不上」这类问题。
  // ss 优先（iproute2），BusyBox / 老系统退回 netstat；只管 TCP —— UDP 的「监听」语义
  // 在运维排查里很少作为依据，列进来只会让对照表变吵
  + 'echo "###FW:listen"; (ss -tln 2>/dev/null || netstat -tln 2>/dev/null) | tail -n +2 | head -n 120; '
  // docker 是否在跑：-p 发布的端口是 docker 直接写进 iptables 的，firewalld/ufw 的
  // 入站规则管不到。看 socket 最准也最便宜，不依赖 docker CLI 的 PATH 与权限
  + 'echo "###FW:dockerd"; if [ -S /var/run/docker.sock ] || pgrep -x dockerd >/dev/null 2>&1; then echo yes; else echo no; fi; '
  // sshd 端口：用来提醒「别把自己关在门外」。Include 覆盖的场景极少，主配置够用
  + 'echo "###FW:ssh"; (grep -hiE "^[[:space:]]*Port[[:space:]]+[0-9]+" /etc/ssh/sshd_config 2>/dev/null | head -n 1)'
  + ')'
].join('; ')

/** os-release 是 KEY="VALUE" 格式，只要 PRETTY_NAME */
function parseOs(raw: string): string {
  const pretty = /^PRETTY_NAME=(.*)$/m.exec(raw)
  if (pretty) return pretty[1].replace(/^["']|["']$/g, '').trim()
  // redhat-release / debian_version 只有一行原文
  return raw.split('\n').map((l) => l.trim()).find(Boolean) ?? ''
}

function num(value: string | undefined): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/**
 * df 的一行。列：Filesystem [Type] Size Used Avail Use% Mounted
 *
 * `-T` 不是所有 df 都有（老 BusyBox、部分精简 busybox 编掉了 FEATURE_DF_FANCY），
 * 拿不到 -T 时输出会少一列 —— 少一列还按原位置切，就会把 Size 当成 fstype、
 * 最后把挂载点整体读错。所以两种列数分别匹配，缺 Type 时留空。
 */
const DF_WITH_TYPE = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)%\s+(.+)$/
const DF_NO_TYPE = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)%\s+(.+)$/

function parseDf(lines: string[]): Map<string, Omit<DiskMount, 'inodePercent' | 'inodeUsed' | 'inodeTotal'>> {
  const map = new Map<string, Omit<DiskMount, 'inodePercent' | 'inodeUsed' | 'inodeTotal'>>()
  for (const line of lines) {
    const m = DF_WITH_TYPE.exec(line)
    if (m) {
      map.set(m[7].trim(), {
        device: m[1],
        fstype: m[2],
        size: m[3],
        used: m[4],
        avail: m[5],
        usePercent: num(m[6]),
        mount: m[7].trim()
      })
      continue
    }
    const n = DF_NO_TYPE.exec(line)
    if (!n) continue
    map.set(n[6].trim(), {
      device: n[1],
      fstype: '',
      size: n[2],
      used: n[3],
      avail: n[4],
      usePercent: num(n[5]),
      mount: n[6].trim()
    })
  }
  return map
}

/** df -iPT 的列和 df -hPT 一样，只是 Size/Used 换成了 inode 个数；同样要兼容没有 -T 的情况 */
const DFI_WITH_TYPE = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)%\s+(.+)$/
const DFI_NO_TYPE = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)%\s+(.+)$/

function parseInode(lines: string[]): Map<string, { percent: number; used: string; total: string }> {
  const map = new Map<string, { percent: number; used: string; total: string }>()
  for (const line of lines) {
    const m = DFI_WITH_TYPE.exec(line)
    if (m) {
      map.set(m[7].trim(), { percent: num(m[6]), used: m[4], total: m[3] })
      continue
    }
    const n = DFI_NO_TYPE.exec(line)
    if (!n) continue
    map.set(n[6].trim(), { percent: num(n[5]), used: n[3], total: n[2] })
  }
  return map
}

/**
 * 网卡。两种输出都要认：
 * - `ip -o link` / `ip -o addr`：一条网卡一行，好解析（iproute2）；
 * - `ip link` / `ip addr`：头行只带 flags/state，MAC 与地址在缩进的续行里（BusyBox 版 ip 不认 -o）。
 * 靠「当前网卡名」在两种形态之间传递归属，续行永远算给上一条头行。
 */
function parseNets(linkRaw: string, addrRaw: string): NetInterface[] {
  const byName = new Map<string, NetInterface>()
  const ensure = (name: string): NetInterface => {
    let n = byName.get(name)
    if (!n) {
      n = { name, up: false, mac: '', ipv4: [], ipv6: [] }
      byName.set(name, n)
    }
    return n
  }
  let cur = ''

  for (const line of linkRaw.split('\n')) {
    // 头行：2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 ... state UP ...
    const one = /^\d+:\s+([^:@\s]+)(?:@\S+)?:\s+<([^>]*)>(.*)$/.exec(line)
    if (one) {
      // lo 是回环，没有运维价值；它一定带 LOOPBACK 标志，比用名字判断可靠
      if (/(^|,)LOOPBACK(,|$)/.test(one[2])) {
        cur = one[1]
        continue
      }
      const rest = one[3]
      const state = /(?:^|\s)state\s+(\S+)/.exec(rest)?.[1] ?? ''
      const flagsUp = /(^|,)UP(,|$)/.test(one[2])
      // 只认 ether：lo 的 link/loopback 不是物理地址，认了会把 lo 塞进列表
      const mac = /link\/ether\s+(\S+)/.exec(rest)?.[1] ?? ''
      const n = ensure(one[1])
      /**
       * 别看 flags 里的 UP —— 它只表示"管理上启用了"，docker0 这种没插线的网桥也带 UP，
       * 但 `state` 是 DOWN。判断"这条链路是不是真的通的"要看 state。
       * 例外：不少驱动（bond、tun、部分虚拟机网卡）永远报 state UNKNOWN，那时退回看 flags。
       */
      n.up = state === 'UP' || (state === 'UNKNOWN' && flagsUp)
      if (mac) n.mac = mac
      cur = one[1]
      continue
    }
    // 续行：    link/ether 00:50:56:xx:xx:xx brd ff:ff:ff:ff:ff:ff
    const cont = /^\s+link\/ether\s+(\S+)/.exec(line)
    if (cont && cur) ensure(cur).mac = cont[1]
  }

  const take = (iface: string, kind: string, ip: string, bits: string, tail: string): void => {
    // 只收全局地址：scope host 是 127.0.0.1，scope link 是 fe80:: 这类链路本地地址，
    // 运维想看的"这台机器对外是什么 IP"不在里面
    if (!/scope\s+global/.test(tail)) return
    if (ip.startsWith('127.')) return
    const n = ensure(iface)
    const cidr = `${ip}/${bits}`
    if (kind === 'inet') n.ipv4.push(cidr)
    else if (kind === 'inet6') n.ipv6.push(cidr)
  }

  for (const line of addrRaw.split('\n')) {
    // 单行：2: eth0    inet 172.30.10.206/22 brd ... scope global eth0
    const one = /^\d+:\s+(\S+)\s+(inet6?)\s+([0-9a-fA-F.:]+)\/(\d+)\s+(.*)$/.exec(line)
    if (one) {
      cur = one[1]
      take(one[1], one[2], one[3], one[4], one[5])
      continue
    }
    // 多行头行：2: eth0: <BROADCAST,...> 只用来切归属
    const head = /^\d+:\s+([^:@\s]+)(?:@\S+)?:\s+</.exec(line)
    if (head) {
      cur = head[1]
      continue
    }
    const multi = /^\s+(inet6?)\s+([0-9a-fA-F.:]+)\/(\d+)\s+(.*)$/.exec(line)
    if (multi && cur) take(cur, multi[1], multi[2], multi[3], multi[4])
  }

  /**
   * 过滤 + 排序。
   * docker 宿主机上会有几十张 vethXXXX：既没地址又是 DOWN，列出来纯属噪音；
   * 有地址的、或者至少 UP 着的才有信息量。排完 UP 的在前，同状态按名字。
   */
  return [...byName.values()]
    .filter((n) => n.ipv4.length || n.ipv6.length || n.up)
    .sort((a, b) => Number(b.up) - Number(a.up) || a.name.localeCompare(b.name))
}

function parseSessions(raw: string): LoginSession[] {
  const out: LoginSession[] = []
  for (const line of raw.split('\n')) {
    // root     pts/0        2026-11-09 16:45 (10.200.58.237)
    const m = /^(\S+)\s+(\S+)\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\s*(?:\((.*)\))?/.exec(line.trim())
    if (!m) continue
    out.push({ user: m[1], tty: m[2], since: m[3], from: m[4] ?? '' })
  }
  return out
}

/**
 * 解析 @@CRON@@ 段。###SRC 开头的行是来源标记，其余按 crontab 语法逐行拆：
 * - 注释行（# 开头）和环境变量赋值行（PATH=、MAILTO=）不是任务，跳过
 * - @reboot / @daily 这类单字段特殊表达式也算任务
 * - /etc/crontab、/etc/anacrontab、/etc/cron.d/* 的行比用户 crontab 多一列运行用户
 *   （5 个时间字段 + user + 命令），命令里可以有任意空格，所以 user 之后的整段都是命令
 */
function parseCron(raw: string): CronJob[] {
  const jobs: CronJob[] = []
  let source = ''
  let hasUserField = false
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim()
    const src = /^###SRC:([uf]):(.+)$/.exec(line)
    if (src) {
      // u = 用户 crontab（来源记成"用户 xxx"）；f = 系统文件（来源记成文件路径）
      hasUserField = src[1] === 'f'
      source = src[1] === 'u' ? `用户 ${src[2]}` : src[2]
      continue
    }
    if (!source || !line || line.startsWith('#')) continue
    // 环境变量赋值行：等号左边是合法的 shell 变量名
    if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) continue

    const tokens = line.split(/\s+/)
    let schedule = ''
    let runUser = ''
    let command = ''
    if (tokens[0].startsWith('@')) {
      schedule = tokens[0]
      if (hasUserField) {
        runUser = tokens[1] ?? ''
        command = tokens.slice(2).join(' ')
      } else {
        command = tokens.slice(1).join(' ')
      }
    } else {
      if (tokens.length < 6) continue
      schedule = tokens.slice(0, 5).join(' ')
      if (hasUserField) {
        runUser = tokens[5]
        command = tokens.slice(6).join(' ')
      } else {
        command = tokens.slice(5).join(' ')
      }
    }
    if (!command) continue
    jobs.push({ source, runUser, schedule, command })
  }
  return jobs
}

/** 权限错误的常见措辞（脚本已 export LC_ALL=C，远端不会回中文/本地化文案） */
const FW_DENIED = /permission denied|operation not permitted|must be root|need to be root|not allowed|access denied/i

/**
 * 常见 firewalld / ufw 服务名 → 「端口/协议」。
 *
 * 用途只有一个：判断「某个正在监听的端口有没有被放通」，顺带在界面上把服务名翻成端口。
 * **必须带协议**：dhcpv6-client 是 546/udp、ntp 是 123/udp，一律写 /tcp 会让
 * 「546/tcp」这种根本不存在的口出现在表格里，懂行的人一眼就知道这工具在瞎猜。
 *
 * 表里没有的服务名一律**跳过判定**——运维自己写的自定义 service 猜不出端口，
 * 猜错会误报「8080 没放通」，这种假警报比漏报更让人失去信任。
 */
const SERVICE_PORTS: Record<string, string[]> = {
  ssh: ['22/tcp'], openssh: ['22/tcp'], http: ['80/tcp'], https: ['443/tcp'],
  ftp: ['21/tcp'], ftps: ['990/tcp'], telnet: ['23/tcp'],
  smtp: ['25/tcp'], 'smtp-submission': ['587/tcp'], smtps: ['465/tcp'],
  postfix: ['25/tcp', '465/tcp', '587/tcp'], pop3: ['110/tcp'], imap: ['143/tcp'],
  dovecot: ['110/tcp', '143/tcp', '993/tcp', '995/tcp'],
  dns: ['53/tcp', '53/udp'], mdns: ['5353/udp'], ntp: ['123/udp'],
  dhcp: ['67/udp', '68/udp'], 'dhcpv6-client': ['546/udp'], dhcpv6: ['547/udp'],
  snmp: ['161/udp'], tftp: ['69/udp'],
  mysql: ['3306/tcp'], postgresql: ['5432/tcp'], redis: ['6379/tcp'], mongodb: ['27017/tcp'],
  elasticsearch: ['9200/tcp'], kibana: ['5601/tcp'], grafana: ['3000/tcp'],
  prometheus: ['9090/tcp'], cockpit: ['9090/tcp'],
  'zabbix-server': ['10051/tcp'], 'zabbix-agent': ['10050/tcp'],
  samba: ['137/udp', '138/udp', '139/tcp', '445/tcp'],
  nfs: ['2049/tcp'], 'rpc-bind': ['111/tcp', '111/udp'], mountd: ['20048/tcp'],
  ldap: ['389/tcp'], ldaps: ['636/tcp'], squid: ['3128/tcp'], rsyncd: ['873/tcp'],
  iperf: ['5201/tcp'], node_exporter: ['9100/tcp'], 'kubernetes-api': ['6443/tcp'],
  http3: ['443/udp'],
  // ufw 用的是 profile 名（首字母大写、可带空格），和 firewalld 的 service 名不是一套。
  // 不补这几个最常见的，ufw 机器上「监听未放通」的对照会大面积失灵
  apache: ['80/tcp'], 'apache full': ['80/tcp', '443/tcp'], 'apache secure': ['443/tcp'],
  'nginx http': ['80/tcp'], 'nginx https': ['443/tcp'], 'nginx full': ['80/tcp', '443/tcp']
}

/** `22/tcp`、`3000-3010/tcp` 里取区间；不是端口形态就返回 null */
function portRange(text: string): { lo: number; hi: number; proto: string } | null {
  const m = /(\d+)(?:-(\d+))?\/(tcp|udp|sctp)/i.exec(text)
  if (!m) return null
  const lo = Number(m[1])
  return { lo, hi: m[2] ? Number(m[2]) : lo, proto: m[3].toLowerCase() }
}

/** 服务名（可能被拼成 `ssh (22/tcp)`）→ 「端口/协议」列表；认不出就是空数组 */
function servicePorts(target: string): string[] {
  return SERVICE_PORTS[target.replace(/\s*\(.*\)$/, '').trim().toLowerCase()] ?? []
}

/** 该端口的 TCP 是否被某条 allow 规则覆盖（服务名先展开成端口再判） */
function portAllowed(port: number, entries: FirewallRule[]): boolean {
  for (const e of entries) {
    if (e.action !== 'allow' && e.action !== 'limit') continue
    const list = portRange(e.target) ? [e.target] : servicePorts(e.target)
    for (const one of list) {
      const r = portRange(one)
      if (r && r.proto === 'tcp' && port >= r.lo && port <= r.hi) return true
    }
  }
  return false
}

/**
 * 解析 @@FW@@ 段。
 *
 * 取舍：只认「前端优先」的顺序 —— firewalld running > ufw active > firewalld 已装未跑 >
 * ufw 已装未跑 > nft 有规则 > ipt 有规则。为什么不先看规则条数：docker 宿主机的
 * iptables 里永远有几十条 NAT 规则，那些跟「这台机器有没有开防火墙」是两回事；
 * 而 firewalld 停着却报「iptables 运行中」，会让运维以为有人在拦流量。
 */
export function parseFirewall(raw: string): FirewallInfo {
  // ###FW:<name> 开头的行切块，块内所有行归该块（段名里不能出现 @@，整段要按 @@ 切）
  const blocks = new Map<string, string[]>()
  let cur = ''
  for (const rawLine of raw.split('\n')) {
    const head = /^###FW:([a-z]+)$/.exec(rawLine.trim())
    if (head) {
      cur = head[1]
      if (!blocks.has(cur)) blocks.set(cur, [])
      continue
    }
    if (cur) blocks.get(cur)!.push(rawLine.trim())
  }
  const lines = (key: string): string[] => (blocks.get(key) ?? []).filter(Boolean)
  const first = (key: string): string => lines(key)[0] ?? ''

  const services: string[] = []
  const ports: string[] = []
  const rules: string[] = []
  const entries: FirewallRule[] = []
  const pushUnique = (list: string[], value: string): void => {
    if (value && !list.includes(value)) list.push(value)
  }
  /**
   * 服务名后面补上端口。运维记得住 80/443，但 firewalld 默认区域里的 http/https
   * 一旦被别处改掉，光看名字是发现不了的；而 ssh 对应 22 这件事，恰恰是「别把自己关在门外」
   * 那条提醒的依据。
   */
  const svcLabel = (name: string): string => {
    const p = SERVICE_PORTS[name.toLowerCase()]
    return p?.length ? `${name} (${p.join(' ')})` : name
  }

  /* ---------- firewalld ---------- */
  const fdState = first('firewalld')
  const fdZone = first('zone')
  let fdTarget = ''
  // --list-all 的一行一个字段；rich rules 是最后一段，之后的行全是规则正文
  let inRich = false
  for (const t of lines('list')) {
    if (/^rich rules:/i.test(t)) {
      inRich = true
      continue
    }
    if (inRich) {
      rules.push(t)
      // 富规则才有「来源 + 动作」的组合，也是 firewalld 里唯一能限来源的写法
      const act = /\b(accept|reject|drop)\b/i.exec(t)
      if (act) {
        const pm = /port port="(\d+(?:-\d+)?)"[^"]*protocol="([a-z]+)"/i.exec(t)
        const sm = /service name="([^"]+)"/i.exec(t)
        const srcAddr = /source address="([^"]+)"/i.exec(t)
        const srcIpset = /source ipset="([^"]+)"/i.exec(t)
        entries.push({
          action: act[1].toLowerCase() === 'accept' ? 'allow' : act[1].toLowerCase() === 'reject' ? 'reject' : 'deny',
          target: pm ? `${pm[1]}/${pm[2].toLowerCase()}` : sm ? svcLabel(sm[1]) : '其它',
          from: srcAddr?.[1] ?? (srcIpset ? `ipset:${srcIpset[1]}` : ''),
          kind: 'rich'
        })
      }
      continue
    }
    const tgt = /^target:\s*(.*)$/i.exec(t)
    if (tgt) {
      fdTarget = tgt[1].trim()
      continue
    }
    const svc = /^services:\s*(.*)$/i.exec(t)
    if (svc) {
      for (const one of svc[1].split(/\s+/).filter(Boolean)) {
        pushUnique(services, one)
        entries.push({ action: 'allow', target: svcLabel(one), from: '', kind: 'service' })
      }
      continue
    }
    const port = /^ports:\s*(.*)$/i.exec(t)
    if (port) {
      for (const one of port[1].split(/\s+/).filter(Boolean)) {
        pushUnique(ports, one)
        entries.push({ action: 'allow', target: one, from: '', kind: 'port' })
      }
      continue
    }
    const src = /^sources:\s*(.*)$/i.exec(t)
    if (src && src[1].trim()) {
      const one = src[1].trim()
      rules.push(`来源 ${one}`)
      entries.push({ action: 'allow', target: '整个区域', from: one, kind: 'source' })
    }
  }

  /* ---------- ufw ---------- */
  const ufwLines = lines('ufw')
  const ufwState = ufwLines[0] ?? ''
  let ufwInbound = ''
  let ufwRules = 0
  for (const t of ufwLines.slice(1)) {
    const def = /^default:\s*(.*)$/i.exec(t)
    if (def) {
      // 默认策略比逐条规则更能说明"这台机器到底拦不拦"，放第一条
      rules.push(`默认策略：${def[1]}`)
      ufwInbound = /(allow|deny|reject)\s*\(incoming\)/i.exec(def[1])?.[1] ?? ''
      continue
    }
    if (/^(to\s|--|logging:|new profiles:)/i.test(t)) continue
    const m = /^(.+?)\s{2,}(ALLOW|DENY|REJECT|LIMIT)\b\s*(.*)$/i.exec(t)
    if (!m) continue
    const target = m[1].trim()
    const action = m[2].toUpperCase()
    // 动作后面还跟着方向（ALLOW IN / DENY OUT / LIMIT IN），先剥掉再看来源
    const fromRaw = m[3].replace(/^(in|out|fwd)\b\s*/i, '').trim()
    // ufw 的「来源」列会写成 Anywhere / Anywhere (v6) / Anywhere on eth0 / 1.2.3.4
    const from = /^anywhere/i.test(fromRaw) ? '' : fromRaw.replace(/\s+on\s+\S+$/i, '')
    // 目标列要么是端口（22/tcp、Anywhere on 3306/tcp），要么是应用 profile（OpenSSH）
    const p = /(\d+(?:-\d+)?)\/(tcp|udp|sctp)/i.exec(target)
    if (p) pushUnique(ports, `${p[1]}/${p[2].toLowerCase()}`)
    else {
      const name = target.replace(/\s*\(v6\)$/i, '').trim()
      if (name && !/^anywhere$/i.test(name)) pushUnique(services, name)
    }
    if (fromRaw || action) rules.push(`${target} ${action}${fromRaw ? ` ${fromRaw}` : ''}`)
    entries.push({
      action: action === 'ALLOW' ? 'allow' : action === 'LIMIT' ? 'limit' : action === 'REJECT' ? 'reject' : 'deny',
      target: p ? `${p[1]}/${p[2].toLowerCase()}` : svcLabel(target.replace(/\s*\(v6\)$/i, '').trim()),
      from,
      kind: p ? 'port' : 'service'
    })
    ufwRules++
  }

  /* ---------- nftables / iptables：只有首行和条数 ---------- */
  const nftLines = lines('nft')
  const nftHead = nftLines[0] ?? ''
  const nftCount = num(nftLines[nftLines.length - 1])
  const nftDenied = FW_DENIED.test(nftHead)

  const iptLines = lines('ipt')
  const iptHead = iptLines[0] ?? ''
  const iptCount = num(iptLines[iptLines.length - 1])
  const iptDenied = FW_DENIED.test(iptHead)

  let backend: FirewallInfo['backend'] = 'none'
  let active = false
  let state = '未安装'
  let denied = false

  if (/^running$/i.test(fdState)) {
    backend = 'firewalld'
    active = true
    state = 'running'
  } else if (/^status:\s*active/i.test(ufwState)) {
    backend = 'ufw'
    active = true
    state = 'active'
  } else if (fdState) {
    backend = 'firewalld'
    state = fdState
  } else if (ufwState) {
    backend = 'ufw'
    state = ufwState.replace(/^status:\s*/i, '')
  } else if (nftDenied || nftCount > 0) {
    backend = 'nftables'
    active = !nftDenied
    denied = nftDenied
    state = nftDenied ? '需要 root 权限' : `${nftCount} 条规则`
  } else if (iptDenied || iptCount > 0) {
    backend = 'iptables'
    active = !iptDenied
    denied = iptDenied
    state = iptDenied ? '需要 root 权限' : `${iptCount} 条规则`
  }

  // 另外装了但没在用的前端。nft / ipt 不算 —— 它们是 firewalld 的底座，列出来只会误导
  const others: string[] = []
  if (backend !== 'firewalld' && fdState) others.push('firewalld')
  if (backend !== 'ufw' && ufwState) others.push('ufw')

  /* ---------- 入站默认策略 ---------- */
  // firewalld 的 zone target 才是「没匹配上的流量怎么办」：只有 ACCEPT 是全放通，
  // default / DROP / REJECT 都意味着未匹配即拒（default 就是常规的「拦」）。
  // ufw 看 default incoming。两者都读不到（nft/ipt、权限不足）时按 deny ——
  // 不主动制造「有洞」的假警报
  const inboundDefault: FirewallInfo['inboundDefault'] =
    backend === 'firewalld' ? (/^accept$/i.test(fdTarget) ? 'allow' : 'deny')
      : backend === 'ufw' ? (/^(allow|accept)$/i.test(ufwInbound) ? 'allow' : 'deny')
        : 'deny'

  /* ---------- 监听端口 ---------- */
  // ss / netstat 的本地地址都在第 4 列（State Recv-Q Send-Q Local Peer 或 netstat 的 tcp 0 0 Local Peer）
  const listenPorts: number[] = []
  for (const t of lines('listen')) {
    const cols = t.split(/\s+/)
    const addr = cols[3] ?? ''
    const m = /^(.*):(\d+)$/.exec(addr)
    if (!m) continue
    const port = Number(m[2])
    if (!port || port > 65535) continue
    // 只听回环的不需要放通，列出来只会让「未放通」多出几条噪音
    if (/^(127\.|\[::1\]|::1$)/.test(m[1]) || /%lo\b/.test(m[1])) continue
    if (!listenPorts.includes(port)) listenPorts.push(port)
  }
  listenPorts.sort((a, b) => a - b)

  // 未放通：只在规则确实读到了的时候才算。
  // **不要求 active** —— 停用的机器最需要这条：配置里只放通了 ssh，一按启用 80/8080 就全断，
  // 界面得在「点启用」之前就把话说明白。前端按 active 换措辞（现在不通 / 启用后会断）。
  const unopened =
    !denied && inboundDefault === 'deny' && entries.length
      ? listenPorts.filter((p) => !portAllowed(p, entries))
      : []

  const ruleCount =
    backend === 'nftables'
      ? nftCount
      : backend === 'iptables'
        ? iptCount
        : backend === 'ufw'
          ? ufwRules
          : services.length + ports.length + rules.filter((r) => !r.startsWith('默认策略')).length

  return {
    backend,
    active,
    state,
    zone: backend === 'firewalld' ? fdZone : '',
    inboundDefault,
    services,
    ports,
    entries,
    // 明细截断：ufw 的规则可以上千条，界面只展示前 40 条，条数另有 ruleCount
    rules: rules.slice(0, 40),
    ruleCount,
    denied,
    others,
    listening: listenPorts,
    unopened,
    docker: /^yes$/i.test(first('dockerd')),
    sshPort: num(/Port\s+(\d+)/i.exec(first('ssh'))?.[1]) || 22
  }
}

export async function collectSystemInfo(exec: ExecFn): Promise<SystemInfo | null> {
  let stdout: string
  try {
    const result = await exec(SCRIPT)
    stdout = result.stdout
  } catch {
    return null
  }
  if (!stdout || !stdout.includes('@@KERNEL@@')) return null

  // 分隔符已被 split 吃掉，这里找的是裸 tag（metrics 里踩过 `tag + '@@'` 永远匹配不上的坑）
  const segments = stdout.split('@@')
  const pick = (tag: string): string => {
    const idx = segments.indexOf(tag)
    return idx >= 0 ? (segments[idx + 1] ?? '').trim() : ''
  }

  const os = parseOs(pick('OS'))
  const kernelRaw = pick('KERNEL')
  // 整段脚本在 Windows 的 cmd 下只会把 `echo @@OS@@; ...` 当一行回显，等于什么都没采到
  if (!os && !kernelRaw) return null

  const kernelParts = kernelRaw.split(/\s+/)
  const arch = kernelParts.length >= 3 ? kernelParts[kernelParts.length - 1] : ''
  const kernel = kernelParts.slice(0, 2).join(' ')

  const cpuLines = pick('CPU').split('\n').map((l) => l.trim()).filter(Boolean)
  const cores = num(cpuLines.find((l) => /^\d+$/.test(l)))
  const modelLine = cpuLines.find((l) => /:/.test(l)) ?? ''
  const cpuModel = modelLine.split(':').slice(1).join(':').trim() || modelLine

  const memRaw = pick('MEM')
  const memKb = (key: string): number => {
    const m = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(memRaw)
    return m ? Number(m[1]) : 0
  }

  const diskMap = parseDf(pick('DISK').split('\n').filter(Boolean))
  const inodeMap = parseInode(pick('INODE').split('\n').filter(Boolean))
  const disks: DiskMount[] = [...diskMap.values()]
    .map((d) => {
      const inode = inodeMap.get(d.mount)
      return {
        ...d,
        inodePercent: inode ? inode.percent : -1,
        inodeUsed: inode ? inode.used : '',
        inodeTotal: inode ? inode.total : ''
      }
    })
    /**
     * 两件事：
     * 1. docker 宿主机上每跑一个容器就多一条 `.../overlay2/<hash>/merged` 挂载，
     *    十几个容器能刷满整张表 —— 那是实现细节，不是"这台机器的磁盘挂载情况"。
     * 2. 真盘（设备在 /dev/ 下）排前面，tmpfs/devtmpfs/cgroup 这些往后放，
     *    运维第一眼要看的是 / 和 /data 用了多少。
     */
    .filter((d) => !d.mount.includes('/overlay2/'))
    .sort((a, b) => {
      const real = Number(b.device.startsWith('/dev/')) - Number(a.device.startsWith('/dev/'))
      return real
    })

  const load = pick('LOAD').split(/\s+/).map(Number)

  const gateways = [
    ...new Set(
      pick('ROUTE')
        .split('\n')
        .filter((l) => /^default\s/.test(l))
        .map((l) => /via\s+(\S+)/.exec(l)?.[1] ?? '')
        .filter(Boolean)
    )
  ]

  const dns = [
    ...new Set(
      pick('DNS')
        .split('\n')
        .map((l) => l.replace(/^\s*nameserver\s+/, '').trim())
        .filter(Boolean)
    )
  ]

  return {
    time: Date.now(),
    hostname: pick('HOST').split('\n')[0] ?? '',
    os,
    kernel,
    arch,
    cpuModel,
    cpuCores: cores,
    memTotal: Math.round(memKb('MemTotal') / 1024),
    swapTotal: Math.round(memKb('SwapTotal') / 1024),
    uptime: Math.round(num(pick('UP').split(/\s+/)[0])),
    load1: load[0] || 0,
    load5: load[1] || 0,
    load15: load[2] || 0,
    processes: num(pick('PROC').trim()),
    date: pick('DATE').split('\n')[0] ?? '',
    virt: pick('VIRT').split('\n')[0] ?? '',
    disks,
    nets: parseNets(pick('LINK'), pick('ADDR')),
    gateways,
    dns,
    sessions: parseSessions(pick('WHO')),
    cronJobs: parseCron(pick('CRON')),
    firewall: parseFirewall(pick('FW'))
  }
}
