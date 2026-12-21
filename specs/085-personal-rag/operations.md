# 个人检索服务运行手册

## 当前状态和前置条件

截至 2026-12-20，本任务仅交付源码和验证记录。已获准的临时验收只使用独立测试包、合成书架和短期证书，未安装登录任务、签发正式令牌、替换原应用或读取个人书架。下列操作用于另获对应授权后的部署。默认仅本地，手机关闭远程功能即可沿用原流程。

- 以 Mac 阅读助理的同一普通登录账户运行。准备固定的受信任项目路径、Node.js 22.18 以上和锁定依赖。实测为 Node 22.22.2、npm 10.9.7。新候选目录先执行 `npm ci` 和 `npm run check`，不要在运行中的正式目录替换依赖。入口使用项目相对模块路径，不加载桌面 .env。
- 复用本机 Ollama 的 BGE-M3 和项目下 .reading-rag/reranker 的现有 .venv、model。书架关键词可独立运行。模型缺失时服务不下载。只允许 Ollama 监听本机回环。项目查询使用 projectRoot 下的 .venv/bin/python、原应用发布的 SQLite 和同账户 ~/vaults/dev-brain 镜像。不要把另一个 MCP 默认数据库填进来。
- 先在桌面确认已授权书架索引就绪、iCloud 同步完成、项目增量任务正常。新服务不负责创建资料或索引。确保登录用户能读本机书架及已下载的同步目录。若系统隐私设置阻止读取，不应授予全盘访问来排错。
- 机器熄屏可用性取决于主机是否清醒、用户是否登录和网络是否在线。LaunchAgent 在用户登录后加载，重启未登录、退出登录、睡眠时不保证服务可用。不要为此绕开登录保护。

## 初始化和授权

在已验证的项目根目录执行。下面第一条只预览任务，第二条创建配置，遇到已有文件会停止。

```sh
python3 scripts/rag-admin.py install --dry-run | plutil -lint -- -
python3 scripts/rag-admin.py init
```

配置在 `~/Library/Application Support/ReadingRAG/config.json`，目录 700，文件 600，当前用户所有，不接受符号链接。默认 home 为 `~/Library/Application Support/阅读助理`，cloudRoot 为 `~/Library/Mobile Documents/com~apple~CloudDocs/阅读助理同步试点`，projectRoot 为 `~/vaults/dev-brain-rag`。程序写入绝对路径。初始 bind 为 127.0.0.1，port 为 7843，remote 为 false，devices 为空。端口 0 仅用于隔离测试。

1. 由资料所有者在上述 cloudRoot 的 books-v1/catalog.json 中本地核对准备授权的书名、id 和 rag。排除列表在同目录 excluded。project 参数只能填本机已同步 10-Projects 下获准的工作项目名。手机由一本已同步的书发起查询，必须一并批准这本书。每份资料都要单独指定，增加同步书目不会自动增加设备授权。
2. 确认剪贴板可以安全传递一次性显示的令牌，避免剪贴板管理器留存，注意跨设备剪贴板可能传到同账户的其他设备。用实际选定的 64 位小写十六进制 ID 替换示例。可重复指定两个选项，纯书架设备省略项目选项。

```sh
python3 scripts/rag-admin.py grant --device iphone --document "$BOOK_ID" --project "$APPROVED_PROJECT"
```

3. 生成 32 字节随机令牌，明文只通过 pbcopy 交付，用安全方式粘贴到 iPhone 安全输入框，随后清空本次剪贴板。Mac 仅保存摘要，iPhone 独立钥匙串项目仅限本机解锁时访问。不在终端参数、URL、日志、文件分享或示例里粘贴令牌。若已遗失、泄露或需缩减范围，立即执行下列撤销，再按新范围签发。修改设备表不需要重启。

```sh
python3 scripts/rag-admin.py revoke --device iphone
```

## 只选择一个获准的入口

### 同一局域网

直接 TLS 要求私网 IPv4 精确绑定。将下列字段合并到配置，保留已核准的三个目录和设备表。示例不应原样部署。主机名或 IP 必须与由 iPhone 信任的服务器证书匹配，私钥 600，配置也必须保持 600。仅向目标私网设备开放所选 TCP 端口。不使用通配监听、路由器端口转发或信任绕过。更换网络或续证后重启并重新测试。

```json
{
  "bind": "192.168.1.20",
  "port": 7843,
  "remote": true,
  "tls": {
    "cert": "/absolute/path/to/server-chain.pem",
    "key": "/absolute/path/to/server-key.pem"
  }
}
```

手机填 `https://reader.local:7843` 或与证书匹配的私网 IP。局域网权限只用于主动指定的 Mac。若同时需要外出使用，优先在局域网和蜂窝都使用同一台获准的私网节点，避免多处暴露服务。

### 这台 Mac 的 Tailscale

初次只读核查发现，默认套接字未连接，现有实例使用自定义套接字，处于 Running，MagicDNS 已开启。主机网卡没有对应 100.64.0.0/10 地址，不能直接绑定分配给用户态实例的 IP。初次未见现有 Serve、Funnel、可用证书域名或可见 iOS 对等节点。后续 iPhone 由本人登录并参加测试。可参考 [Tailscale 用户态网络](https://tailscale.com/docs/concepts/userspace-networking)。

**这台 Mac 的既有用户态实例阻止入站连接。** [Shields Up](https://tailscale.com/docs/features/client/manage-preferences) 开启时，私网节点在线或转发规则存在都不能证明服务可达。用户态转发还可能让其他回环端口被访问，见[所用版本的入站处理](https://github.com/tailscale/tailscale/blob/v1.104.7/wgengine/netstack/netstack.go)。保持此实例的保护原样。优先使用独立、只接受指定端口且限制手机身份的节点。不得为排障直接关闭原实例的保护、开放所有端口或启用公网 Funnel。

以下 Serve 方案仅适用于经批准、允许入站且已落实端口和身份限制的节点。使用 [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) 终止私网 HTTPS，转到仅监听 127.0.0.1 的 HTTP 服务。Node 保持初始化的回环配置，不配置 tls。此时显式私网开关在 Serve 一侧，关闭 Node 的 remote 字段不能撤销代理。证书申请可能将完整节点名写入公开的[证书透明度日志](https://tailscale.com/docs/how-to/set-up-https-certificates)。先确认命名、证书、私网策略、iPhone 入网与端口占用。以下命令不代表已经执行。

```sh
socket="${RAG_TAILSCALE_SOCKET:?先指定已获准的专用入站节点套接字}"
tailscale --socket="$socket" serve status
# 仅在已启动回环服务且确认专用 8443 无其他用途后
tailscale --socket="$socket" serve --bg --https=8443 http://127.0.0.1:7843
tailscale --socket="$socket" serve status
```

用命令给出的完整 `https://节点名.私网名.ts.net:8443` 根地址。客户端仍需要设备令牌。经代理时所有请求可能共用回环 IP 限额。关闭时只停本次专用监听，不能重置其他 Serve 规则。若节点具有系统可绑定的私网 IP，也可使用上一节的精确绑定与匹配证书。

### 不申请公开证书的临时私网联调

原始 TCP 转发保留端到端 TLS。Node 使用配置中的 tls 并只绑定 127.0.0.1 的 7843，证书须覆盖手机访问的私网地址。先核对现有策略和端口。前台运行 `tailscale --socket="$socket" serve --tcp=8443 tcp://127.0.0.1:7843`，手机使用相应的 HTTPS 根地址和设备令牌。结束时在该前台进程按 Ctrl-C，再核实 `serve status` 已恢复最初状态，然后关闭专用服务。不要执行 reset。HTTPS 代理的 off 命令不适用于这个 TCP 规则。

真机探针单独信任只通过 USB 交付的短期签发者。正式客户端没有这个入口，部署时必须准备手机系统可验证、主机名匹配的服务器证书。不要直接沿用测试证书、测试令牌或测试包。

### 本机的独立节点路径

1. 本次蜂窝验收经单独授权使用 [tsnet](https://tailscale.com/docs/features/tsnet) 建立应用专用的私网身份，不使用上面的 Serve 命令。当前 Mac 的用户态实例保持原状。独立节点只监听其自身的私网地址和 TCP 8443。不要使用系统通配监听、默认转发或回退到其他本机端口。
2. 用同一私网中的手机节点身份和私网地址共同校验入站来源。只转发原始 TLS 到指定回环 127.0.0.1 的 7843。访问控制还包括 RAG 逐设备令牌、有效目录和本轮范围。退出时先停止转发，再停 Node。
3. 本次为临时验收，节点配置使用内存状态、短期登录，结束注销。若要长期使用，需另外批准常驻节点身份和权限、状态保护、正式 TLS 证书与续期、更新和开机恢复流程。仅安装 RAG 登录任务不能让手机从外网访问。

下例展示[单设备授权语法](https://tailscale.com/docs/reference/syntax/grants)，占位符不能直接使用。确认两端当前身份和有效私网 IPv4 后，单独审核这一条 grant 的添加与移除。它应追加在原有 grants 中，不覆盖原规则、不指定整段网段、不授予节点管理或 SSH。设备重新入网可能更换地址，不能复用上次的记录。

```json
{
  "src": ["<iPhone 的私网 IPv4>"],
  "dst": ["<测试节点的私网 IPv4>"],
  "ip": ["tcp:8443"]
}
```

如经批准实际试用，保存前后检查差异，先验证节点收到的过滤规则仅覆盖预期身份和端口，再联调。结束时立即删除本条临时授权并复核原规则。用同一手机和地址复查，只有在接收端可用时观测到的拒绝才有意义。分别检查节点连接数、服务请求数和手机报告。随后停止服务、注销节点，检查端口及转发状态。若其他人同时修改了规则，保留其他更改。

## 启动、停机和升级

前台诊断可运行 `node scripts/personal-rag.mjs`，也可以在参数中给出独立配置的绝对路径。使用 Ctrl-C 结束，避免和登录任务争用端口。已安装的任务位于 `~/Library/LaunchAgents/io.github.lionelhao.reading-assistant.personal-rag.plist`，固定当前 Node 可执行文件和服务入口。异常非零退出由 launchd 恢复，节流间隔 15 秒。实际登录与异常拉起仍待实机验收。

| 命令，均在项目目录执行 | 用途 |
| --- | --- |
| `python3 scripts/rag-admin.py install` | 写入或更新本任务，启用并加载 |
| `python3 scripts/rag-admin.py status` | 仅看登录任务状态。还需测试 /v1/status |
| `python3 scripts/rag-admin.py stop` | 立即停止本次登录的任务 |
| `python3 scripts/rag-admin.py start` | 加载或启动已安装的任务，并启用登录启动 |
| `python3 scripts/rag-admin.py restart` | 重载同路径的配置、证书或代码 |
| `python3 scripts/rag-admin.py disable` | 禁用登录启动并停止，保留配置与索引 |

升级前记录旧代码位置、Node 路径与现有设备权限，不把令牌或配置放入 Git。先在独立候选目录验证同一锁文件、模型资产可读、合成索引可检索及撤销有效。停旧任务，使用新目录的 install，核查状态和一次已授权查询。Node 或目录位置变化必须重新 install。桌面与服务宜同时升级，旧包没有精排锁和新版项目导出核验。保持上个版本可用到新版本验收结束。

## 手机和故障处理

1. 按 [iPhone 安装说明](../../ios/README.md) 进行同团队、同 Bundle ID 的签名和覆盖安装，保留书架、讨论和钥匙串。先检查一次 iCloud 书架，旧设备需刷新目录。独立导入的书不上传。
2. 在设置中先保存手机模型，再进入「个人检索服务」。选择自动或仅远程，填 HTTPS 根地址及设备令牌，测试连接。核对索引时间和能力。连接测试无需交出摘录。另行打开「允许把远程摘录交给当前模型」并保存，才可以进行远程问答。更换模型服务地址时需重新同意。
3. 日常优先混合，查专有名词可用关键词，复杂问题再用深度精排。仅解释选区始终走本机。远程只发送用户本轮输入及范围与参数，用户自行粘在问题中的文字属于问题内容。收到远程证据后，手机按自身模板组织模型消息并调用一次。只有此环节使用手机的模型凭证。远程问答和引用整轮本机保存，既有离线讨论按旧协议及当前授权处理。
4. 「自动」仅在连接不可达或超时且允许时回退。401、403、409 不重试，收到已保存设备的测试拒权后，保存有效地址和令牌并再次测试到 ready。检索时被拒或过期的记录需在恢复资料授权后以原书、原范围和原问题成功查阅才能解除自动回退暂停。暂停记录不显示问题正文。证书失败、畸形响应和 429、503 不会自动回退。详见[错误表](api.md)。
5. 自动回退产生的纯本地轮次沿用原讨论同步规则，满足原授权条件时仍可同步。离线时手机只能识别已收到的拒权和上次刷新目录中的限制，无法感知尚未送达的撤权。撤销远程令牌不会抹掉已独立保存的本地副本。
6. 健康成功却无结果时，按顺序检查设备明细、目录中的书与项目、excluded、桌面书架进度、项目任务与镜像版本。发现旧索引应让原写者完成刷新，再同步目录。不删除数据库或取消排除来排错。语义不可用时核对本机模型摘要与向量覆盖。精排不可用时检查虚拟环境、模型文件、后台繁忙和版本锁。断开后不会自动重发生成。

## 回滚与实机验收

先让手机切回「仅本地」并保存。若使用专用 Serve，核对仍为本任务创建的 8443 映射后才执行第一条。直连 TLS 跳过第一条并关闭对应放行规则。随后撤销本设备、禁用服务，核实任务和端口。需要回到旧服务时，在旧版本目录重新 install，继续使用最新的授权清单，不恢复旧令牌。回环模式应恢复 bind 127.0.0.1、remote false，移除配置中的 tls 字段。

```sh
tailscale --socket="${RAG_TAILSCALE_SOCKET:?核对专用节点套接字}" serve --https=8443 off
python3 scripts/rag-admin.py revoke --device iphone
python3 scripts/rag-admin.py disable
python3 scripts/rag-admin.py status
lsof -nP -iTCP:7843 -sTCP:LISTEN
```

优先采用手机功能开关回滚。旧版读不到 privatePassage，不会将其作为可同步选文，旧版也可能无法展示这部分选文或忽略项目快照的新鲜度。保留新版和原数据，不卸载、不清空书架。无需回写库格式或迁移历史。

实机测试先用专用合成目录、一次性令牌和隔离模型替身。确认过签名、安装目标、端口、证书及可接入的设备后，分别在同一局域网和关闭 Wi-Fi 的蜂窝私网上测试。记录手机系统、检索模式、首轮和预热时的检索、往返扣除服务耗时、生成与整轮时间，核对 PDF 跳页、TXT 高亮、项目 SHA、取消和离线。检查已拒绝请求未生成也未补传，最后撤销令牌、关闭入口再验证。使用任何真实资料或外部生成服务需另行限定样本、去向和预算。

### 复核真机测试入口

- `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer sh ios/Tests/check.sh --probe-typecheck` 仅检查编译，不申请签名、不触发网络。完整 `npm run check:ios` 会执行相同检查。
- 经设备所有者批准后只在独立副本构建。复制工程、资源及正式 Swift 源码，在副本中去掉 ReadingAssistantApp.swift 的 `@main` 注解，保留其余视图与扩展。加入 [SyntheticModel.swift](../../ios/Tests/SyntheticModel.swift) 与 [RAGDeviceProbe.swift](../../ios/Tests/RAGDeviceProbe.swift)，改用 uk.leoblog.ReadingAssistant.RAGCheck。核对签名、目标标识和测试包归属。不要将这两个文件加入正式目标。
- 采用[回环夹具](../../ios/Tests/rag-loopback.mjs)中的书架写者和独立服务流程，使用隔离的 home、cloudRoot 和 projectRoot。单独生成一篇以“夜航”开头并含“航标灯”的合成 TXT，同步目录、原文、摘要及设备授权必须一致。禁止发出模型请求，关键词应只命中这篇原文。服务用测试地址匹配的 TLS 证书和独立短期令牌。
- 局域网最终包不加 ATS 例外。蜂窝用短期测试 CA 时，仅在取得同等授权的独立副本中将 Info.plist 的 `ProbeTarget` 设为本轮节点 IPv4，并在 `NSAppTransportSecurity → NSExceptionDomains → <该 IPv4>` 下设置 [NSExceptionAllowsInsecureHTTPLoads](https://developer.apple.com/documentation/bundleresources/information-property-list/nsexceptionallowsinsecurehttploads) 为 YES。核对签名包仅有此单地址例外，没有全局放宽。测试代码仍强制 `https://<该 IPv4>:8443`，拒绝重定向，只用指定签发者验证证书链、有效期和地址。不要在系统安装根证书。正式包不包含这些测试设置。
- 关闭 Wi-Fi 后核实实际蜂窝路径，记录状态查询、检索和模拟生成的独立计数。诊断用 TCP 预检、登录和状态检查均单独计时。探针绕过设置界面、钥匙串录入和正式讨论落盘，这些路径仍需在正式签名及实际使用环境下复核。
- 通过 USB 仅向该测试包 Documents 下提供签发者 DER 文件 issuer.der 和连接文件 connection.json。后者仅含 address、token、book、text，分别为 HTTPS 根地址、短期令牌、同步目录的合成书记录和合成原文。令牌不放入参数、日志或仓库。每次启动前写入待测标志覆盖上次的 report.json，以免重用旧结果。核实新报告状态为 passed，10 次检索与 10 次模拟回答，服务端确认 1 次状态和 10 次成功查询，无额外调用。
- 关闭服务、检查端口和临时节点，核验后只移除本轮专用测试包与临时资料。保留无密钥的逐轮时间和测试版本信息。
