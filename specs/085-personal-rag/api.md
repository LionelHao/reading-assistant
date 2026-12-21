# 个人检索 HTTP v1

这是检索接口，响应只含状态、目录或证据。选择的生成模型、密钥、选文、历史、文件和系统提示都不属于请求。新客户端应使用 [v1 的严格输入类型](../../src/main/application/personal-rag.ts)。请求体为 UTF-8 JSON，最多 16 KiB，禁止压缩、未知字段、路径和 URL 参数。GET 不带正文。不提供浏览器 CORS，拒绝带 Origin 的请求。所有路由需要唯一的 Authorization 头，包括健康检查。示例中所有 ID、版本、耗时、令牌占位符均为演示值。

```http
POST /v1/search HTTP/1.1
Host: reader.local:7843
Authorization: Bearer <设备令牌>
Content-Type: application/json

{
  "requestId": "ed6bf302-2ed2-48e6-9b75-e30d49ed8ca1",
  "query": "航标灯如何帮助夜航？",
  "scope": "current",
  "currentDocument": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "mode": "hybrid",
  "limit": 3
}
```

```json
{
  "version": 1,
  "requestId": "ed6bf302-2ed2-48e6-9b75-e30d49ed8ca1",
  "evidence": [
    {
      "id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "kind": "library",
      "document": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "version": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "indexVersion": "shelf-2-1",
      "title": "夜航",
      "text": "航标灯使用不同的闪光节奏。",
      "page": 2,
      "sourceStart": 0,
      "sourceEnd": 13,
      "sectionPath": "第一章 夜航",
      "method": "hybrid"
    }
  ],
  "indexedAt": "2026-12-20T10:00:00.000Z",
  "degraded": [],
  "elapsedMs": 58
}
```

## 端点和字段

| 路由 | 输入与成功结果 |
| --- | --- |
| GET /v1/health | 只表示监听进程可用。返回 `{"version":1,"state":"ok"}` |
| GET /v1/status | 返回 `{"version":1,"capabilities":["keyword","semantic","hybrid","deep","projects"],"state":"ready","indexedAt":"2026-12-20T10:00:00.000Z","elapsedMs":126}`。可能为 stale 或 unavailable。精排可用性按本机资产检测，首次推理仍可能失败 |
| GET /v1/collections | 设备可见的 books 数组仅含 id、kind、title，另有 projects 项目名数组、version、indexedAt、elapsedMs。目录中书籍可能仍在索引 |
| POST /v1/search | 请求 UUID、非空 query 和 scope 必填。无结果仍是 200，evidence 为空数组 |
| POST /v1/evidence/read | 使用新 requestId、上次返回的 id 和 version，返回单个 evidence 对象及 version、requestId、elapsedMs。不能指定文件、偏移或邻页 |
| POST /v1/cancel | 正文只含运行中的 requestId，按令牌隔离。取消确认包含 version、requestId 和 state 为 cancelled。原请求已断开则不再发送结果 |

- query 去首尾空白后 1 至 500 个 UTF-16 单位。请求 ID 使用 UUID，每个同时执行的请求唯一。资料 ID 和证据 ID 为 64 位小写十六进制。项目名使用实际目录段，不允许隐藏名、控制字符或路径分隔符。
- scope 为 current、other、shelf、projects、all。current 和 other 分别只查当前或只查当前以外书架，都要求 currentDocument。shelf 包含当前，projects 只查项目，all 请求两类。selection 留在手机，提交服务会拒绝。手机阅读讨论始终绑定 currentDocument，即使只问项目也需要授权发起提问的书。088 独立检索的书架、项目或全部无需当前书，指定书必须绑定。
- 可选 documents 为 1 至 128 个书目 ID，projects 为 1 至 64 个项目名，exclude 为至多 128 个书目 ID，数组内不能重复。用 projects 正向列表限定项目，排除时传剩余的允许项目。没有获准项目时不要请求该来源。指定和排除不得扩大权限，缺失指定项不得改成任意搜索。limit 为 1 至 7，默认 7。手机在预留本书选文时取 6。
- mode 默认 hybrid。keyword 仅词项，semantic 只要向量，hybrid 混合，deep 在书架混合基础上对至多 8 项精排。项目沿用工作资料混合排序，deep 不额外精排项目。返回 method 表示该来源实际分支，精排可为 deep 或 keyword+rerank，单候选无需精排。degraded 中的 model_unavailable、reranker_unavailable、index_stale 表示本次少用的能力或跳过的失效书目。纯语义缺模型时返回 503。
- PDF 的 page 从 1 起，sourceStart 与 sourceEnd 为页内 UTF-16 半开区间，sectionPath 可省略。TXT、网页采用正文 start 与 end，同为 UTF-16 半开区间。旧索引的重复文字不能唯一定位时保留摘录，不猜位置。书籍 version 是文档 ID，indexVersion 含结构格式与活动代次。证据标识另外绑定同步快照摘要。项目的 version 与 indexVersion 是 40 位固定 Git 提交。indexedAt 取书架数据库或 WAL 最近修改时间和项目 synced_at 的较新值，可为 null，不能代替版本判断。
- 项目证据示例如下。只返回相对路径、固定版本与位置，客户端不应自动请求这些链接。

```json
{
  "kind": "project",
  "id": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  "version": "dddddddddddddddddddddddddddddddddddddddd",
  "indexVersion": "dddddddddddddddddddddddddddddddddddddddd",
  "method": "keyword",
  "title": "Orbit",
  "path": "10-Projects/Orbit/Orbit.md",
  "locator": "L4-L4",
  "url": "https://github.com/LionelHao/dev-brain/blob/dddddddddddddddddddddddddddddddddddddddd/10-Projects/Orbit/Orbit.md#L4-L4",
  "text": "合成项目笔记。"
}
```

回读取自短期内存中的已披露材料，仍须再次通过设备、目录、正文和版本校验。同一进程最多保留 256 条、5 分钟，重启或提前淘汰后返回 404。手机用保存的文字回读历史，服务不会借旧 ID 获取新版正文。

```json
{
  "requestId": "7078f65a-1550-42cc-b05a-b358872f1d85",
  "id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "version": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

## 错误和预算

应用错误只返回稳定代码，例如 `{"version":1,"error":{"code":"index_stale"}}`。TLS 握手、报头和底层连接错误可能没有 JSON。手机不跟随重定向，超过 512 KiB 或请求 ID、类型和范围无法核实的响应不得装入模型。

| HTTP | code | 客户端动作 |
| --- | --- | --- |
| 400 / 413 | invalid_request / too_large | 检查类型、互斥参数、编码和体积 |
| 401 / 403 | unauthorized / forbidden | 核对密钥、设备与当前资料范围。停止本轮 |
| 404 | not_found | 路由、证据或待取消请求不存在 |
| 409 | conflict / index_stale | 并发 ID 冲突或目录、索引和原文版本不一致。等待更新 |
| 429 | busy / rate_limited | 等待下次主动提问，不自动重试 |
| 499 | cancelled | 结束流程，丢弃迟到输出 |
| 503 | unavailable / model_unavailable | 依赖、配置或模型不可用。确认状态或手动改策略 |
| 504 | timeout | 自动模式在权限仍有效时可用本地资料 |

每分钟每来源 IP 120 次、每设备 60 次，最多 16 个连接、2 个活动查询，超出直接返回繁忙。常规 15 秒，深度 48 秒，精排预算 35 秒。客户端状态 4 秒、常规 6 秒、深度 50 秒。连接中断触发服务端取消，CPU 同步阶段在下一次让出执行权时检查信号并丢弃超时结果。服务不重发生成请求。
