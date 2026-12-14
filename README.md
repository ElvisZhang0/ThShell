# ThShell

一个 FinalShell 风格的轻量级远程运维客户端，桌面端基于 **Electron + Vue 3 + Vite + Element Plus**。

面向日常 SSH 运维：连上服务器 → 敲命令 → 传文件 → 看资源占用，四件事在一个窗口里完成。

---

## 功能

| 模块 | 说明 |
| --- | --- |
| 连接管理 | 分组归类、密码/私钥两种认证、标签色标记环境、测试连接、配置导入导出 |
| 菜单栏 | 标题栏左侧两项：**收起侧边栏**（`Ctrl+B`，收起后按钮变成「展开侧边栏」）和**关于**下拉 —— 里面是「关于 ThShell」（应用版本 + Electron / Chromium / Node 运行时版本）、「配置」、「检查更新」、「使用说明」。使用说明把连接、终端、文件、传输、弹窗五块的操作要点和快捷键表放在一页 |
| 检查更新 | 「关于 → 检查更新」比对更新源里的 `latest.json`：有新版本就显示版本号与更新说明。**一次点击走完升级** —— 下载（带进度/速度）→ **sha256 校验**（更新源里写了就强制校验，防止内网文件服务器上放错版本）→ 直接拉起安装包，中途只有「取消下载」一个岔路。有传输在跑时会先问一句（退出应用会中断它们）。启动时静默查一次 —— 有新版只在「关于」按钮上点一个圆点，不弹窗。**更新源默认走 GitHub Releases**（不用自己搭服务器），且内置**直连 + 国内加速镜像**三条通道并发探路，谁通走谁；下载地址会自动补出镜像候选，主地址断了自动换。更新源界面上不提供配置，内置即用（内网要走自建目录改配置文件） |
| 终端 | xterm.js 多会话标签，256 色、滚屏 8000 行、`Ctrl+F` 搜索；底部快捷命令条：10 条常驻一键 + 69 条运维命令（9 个分组）浮层，悬停看说明 |
| 本地终端 | 标题栏「终端」按钮（排在「新建连接」左边）或 `Ctrl + 反引号` 打开，**像 IDEA 一样在应用内嵌一个本机 PowerShell**：Windows 按 PowerShell 7 → Windows PowerShell 5.1 → cmd 的顺序挑，只要有 PowerShell 就绝不落到 cmd，副标题写明当前用的是哪一个；类 Unix 用 `$SHELL`。启动时已把编码掰到 UTF-8，中文不乱码。和远程终端共用同一套 xterm（搜索、复制粘贴、主题、字号都一样），可以开多个；本地没有 SSH 那几页，所以不显示「文件 / 监控 / 系统 / 容器」，Linux 快捷命令条也不显示。`exit` 之后屏幕内容保留，能翻着看最后的输出 |
| SFTP | 本地/远程双栏，单文件与**目录递归下载**（带进度与失败清单），远程文件内置编辑器（UTF-8 / UTF-16 按原编码读写），本地删除走系统回收站 |
| 远程列表 | 多两列：**权限**（`rw-r--r--`，带 setuid/setgid/sticky 的 `s/S/t/T`）和 **用户 / 组**（`root:root`）；**当前 SSH 用户写不了的整串权限标红**（算的是真实 uid/gid，不是用户名），悬停能看到"为什么红"；窗口变窄时按栏宽先收属主列、再收权限列，不挤文件名。右键远端文件或目录有**「权限与属主…」**：属主 / 属组可搜索可手填，权限按「属主 / 属组 / 其他 × 读 / 写 / 执行」九宫格勾选，八进制框（支持 4 位特殊位）双向同步，目录可勾「应用到子目录和文件」（`chown -R` / `chmod -R`）；命令顺序固定 chown → chmod（chown 会清 setuid），3 位八进制时保留原有 `s/t` 位；**打开时先用 `id -u` 和文件 uid 比一次**：非 root 且不是属主时整窗只读（勾选框、属主下拉、八进制框全部灰掉，页脚标「当前账号没有修改权限」），属主本人能改权限位但改不了属主；`id` 读不到的极简系统不做预判、交给后端报错；只提交真正改过的字段，非 root 账号改权限不会白跑一次 chown；`getfacl` 读到的额外 ACL 条目只读展示，并说明上面改的是基础权限位 |
| 预览 | 双击按类型分流：**图片**进棋盘格预览（滚轮缩放、适应窗口、1:1）、**PDF** 用 pdf.js 分页渲染、Office 与文本走只读预览、`.log` 走日志查看器、其余交给系统程序；列表按文件类型换**形状 + 颜色**不同的图标，形状负责"是什么"、颜色只给图片/视频/PDF/压缩包这类提醒 |
| 弹窗窗口态 | 编辑器 / 日志查看器 / 预览、Docker 日志四类弹窗的标题栏右上角都有**最小化 · 最大化 · 关闭**三颗按钮，语义和主窗口一致：最大化铺满窗口并把内容区一起拉高；最小化**收成右下角一条**（编辑器未保存的内容、PDF 已渲染的页、图片缩放位置、日志已读到的行都还在），点小条或展开键就地还原；所有弹窗正文超高时只在框内滚动，主界面不会跟着出滚动条 |
| 日志查看 | 双击 `.log` / `.out` / `messages` 等进**只读**查看器：从文件末尾倒着读，默认最后 200 行、行数可调（50–5000）、可开自动刷新，几百 MB 的日志也秒开；日志不提供编辑，但可以像普通文本一样拖选、Ctrl+A 全选、Ctrl+C / 右键复制，工具条上还有「复制全部」一键拿全文 |
| 日志着色 | 正文按角色上色：时间戳、PID、堆栈压灰，级别上色（ERROR 红 / WARN 黄 / INFO 青 / DEBUG 灰），ERROR 与 WARN **整行铺浅色底**，IP:端口、URL、耗时数字、引号串各有一色。自动识别 docker / syslog / nginx access / logback（Spring 那套）/ JSON 行，认不出来就保持素色（错的高亮比没有更碍事）。容器日志窗口共用同一套词法和配色 |
| 路径导航 | 路径可直接输入；左栏标签点开是常用位置 + 盘符跳转，右侧按钮调系统目录选择框；右栏标签点开是 `/`、`/tmp`、`/var/log` 等常用远端目录 |
| 右键菜单 | 文件/目录/空白处各有对应菜单：打开、在资源管理器中显示、上传、下载、在终端中打开、复制路径、属性、重命名、删除；贴近窗口边缘会自动翻转 |
| 文件剪贴板 | 复制 / 剪切 / 粘贴，四种组合都支持（本地↔本地、远程↔远程、本地上传、远程下载）；同栏走服务端 `cp`/`mv` 不走网络，剪切后源条目淡显 |
| 传输记录 | 窗口底部一条**可收起**的传输面板：在传的显示进度/速度/剩余时间，传完的留一条记录，写着**文件名、大小、时间、结果，以及「从哪个目录 → 到哪个目录」的完整路径**；记录落盘保存（最多 200 条），重启还在，可一键清空 |
| 传输控制 | 进行中的任务可以**暂停 / 继续 / 取消**；大文件支持**断点续传**（半成品写 `<目标>.part`，中断后再传自动从它的末尾接着走，不用重头来） |
| 容器 | 「容器」页签**常驻**（服务器没装 Docker 也在，不再藏起来）：列镜像 / 容器 / 卷，启停、查看日志、进终端。**容器列表里有一列「重启」**：直接显示每个容器的重启策略（`no` / `always` / `unless-stopped` / `on-failure:N`，绿=会自动起来、黄=只在失败时重试、灰=`no`、虚线边=没读到），点开可以改 —— 四档各自写明「会发生什么」，`on-failure` 还能限次数；保存后只影响以后的启动行为，不动当前运行状态，取消则什么都不发。详情弹窗里的「重启策略」一行同样能点开改。由 Compose 项目建出来的容器，弹窗里会列出**项目配置文件的实际路径**、每份文件里现在写的 `restart:` 与 `deploy.restart_policy`，并标出改动会落到哪一份；勾「同时写入配置文件」就按 service 块做**行级改写**（保留缩进、行尾注释和文件其余内容，写前备份、写后 `docker compose config -q` 校验，不通过自动还原），再勾「立即重建容器」才 `up -d --no-deps` 让新配置生效 —— 不重建只是当前这个容器变了。配置文件记的是别的机器上的路径（`D://...`）或当前账号没写权限时，会说清原因、只留「改运行时」这条路。**没装 Docker 时页内直接给一张引导卡**，点「一键安装」会在服务器上按官方 → 清华 → 中科大 → 阿里云的顺序探测：官方站能查到版本就从官方下载，官方连不上或目录里没版本就自动接国内镜像，四个都查不到才退回内置包，也可手选清华 / 中科大 / 阿里云镜像站；手动切到某个来源后如果连不上或查不到版本，版本信息区的说明会写出具体原因（域名解析失败 / 连接超时 / HTTP 404 等）。**联网时会在服务器上实时查询当前来源目录里最新可下载的版本**，版本信息区和「安装版本」单选同步显示这个号；切换来源会重新查询，默认就装查到的最新版。也可退回「已校验版本」27.5.1。最新版按版本号拼官方/镜像站地址，没有权威校验文件，只检查包能否解压，下载或安装失败会回滚并给出具体原因（如 404、包损坏）；离线内置包仍是唯一不带联网依赖的选择 —— **每个架构带各自的版本**（x86_64 / aarch64 / armv7l / armv6l 是 Docker 27.5.1，ppc64le / s390x / riscv64 官方只有 29.10.x 就带 29.10.x），Compose 统一 v2.39.4 且七种架构都有包，全程不用连外网；预检会先看架构、权限、init 系统（systemd / OpenRC / SysV / 无 init）、端口占用、存储驱动（实测 overlay2 可用性，不可用才退 vfs）。**没有 systemd 也能装**：OpenRC 写 `/etc/init.d/docker` 走 `rc-update`，SysV 带 LSB 头走 `chkconfig` / `update-rc.d`，两者都没有时用 `nohup` 后台直跑（重启后需重装，预检里会提前说明）。已装旧版（apt / yum / 静态包都算）会先说明「用哪个来源、装哪个版本、版本是否相同」，不想覆盖直接关弹窗，覆盖前把旧二进制备份到 `/usr/local/bin/.thshell-prev`，失败自动回滚。已装可用时按钮文案变成「重装」。**安装过程中底部有「取消安装」**：点了立刻掐断当前正在下载/执行的 SSH 命令，已做的改动自动回滚，结果按「已取消」显示（区别于失败）；联网下载时**进度直接贴在日志里对应的组件名后面**（Docker 与 Compose 插件并行下载、一发出就各占一条带 0% 占位的不同进度行，完成补 100%，百分比从 curl 实时回传、只增不减），不再在步骤条上方另起一条总进度。概览页每个 **Compose 项目**右端可以单独导出（**选完保存位置弹窗就关**，导出转后台，进度与暂停 / 取消都在底部「传输」面板，期间照常干别的）：只导定义时打包 compose 文件 + 同目录 `.env` + `MANIFEST.json` + `restore.sh`（目标机 `sh restore.sh` 按原项目名起来）；勾「连同镜像」会 `docker save` 项目用到的镜像一起带走，再打成一份 tar.gz 落 `/tmp`，`wc -c` 拿到**真实包大小**后才按这个分母 SFTP 下载 —— 进度条是真百分比、剩余时间也是准的，不再靠压缩比瞎估（实测压缩率 0.47~1.00，数据库镜像几乎压不动，任何统一系数都是错的）。代价是 `/tmp` 期间要多占一份包，**放不下（或打包被写满）时自动退回 `tar -czf -` 边压边传**，这时总量未知、进度条走条纹只显示已传字节，但导出不会失败。**本地文件比镜像原始总和小，小多少看内容**，所以传输记录里的完成大小和弹窗里「共 X MB（未压缩）」对不上是正常的；记录一律写实际收到的字节。项目是用 docker context 从别的机器部署时（`ConfigFiles` 是 `D:\...` 这种），服务器上没有文件，会自动按运行中的容器反推一份 `docker-compose.generated.yml` 并在弹窗里提前说明。导出的包可以在另一台机器上**一键导入**：Compose 区块右上角「导入项目」选 tar.gz，自动走「上传 → 解包检查 → 还原文件 → 导入镜像 → 启动项目 → 校验容器」六步，目标目录默认沿用包内记录的原路径（没有则 `/opt/<项目名>`，可改）；带镜像的包会先 `docker load` 再 `docker compose -p <原项目名> up -d`，同名容器会被重建、数据卷保留。**这个包不能拿「导入镜像」去 `docker load`** —— 它外层是 tar.gz、但里面是 `files/` + `restore.sh` + `images.tar`，不是 docker save 的格式；选错文件会提前认出来并提示改用「导入项目」，不会再抛 docker 的英文路径错。Compose 项目每行右侧还能直接操作：**启动（`up -d`）/ 重启 / 拉取镜像 / 停止并移除（`down`）**，点行首箭头展开看**每个服务的状态、镜像、端口与日志**（按 `label=com.docker.compose.project` 过滤，服务名取容器标签里的 `com.docker.compose.service`，容器名里的序号会变不适合当标识）；`down` 只传 `-p` 不传 `-f`，配置文件已经不在这台机器时也能把容器和网络收掉。 |
| 监控 | CPU / 内存 / 根分区 / 网络 实时曲线，负载、进程数、运行时长、Swap |
| 主题 | 深色 / 浅色一键切换，界面与终端配色同步，设置里点取消会回滚 |
| 系统服务 | systemd 单元列表（失败 → 运行中 → 其余排序），启动 / 停止 / 重启 / 看 journalctl；**「开机自启」列是开关**：`enabled` ↔ `disabled` 拨一下就 `systemctl enable/disable`，拨动前先确认、取消则原地回弹；`static` / `indirect` / `masked` / `generated` 只有标签，悬停说明「由系统或其他服务按需拉起」这类原因（它们的 `enable` 会直接报错，不能给一个能拨的开关） |
| 系统信息 | 一次性快照：发行版、内核、架构、CPU / 内存、磁盘（含 inode）、网卡与网关 DNS、登录会话、定时任务（用户 crontab + `/etc/crontab` + `/etc/cron.d`，`cron` 表达式翻成中文）、**系统防火墙**。防火墙只报「实际在拦流量」的那一层（firewalld → ufw → nftables → iptables），开篇先给一句结论（「入站默认拒绝，已放通 3 项」/「入站默认放通」/「已安装未启用」/「需要 root」）；firewalld 的 zone `target` 与 ufw 的 `default incoming` 都读了，所以「默认全放通、规则只是例外」这种状态不会被漏报。放通规则做成四列表格（动作 / 对象 / 来源 / 依据），服务名自动补端口（`ssh (22/tcp)`、`dhcpv6-client (546/udp)`），富规则拆出「动作 + 来源」。**`ss -tln` 的监听端口和放通规则做了对照**：在听却没放通的口单独标红，防火墙没启用时也照算，措辞换成「一旦启用会立刻断」—— 这是「点一下启用把自己关在门外」的预警，SSH 端口在名单里会再加一句加重提醒。末尾按当前后端给 6 条可复制的配置命令（不做图形化编辑器，改动在终端里执行、自己确认），原始规则默认折叠（最多 40 条；nftables / iptables 只给条数，明细请用 `iptables -S`）。装了但没在用的另一套前端（例如 ufw）单独标一句，避免把「firewalld 停了」误读成「这台机器没有防火墙」 |
| 安全 | 密码用 Electron `safeStorage`（Windows DPAPI）加密落盘，销毁时清空会话 |

## 快速开始

```bash
pnpm install
pnpm dev          # 开发模式（Vite HMR + Electron）
```

生产构建与打包：

```bash
pnpm build        # 类型检查 + 渲染层/主进程构建
pnpm fetch:docker-bin   # 拉取 Docker / Compose 离线安装包（默认架构约 440MB，不进仓库）
pnpm dist         # 构建并用 electron-builder 出安装包（release/）
```

> 内置的 Docker 二进制不打进 git，仓库里只有 `resources/docker-bin/manifest.json`
> （按架构分列版本 + 地址 + sha256 + 大小）。没跑过 `pnpm fetch:docker-bin` 就打包，
> 包里会缺"一键安装 Docker"所需的离线包，界面照常但安装功能不可用。CI 的打包任务已经带这一步。
>
> **架构是分层的**：`default` 里的 x86_64 / aarch64 / armv7l 是默认下载（约 440MB）、`pnpm dist`
> 强制要求的；armv6l / ppc64le / s390x / riscv64 属于按需架构，全下完约 980MB，要用就单独拉：
>
> ```bash
> pnpm fetch:docker-bin --arch s390x          # 只补一个
> pnpm fetch:docker-bin --all                 # 全架构（内置包从 440MB 涨到约 980MB）
> ```
>
> 一旦这些包躺在 `resources/docker-bin/<arch>/` 下，打包就会把整个目录带进
> `extraResources`，所以"支持哪些架构"取决于出包机器上下了哪些 —— `pnpm dist` 会打印本次
> 带了哪些架构、合计多大、哪些没下。
>
> **版本也按架构分开**：x86 系内置的是 Docker 27.5.1（带权威校验值的那个版本），
> ppc64le / s390x / riscv64 官方只发了 29.10.x，清单里就各写各的。
> 界面显示，以及"这次是升级还是降级"的判断，都以**该架构本次实际要装的版本**为准——
> 联网装来源里的最新版时，目标可能就是现有版本（原样重装）甚至更高，不能拿内置版本去比。
>
> mips64le、龙芯（loong64）、i386 从来没有官方静态包，这几种架构上预检会直接给出
> 「改用发行版仓库安装」的提示，不提供一键安装。
>
> **安装对话框会显示版本信息**：内置版本（本次实际会装的）和当前下载来源目录里的最新版本并列。
> Docker 的版本从**目标机**访问当前下载来源的目录解析（下载发生在服务器上，本机能连的站未必和它一致）。
> 查询带 8 秒超时 + 30 分钟缓存，离线时只显示内置版并标注「未获取到」。

> **Windows 提示**：如果终端里存在 `ELECTRON_RUN_AS_NODE=1` 环境变量（部分 IDE / 工具链会注入），
> Electron 会退化成纯 Node 进程并报 `Cannot read properties of undefined (reading 'getPath')`。
> 启动前清掉它即可：`set ELECTRON_RUN_AS_NODE=`（CMD）/ `Remove-Item Env:ELECTRON_RUN_AS_NODE`（PowerShell）。

## 打包发布

| 目标 | 命令 | 能在哪儿跑 | 产物 |
| --- | --- | --- | --- |
| Windows x64 | `pnpm dist:win` | Windows 本机 | `ThShell-0.1.0-win-setup.exe`（安装版）<br>`ThShell-0.1.0-win-portable.exe`（免安装单文件） |
| Linux x64 | `pnpm dist:linux` | Linux 本机；Windows / macOS 上自动转 Docker | `.AppImage` / `.deb` / `.rpm` / `.tar.gz` |
| macOS x64 + arm64 | `pnpm dist:mac` | **只能 macOS** | `-mac-x64.dmg`、`-mac-arm64.dmg`、对应 `.zip` |
| 三平台一起 | GitHub Actions 手动触发 | 云端，只出 artifact | 见 `.github/workflows/build-desktop.yml` |
| **发版（带自动更新）** | `git tag v0.2.0 && git push origin v0.2.0` | 云端 | 三平台包 + GitHub Release + `latest.json` 全自动 |

配置集中在 `electron-builder.yml`（不再塞在 `package.json` 的 `build` 字段里）。

### 打包脚本顺手处理的两件事

`pnpm dist:win` 走的不是裸 `electron-builder`，中间隔了 `scripts/dist.mjs`：

1. **先结束还在跑的 ThShell**。electron-builder 打包前会清空 `release/win-unpacked`，
   只要里面有文件被打开着（上一次打出来的程序没退干净、杀毒软件正在扫 `app.asar`），
   就会报 `remove …app.asar: The process cannot access the file because it is being used by another process`
   然后整次打包中止。脚本先 `taskkill /F /IM ThShell.exe`，再带重试删旧目录。
2. **还是删不掉就换地方打**。输出目录临时改到 `%TEMP%\thshell-release`，
   打完把安装包拷回 `release/`，并点名是哪个文件卡着。这样即使有顽固句柄也不会卡住发版 ——
   想恢复"就地打包"，关掉相关程序重跑或重启一次即可。

顺带解释了那些刷屏的 `npm warn Unknown env config "electron-mirror"`：
根因是用 pnpm 启动时它会把 `.npmrc` 的每个键导出成 `npm_config_*`，子进程里的 npm 不认识就挨个告警。
现在链路里不再调 npm（`scripts/build.mjs` 直接调 `node_modules/.bin` 里的 `vue-tsc` / `vite`），警告自然消失。

### 为什么 macOS 包只能在 Mac 上打

`dmg` 要 `hdiutil`，签名要 `codesign` + 钥匙串，都是 macOS 独有的工具；在 Windows 上跑
`electron-builder --mac` 会直接报 `Cannot build for macOS on win32`。没有 Mac 就两条路：
让 GitHub Actions 的 `macos-latest` 打（免费额度对个人项目够用），或者借一台 Mac 跑一次。

### 为什么 Linux 包要过 Docker

`deb`/`rpm` 由 `fpm` 生成，`AppImage` 由 `appimagetool` 打包，两个都是 ELF 程序，Windows 上跑不了。
`scripts/build-linux.mjs` 因此做成三步：宿主机构建前端 → 起 `electronuserland/builder` 容器 →
容器里 `pnpm install` 后打包。

> 容器里**必须重新装一遍依赖**。pnpm 的 `node_modules` 是一堆指向全局 store 的符号链接，
> 路径是 `C:\Users\...` 这种 Windows 绝对路径，挂进 Linux 容器全是断链。
> 脚本给 `node_modules` 和 pnpm store 各挂了一块命名卷，第二次打不会重新下载。

### 各发行版该发哪个包

| 发行版 | 推荐 | 说明 |
| --- | --- | --- |
| Ubuntu / Debian / Deepin / UOS | `.deb` | 软件中心双击安装，依赖自动补 |
| CentOS / RHEL / Rocky / Alma / Fedora / openSUSE / 麒麟 | `.rpm` | 同上 |
| 其它、或不想装 | `.AppImage` | 单文件，`chmod +x` 后双击即跑（需要 FUSE2） |
| 兜底 | `.tar.gz` | 解压即用的绿色版 |

### 最要紧的一条：CentOS 7 装上也跑不起来

Electron 33 要求 **glibc ≥ 2.28**，这是硬门槛，不是缺依赖补得上：

| 系统 | glibc | 能不能跑 |
| --- | --- | --- |
| Ubuntu 20.04+ / Debian 11+ | 2.31+ | ✓ |
| Ubuntu 18.04 | 2.27 | ✗ `GLIBC_2.28 not found` |
| CentOS 7 | 2.17 | ✗ 同上 |
| CentOS 8 / Stream 8·9、Rocky 8·9、Alma 8·9 | 2.28+ | ✓ |

真要支持 CentOS 7，只能把 Electron 降到 22 及以下（Chromium 108 时代还兼容 2.17），
代价是 JS 引擎老三代、`utils/es2025-shim.ts` 反倒成了多余。不建议。

Linux 上以 root 运行会因 Chromium 沙箱报错，需要加 `--no-sandbox`（或在 desktop 文件里加）。

### 发一版（带检查更新）

发版比原来多一步：生成 `latest.json`，然后把 `latest.json` 和安装包一起传到 **GitHub Release**。

客户端默认就去 GitHub Releases 找更新（`releases/latest/download/latest.json`），不用自己搭任何服务器。
`releases/latest/download/<文件名>` 这个地址**永远指向最新 release 的同名附件** —— 所以发版时不用改代码、
不用固定 tag，也不用往旧 release 里覆盖文件。

**最省事的方式：打个 tag 推上去，剩下的 CI 全干**（`build-desktop.yml` 的 `manifest` job 会等三个平台
打完，下载全部产物，跑一遍 `make-manifest --gh`，再把 `latest.json` 补传进同一个 Release）：

```bash
git tag v0.2.0 && git push origin v0.2.0
```

本地手动发版则是：

```bash
# 1) 打包（三个平台各跑各的，产物都进 release/）
pnpm dist:win
pnpm dist:linux
pnpm dist:mac

# 2) 生成更新描述：扫描 release/，算 sha256 与字节数
#    --gh 让每个包的 url 直接写成 releases/latest/download/ 形式
pnpm manifest:gh --notes "1. 新增检查更新
2. 修复文件列表权限列误判"

# 3) 传到 GitHub Release（附件名要和 JSON 里的一致）
gh release create v0.2.0 latest.json release/ThShell-* --notes "0.2.0"
```

发完做一次自检 —— 它会像客户端一样，把三条通道各走一遍：

```bash
pnpm check:release --expect 0.2.0
```

输出长这样（有一项 FAIL 就退出码 1，可以直接挂在发版脚本后面）：

```
  PASS 通道可用：ghfast.top  812ms
  PASS 通道可用：gh-proxy.com  1033ms
  FAIL 通道可用：直连 github.com  fetch failed
  PASS 取到 latest.json  走的是 ghfast.top
  PASS 清单版本与预期一致  0.2.0
  PASS Windows 有可自动更新的包  exe/portable
  PASS 安装包地址可下载  HTTP 200 421ms
```

直连那条 FAIL 是正常的（国内），只要有一条通，客户端就能查到更新。

两个前提，缺了客户端就查不到：

- **仓库必须是 public**。private 仓库的 Release 附件匿名下载一律 404，客户端没有你的凭据。
- **Release 不能勾 Pre-release**。`releases/latest` 只认正式版，勾了就取不到。

镜像（国内直连 GitHub 经常下不动，可选）：

```bash
# 给每个包配一个加速前缀，客户端主地址失败会自动按顺序试镜像
pnpm manifest:gh --mirror https://ghfast.top/ --notes "..."
```

生成出来的 `mirrors` 是「前缀 + 主地址」，例如
`https://ghfast.top/https://github.com/ElvisZhang0/ThShell/releases/latest/download/ThShell-0.2.0-win-setup.exe`。

`latest.json` 长这样（`assets` 是按 平台 + 架构 + 格式 列的，客户端自己挑本机该装的那个）：

```json
{
  "version": "0.2.0",
  "publishedAt": "2026-11-11T03:12:47.492Z",
  "notes": "1. 新增检查更新\n2. 修复……",
  "assets": [
    { "platform": "win32", "arch": "x64", "format": "exe",
      "url": "ThShell-0.2.0-win-setup.exe",
      "mirrors": ["https://ghfast.top/https://github.com/…/ThShell-0.2.0-win-setup.exe"],
      "size": 103833304, "sha256": "e913629f…" }
  ]
}
```

几个要点：

- **`url` 可以写相对路径**，客户端会按 `latest.json` 自己的地址解析 —— 换域名、挪目录都不用重新生成。
  用 `--gh` / `--base` 时写绝对地址；`mirrors` 也按同样的规则解析，所以相对路径 + 前缀就能完整拼出来。
- **下载地址有多个候选**：主地址失败（404、超时、断流）自动换 `mirrors` 里的下一个，全挂才报错，
  并且把每个源失败的原因都列出来。
- **`sha256` 写了就强制校验**，对不上直接拒绝安装。内网文件服务器上放错版本、传一半断了，都靠它兜底。
- 客户端优先选 `exe` / `dmg` / `AppImage`，所以 deb、rpm、portable 这些"备胎"同时在库里也不冲突。
- **更新源完全内置，界面上没有这一项**（装完就能查）：直连 `github.com` 与两个国内加速镜像并发探路，
  谁先回用谁；下载地址也会自动补出镜像候选。纯内网机器在「配置 → 更新」里关掉「启动时自动检查」，
  就只有手动点「检查更新」才会联网。真要走自己的静态目录，改配置文件里的 `updateFeed` 字段即可
  （故意不做成输入框：这条路径一年也用不上一次，摆在外面只会让人以为必须配）。

**各平台"升级"能做到什么程度**（点主按钮 = 下载 + 安装一步到位）：

| 平台 | 点「升级到 x.y.z」之后 |
| --- | --- |
| Windows | 下载完自动拉起安装程序，本窗口随即关闭，装完自动重开（**唯一能真一键装的平台**） |
| macOS | 下载完自动打开 dmg，自己把应用拖进「应用程序」覆盖 —— 没签名本来也做不了静默替换 |
| Linux deb/rpm | 下载完打开所在目录并给出 `sudo dpkg -i` / `sudo rpm -Uvh` 命令（装系统包要 root） |
| Linux AppImage | 下载完打开所在目录，替换旧的 AppImage 文件 |

### 签名与告警

两个包都没证书，所以：

- **Windows**：首次运行弹 SmartScreen「Windows 已保护你的电脑」→ 更多信息 → 仍要运行。
  消掉需要 OV/EV 代码签名证书。
- **macOS**：Gatekeeper 会拦，右键 →「打开」，或
  `xattr -dr com.apple.quarantine /Applications/ThShell.app`。消掉需要 Apple Developer Program（$99/年）。

签名本身不影响功能，只影响"第一次点开时的信任感"。

### 发版前要改的一处

`electron-builder.yml` 里的 `deb.maintainer` / `rpm.maintainer` 现在是占位邮箱
`zhangmeng@example.com` —— deb 的 control 文件强制要求 Maintainer，改成真实邮箱再发。

### 打包报 `app.asar` 被占用（EBUSY）

现象：`⨯ remove ...\release\win-unpacked\resources\app.asar: The process cannot access the file
because it is being used by another process`。

成因不在 electron-builder：`release*/win-unpacked` 里的 **app.asar 被别的进程握住了句柄**
（IDE 的项目索引、杀软实时扫描都会这样），electron-builder 每次都要先清空 `win-unpacked`，删不掉就失败。
两种解法：

```bash
# 1) 关掉索引这个项目的 IDE（或把 release* 加进 Excluded），或杀软里排除目录
# 2) 先打到项目外的目录，再把成品拷回来
npx electron-builder --win --x64 --config.directories.output="$TEMP/thshell-release"
cp "$TEMP/thshell-release"/*.exe release/
```

第二种更省事，也适合脚本化 —— 只要成品在，`win-unpacked` 是中间产物，放哪儿都行。

## 目录结构

```
electron/
  main.ts                   主进程：窗口、IPC 注册、生命周期
  preload.ts                contextBridge，暴露 window.api
  types.ts                  主进程 / 渲染层共享类型
  modules/
    ssh-manager.ts          SSH 连接池（shell / exec / sftp 通道复用）
    metrics.ts              /proc 采集与速率差分计算
    sftp-service.ts         远端文件读写、递归删除、上传下载、日志尾部读取
    local-fs.ts             本地目录操作、日志尾部读取
    text-guard.ts           编码嗅探（BOM）与二进制拦截，UTF-8 / UTF-16 编解码
    log-tail.ts             从文件末尾往回凑够 N 行（本地/SFTP 共用）
    transfer-log.ts         传输记录落盘（userData/transfers.json，最多 200 条）
    config-store.ts         配置持久化 + safeStorage 加密
src/
  components/               界面组件（侧栏、标签页、终端、文件、监控、弹窗、预览、传输面板）
  stores/app.ts             Pinia 状态：连接、标签、指标、传输
  utils/es2025-shim.ts      pdf.js 6 依赖的 ES2025 新 API 垫片（Electron 35+ 可删）
  utils/transfer-format.ts  传输相关的数字/时间格式化（进度条和记录共用一套）
  utils/file-kind.ts        扩展名 → 文件类型（决定图标形状/颜色、能不能原地预览）
  utils/dialog-win.ts       弹窗的窗口态（normal / max / min）
  style.css                 深色主题变量与 Element Plus 覆盖

build/
  icon.svg                  应用图标矢量源文件（唯一真源）
  icon.png / icon.ico       构建期产物，由 `pnpm icons` 生成
  icons/                    Linux 各尺寸图标
resources/icon.png          运行时窗口图标
electron-builder.yml        多平台打包配置（win / mac / linux 的 target、图标、依赖）
scripts/make-icons.mjs      图标生成脚本
scripts/verify.mjs          冒烟总入口：一条命令串跑多组，出汇总表
scripts/build-linux.mjs     Linux 包构建（Win/mac 上自动转 Docker）
.github/workflows/build-desktop.yml  三平台 CI 打包（mac 包只能靠它）
```

## 应用图标

图标主体是终端提示符 `>_`，而不是字母缩写 —— 因为 16×16 的任务栏尺寸下两个字母会糊成一团，
提示符的折角与光标块依然清晰可辨，而且不需要读文字就能认出这是终端工具。

想调整配色或比例，只改 `build/icon.svg` 然后重跑：

```bash
pnpm icons
```

脚本会输出 16 到 1024 共 9 个 PNG、一个多尺寸 `icon.ico`（自带 ICO 编码，不依赖外部工具），
并同步更新窗口图标。小尺寸会自动放大主体 6%，抵掉缩小时的视觉收窄。

## 界面自检

改完界面不想手动开窗口看效果，可以跑冒烟模式，它会启动、截图到系统临时目录、自动退出：

```bash
# PowerShell
$env:THSHELL_SMOKE=1; pnpm exec electron .
```

产出：`%TEMP%\thshell-smoke-1.png`（主界面·深色）、`-2`（新建连接·深色）、
`-3`（主界面·浅色）、`-4`（新建连接·浅色）。改主题相关代码时一次就能看到两套皮的效果。

### 一次跑完（推荐）

冒烟模式一多，一个个 `THSHELL_SMOKE=xxx` 地跑既慢又容易漏，所以有一个统一入口。
**默认不跑全量**：一条命令只跑本次改动对应的那一组，失败才是信号，全量留给发版前。

```bash
pnpm verify -- local            # 改了什么就跑哪组（例：改了本地终端）
pnpm verify -- quick bar        # 动了两处就跑两组
pnpm verify -- docker:compose   # 大模块里只跑改动的那一段（见下）
pnpm verify -- docker:logs,image
pnpm verify -- -b               # 先 build 再跑（改了源码就该带这个）
pnpm verify -- --core           # 核心组全跑（发版前用，约 2 分钟）
pnpm verify -- --layout         # 布局/视觉那批：foot menu jump transfer clip tabs quick monitor sys
pnpm verify -- --all            # 全跑（含需要真机的 docker / files / metrics）
pnpm verify -- -v               # 逐条打印断言（默认只吐失败行）
pnpm verify -- --list           # 看有哪些组、每组能切成哪几段
```

**组内分段**：`docker` 这类大模块一个组里塞了安装预检、容器、日志、镜像、概览、
仓库配置、Compose 导出/导入等九十余项。改一处 Compose 导出却要把日志弹窗也点一遍，四十多秒
全花在无关功能上。所以支持 `组:段` 语法，只跑改动那一段：

| 分段 | 覆盖 | 需要真机 |
| --- | --- | --- |
| `install` | 服务托管（systemd / OpenRC / SysV / 无 init）、预检、内置包、IPC | 否 |
| `compose` | Compose 导出/导入：清单、恢复脚本、缺失文件、从容器反推、导入编排与目标目录白名单 | 否 |
| `registry` | 仓库源、daemon.json、data-root 编排 + 概览页上的两个弹窗 | 部分 |
| `logs` | 日志取法命令 + 日志弹窗（跟随 / 搜索 / 选区 / 右键） | 是 |
| `image` | 导入导出命令 + 镜像页（行数 / 并发） | 部分 |
| `engine` | 容器页首屏：安装引导、安装向导 | 是 |
| `container` | 容器列表：窄窗口、行数、操作图标、重启策略列与弹窗、Compose 配置来源 | 是 |
| `overview` / `network` / `volume` / `exec` | 概览页、网络、卷、进容器终端 | 是 |

前置分段会自动带上（`logs` → `container` → `engine`），不用手写一串；段名写错会直接
报错退出，不会"跑了 0 项还显示 ✓"。纯逻辑分段（`compose` / `install`）1~3 秒跑完，
不连服务器。

裸跑 `pnpm verify` 会直接报"没指定要跑哪组"并退出 —— 这是故意的，避免顺手把十几组
全跑一遍把真正的失败淹掉。

跑完给一张汇总表，任何一组有 FAIL 就以非 0 退出。它还会**自己等每个进程退干净**再跑下一组 ——
ThShell 有单实例锁，上一次的窗口没退干净，下一次会静默 `app.quit()`（零输出、退出码 0），
看着像代码编译坏了。脚本抓到"一条 `[smoke]` 都没有"时会直接提示这一点。

传输内核另有一条**不需要服务器**的端到端自测 —— 它用 ssh2 的服务端实现就地起一个迷你 SFTP，
跑真下载、真上传，并验证暂停真的停住、续传真的从断点接上：

```bash
pnpm test:transfer       # 18 项：暂停/继续、断点续传（本地+远端）、取消、按 id 控制
```

更新链路（检查 → 下载 → 校验 → 拉起安装）的验证要连真实界面，所以要先把开发窗口带调试端口起起来：

```bash
THSHELL_CDP=1 pnpm dev      # 窗口起来后调试端口开在 9223
pnpm test:update            # 另开一个终端跑
```

它会起一个本地 http 源、注入一份「有新版」的结果、**真下一遍 4KB 的包做 sha256 校验**，
再用一个 404 的包点一次主按钮，确认：没有 `An object could not be cloned`、
按钮是「升级到 x.y.z」、下载失败时不会去装空文件。
所有会被点到的包都指向 404，**不会真的在你机器上安装任何东西**。

「编辑连接」的回显也有一条同样的界面自测（这个 bug 从 0.1.0 就在，而且**不报错**，
只是表单空着 —— 详见下面「实现要点」里那条 Proxy 说明）：

```bash
pnpm test:dialog            # 7 项：名称/主机/用户/端口回显、密码留空提示、保存后密码不被清空
```

它取侧栏里第一台可见的服务器来试，不写死任何一台；会写一次配置文件验证「空密码框 = 不修改」，
**结束前必然还原**。跑完记得关掉开发窗口，否则冒烟会抢不到单实例锁。

下面这些单模式用法仍然保留，调某个具体功能时更快：

```bash
# 真连一次第一台服务器，验证「配置 → IPC → SSH → 终端」整条链路
$env:THSHELL_SMOKE="connect"; pnpm exec electron .

# 切到文件页并灌几条假进度，目检传输行排版（深色 + 浅色各一张）
$env:THSHELL_SMOKE="transfer"; pnpm exec electron .

# 造 20 个各类型文件：逐行读图标的 k-* class 断言"类型对、种类散"，再双击图片走一遍预览
$env:THSHELL_SMOKE="files"; pnpm exec electron .

# 远程列表的权限 / 属主列：造一组已知权限(755/700/644/600/444)的文件，
# 用 root / 真身 / 陌生人三种身份各列一遍，再验 DOM 的权限串、属主格式、红字与窄窗口收起
$env:THSHELL_SMOKE="perm"; pnpm exec electron .

# 依次右键远程行 / 本地行 / 空白处 / 窗口右下角，目检菜单分组与边缘翻转，并截一张属性面板
$env:THSHELL_SMOKE="menu"; pnpm exec electron .

# 复制 / 剪切后看菜单里的「粘贴」文案是否随来源变化（同栏「粘贴」/ 跨栏「粘贴（上传）」）
$env:THSHELL_SMOKE="clip"; pnpm exec electron .

# 展开两条路径栏的「跳转」下拉，确认常用位置、盘符分组与浅色对比度
$env:THSHELL_SMOKE="jump"; pnpm exec electron .
```

还有一个配色回归专用模式 —— 悬停态没法靠合成事件伪造（CSS `:hover` 只认真实指针），
所以它走 `sendInputEvent` 移动真指针，再把算出来的底色打印出来：

```bash
# 悬停底栏三个图标按钮 + 侧栏「添加服务器」，打印实际底色，并截深/浅两张
$env:THSHELL_SMOKE="foot"; pnpm exec electron .
```

预期输出里 `hover-rename` / `hover-sidebar` 应是 `rgb(33, 39, 52)`（主题的 hover 灰），
`hover-delete` 带红色透明度；一旦又变回白色块，这条会立刻报出来。

指标解析和监控页布局也有各自的回归模式：

```bash
# 用一段真实格式的 /proc 输出喂给采集器，逐项断言内存/磁盘/运行时长/进程数/负载
# 全 PASS 才算解析没问题 —— 这类解析出错时界面只显示「0 / 0 GB」，不会报错
$env:THSHELL_SMOKE="metrics"; pnpm exec electron .

# 连真机切到监控页，打印卡片实际尺寸并截图（深色 + 浅色）
# 可指定窗口宽度，用来复现"窄窗口下最后一张卡片被切掉"这类只在特定宽度出现的问题
$env:THSHELL_SMOKE="monitor"; $env:THSHELL_SMOKE_W="1164"; pnpm exec electron .
```

图标按钮的提示（tooltip）也是遍历检查的 —— 漏了不会报错，只会"点了没反应/不知道是干嘛的"：

```bash
# 逐个触发文件管理里的图标按钮，读它自己的提示文案
$env:THSHELL_SMOKE="tips"; pnpm exec electron .
```

实现上有两个坑：触发用合成的 `mouseenter`（真指针依赖窗口焦点，冒烟实例常不在前台，
头几项会假失败）；读取用触发器的 `aria-describedby` 找到它自己的 popper，
不能按坐标猜"最近的气泡"（上一个气泡还在关闭动画里，会读串）。

图标大小也是量出来的，不靠截图目测 —— "这两个图标一样大吗"用眼睛判断永远有争议，
直接把 `getComputedStyle` 的 `fontSize` 和 SVG 的 `getBoundingClientRect()` 打印出来：

```bash
# 连真机进文件页，分别量页签栏 / 路径栏 / 底栏的图标，断言三者字号一致
$env:THSHELL_SMOKE="icons"; pnpm exec electron .
```

预期 `tabs` / `pathBar` / `foot` 三行都是 `font=16px 框=16×16`；侧栏「连接」按钮是
`font=21px`，它周围没有文字参照，缩到 16px 会又变回一个装饰点。

页签栏的右键菜单（关闭当前 / 其他 / 左侧 / 右侧）也有一组断言，假页签靠冒烟后门直接塞进
store，不占用真实 SSH 连接：

```bash
$env:THSHELL_SMOKE="tabs"; pnpm exec electron .
```

内置编辑器（双击文件进入、本地和远程共用）也有一整条链路用例：在临时目录里造一个文本文件和
一个二进制文件，双击 → 读 → 改 → 保存 → 回读磁盘，再去 `/etc` 双击远程的 `hosts`：

```bash
$env:THSHELL_SMOKE="edit"; pnpm exec electron .
```

文本编码单独有一组按字节验证的用例（UTF-16 的 `.ini` 能不能打开、保存会不会把编码写坏）：

```bash
$env:THSHELL_SMOKE="text"; pnpm exec electron .
```

日志查看器（只读末尾 N 行）单独一组：造一个 10000 行的日志、一个 92MB 的日志、一个 UTF-16 的日志、
一个名字叫 `.log` 的二进制，先用 `readLocalTail` 逐项断言"给的是不是**最后** 200 行"，
再连真机读 `/var/log/messages` 的尾部，最后双击一次 `.log` 验界面：

```bash
$env:THSHELL_SMOKE="log"; pnpm exec electron .
```

界面那几条是重点：不能出现「保存」按钮、`contenteditable` 必须是 `false`（用户明确说日志不用改）、
打开就停在最新一行、把行数切到 500 后底栏跟着变、往文件里追加一行后自动刷新能读到；
正文还要能选中复制 —— 只读编辑器是 `contenteditable=false`，选文本走浏览器原生选区，
而全局 `body` 上有 `user-select: none`（界面文字本来不该被拖选），这条 CSS 没在只读编辑器上
单独放开的话，拖选、Ctrl+C、右键「复制」会一起失效；另外 Ctrl+A 只圈日志正文（不把下面的文件列表
一起选进去）、Ctrl+C 送剪贴板、「复制全部」一键拿全文，这三条各有一项断言盯着。

同一组里还验**着色**：先在一份真实样本上断言时间/级别/IP/数字/字符串/堆栈六类都上了色，
再把主题切到深色和浅色各出一张截图（`thshell-log-deco.png` / `thshell-log-deco-light.png`）。
主题必须由断言自己设定 —— 用户配置里可能是浅色，靠"默认看起来是深色"的话两种状态取到同一套色，
这条检查就成了永真。

> **日志着色怎么做的**（`utils/log-format.ts` + `utils/cm-log.ts`）
>
> - 词法是一份纯函数：行 → `[{text, cls}]`，不碰 DOM 也不依赖编辑器。文件日志由 CodeMirror
>   装饰渲染（只处理 `visibleRanges`，5000 行也只切屏内几十行），容器日志由 `<pre>` 里的 span 渲染。
>   两处共用，颜色只定义一份（`style.css` 的 `.lg-*`）。
> - **不用 `StreamLanguage`**：那套要走 token 名 → tag 的映射表，而"整行铺底色"无论如何都要回到装饰层，
>   既然装饰层必须写，就别维护两套映射。
> - **着色和搜索命中在同一趟里做**：命中会横跨两个着色分段（`07/Dec/2026` 被切成 07 / Dec / 2026），
>   先着色再用正则往字符串里插 `<mark>`，会把 span 拆坏（少了闭合标签，整页崩给浏览器看）。
> - **容器日志的一行是一个块级 span**（`.lg-row`）：整行底色要铺满宽度，纯文本 `<pre>` 做不到。
>   代价是 `textContent` 不再带换行 —— 冒烟里拿 `firstChild` / `split('\n')` 的写法都得跟着改。
> - 识别 docker / syslog / nginx access / logback / JSON 行，**不到一半的行能匹配上就回落到素色**。
>   错误的高亮比没有高亮更碍事（和 `languageFor()` 里那条注释同一个立场）。

PDF 预览一组：冒烟里手搓一个最小合法 PDF（自己算 xref 偏移）写到临时目录，双击打开后断言
「读出了页数 / 没有报错提示 / canvas 出来了 / 尺寸非零 / 画布上真有深色像素」——
最后一条是关键，前四条全绿而画布是白板，正是"pdf.js 渲染时才炸"的典型现场：

```bash
$env:THSHELL_SMOKE="pdf"; pnpm exec electron .
```

底部传输面板一组：灌两条"进行中"的假进度（一条上传、一条目录下载）+ 两条已结束的假记录，
断言"默认收起 / 收起时也显示 N 个进行中 / 点一下展开 / 每行都有 源 → 目标 / 每行有暂停和取消两个按钮 /
暂停态显示「已暂停」且按钮翻成「继续」 / 失败的显示原因 / 记录真的落盘"，
另外**量几何**（进度条与数字在不在同一行、条宽有没有被数字挤没、四行是否都被裁掉）：

```bash
$env:THSHELL_SMOKE="transfer"; pnpm exec electron .
```

> 这一组是**布局回归**，不是功能回归 —— 间距/列宽这类问题截图看十遍说法都不一样，
> 直接 `getBoundingClientRect()` 比一句话管用。它顺手清掉自己塞的假记录（`removeTransfer`），
> 不会脏了真实历史。真链路的记账在 `uploaddir` 那组验（真传一次目录，检查记录里的双端路径）。

「系统」页（操作系统 / 硬件负载 / 磁盘挂载 / 网络 / 登录会话）同样先用一段真实格式的 shell 输出
喂解析器逐项断言，再连真机截图，另外还验证了虚拟网卡折叠能展开：

```bash
$env:THSHELL_SMOKE="sys"; pnpm exec electron .
```

终端底部的快捷命令（常驻一键 + 分组浮层 + 悬停说明）也能一条命令验完：

```bash
$env:THSHELL_SMOKE="quick"; pnpm exec electron .
```

它会断言：常驻栏条数与每条都有悬停说明、浮层分组数与命令总数、每条命令都带说明文字、
浮层没有顶出窗格、**能滚到最后一组**（命令表只会越加越长，新组排在最后不能变成够不着）、
`fill` 类命令（带占位端口的 `lsof -i:8080`）提示了「只插入不执行」，
最后真点两条命令读终端屏幕确认「run 类真的执行了、fill 类只停在提示符上」。
找卡片一律按文本匹配（`textContent.includes(...)`），不按下标 —— 往组里加一条命令，下标就漂了。

> `contextBridge` 暴露的 `window.api` 是只读的，挂不了 spy 截获 `ssh.write`，
> 所以行为验证只能读屏幕（`.xterm-rows` 的文本），别去改那个对象 —— 改不动还静默。

> 注意：应用有单实例锁，重复启动会静默退出。若截图没更新，先清掉残留进程：
> `taskkill /F /IM electron.exe`

> 断言全是"看界面长什么样"，界面坏掉之前往往先在渲染进程控制台留一句原因。
> 冒烟会把渲染进程的 `warn` / `error` 以 `[web] …` 打到主进程控制台，加
> `THSHELL_SMOKE_WEBLOG=1` 连 `info` 一起打 —— 排查"按钮点了没反应"这类问题时，
> 比在界面上找线索快得多。

## 实现要点

- **会话在主进程持有**，渲染进程只拿 `sessionId`，密码和私钥不会流进页面上下文。
- **跨进程传对象一律先解包**（`src/utils/plain.ts`）。Vue 的 `reactive` / Pinia state
  是 Proxy，`contextBridge` 送参数走结构化克隆，而 **Proxy 不可克隆** —— 抛出来的就是
  `An object could not be cloned`。这个报错长得像「下载失败」「连接失败」，
  第一反应会去查网络、认证、文件权限，全都不对。规则：参数只要来自 `reactive(...)`
  或某个 store 的 state，传出去之前套一层 `plain()`（JSON 深拷贝；`structuredClone`
  对 Proxy 一样抛错）。更新弹窗就踩过这条 —— `result.asset` 一路躺在 reactive 里，
  点「下载」必挂。
- **反向的坑：把响应式对象拷进表单也不能用 `structuredClone`**。「编辑连接」曾经
  `Object.assign(form, structuredClone(serverById(id)))`，`serverById` 返回的正是 Proxy，
  `DataCloneError` 当场抛出，`resetForm` 中断 —— 界面上就是**名称、主机、备注全空，
  只有端口和用户名是默认值，而且不弹任何错误**，只有控制台里一行异常。
  换成 `plain()` 之后正常。同一个问题在设置面板拍快照那处也有。
  编辑时**密码与私钥口令不回填**，留空表示「不修改」，保存/测试连接时把原值带上。
- **UTF-8 分片**：SSH 数据用 `StringDecoder` 缓冲再投给 xterm，避免中文被 TCP 分片切断后乱码。
- **指标采集**一次 `exec` 取回全部字段，CPU 与网卡速率靠前后两次采样做差分，按会话独立保存基准值。
- **终端尺寸**由 `FitAddon` + `ResizeObserver` 联动，窗口缩放或标签切回时都会重算 `cols/rows` 并同步给 PTY。
- **快捷命令分两层**：常驻一键（`hot: true`，点一下直接跑）+ 分组浮层（69 条 / 9 组，点开才占地方）。
  几十条命令堆在一条会横滚的栏里根本找不到，所以常驻只留最常用的 10 条，其余进浮层。
  分组按「查什么」切：系统、磁盘与文件、磁盘管理、内存与进程、网络、网络诊断、服务与定时、Docker、日志与排查。
  命令表抽在 `src/utils/quick-commands.ts`，`desc` 写的是「这条命令回答什么问题」而不是翻译命令本身。
  - `mode: 'fill'` 的命令带占位参数（`lsof -i:8080`、`systemctl status sshd`），点了**只写进提示符不回车**，
    否则会跑一条写死参数的命令、什么都不输出，看着像命令失效。界面上用虚线边框 + `✎` 区分。
  - 悬停说明是 `el-tooltip` 的 `#content` 插槽，两段：`desc`（干什么）+ `note`（参数怎么读、什么情况会误判）。
    卡片上的命令会按宽度截断，所以气泡里把完整命令再给一遍，避免「点了什么自己看不清」。
  - 气泡内容是 teleport 到 `body` 的，**scoped 样式够不着**，样式写在组件末尾的非 scoped `<style>` 块里；
    颜色靠 `opacity` 分主次而不是写死白色，深浅两套主题（`--tooltip-*` 已经是反色）都不会糊。
  - 浮层挂在 `.terminal-wrap` 上而非快捷栏里，`max-height` 才能按整个终端高度算；
    挂快捷栏里百分比高度会按 32px 的栏去算，等于没有上限。
- **配置文件用 `.mts`**：主进程产物 `main.js` 必须是 CommonJS，所以 `package.json` 不能声明
  `"type": "module"`；只能靠文件扩展名单独把 Vite 配置标成 ESM，以此消掉
  `The CJS build of Vite's Node API is deprecated` 警告。
- **老服务器兼容**：显式放开了 `ssh-rsa` 等 legacy host key 算法，CentOS 6 一类机器也能连。
- **目录下载**分两趟：先完整扫描统计总字节（进度条才有分母），再逐个传；单个文件失败
  不中断整体，最后汇总成失败清单。Windows 下会自动替换文件名里的 `: * ? " < > |`，
  并跳过符号链接目录，避免 `/proc` 这类目录无限递归。
- **传文件不用 `fastGet`/`fastPut`，改用流**（`transfer-task.ts`）。不是为了好看：
  那两个是"一发不可收"的整包调用，不返回任何句柄，中途想停只能把整条 SFTP 会话 destroy，
  代价是同一会话上的文件列表、其他传输、正在编辑的文本全部一起断 —— 所以那条路上
  **长不出暂停键**。换成 `createReadStream` → `createWriteStream` 之后：
  - 暂停 = `pause()`，继续 = `resume()`，取消 = `destroy()`，连接和句柄都不动；
  - 半成品写 `<目标>.part`，完成才改名到位 —— 传输中的文件不会顶着正式名字被人当成完整文件；
  - **续传靠 `.part` 的大小本身**，不需要额外的状态文件；中断后重来一次自动从末尾接着传，
    进度条也从断点位置起跳（`onResume` 回调），不会先显示 0% 再往上爬；
  - 控制对象按 `transferId` 存在主进程的注册表里，界面点按钮只传 id —— 界面不存"是否暂停"，
    状态一律由主进程推回，两边各存一份迟早对不上。
- **传输进度**统一走 `createReporter`（主进程）：
  - ssh2 每 32KB 回调一次，直接转发等于几百上千次 IPC，按 100ms 节流；
  - 速度用两次上报之间的增量算，再按 0.65/0.35 指数平滑，读数稳定不跳字；
  - 传输前先 `stat`/`fs.stat` 取总大小，首帧就有分母，不用等第一个 chunk；
  - 收尾把 `transferred` 对齐到 `total`（否则进度条永远卡在 99%），失败则保留真实值不清零。
  界面只负责格式化，不做二次计算,避免两边算出两个数字。
- **右键菜单**用一个受控组件（`FileContextMenu`）承载，菜单项由调用方按"哪一栏 + 有没有命中条目"
  拼出来，空白处右键自然退化成"对当前目录操作"那套。定位在 `nextTick` 后量一次实际尺寸再决定
  是否翻到光标左上方，否则窗口右下角的菜单会被切掉一半。
- **文件剪贴板**只存 `{ path, name, isDir }`，落地时按来源和目标拆成四条路径：
  同栏交给主进程 `cp`/`mv`；本地上传走 `upload`/`uploadDir`；远程下载走 `download`/`downloadDir`。
  两个坑：远程 `cp` 必须带 `-T`，否则目标目录已存在时会多套一层（`dst/src/src`）；
  Windows 的 `rename` 不能覆盖已存在目录（EPERM），剪切前要先清掉同名目标。
- **路径跳转**：常用位置（桌面/下载/文档）由主进程用 `app.getPath()` 算好再下发，
  渲染层不需要知道 Windows 和 macOS 的目录差异；取不到的位置（有的系统没有「下载」）直接不出现，
  免得点了报错。系统目录框会带上当前路径当 `defaultPath`，否则每次都从「上次访问位置」开始。
- **图标尺寸**统一走 `--icon-xs/sm/md/lg/xl`（14/16/17/19/21）五档，不再各处写死 px。原因：Element Plus
  的图标是 1024 视口的方形 SVG，字形只占 `1em` 的七成多，`font-size: 13px` 时实际只有 10px 左右
  的视觉高度，配上 11.5px 的正文就像一排装饰点。
  **16px（`sm`）是行内标准**：页签栏、路径栏控件、底栏工具、列表里的文件/文件夹图标全在这一档。
  曾经把路径栏和底栏当成「空白区里的小按钮」抬到 19/21px，结果是整条栏被图标压住、和页签栏对不齐 ——
  所谓"看着小"其实是字形留白造成的错觉，不是真的要更大的字号。`lg`(19px) 现在只是备用档，
  `xl`(21px) 只留给**真的孤立、周围没有任何参照物**的图标（侧栏服务器行的「连接」按钮）。
  这类图标还要给成固定方框（24×24），否则悬停底色会被 padding 拉成横条。
  这类"图标偏大/偏小"的反馈已经来过三次，靠截图目测说不清，见下面的 `icons` 冒烟。
- **写入安全**：配置文件先写 `.tmp` 再 `rename`，中途断电不会留下半截 JSON。
- **Element Plus 的浅色默认值必须显式映射**：EP 内部有一整套近白的 `--el-fill-color-*` 色阶
  （`#f5f7fa` 之类），不映射的话任何"悬停 / 选中 / 禁用"底色都会在深色界面上糊成一块白 ——
  text 按钮悬停变白块就是这个原因。同理 `.el-popper.is-dark` 取 `--el-text-color-primary` 当底色，
  而我们把那个变量映射成了正文色，气泡就被整个反成白底黑字。提示气泡现在单独用
  `--tooltip-bg/fg/border`，深浅主题都保持"与背景反向"，不跟面板色走。
- **纯图标的 text 按钮要做成正方形**：`.pane-foot` 里用 `:has(span)` 区分有无文字，
  图标按钮 28×28 无 padding。否则 hover 底色会被 padding 拉成一条横向长条，配上方角图标很别扭。
  删除这类破坏性操作单独挂 `.del`，悬停转红，不和「重命名」长一样。
- **底栏图标要按"动作"分配，别按"位置"凑**：眼睛 = 看、笔 = 改，这两个不能互换。
  曾经是「重命名用 `EditPen` 铅笔、编辑用 `View` 眼睛」，用户一眼就看出来不对 ——
  笔明明该是编辑。现在：
  - 「打开」按钮**按选中文件类型切图标和文案**：文本 → `EditPen`「编辑」，
    日志 → `View`「查看日志」，office/PDF → `View`「预览文档」（以前这三类只有双击能用，
    按钮对 office 是灰的，等于白占一个位置）；
  - 重命名用**自己画的图标**（`RenameIcon.vue`）：方框 + 字母 A + 右侧光标竖线，
    也就是 Windows 资源管理器「重命名」那个符号。EP 293 个图标里没有这个形状；
    试过 `Tickets`（渲染成"带横线的纸"，跟文件图标混）、`PriceTag`（吊牌，语义还是偏），
    都不如它一眼就认出来。画的时候有两点要注意：
    - 跟 EP 图标一样用 **1024 视口**，字形留白比例对齐，放进 `<el-icon>` 才是 16px、基线才对；
    - 笔画要粗（64/1024 ≈ 1px @16px），细了在 16px 下糊成一团。
  - 自绘图标那个按钮要单独加 `.sq` 类：EP 会把 slot 内容包一层 `<span>`，
    原来靠 `:not(:has(span))` 判"纯图标按钮给 28×28 正方形"的规则就命中不了，
    按钮会变成带 padding 的横条，跟旁边对不齐。
- **指标解析用的是"整段输出 + 分隔符切分"**：一次 `exec` 把 `/proc/stat`、`meminfo`、`net/dev`、
  `loadavg`、`uptime`、`df`、`ps` 全取回来，用 `@@TAG@@` 分段。踩过的坑：`split('@@')` 之后分隔符
  已经没了（`A@@MEM@@B` → `['A','MEM','B']`），取值时却又拿 `tag + '@@'` 去 `indexOf`，永远匹配不上，
  结果内存/磁盘/运行时长/进程数全部静默解析成 0 —— 界面只显示「0 / 0 GB」和「运行时长 —」，不报错。
  这种错误必须靠固定用例兜住，所以有 `THSHELL_SMOKE=metrics` 拿一段真实格式的输出逐项断言。
- **监控卡片用 `repeat(4, minmax(0, 1fr))` 而不是 `1fr`**：`1fr` 的最小尺寸是 `min-content`，
  卡片里又全是 `nowrap` 的文字，窗口一窄四列撑不开就会整体溢出、最后一张被窗口右边缘切掉，
  连带把整页撑出横向溢出。宽度 ≤1120 时退成 2×2，避免长数值贴边。
- **页签栏右键菜单**四项（当前/其他/左侧/右侧）共用一套判定：拿被右键页签的下标去比
  `0` 和 `length - 1`，够不着的那几项加 `.disabled`（`pointer-events: none`，点不中也点不动）。
  批量关要"先 `slice` 快照再逆序关"：边遍历边 `splice` 会把下标带偏，而逆序关能让活动页的落点
  始终落在没被删除的那一侧。
- **写断言时不要紧跟着截图**：`capturePage()` 会让窗口短暂失焦，而失焦会触发右键菜单的
  `closeMenu`，于是"先截图、再点菜单项"就变成点击全部落空 —— 断言还全绿，非常难查。
  冒烟里把截图统一挪到所有交互断言之后，单独跑一轮。
- **右键不会触发 `click`**：终端和侧栏的菜单都只监听 `window` 的 `click` 来关闭，所以菜单开着时
  再去右键别处会叠出两个菜单。页签栏右键时会先往 `document` 派发一次冒泡 click，让它们自己收掉。
- **「能不能编辑」分两层判，别合并**：渲染层按扩展名白名单 + 体积上限做快速筛选（列表里逐行调用，
  要快），主进程拿到 Buffer 后再按 BOM / NUL 兜底。只有第一层挡不住 `.log` 里塞二进制、
  无扩展名的 core dump；只有第二层又得等读完整才报错，双击就是一次无谓的网络往返。
  另一个坑：`readFileSync(p, 'utf-8')` 会先把二进制替换成 U+FFFD，判断必须发生在 `toString()` 之前。
- **体积上限是护栏，不是产品规则**：上限 `20MB`、提醒线 `3MB`，两个数字都放在
  `electron/types.ts` 里由主进程和渲染层共用（各写一份迟早对不上，表现是"按钮能点但打不开"）。
  为什么不干脆放开：一份文本读进来之后至少同时存在四份（主进程 Buffer、解码出的字符串、
  Vue 里的 `content`、"原始内容"），再加 CodeMirror 的文档结构；几百 MB 的日志塞进去会卡到
  "连取消都点不到"，比一句明确的拒绝更糟。超过提醒线只提示不拦（10MB 日志是正常需求），
  实测 6MB / 16 万行挂进 CodeMirror 约 300ms（只渲染视口），20MB 仍有余量。
  顺带：底栏的字节数是"停手 200ms 再算"的，大文件每敲一个字都全量算一遍纯属浪费。
- **「有 NUL 字节」不等于二进制**：UTF-16 的 ASCII 部分每隔一个字节就是 `0x00`，而 Windows 上
  记事本"Unicode"另存出来的 `.ini` / `.reg` / `.bat` 正是 UTF-16 —— 一句"这不是文本文件"就把
  明明能编辑的配置文件挡在门外。所以判定顺序是 **先看 BOM，再看 NUL**：
  UTF-8 BOM / UTF-16 LE·BE BOM 各自按原编码解码，都认不出来才走 NUL 判断。
  读写是配套的：`readFile` 把 `encoding` + `bom` 一起返回，界面原样交给 `writeFile`，
  **按原编码写回** —— UTF-16 的配置文件被改成 UTF-8，读它的老程序会整份乱码，那比打不开更糟。
  边界也明确：不带 BOM 的 UTF-16 不去猜（靠"奇偶位 NUL 多不多"猜误判率不低），
  仍然拒绝，只是报错文案会把这种可能性说出来。
- **双击的语义按文件类型分流**：目录进去、文本进内置编辑器、日志进只读查看器、
  其它交给系统默认程序。运维场景里双击一个 `nginx.conf` 弹出记事本是纯干扰。
  右键菜单同步给出「在编辑器中打开 / 查看日志」，但只有对应类型才出现
  （列了也打不开，不如不给）。
- **日志和文本是两条路，不要合并**：日志要的是"最后 N 行"，不是"整份内容"。
  主进程从文件末尾往回读一个窗口（起始 64KB，不够就翻倍，顶到 8MB），凑够行数就停 ——
  92MB 的日志读尾部只要 2ms，整份 56ms 还没算解码和挂进 CodeMirror 的代价。
  三个必须处理对的细节：
  - **切片起点会落在字符中间**：只要不是从文件头开始读，第一行一律丢掉（它本来就是半截），
    否则开头几个字节会变成 U+FFFD；UTF-16 还要把起点对齐到偶数偏移，不然整段错位。
  - **编码得单独嗅**：BOM 在文件第 0 字节，尾巴上没有。所以先单独读文件头 4 字节判断编码。
  - **二进制护栏照旧**：`access.log` 里也可能是 gzip 或 core dump，切片出现 NUL 就拒绝（UTF-16 除外）。
  远端不能直接 `sftp.readFile` 读整份，也不用 `createReadStream`（end 含不含头尾绕不清），
  而是 `open` + 定位 `read` + `close`：单次 `read` 返回的字节数可能少于请求，要循环读满。
- **日志查看器不显示行号**：加载的只是末尾 N 行，行号从 1 数会让人以为是文件真实行号
  （第 477 行其实是第 9977 行）。日志的时间戳本身就是坐标，行号在这里只帮倒忙。
- **自动刷新只在"用户停在底部"时才滚到底**：往上翻着看历史时被弹回最新一行最恼人，
  所以刷新前先量 `scrollHeight - scrollTop - clientHeight`，超过 60px 就保住原滚动位置。
- **PDF 预览自己画 canvas，不用 Chromium 内置阅读器**：`<iframe src="blob:…">` 零成本，
  但那是"另一个进程里的黑盒"：主题管不了、缩放栏是英文、在弹窗里常被当成下载。
  现在由 `pdfjs-dist` 渲染成 canvas，逐页占位 + 可视区懒渲染（`IntersectionObserver`，
  上下各预取 480px），同一时刻只画一页（串在一条 Promise 链上），缩放时按"世代号"作废旧任务。
  三个必须踩对的点：
  - **CSP 要放开 `blob:`**：`file://` 下 `new Worker('file:///…/pdf.worker.mjs')` 会被当成
    跨源脚本拒绝，Blob URL 是唯一到处都能起 worker 的写法。而 `script-src` 少了 `blob:` 时，
    worker 和它的 fake-worker 后备会一起被拦，界面只剩一句
    `Setting up fake worker failed: Failed to fetch dynamically imported module: blob:…`。
    所以 `index.html` 里 `script-src` / `connect-src` 都要带 `blob:`，另单写一条 `worker-src`。
  - **pdf.js 6 用了好几批 ES2025 新 API**，而 Electron 33 是 Chromium 130：
    `Uint8Array#toHex` / `toBase64` / `fromBase64`（133+）缺了**加载就失败**，报
    `a.toHex is not a function`；`Map#getOrInsertComputed`（141 左右）缺了是
    **加载能过、渲染第一页才炸**，而 pdf.js 把这个异常当成"单页渲染失败"吞掉 ——
    界面上没有报错、只有一片空白。后者最难查，`pdf` 冒烟里"画布上真有深色像素"就是为它留的。
    这批由 `src/utils/es2025-shim.ts` 一起垫上；worker 跑在 Blob 里 import 不到模块，
    所以同一份源码以字符串形式前置到 worker 源码前面（`new Function` + `unsafe-eval`）。
    升到 Electron 35+ 后整个文件可以删，各 API 内部都会先判断原生是否存在。
  - **别指望 `IntersectionObserver` 的首次回调**：弹窗还在做入场动画、或这一帧 root 高度
    还是 0 时，第一页可能一直等不到 `isIntersecting`（`observe` 了却永远不画）。
    所以挂完 observer 后第一页直接 `enqueue` 一次，重复排队会被 `rendered` / `rendering` 挡住。
  - **单页失败必须写在页面上**：`renderOne` 的 catch 原来只 `console.warn`，于是出错时
    界面上是一片"永远转圈的白纸"，用户无法描述、我们也只能翻控制台猜。现在失败原因记在
    `pageFail[页号]`，直接铺在本该是白纸的那一页上（「第 N 页没画出来 + 原因 + 重试」）；
    **整篇一页都没画出来**才升级成 `loadError` 的大提示 —— 40 页里坏 1 页不该把其余 39 页藏掉。
    连带注意：占位 div 里除了 canvas 还可能有这块提示，所以换画布只能用
    `querySelectorAll('canvas').forEach(remove)` + `appendChild`，不能 `replaceChildren()`
    整块清空，否则会把 Vue 管的节点从 DOM 里抽走，虚拟 DOM 与真实 DOM 对不上。
- **图片预览只有三个要点**，但每个都踩过：
  - **`data:` URL + `<img>`**，不解码成 ImageBitmap：SVG 放进 `<img>` 时脚本不执行（安全），
    而且 `<img>` 自带 `naturalWidth`，能顺手把"文件损坏/截断"（解码出来 0×0）认出来。
  - **棋盘格底**（`linear-gradient` 四段拼 16px 方格）不是装饰：透明 PNG 放在纯色上，
    分不清哪块是透明、哪块是白。用的是极低对比的两色，不会比图片本身更抢眼。
  - **`display:flex` + 子元素 `margin:auto`** 才是"图小就居中、图大就能滚"的唯一稳妥组合；
    换成 `justify-content:center` 会把溢出的左上角裁掉，滚不回去。
    另外 `image-rendering: pixelated` 只在**放大**时开：缩小也关掉平滑会让照片满屏噪点。
- **文件图标：形状负责区分，颜色负责提醒**。九成文件是代码/配置/日志/文本，
  所以它们统一走中性灰，只有图片、视频、音频、PDF、表格、压缩包、证书这类"一眼要认出来"的上色；
  形状也尽量挑差异大的（`Cpu` 当代码、`Box` 当压缩包、`Tickets` 当日志、`Headset` 当音频），
  16px 下形状比细节更可辨。冒烟里不去看截图，而是读每行的 `k-*` class 逐个断言
  （"20 行各自对、种类 ≥ 10"），否则"图标好像不一样"这种结论毫无信息量。
- **`openModeOf()` 必须只有一个判定入口**：以前"双击本地 / 双击远程 / 底栏按钮 / 按钮图标 /
  按钮文案 / 右键菜单"六处各写一遍三选一，结果右键「预览文档」写死成只找本地文件，
  在远程栏点它会去本地找同名文件（找不到就报"文件不存在"）。现在六处都问同一个函数，
  图标和文案也由它派生，不可能再各说各话。
- **"这个文件我能不能写"只能用 uid/gid 算，不能拿用户名比**：同一个用户名在不同机器上 uid
  可能不同，容器和共享存储里"同名不同 uid"极其常见。所以连上之后跑一次 `id -u; id -G`
  （uid + 全部附加组）缓存整个会话，列目录时用文件自身的 `uid`/`gid` 去比三档位。三个必须按顺序：
  1. **`other` 位有 w 就是谁都能写**，先判掉 —— 反过来先比属主会把"公开可写"判成不可写；
  2. **root 不受权限位约束**（uid 0 直接可写），否则用 root 登录会满屏红字，人被逼着去 sudo；
  3. 剩下的按"属主 → 属组 → 其他"比对应那一位。
  拿不到身份（老系统没有 `id`、exec 被策略禁掉）就返回 `undefined`，界面保持中性色：
  **猜错方向比不标更糟** —— 把能写的标红，人会以为要提权；把不能写的漏标，人会白试一次保存。
- **属主/属组名不用自己解析 `/etc/passwd`**：`readdir` 的长格式
  （`-rw-r--r-- 1 root root 1234 Nov 10 12:00 name`）前三列里不会有空格，
  文件名里的空格从后面才开始，所以取前四个字段就够了。服务器回空长格式时退回数字 `uid:gid`。
- **setuid/setgid/sticky 不能当普通 x 抹平**：`/tmp` 的 `rwxrwxrwt` 要是显示成 `rwxrwxrwx`，
  人会以为谁都能删别人的文件，其实有 sticky 挡着。规则是"有执行位用小写、没有用大写"（`s/S/t/T`）。
- **容器 inspect 的重启策略在 `HostConfig.RestartPolicy` 下，不在顶层**：写成 `{{.RestartPolicy.Name}}`
  不会报错，模板渲染出来是空字符串，界面那一列全是「—」—— 看着像"服务器没配"，其实是取错了路径。
  这一列和 `docker ps` 挤在同一条 SSH 命令里（`@@POL@@` 分段 + 一次 `docker inspect --format`
  带上所有容器 ID），否则每行单独 inspect 就是 N 次往返。
- **联网安装只换下载通道，校验值必须权威**：Docker 官方站与清华 / 中科大 / 阿里云镜像站下载的
  都是 manifest 里同一个已校验版本。取不到校验值就拒装，绝不退化成「本地算一遍自己证明自己」——
  那曾让坏二进制一路装到服务器上。目标机下载完先比对 sha256 才落盘；预检按来源区分内置包缺失到底算不算阻断。
- **弹窗滚动留在框内**：普通弹窗限高 `calc(100dvh - 48px)`，头尾固定、正文 `overflow-y:auto`
  且 `overscroll-behavior:contain`，遮罩层不滚；最大化 / 最小化窗口有独立布局，排除在外。
- **Docker 图标用 simple-icons 的经典鲸鱼驮集装箱**：固定 v13 的路径 —— v16 换成了没有集装箱的抽象鲸鱼，
  十几像素下像条小鱼，认不出是 Docker。

- **Compose 的 `config_files` 常常不是这台机器上的路径**：容器从别的机器部署过来时，标签里记的是
  部署那台的绝对路径（实测 `D://IdeaProjects//...//docker-compose.yml`）。在 Linux 上 `[ -r ]` 判假是
  对的，但界面不能因此说「配置里找不到这个服务」—— 那会让人去翻一个根本不存在的文件。四种情况分开说：
  拿不到配置文件位置 / 文件不在这台机器上 / 文件在但没写这个 service / 文件在且是只读。
  相对路径（`-f docker-compose.yml`）要用 `project.working_dir` 拼成绝对路径再读，否则在 home 下找不到。
- **往 yml 里写 `restart: no` 必须带引号**：YAML 1.1 把裸 `no` 解析成布尔 `false`，compose 校验直接
  报 `restart must be a string`；其他三档裸写没问题，所以只有这一档要特殊处理。
- **改 yml 不用 YAML 库整份重写**：解析再序列化会丢注释、锚点和键顺序 —— 用户的 compose 文件里
  全是「# 端口必须是 8080」这类话，丢一次就没人敢再点这个按钮。改成按「service 块的直接子键」定位：
  所有块边界只看**非空非注释行**的缩进（块里一条顶格注释不能把块截断），`restart:` 必须与兄弟键同缩进。
  写文件走 base64 + 重定向（YAML 里有引号、`$`、反引号，走 shell 拼接一定被转义毁掉），
  备份 → 写 → `docker compose config -q` → 不通过就用备份还原。`deploy.restart_policy` 同时存在时
  整段注释掉（compose v2 两处都认，谁生效不好预期）；如果它是 `deploy` 下唯一字段，连 `deploy:` 一起注释，
  否则剩下一个空映射一样过不了校验。
- **窄窗口下按"这一栏"的宽度收起列，用容器查询而不是媒体查询**：窗口宽不宽不重要，重要的是
  文件栏还剩多少像素（1080 的最小窗口下每栏只有 400 出头）。`.list` 上挂
  `container-type: inline-size`，`< 560px` 先收属主列、`< 450px` 再收权限列。
  冒烟里会真的把窗口 `setSize(1080)`，断言属主列收起且文件名还有 175px —— 光靠肉眼看截图
  分不出"是收起了还是被挤成 0 宽"。
- **弹窗的"最小化"必须只改样式，不能走 `visible`**：这几个弹窗都带 `destroy-on-close`，
  `visible = false` 会直接销毁正文 DOM —— 编辑器里没保存的修改、PDF 已渲染的画布、
  图片的缩放位置全没了。而"收起来"的全部价值就是**腾出屏幕但东西还在**。
  所以最小化只是给 `.el-dialog` 挂一个 `min` 类，靠 CSS 把它缩成右下角一条，
  正文和底栏 `display: none`（组件没卸载）。两个连带细节：
  - **遮罩要变成"透明且 `pointer-events: none`"**，否则收起后小条成了摆设 —— 后面的文件列表
    全被那层看不见的遮罩挡着。用 `.el-overlay:has(.el-dialog.min)` 选（`:has()` 在 Chromium 130 可用）。
    顺带治好了另一个坑：预览弹窗开着 `close-on-click-modal`，遮罩可点的话，收起后点任何地方
    都会把里面的内容关掉。
  - **多个弹窗可以同时收起**，各给一个 `bottom` 档位（30 / 68 / 106px），否则叠成一坨。
- **窗口态的全局规则放在 `src/style.css`，不放在某个弹窗的 `<style scoped>` 里**：
  `.el-dialog.max` / `.el-dialog.min`、遮罩、档位是**文件管理器和 Docker 共用**的，
  写在其中一边就变成隐式依赖 —— 那个组件没加载时，另一边的窗口按钮会"点了没反应"。
  搬出来时还要给封面区的规则多写一层 `.el-dialog__body`（`.el-dialog.max .el-dialog__body .log-wrap`）：
  组件里的 `.log-wrap[data-v-…]` 也是两个类的特异性，只写 `.el-dialog.max .log-wrap` 谁赢取决于打包顺序。
- **万一要在组件里写全局选择器，`:global()` 必须把整条包进去**。写
  `:global(.el-dialog.max) .preview-body` 时，Vue 的 scoped 编译器会把后面的 `.preview-body`
  连空格一起吞掉，编译出来是 `.el-dialog.max { height: auto }` —— 正好把上面那条定高改回去。
  表现是"最大化只变宽不变高"，而且没有任何报错；靠冒烟里 `1426×754（窗口 1444×881）`
  这种几何断言才看得出来。
- **"最大化"不能只把外框放大**：内容区还是写死的 `68vh` / `58vh`，框变大了里面不动，等于没做。
  做法是给 `.el-dialog.max` 定高 + `display: flex; flex-direction: column`，正文区 `flex: 1 1 auto`
  自己吃掉剩余高度。**不要反过来硬算** `height: calc(100vh - 148px)`：头部/底栏换个字号就得重算，
  算多了会把底栏顶出屏幕。日志弹窗的路径行和工具条还要 `flex: none`，否则窗口一矮它们先被压扁。
- **深色日志底挂在外层容器上，不要挂在会被 flex 拉伸的 `<pre>` 上**：最大化时 `<pre>` 成了
  flex 项，某些合成路径下它自己的 `background` 会漏画，露出一片白底黑字（截图里踩到过）。
  底色放到 `.log-wrap` 上、`pre` 透明，怎么拉伸都不会丢。
- **CodeMirror 的 `scrollIntoView` 不能"滚一次就完事"**：它排在 CM 自己的 measure 之后执行，
  而内容刚换行时 `scrollHeight` 还在长 —— 契约是"滚到末尾"，结果常常只滚了一部分甚至没动
  （冒烟量到 `scrollTop=0`，界面上就是"打开日志停在前面的旧行"）。滚完要读 `.cm-scroller`
  自己核对，差得多就直接 `scrollTop = scrollHeight` 兜底，下一帧 CM 会跟着重新测量。
- **窗口尺寸变了别跟用户抢方向盘**：图片预览的 `ResizeObserver` 原来无条件 `fit()`，
  于是"最小化→展开"或"最大化"都会把用户刚调好的 110% 弹回"适应窗口"。
  加一个 `userZoomed` 标记，用户手动缩放/点了 1:1 之后就不再自动 fit。
- **弹窗的窗口按钮要照原生标题栏画**，不能拿功能图标凑：一开始用 Element Plus 的 `FullScreen`
  当"最大化"，那是四角括号，看着像"全屏播放"，跟外层窗口那颗空心方框完全不是一套东西。
  改成手画 SVG —— 10px 见方、1px 细线：一条横线、一个空心方框、两个错开的方框（还原）、一个叉；
  悬停整格淡色填充，关闭键悬停 `#c42b1c` 红底白叉，和 Windows 原生同色。
  顺带补上**双击标题栏 = 最大化 / 还原**（原生窗口的默认行为，原来只有按钮能点）。
- **传输记录必须记"从哪儿到哪儿"**：进度条只说明"正在传"，传完就消失，于是
  "这个 dump 到底落在 /data 还是 /home" 只能靠回忆 —— 运维排查时这条信息恰恰最要紧。
  三个设计决定：
  - **路径由主进程记，不由界面记**：`emitProgress` 是唯一收口，成功和失败都从这儿过；
    而界面上只有一个进度事件，路径的"原件"在主进程，窗口关掉/刷新也不该丢账。
    成功与失败同一条口子，就不会出现"界面有、文件里没有"。
  - **记录与进度分两份数据**：进度是"此刻正在发生"，完成即消失；记录是"发生过什么"，要留着。
    界面把两者拼在同一个面板里（进行中在上、记录在下），但**记录里要排掉"刚完成、
    进度还显示 100%"那一条**，否则同一次传输会短暂出现两行，看着像传了两次。
  - **落盘单独一个文件**（`userData/transfers.json`，最多 200 条，写 `.tmp` 再 rename）：
    记录会一直增长而配置基本不变，混进 `config.json` 只会把配置文件拖肥、把迁移逻辑搞复杂。
  - 面板默认**收起**，但收起那一行本身显示"N 个进行中 + 当前文件 + 百分比"，
    所以收起不等于看不见；展开态记在 `localStorage`，下次还是你走时的样子。
- **EP 的主色按钮禁用态要单独压暗**：它拿 `--el-color-primary-light-5` 当禁用底色，而深色主题里
  这个色阶是"更亮的薄荷"，禁用按钮看起来比可点的还亮 —— 点下去没反应，比灰掉更让人困惑。
- **「监控」和「系统」是两件事**：前者是每 3 秒刷的资源曲线（CPU/内存/网速，要差分），
  后者是"进来看一眼"的机器档案（发行版、内核、磁盘挂载、IP、登录会话），一次 exec 取全，
  不做差分、不轮询，按需重新采集。合并成一个页会让两边都变笨重。
- **系统信息的解析比指标更依赖格式**，几个必须按实际输出处理的点：
  - `df -hPT` 的挂载点可能含空格，所以正则把 `Use%` 之后整段当成挂载点，不能按列切；
  - 网卡"通不通"要看 `state UP`，**不能看 flags 里的 UP** —— docker0 这种没插线的网桥同样带 UP 标志，
    但 state 是 DOWN（bond/tun 之类永远报 UNKNOWN，这种才退回看 flags）；
  - 地址只收 `scope global`，否则 127.0.0.1 和 fe80:: 链路本地会把列表灌满；
  - docker 宿主机的噪音要主动折叠：`.../overlay2/<hash>/merged` 的挂载、几十张 vethXXXX 网卡
    都不是"这台机器有什么盘 / 有什么 IP"，前者直接滤掉，后者折进一行「另有 N 张虚拟网卡」。
- **别跨组件复用 scoped 类**：`SideBar.vue` 里的 `.scroll-y` 是带 `data-v` 的 scoped 样式，
  在别的组件上写 `class="scroll-y"` 是不生效的 —— 表现是"内容被裁掉、滚不动"，而且不报错。
  滚动容器自己写 `overflow-y: auto`。
- **主题**：所有颜色收敛成 CSS 变量，`<html data-theme>` 一处切换即整体换肤；浅色不是简单反色，
  背景/面板/输入框分了三层色阶，否则白底白框会糊成一片。终端配色由同一个 `theme` 驱动，
  避免「深色界面 + 浅色终端」的割裂。
- **原生菜单栏要整个摘掉，不能只藏起来**：`autoHideMenuBar: true` 平时确实看不见，
  但**按一下 `Alt` 就会冒出 File / Edit / View / Window / Help**，而且它占的是窗口顶部真实的一行，
  自绘标题栏会被顶下去一截 —— 看着像界面错位。Windows/Linux 直接 `Menu.setApplicationMenu(null)`。
  - macOS **不能摘**：`Cmd+C` / `Cmd+V` / `Cmd+Q` / `Cmd+W` 都挂在这些菜单项的 role 上，
    摘了整台机器的编辑快捷键就废了。所以只保留 `appMenu` / `editMenu` / `windowMenu` 三组。
  - 菜单摘掉后**挂在菜单项上的快捷键一并消失**：`Reload`（`Cmd/Ctrl+R`）和 `Toggle DevTools`
    本来都是菜单项，`F12` 也就不响应了。用 `webContents.on('before-input-event')` 自己接回
    `F12` 与 `Ctrl + Shift + I`，接的时候记得 `event.preventDefault()`，否则按键还会往下传。
  - 这个缺陷**截图截不到**：`capturePage` 抓的是内容区，原生菜单在框外面，冒烟只能断言
    `Menu.getApplicationMenu() === null`（macOS 反过来断言非空）。
- **菜单摘掉之后得自己补一个**：标题栏左侧的菜单栏（收起侧边栏 / 关于）是网页做的，不是原生菜单。
  三个理由：原生菜单是英文的、样式跟深色主题对不上、而且用户真正要的只有"收起侧边栏"和一页说明，
  不值得为它维护一套 `Menu` 模板。菜单栏和右侧「新建连接 / 导入 / ⚙」之间用一条竖线隔开 ——
  一行里挤两组控件，不划线会看成同一组。
  - 侧边栏收起用 `v-show` 而不是 `v-if`：`v-if` 会把 `SideBar` 卸载，分组展开状态、滚动位置全丢，
    再展开时用户得重新找地方。`.sidebar` 一旦 `display:none`，`workspace` 的 `flex:1` 自然铺满。
  - 收起状态存 `localStorage` 而不是 `config.settings`：这是"临时把屏幕让出来"的操作，
    写进配置文件会污染导入/导出的 schema。
  - `Ctrl + B` 在输入框和 `contenteditable` 里不抢 —— 编辑器里那是「加粗」。
  - 版本号必须走主进程拿：`app.getVersion()` 在 preload 里取不到，而 `process.versions` 里的
    Electron / Chromium / Node 又要跟应用版本拼在一起，所以合成一个 `app:info` 一次取回，
    别在渲染层从 `userAgent` 里抠字符串。
- **检查更新没用 electron-updater，自己写了一个**，原因有硬伤：
  - 它只认 electron-builder 那套 `latest.yml`，**Linux 那边只支持 AppImage** —— 而 CentOS / 麒麟
    上装的是 rpm，deb 同理，等于一半用户漏掉；
  - macOS 未签名时 Squirrel.Mac 直接拒绝，做不了；
  - 我们要的只是"版本号 + 几个包的地址 + 校验和"，用不着它那套差分/渠道/blockmap。
  于是方案退到最朴素的形态：一个 `latest.json` 说清"新版本有哪些包、在哪儿、sha256 多少"，
  客户端自己比对、自己下载、自己校验、自己拉起安装包。跨平台一致，也没有隐藏行为。
  - **更新源放在哪儿都行，默认就是 GitHub Releases**。关键是 URL 形态：用
    `releases/latest/download/<文件名>`，这个地址永远指向**最新 release 的同名附件**，
    所以发版不用改代码、不用固定 tag、不用往旧 release 里覆盖文件。
    代价只有两条：仓库得是 public（private 的附件匿名下载 404），Release 不能勾 Pre-release。
  - **国内可用性是靠"内置多条通道"解决的，不是靠把包搬到国内**。`github.com` 直连经常超时，
    但同一个资源套上加速前缀（`https://ghfast.top/https://github.com/...`）几乎总能拿到。
    所以 `DEFAULT_UPDATE_FEEDS` 是三条：直连 + `ghfast.top` + `gh-proxy.com`，
    **并发发出去、谁先成功用谁**。串行的话每个源 8 秒，三个源最坏 24 秒 —— 用户早把弹窗关了。
    实测这两个镜像能真正代理 GitHub 内容（拉 README 拿到完整 6728 字节，不只是首页 200）。
  - **下载地址自动补镜像**：`withFallbackUrls()` 看地址形态自己推 ——
    带 `github.com` 的补上各镜像前缀；已经是镜像地址的剥出原始 GitHub 地址。
    所以发版时 `latest.json` 里连 `mirrors` 都不用写，直连断了也能换道。
  - 反过来，用户自己填了更新源（内网静态目录）就**只用它**，不会再偷偷去连 GitHub ——
    内网机器不该因为"兜底"而漏流量出去。
  - 同样因为只认 URL，自建 nginx / 共享盘 / 对象存储随时可以顶上 —— 换源就是改一个字符串。
  - 版本比较自己写（`0.10.0 > 0.9.9`）：字符串比较会把 `0.10.0` 判成小于 `0.9.9`，这是最经典的坑。
  - `url` 支持相对路径，用 `new URL(url, feed)` 解析 —— 一个目录里放 json 和安装包最省事，
    换域名也不用重新生成。**GitHub 场景下这一条顺手解决了绝对地址**：
    相对的文件名会解析成 `.../releases/latest/download/<文件名>`。
  - **`mirrors` 做多源兜底**：GitHub 的附件在 `objects.githubusercontent.com`，国内经常 404 或断流。
    `[url, ...mirrors]` 依次尝试，一个源失败自动换下一个，全挂才报错并把每个源的失败原因列出来；
    换源时进度条归零，否则会从上一份的百分比开始跳。
  - 下载用 `net.fetch` 而不是 Node 的 `https`：前者走 Chromium 的网络栈，**自动带上系统代理**，
    内网环境经常是必须的。GitHub 的附件下载会 302 到 `objects.githubusercontent.com`，
    `net.fetch` 自己跟重定向，不用额外处理。
  - 边下边算 sha256，`content-length` 与 `size` 双重校验，写 `.part` 再 rename —— 半截文件不会被当成安装包。
  - 启动时的静默检查**只点一个圆点，不弹窗**：用的是运维的机器，弹窗打断比漏更新更烦。
  - 连不上 GitHub 时错误信息会点明这一步（"GitHub 在国内经常连不上…"），
    否则用户只看到 `fetch failed`，不知道该去改更新源。

## 环境兼容

同一套功能要在 Debian / Ubuntu / CentOS / RHEL / 麒麟 / Alpine 上都能用，代码里有几条固定做法：

- **远端脚本一律包一层 `/bin/sh -c`**（`ssh-manager.ts` 的 `shWrap`）。sshd 是用**登录 shell**
  去执行 exec 请求的，csh / tcsh / fish 认不得 `export`、`$(...)`、`if … then … elif`，
  采集脚本会整段语法错，表现成「进程页报错、Docker 装不上」。包一层之后与登录 shell 无关。
- **提权优先免密，其次弹窗收密码**。`sudo -n` 失败、且错误里明确说要密码时，用本会话内存里的密码
  走 `sudo -S` 重试一次（密码经通道 stdin 下发，不进 argv、远端 `ps` 看不到）；
  窗口右上角「提权」就是入口，效果等价于自己在终端里敲一次 `sudo -v`。
- **服务控制认三种 init**：systemd / OpenRC / SysV（`docker-config.ts` 的 `serviceBranch`），
  装 Docker、改仓库、迁 data-root 口径一致；认不出来就明确报错，不会写了一半配置再往下走。
- **不假设 GNU 工具链**：`ps` 没有 `nlwp` 列就换第二种格式解析；`df` 不支持 `-T` 时按列数兼容；
  `ip` 不认 `-o` 时退回多行输出；装二进制用 `cp + chmod` 而不是 `install`（BusyBox 没有这个 applet）；
  `tar --no-same-owner` 失败就退回不带选项；`xfs_info` 缺失不当作 `ftype=0`（否则会白白降级 vfs）。
- **compose 认 v1 与 v2**：`docker compose`（插件）和 `docker-compose`（独立二进制）都能导入、启动 ——
  后者是 CentOS 7 上用 pip 装的那批。
- **非 UTF-8 文件只读打开**：内容里出现 U+FFFD 说明不是 UTF-8（多半 GBK），编辑器禁用保存并说明原因，
  否则保存一次就把整份文件改写成 UTF-8。

## 已知限制

- 监控页与系统页都依赖 Linux 的 `/proc`（系统页还要 `iproute2` 的 `ip`、`df`、`who`），
  Windows 主机能连、能敲命令，但这两页没有数据（系统页会直接显示「该主机不支持」）。
- **防火墙**读的是**入站策略**这一层，不是云安全组：阿里云 / 腾讯云的控制台规则这里看不到，
  两层都要看。非 root 账号读不了 `nftables` / `iptables` 的规则（内核态需要权限），
  这时栏目会明写「需要 root」而不是显示成「没有规则」；`firewalld` 的精简配置也能读，
  但没装 `firewalld` / `ufw` 而只用裸 `nft` 规则的极简机器只给条数，不给明细。
- 防火墙栏目**只读、不改规则**，只按当前后端生成可复制的命令：这是唯一能把自己锁在门外的
  模块，藏在 GUI 里的风险大于便利 —— 复制到终端里跑，输出自己确认。监听端口只统计 TCP，
  只听 `127.0.0.1` / `::1` 的不算「未放通」（回环流量不经过防火墙）。docker 用 `-p`
  发布的端口是直接写 iptables 的，firewalld / ufw 的规则管不到，栏目里单独提示一句。
- 目录上传/下载都支持递归，但下载不保留 mtime 与权限位（上传走 `fastPut` 会保留）。
- 内置编辑器只认 UTF-8（含 BOM）和带 BOM 的 UTF-16。**无 BOM 的 UTF-16、GBK/GB18030
  （中文 Windows 的「ANSI」）不支持**：前者的字节分布和二进制没法可靠区分，后者要引入
  编码转换库。这类文件现在会**以只读方式打开并提示**（不再给保存按钮，避免覆写成 UTF-8），
  要改请先在服务器上 `iconv -f GBK -t UTF-8` 转一下，或下载到本地用支持 GBK 的编辑器。
- 剪贴板不支持多选（列表本身就是单选）；重复粘贴到同一目录会被拒绝，不会自动生成「副本」命名。
- 内置编辑器上限 **20MB**（超过 3MB 会提示"可能有点卡"但不拦）。再大的文本请下载后用专门的工具看 ——
  编辑器要把整份内容解成字符串放进窗口，几百 MB 会直接把界面拖死。
  **日志（`.log` / `.out` / `messages` 等）不受这条限制**：它们双击走的是只读日志查看器，
  只从文件末尾往回读几十 KB，几百 MB 也一样秒开；代价是看不到末尾之外的内容（要看全份就下载）。
- 日志只看末尾，**不显示行号** —— 加载的只是最后 N 行，行号从 1 数会让人误以为是文件里的真实行号
  （第 477 行其实是第 9977 行）。时间戳本身就是日志的坐标。
- PDF 预览没有配置 `cMapUrl` / `standardFontDataUrl`：绝大多数 PDF（Word/WPS 导出、扫描件）字体
  都是内嵌的，不受影响；少数"中文未内嵌、依赖 Adobe CMaps"的老 PDF 可能出现方框，
  遇到时下载到本地用系统阅读器打开即可（为它把 4MB 字体/CMap 打进安装包不划算）。
- 传输记录只留最近 **200 条**（超出的丢最旧的），且**只记本地发起的文件传输** ——
  远程到远程的复制/移动走的是服务端 `cp`/`mv`，不经过传输通道，也就没有记录。
- 图片预览走浏览器解码，认 PNG / JPEG / GIF / WebP / BMP / ICO / SVG / AVIF。
  **HEIC（iPhone 照片）、RAW、PSD** 解不了，双击会交给系统程序打开（它们照样有自己的图标）。
- 权限/属主列只对远程列表有意义：本地是 Windows，没有 POSIX 权限位，所以左栏不加这两列。
- **用 root 登录时权限列永远不会标红**（root 不受权限位约束，`r--r--r--` 也照样能写）。
  这不是 bug —— 标红是给"需要 sudo 才能改"的普通用户看的。
- 密码认证依赖服务器开放 `password` 方式，纯密钥登录的机器请选「私钥」。
- `ssh2` 的可选原生加密绑定（`cpu-features`）在缺少 VS Build Tools 的 Windows 上会编译失败，
  自动回退纯 JS 实现，功能不受影响，仅加解密略慢。

## 快捷键

| 快捷键 | 作用 |
| --- | --- |
| 双击侧栏服务器 | 建立连接 |
| `Ctrl + B` | 收起 / 展开侧边栏 |
| `Ctrl + F` | 终端内查找 |
| `Ctrl + Shift + C` | 复制选中内容 |
| `Ctrl + Shift + V` | 粘贴 |
| `F5` | 刷新焦点所在的那一栏（本地 / 远程） |
| `Ctrl + C` / `Ctrl + X` | 复制 / 剪切选中项 |
| `Ctrl + V` | 粘贴到当前栏的目录 |
| `F2` | 重命名选中项 |
| `Delete` | 删除选中项（本地走回收站，远程直接删） |
| `F12` / `Ctrl + Shift + I` | 开关开发者工具（原生菜单已摘掉，这两个键在 `before-input-event` 里接管） |
| 右键 | 文件 / 目录 / 空白处各有对应菜单 |
