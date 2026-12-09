# 阅读助理 · iPhone

原生 iPhone 客户端，最低 iOS 17。打开 [ReadingAssistant.xcodeproj](ReadingAssistant.xcodeproj) 即可，第三方依赖安装步骤为零。手机保存书架和讨论，使用配置好的 HTTPS 模型服务直连提问。Mac 只在构建、安装和续签时使用。

工程通过仓库相对路径打包 [共享检索脚本](../src/shared/reading-rag.cjs)、[提示清单](../prompts/manifest.json) 和 [portable 模板](../prompts/portable/)。构建时请保留完整仓库目录。手机在本机通过 JavaScriptCore 检索并装配消息，不依赖桌面 Node 运行时。更新模板后重新运行 `npm run check:ios`，再构建手机应用。

## 用免费账户安装

1. 在支持手机当前 iOS 版本的完整 Xcode 中，完成首次启动并登录自己的 Apple 账户。连接并信任 iPhone，按设备提示开启开发者模式。[Xcode 兼容列表](https://developer.apple.com/support/xcode/) · [开发者模式](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device)
2. 打开工程，选择 ReadingAssistant target。在 Signing & Capabilities 中保留 Automatically manage signing，Team 选自己的 Personal Team。默认 Bundle Identifier 是 `uk.leoblog.ReadingAssistant`。若首次注册提示被占用，改为自己唯一的标识，之后更新时沿用同一团队和标识。
3. 运行目的地选择自己的 iPhone，点 Run。首次启动按 iOS 提示完成开发者信任。安装成功后可断开数据线，从手机主屏幕打开。
4. 免费描述文件自签发起有效 7 天。续签时用同一工程覆盖安装；手动卸载会清除 App 私有书架。[Apple 个人团队说明](https://developer.apple.com/help/account/basics/about-your-developer-account)

## 从导入到引用

- 在书架点右上角的模型设置按钮，填写 OpenAI 兼容服务的 HTTPS 根地址（保留供应商要求的 `/v1` 路径）、模型名和 API Key。客户端自动追加 `/chat/completions`。“测试连接”使用当前表单实际请求模型，点“保存”后将配置写入本机钥匙串。更换地址时需要重新输入对应的密钥。
- 点书架「导入」（空书架点「导入第一本文档」），从系统“文件”选择 PDF 或 TXT。首次导入会复制原文件到 App 私有目录。支持 UTF-8 和 GB18030 文本；PDF 保留原版式。扫描页可在阅读页右上角“…”菜单点“识别本页文字”，在识别结果中选段，识别结果随页缓存。
- 长按正文并拖动选区手柄，点“选段提问”。发送时会附带选中原文及相邻短段。点回答里的 `[1]` 或下方“引用 [1]”即可定位并突出显示选区。扫描页引用定位到该页的识别文字，可点“返回 PDF 原页”切回版面。
- 发送选段问题后，原文会保留黄色标注，重新打开书籍时会恢复。点 PDF 正文里的标注可以回看讨论。点「删除讨论」并确认后，这条讨论及其标注会从本机移除，后续书架同步也会跳过这条记录。阅读页右上角“…”菜单可打开本书讨论，点“回到选段”可直接返回当时提问的位置。回复按接收进度写入手机数据库，中断时可回读已保存的内容。关机、离线或中断均不会触发自动重发。

## 离线检索与引用

收到 Mac 的书籍和项目快照后，iPhone 在本机搜索。问“还有哪些书籍也提到了 Agent？”会搜索其他已下载的书；问“哪些文章提到了……”会搜索已下载的网页文章；问“在项目知识库查找……”会搜索 Mac 已索引的 `10-Projects/` 项目资料。项目引用保存摘录、文件位置和固定版本链接。检索使用最近已下载的版本，生成新回答需要联网访问已配置的模型 API。

Mac 和 iPhone 的书架／项目检索使用同一份 `src/shared/reading-rag.cjs`。这份代码选择检索范围、排序原文、分配引用编号并生成模型输入。Mac 发布按内容哈希校验的快照，iPhone 写入本地后即可断开 Mac。讨论同步保留原目标书籍、PDF 页码或项目位置。既有回答保留当时的内容与引用。

## 真机验收

### iCloud 书架同步

Mac 书架自动发布 PDF、TXT、网页文章和已结束的讨论。网页文章在书架上标为「网页文章」，保存导入时的正文、作者、来源和内嵌插图，可离线阅读、选段提问和点引用回到段落。手机沿用之前保存的文件夹授权，打开 App 即会下载新增书籍、接收桌面问答，并上传这些书上完成的手机问答。Mac 关机期间可在手机上阅读、提问；Mac 下次运行时会收到更新。手机自己导入的其他书籍只保存在本机。模型和密钥仍按设备配置。

新设备在设置点「选择书架目录」，通过系统「浏览 → iCloud 云盘」选择 Mac 建立的「阅读助理同步试点」。原有用户继续使用同一个文件夹。原件使用包含文件类型的 SHA-256 去重，并在下载到手机后逐字节校验。中断的下载及云盘暂时不可用的记录会在后续检查中重试。

在手机书架长按一本书，选择「从手机移除并排除同步」，确认后会移除该书的本地原件和讨论。排除标记随 iCloud 更新，Mac 保留原书，手机会跳过已排除的版本。旧试点的验收记录见项目 `docs/validation/icloud-pilot.json`。

在项目根目录运行 `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer sh ios/Tests/check.sh --shelf-roundtrip` 可在隔离书架验证 PDF/TXT、双向讨论、重复同步和排除规则。

### 本机阅读

- 安装后退出 Xcode，拔线并关闭 Mac，iPhone 关闭 Wi-Fi。用蜂窝网络在手机上改模型设置、测试连接、导入本机文件、选段提问，并从回答返回原文。API 地址应当在 Mac 关机后仍可访问。
- 开飞行模式，导入已经下载到手机的 TXT 和 PDF，测试阅读、扫描页识别、恢复上次页码和打开历史引用。仅在 iCloud 中的文件需先下载。
- 用含重复文字的书验证定位。选择第二处相同文字，收到回答后换页，再从讨论历史点引用，确认页码和高亮位置。覆盖安装时核对书架、讨论和密钥是否保留。

在 Apple 芯片 Mac 上执行 `ios/Tests/check.sh` 可编译全部界面代码，并用 Mac Catalyst 的 UIKit、PDFKit、Vision 和 Core Data 运行导入、选区及存储回归检查。可选的 `--live` 使用环境中的 `DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL` 和 `DEEPSEEK_MODEL`，仅发送程序生成的测试摘录。临时可执行文件会在检查结束时清理。真机的签名、手势和蜂窝网络仍需在 iPhone 上验证。
