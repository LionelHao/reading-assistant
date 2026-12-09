# 阅读助理技术架构：一本书如何入库、被引用，并成为知识库里的观点

**读者**　第一次开发 AI Agent，能读基本的 JavaScript，希望对照真实代码理解一个桌面应用。

**实现基线**　2026-12-07，阅读助理仓库提交 `bdcf0ee` 的书籍处理主链路。文中用仓库自带的三页 PDF 演示实际数据，用同一个例子说明可选的讨论与归档。

在书架上点「导入」后，即使没有模型密钥，退出再打开，原书也应该还在。点回答里的「[1]」时，即使书架里有另一本同名书，也应该回到当时引用的那一版。点「同意提炼并归档」时，即使之后又聊了两轮，归档也应该只包含同意时看到的范围。这三个行为，分别由**资料版本、原文位置、授权快照**保证。

第一次读，先看第一至三节，做完第七节的小实验，就能解释“一本书怎样存下来”。再读第四至六节，沿一次提问追到知识库。

## 一、点一次导入，会发生哪些写入？

| 用户或系统做了什么 | 谁来做 | 怎样判断完成 |
| --- | --- | --- |
| 用户导入 PDF 或 TXT | 主进程校验、提取正文、写本地书架 | 正式资料目录已经发布，按版本 ID 能重新打开原书 |
| 新资料进入书架 | 后台建立关键词索引，PDF 再建立章节索引，有可用的本机模型时补向量 | 能检索到来源片段；PDF 章节任务另有 `ready` 状态 |
| 用户标记、提问或启动章节提炼 | 应用保存锚点与会话，按问题检索，再按需请求模型 | 重开能读到已保存的回复；已完成的章节能回查原文 |
| 用户启用「资料与讨论同步」 | 持久化队列补入书架资料及已有讨论，随后同步新资料和结束的讨论轮次 | GitHub `main` 回读校验通过，任务变为 `published` |
| 用户同意某次提炼提议 | 队列冻结该次授权范围，模型生成观点，发布器写入讨论快照与观点文件 | 知识库内可以从观点沿链接找到获批讨论和原文 |

**“一次存储”在这里最小的含义，是让这一个资料版本完整地出现在本地书架。** 书架发布用目录改名，章节索引用 SQLite 事务，远端发布用 Git 提交。三个提交点各自成功、各自恢复。用户可以只用第一个。

```mermaid
flowchart TD
  UI["阅读窗口：导入、选区、提问"] --> Bridge["preload：只暴露命名操作"]
  Bridge --> Main["Electron 主进程：检查 IPC 来源，分派请求"]
  Main --> Library["library：原件、正文、版本"]
  Library --> Index["shelf-search：关键词、PDF 章节、可选向量"]
  Main --> Chat["discussion：确定检索范围、保存会话"]
  Index --> Chat
  Index --> Study["chapter-study：按需提炼章节"]
  Study --> Chat
  Projects["独立的项目笔记索引"] --> Chat
  Chat <-->|"问题、选定的证据与模型输出"| LLM["配置的语言模型"]
  Study --> LLM
  Library -->|"启用同步"| Q["archive-sync：本地任务队列"]
  Chat -->|"同步逐轮记录，另行批准观点提炼"| Q
  Q --> Pub["archive-format + github-publisher"]
  Pub --> Git["私有知识库 main：核对内容并保存回执"]
```

**进程怎样分工。** 渲染进程负责文件选择、PDF 绘制、文字选区和显示回复。页面通过 `window.readingAssistant` 调用预加载脚本，再由 IPC（进程间通信）交给主进程。主进程才持有书架、数据库、模型配置和 GitHub 操作入口。窗口开启 `contextIsolation` 与沙箱，关闭 `nodeIntegration`；主进程只接受来自 `reader://app/index.html` 顶层页面的相应请求。想找到各模块怎么接起来，从 `registerLibrary()` 读起，里面就是实际的依赖装配。 [主进程入口](../src/main/index.js) · [预加载接口](../src/main/preload.cjs) · [阅读窗口](../src/renderer/shelf.js)

## 二、跟着一份三页 PDF 走完本地入库

样本 `scanned-table.pdf` 有三种典型页面。第一页的表格是图片，第二页有可选中的原生文字，第三页识别不到文字。下面是这份文件在 macOS 上实际走过的路径。 [打开样本](../tests/fixtures/scanned-table.pdf)

### 1. 从文件路径得到资料版本

选择文件或拖入窗口后，`shelf.js` 的 `runImports()` 逐份处理。预加载脚本把路径交给 `library:file`，主进程调用 `library.addFile(path, onProgress)`。界面可以分别报告成功、重复和失败。单个 TXT/PDF 须是非空的普通文件，最大 64 MiB，读取后再次核对实际字节长度。 [界面入口](../src/renderer/shelf.js) · [文件导入与发布](../src/main/library.js)

```text
版本 ID = SHA-256(格式名称的 UTF-8 字节 + 一个 0x00 字节 + 原文件全部字节)
本例格式 = pdf
本例 ID = 67147feaa2608d2cce63f4ed1866ee5c75266d96d9f54113d6058d49702c688e
```

这个 ID 同时是本地目录名、索引里的 `document` 和讨论绑定的书籍版本。改文件名再导入相同字节，会命中已有的 `info.json`，直接返回第一次保存的资料，`duplicate: true`，跳过 PDF 解析和 OCR。保留文件名但改了字节，会得到新 ID；先前的讨论仍指向原版本。单独运行 `shasum` 得到的是文件本身的散列，计算资料 ID 时还要加上格式和分隔字节。

### 2. 一份原件，提取成三页可处理的正文

`readPdfText()` 用 PDF.js 逐页取文字，按文字项的 `str` 和 `hasEOL` 拼接。macOS 上遇到整页文字为空时，应用把该页渲染成位图，通过标准输入送给本机 Apple Vision 做 OCR（光学字符识别）。输出包括文字和每行相对页面的矩形。读者缩放时，界面用这些矩形把可选择的文字层叠回原页。触发条件是**整页**没有文字层，同页里已有原生文字的局部图片不会单独触发这项识别。 [PDF 导入](../src/main/library.js) · [单页识别](../src/main/pdf-ocr.js) · [Vision 坐标转换](../src/main/vision-ocr.jxa) · [页面绘制](../src/renderer/pdf-reader.js)

| 本例页面 | 实际存入 `body.json` 的结果 | 下次打开时的用途 |
| --- | --- | --- |
| 第 1 页，扫描表格 | `pages[0]` 有 6 行文字；`ocrPages["1"]` 有 6 个行框，其中一个是 `128` | 检索可以找到文字；界面可以在表格对应位置选中它 |
| 第 2 页，原生文字 | `pages[1]` 为 `Existing native text.`，没有第 2 页的 OCR 项 | PDF.js 渲染原生文字层，检索使用相同的页正文 |
| 第 3 页，无可识别文字 | `pages[2]` 为空串，`ocrPages["3"]` 为 `[]` | 仍可翻到原页；空数组记录本页已经尝试且成功返回零行 |

`pages` 是从 0 开始的 JavaScript 数组，页码、界面和 `ocrPages` 的键从 1 开始。识别抛错时，代码保留其他页面已取得的结果，记录 `ocrUnavailable`，让未完成的页在下次读取时重试。旧版本扫描书也在读取正文时补识别，保持原 ID 和已有页的位置。同一进程同时打开、索引同一本旧书时，共用一次补识别任务。其他平台走 PDF 原生文字提取路径，扫描图像仍可翻阅。

### 3. 先写齐草稿，再让书架看见它

`publish()` 在 `library/documents/` 下创建 `.import-*` 临时目录，同时写入下面三个文件。全部写好后，在书架写入队列中用一次 `rename` 把目录改为版本 ID。并发导入碰到相同目标时读取已发布的元数据。正常返回或抛错后清理本次草稿；书架枚举只接受完整的 64 位十六进制目录名。这样，写到一半的书不会出现在资料卡列表里。这个保证限于本地资料目录的可见性。 [书架实现](../src/main/library.js)

```text
<userData>/library/documents/67147fea…/
  info.json     书架卡片信息：id、kind、title、filename、pageCount、importedAt
  body.json     规范化正文：本例为 pages、ocrPages
  original      导入文件的原始字节，保留版式、图片、表格
```

主进程用 Electron 的 `app.getPath('userData')` 决定根路径。书架列表只加载元数据与阅读状态。打开 PDF 时，`library.get(id)` 加载正文、原件和上次位置；检索或归档通常调用 `library.text(id)`，只取元数据和正文。读者翻到第 2 页，位置另外写入 `library/reading-state.json`；本例重新创建书架对象后读回了 `page: 2, scroll: 90`。该文件还记录当前资料、各书进度、选区文本、标星和 PDF 缩放。滚动保存有 90 毫秒防抖，主进程序列化更新并以临时文件改名替换。 [读取与进度保存](../src/main/library.js) · [阅读位置采集](../src/renderer/shelf.js)

### TXT 和网页从哪里汇入？

| 来源 | 正文怎样产生 | 去重依据与本地留存 |
| --- | --- | --- |
| TXT | 有 UTF-16 BOM 时按字节序解码，其余先试严格 UTF-8，再试 GB18030；拒绝空白或含 NUL 的文本 | 按格式和原始字节去重，保存 `original`、正文 `text`、`encoding` 和元数据。相同文字使用不同编码可能产生两个版本 |
| 公开网页 | 校验公开 URL、重定向和下载大小；普通网页用 Readability，微信和 X 长文走专用正文容器；清理 HTML，保留可读文本，部分图片内嵌 | 格式为 `web`；版本数据取 `JSON.stringify([finalUrl, body.text 或回退 body.html])`。保留请求来源、最终地址、提取后的正文与 HTML，不创建 `original` |
| 需要验证的微信公众号文章 | 在专用窗口完成访问验证后，从真实文章页面取内容，再交给相同的清理和 `addArticle()` | 沿用相同版本规则；验证页本身不入书架 |

有模型配置时，网页入口可请求模型调用限定工具 `extract_web_article`。URL 来自读者刚提交的链接，下载和解析由程序完成。模型暂不可用时仍可走本地提取。PDF/TXT 入库无需调用语言模型。 [网页导入](../src/main/web-import.js) · [微信窗口](../src/main/wechat-window.js) · [统一发布入口](../src/main/library.js)

## 三、已经能读的书，怎样变得可检索？

**原件回答“这页长什么样”，索引回答“哪段文字可能回答问题”。** 主进程的 `indexNew()` 等书架发布成功，再对新版本触发后台 `shelf.refresh()`。它不等待章节和向量全部就绪才返回导入结果。应用启动时也会刷新。索引文件是 `<userData>/indexes/shelf.sqlite3`。 [启动和导入后的调度](../src/main/index.js) · [索引、检索与数据库表](../src/main/shelf-search.js)

1. **先能搜词。** 所有资料先按最多 700 个 JavaScript 字符串单位切片，每次前进 550，给相邻片段留出重叠。PDF 在页内切，TXT/网页在正文内切。片段进入 `snippets`，词项进入 SQLite 的全文检索表 `keywords`（FTS5）。连续中文拆成相邻双字，如“阅读器”得到“阅读”“读器”。
2. **再给 PDF 补章节和精确位置。** 优先读 PDF 书签并解析目标页。缺少书签时识别独立标题行；标题不足两个，则按每 12 页组成一段。本例得到“第 1–3 页”。结构化片段受页和可确定的章节边界约束，每片最多 850 个字符串单位，尽量在句末或换行处分开。表 `book_sections` 存父子关系，`snippets` 存页码、原文、页内起止偏移和前后文。 [章节与切片算法](../src/main/book-structure.js)
3. **切换到完整的新索引。** `documents.active_generation` 指向当前可查询的代次。后台在一次事务里写新章节和片段、切换指针、清理旧代次、标记任务 `ready`；中途失败回滚，旧代次仍可用。这里变的是同一份书的检索结构，资料版本 ID 保持稳定。
4. **有条件时补语义检索。** 本机 Ollama 有 `bge-m3:latest` 时，每批最多 24 段，把标题、章节路径与正文转成 1,024 维的归一化向量，写入 `snippets.vector`。搜索时分别按 BM25 关键词得分和向量相似度排名，再按名次合并。模型摘要标识（digest）改变会触发正文向量重建。服务离线时继续按词检索。

看一条本例的实际返回值。模拟 Ollama 不可用并等待 PDF 章节索引就绪后，书架有 **2 条正文片段、0 条向量**。搜索 `Existing native text` 得到下列字段（节选）：

```json
{
  "document": "67147feaa2608d2cce63f4ed1866ee5c75266d96d9f54113d6058d49702c688e",
  "page": 2,
  "sectionPath": "第 1–3 页",
  "sourceStart": 0,
  "sourceEnd": 21,
  "text": "Existing native text."
}
```

可以用 `body.pages[page - 1].slice(sourceStart, sourceEnd) === text` 核对证据。偏移按 JavaScript UTF-16 字符串计算，右端不包含在内。这里的起止值定位**提取正文里的字符**；上一节的 OCR 矩形定位**读者屏幕上的文字**。打开引用时，渲染器会处理排版空白和字形差异，用引文和前后文匹配可见位置；无法唯一定位结构化引文时，显示保存的摘录。 [原文跳转](../src/renderer/shelf.js) · [引文与屏幕文字匹配](../src/renderer/reading-marks.js)

## 四、读者提问时，Agent 实际做什么？

在本应用里，Agent 是围绕模型的一段控制程序。它要决定本轮允许查什么，给模型组织输入，校验模型提出的工具参数，执行检索，再把回答和出处写回会话。**RAG**（检索增强生成）就是其中的“先找原文，再把原文交给模型回答”。模型可以提出查书请求；数据库查询、引用编号、文件写入都由应用执行。 [讨论编排](../src/main/discussion.js) · [模型适配](../src/main/llm.ts)

### 用第 2 页的一句提问走完一轮

假设读者在示例 PDF 的整书讨论里问“请找出 Existing native text 所在的页”。以下是按代码推演的问答过程；上一节的页码和证据是实测值。

1. **先保存问题。** 主进程创建或复用绑定该书版本的会话，生成新的轮次 UUID，写入 `question`、空 `reply`、空 `sources`、`state: streaming`。整书会话的锚点是 `scope: document`。从圈选发起则记录选区文字、页码、滚动位置及可用的 `start/end`。单纯点「标记」也能保存一个带 `highlighted` 的锚点，此时可以没有问答轮次。
2. **选检索范围。** 普通整书 PDF 定位题可直接执行 `shelf.searchBook()`。每个子问题保留最多两项来源。本例得到第 2 页的引文，程序给它编号，再把问题和编号证据交给模型。回答里的 `[1]` 只在当前轮内有意义；真正持久的出处是该轮 `sources` 里的资料 ID、页码、文字和位置。
3. **读流、保存、再显示。** 模型请求走配置的 OpenAI 兼容 `/chat/completions`。SSE（服务器发送事件）可能把一个汉字或一次工具调用拆成几段，适配层先解码、拼接，再产生文字增量或完整工具调用。正常流式分支把新文字加到本轮回复，更新会话文件后再通知窗口；弱命中定位题的首答会先缓冲，判断是否补查后再发布。 [流解析](../src/main/stream.ts) · [模型事件与工具调用](../src/main/llm.ts)
4. **结束后可回看。** 成功的轮次记为 `complete`。取消或失败分别保存为 `cancelled`、`failed`。重启发现旧轮仍为 `streaming` 时改为 `interrupted`，保留已写入的部分。重试产生带 `retryOf` 的新轮次。文件路径是 `<userData>/discussions/<会话 UUID>.json`，同一会话的更新排队，每次写临时文件再改名。 [讨论存储](../src/main/discussion-store.js)

### 同一个入口，问题会改变哪些工具可用？

| 提问方式 | 代码选择的路径 |
| --- | --- |
| “仅根据选区解释这句话” | 使用圈选文字，不查其他资料，也不带入旧对话 |
| “对照前后两章，各给一处依据” | 能识别为两项时分别取证并检查两组引用，漏引的一侧单独补答；其他跨章题可让模型调用 `search_current_book`，一次最多 4 个子查询，可带章节提示 |
| 用口语描述一个书中术语 | 先查原文。候选弱时可借用已生成的章节知识点定位，再返回原文；直接定位的首答缺少有效依据时，可用 `rewrite_book_queries` 改写查询，找到新原文再答 |
| “梳理整本书的主线” | 整书讨论中按可用章节组织上下文，记录已提炼与缺失章节。当前实现最多为前 20 个章节单元各取两处不同页的原文，输出应说明覆盖缺口 |
| “用其他书或我的项目笔记核查这项说法” | `search_reading_library` 可以查其他书架资料、项目索引或两者。跨书检索排除当前书。项目检索通过 Python 调用 dev-brain 的独立索引，返回固定 GitHub 版本的路径、摘录和位置；检索不可用时附原因 |

工具调用经过名称和 TypeBox 参数校验。跨资料工具结果用 `toolCallId` 对回模型发出的调用；书内分组检索可将已编号证据重新组装成一次禁用工具的作答请求。一般讨论至多带入最近 8 轮已完成对话且会截短。缺少直接证据时，程序给模型的指令是说明缺口。编号有效、原文可定位，都不能单独证明模型的解释正确，读者可点引用核对。 [讨论路由和工具契约](../src/main/discussion.js) · [项目检索](../src/main/project-search.js) · [项目证据定位](../src/main/dev-brain-search.py)

若想先看一个更小的工具调用实例，读「模型试用」的 `count_text`：模型发出调用，主进程校验参数并执行，再把结果交回模型生成最后一条回复。这条教学入口与书籍讨论分别编排。 [最小工具循环](../src/main/reading-request.ts) · [工具定义](../src/main/tools.ts)

### 章节提炼如何复用，哪些数据会发给模型？

章节提炼是用户在已完成章节索引的 PDF 上发起的可选操作。应用把章节原文按每批最多 12,000 个字符串单位分组并给片段编号，向配置的模型索取含 `summary`、`points`、`refs` 的 JSON。代码校验每条引用属于此次输入，并在处理章节前核对片段与页正文一致。长章先分批提取，再每组最多四份逐层合并。最终最多保留 5 条摘要和 8 条知识点，各条可沿引用回到原文。 [章节任务与输出校验](../src/main/chapter-study.js)

任务、已完成批次、合并检查点、结果和错误保存在 `indexes/chapter-study.sqlite3`。缓存键包括提炼实现版本、服务地址与模型名、资料版本、章节路径和原文片段。重启后原先排队或运行的任务转为暂停，再次启动可复用检查点。一般定位题优先查原文，已有摘要在弱命中或整书概览时发挥作用。

**数据边界。** 本地 PDF 解析、macOS OCR 和关键词索引在本机完成。向量化把片段送往本机 Ollama；问答把问题、所选上下文和证据发往用户配置的模型端点，章节提炼会分批发送所选章节原文，归档提炼会发送授权讨论的内容。GitHub 同步是单独的开关。模型配置由主进程用 Electron `safeStorage` 加密保存为 `model-settings.enc`，设置界面只取得配置状态。 [模型设置](../src/main/model-settings.ts) · [提炼输入](../src/main/archive-agent.js)

## 五、从本地书架到 GitHub，哪一步算真正存好了？

### 全文、逐轮讨论、观点分别怎样触发

启用「资料与讨论同步」时，应用先检查当前私有知识库，再为现有书架资料和符合条件的历史轮次补任务。之后导入新书或结束一轮讨论，会按相同规则入队。普通全文同步不需要模型生成摘要。读者另行同意观点提炼时，应用才按提议的 `through` 轮次截取会话，冻结这个选区和从首轮到该轮的内容。后续追问属于新的范围。 [触发与授权](../src/main/discussion.js) · [队列和恢复](../src/main/archive-sync.js)

| 任务 | 去重键的主要输入 | 写到知识库的内容 |
| --- | --- | --- |
| `document` | 任务类型、当前目录布局、资料版本 ID | 资料说明、全文。TXT 另存原始编码的字节；PDF 全文按页加标题，PDF 二进制保存在本机 |
| `discussion` | 任务类型、会话 ID、轮次 ID | 每个结束且有问题的轮次单独写一份 Markdown，包括提问、回复状态、选区和来源。部分回复也带状态保存 |
| `archive` | 任务类型、布局、会话 ID、提议截止轮次 ID | 冻结的完整问答记录和一份提炼观点，两者互链并链接到资料。较长讨论先分段提炼，生成的观点先缓存进任务，再发布 |

任务主键对上述输入序列化后做 SHA-256，插入时使用 `INSERT OR IGNORE`。重复点击、重复导入或重启补队列，都会命中既有任务。模型发出的 `offer_archive` 只触发提议；应用用用户批准的快照排队，决定实际写入的文件和路径。 [提议与提炼模型](../src/main/archive-agent.js) · [文件格式](../src/main/archive-format.js)

本例在本地实测生成了以下前两个归档路径。讨论和观点列出发生相应操作后使用的路径模板：

```text
LionelHao/dev-brain
└── 20-Areas/
    ├── 阅读/书籍/scanned-table-67147feaa260/
    │   ├── 资料.md
    │   ├── 全文.txt
    │   └── 讨论/
    │       ├── <会话 UUID>/第0001轮.md
    │       └── 阅读讨论-<归档任务 ID 前 16 位>.md
    └── 观点/<观点标题>-<同一段 16 位 ID>.md
```

例如这份 PDF 的 `全文.txt` 按顺序含 `## 第 1 页`、`## 第 2 页`、`## 第 3 页`，第 2 页下方是 `Existing native text.`。个人知识库因此可以搜索和链接到这份文字；需要看表格原貌时，本机读者打开 `original`。待存文本超过 3 MiB 时，格式化层按 1 MiB 切为有序的 `.part` 文件，`index.json` 记录顺序、总字节数和整份内容的 SHA-256；大型 Markdown 另保留原路径的入口文件。 [归档与分片实现](../src/main/archive-format.js)

### 为什么提交请求成功后还要再读一次？

`<userData>/sync/queue.sqlite3` 的 `settings` 表存开关，`jobs` 表存任务 ID、种类、资料版本、载荷、状态、错误和回执。一个工作器顺序取任务。状态通常从 `queued` 变为 `working`，随后进入 `published`、`review` 或 `failed`。重启将残留的 `working` 放回队列；失败和待合入任务可以从同步面板重试核对。

1. 发布器通过本机已授权的 `gh` 核对私有仓库、主分支、写权限，按同一提交 SHA 读取文件树以及规则、标签文件的标识。发布前检查目标路径和常见凭据特征。
2. 对每份待写文件计算 Git blob SHA，逐路径比对。路径与内容相同可复用；同名内容不同会保留远端修改并报告失败。小批次通过带 `expectedHeadOid` 的 GraphQL 提交；总量大于 2 MiB 时先上传 blob、组树、建提交，再以非强制方式快进分支。这是提交传输阈值，与上述 3 MiB 单文件分片阈值各管一件事。
3. 主分支受保护时建立固定任务分支和草稿 PR，状态为 `review`。合入后需再核对。分支头冲突允许重新读取并重放一次。
4. 回读主分支，检查提交已经包含在当前历史内、目标文件的 Git blob SHA 匹配、引用路径存在。校验通过，写下 `published` 和含提交、文件链接的回执。网络中断后重试，程序能识别已经在远端的同内容文件，已生成的观点也可复用。 [GitHub 发布与回读](../src/main/github-publisher.js)

**删除也分对象。** 移除书架资料会清理本地副本、进度和相应索引，并受进行中的同步或待完成的授权归档约束。用户自己选入的原文件仍在原处。删除讨论则先登记删除任务，再清本地会话，按该会话范围处理远端逐轮记录、归档和观点；受保护分支仍须等待合入。远端旧提交可以保留历史。 [书架删除](../src/main/library.js) · [删除队列](../src/main/archive-sync.js) · [按范围匹配远端文件](../src/main/archive-format.js)

## 六、按症状查到对应的存储层

| 观察到的现象 | 首先看哪里 | 如何解释 |
| --- | --- | --- |
| 导入后能看到书，重名文件却没有新增资料卡 | `library/documents/<id>/info.json` 与导入返回的 `duplicate` | 文件内容相同会复用同一版本；书名不决定身份 |
| PDF 能翻页，某页却搜不到 | 该版本 `body.json` 的 `pages[n-1]`、`ocrPages[n]`、`ocrUnavailable` | 先确认该页是否取得文字，再查索引；图片页可能没有可索引字符 |
| 有全文但章节尚未出现，或只有关键词结果 | `indexes/shelf.sqlite3` 的 `book_index_jobs`，以及 `shelf.status()` 的 `books`、`total`、`indexed`、`mode` | 章节、向量分别后台处理。向量数为零时，关键词检索仍可返回带页码的证据 |
| 章节提炼中断，重开后显示暂停 | `indexes/chapter-study.sqlite3` 的 `chapter_study.state/checkpoint` | 再启动这一章，按当前书、模型和原文重新确认任务键，复用已完成批次 |
| 回答里引错页，或点击后只看到摘录 | `discussions/<id>.json` 中该轮的 `reply`、`sources` 和书内检索时的 `bookLookups` | 依次核对回答编号、候选页、页内切片和屏幕文本；可区分检索偏差、模型漏引和页面定位歧义 |
| 在书架读得到观点，GitHub 主分支暂时找不到 | `sync/queue.sqlite3` 的 `jobs.status/error/receipt` | 观点生成后已缓存在本地任务；还可能等待重试或 PR 合入，以回执判断是否已发布 |

`indexes/dev-brain.sqlite3` 供查询已有项目笔记，与书架索引独立。索引类数据可以从各自来源重新生成；阅读进度、用户会话和授权快照记录了用户行为，无法仅凭 PDF 重建。调试时先确认正在看的文件属于哪一类。 [存储路径装配](../src/main/index.js)

## 七、动手验证：在临时书架里存一次，再读出来

在项目根目录运行。按仓库要求使用 Node.js 22.13 或更新版本；新检出仓库先执行 `npm ci`。这个实验直接调用应用使用的书架模块，无需启动桌面、配置 API 密钥或连接 GitHub。所有写入都在新建的临时目录里。 [启动说明](../README.md)

```sh
node --experimental-strip-types --input-type=module <<'NODE'
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createLibrary } from './src/main/library.js';
import { documentArchive } from './src/main/archive-format.js';

const root = await mkdtemp(join(tmpdir(), 'reading-walkthrough-'));
try {
  const book = resolve('tests/fixtures/scanned-table.pdf');
  const library = createLibrary(root);
  const { item, duplicate } = await library.addFile(book);
  console.log('首次导入', item.id, duplicate);
  console.log('磁盘文件', await readdir(join(root, 'documents', item.id)));
  console.log('再次导入', (await library.addFile(book)).duplicate);

  await library.saveLocation(item.id, { page: 2, scroll: 90 });
  const reopened = createLibrary(root);
  const { body, location } = await reopened.get(item.id);
  console.log('恢复到第几页', location.page);
  console.log('该页正文', body.pages[location.page - 1]);

  const archive = await documentArchive(reopened, item.id);
  console.log('待同步文件', archive.files.map(file => file.path));
} finally {
  await rm(root, { recursive: true, force: true });
}
NODE
```

**预期观察**　首次导入打印本例的 64 位 ID 和 `false`；目录含 `body.json`、`info.json`、`original`；再次导入打印 `true`；重新打开恢复到第 2 页并读到 `Existing native text.`；最后列出 `资料.md` 与 `全文.txt` 的目标路径。最后一步只在内存里构造归档文件。

要看后半条链路，可在同一目录运行现有测试：

```sh
node --experimental-strip-types --test tests/*.test.js
```

| 想验证哪项行为 | 先读哪个用例文件 |
| --- | --- |
| 原件、OCR 坐标和进度经重开仍可用 | [书架与扫描书测试](../tests/library.test.js) |
| 无向量也能搜章节、偏移能切回原文 | [书籍检索测试](../tests/book-search.test.js) |
| 章节暂停后续跑、无效出处被拦截 | [章节提炼测试](../tests/chapter-study.test.js) |
| 限定选区、分组取证、漏引补答、中断恢复 | [讨论测试](../tests/discussion.test.js) |
| 授权截止轮次、去重、失败重试和保护分支回读 | [归档测试](../tests/archive.test.js) |

**验证范围**　编写时在 macOS 用上述样本实际完成了导入、重复导入、重开恢复、OCR、无向量的本书检索和本地归档文件生成。讨论和远端发布按源码与自动化测试核对，测试中使用受控的模型或发布接口；本次没有向真实模型提交这本书，也没有向私有仓库写入演示内容。
