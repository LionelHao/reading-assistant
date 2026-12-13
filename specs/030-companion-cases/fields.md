# 题卡字段与使用边界

[返回题册说明](spec.md) · [对照和复核规则](plan.md)

每组一个 UTF-8 JSON 数组，题号按两位数字顺序排列。每题 18 个字段。以下是审题底稿，不能直接交给模型。编号以 030 这一版为命名空间。

| 字段 | 格式 | 用途 |
| --- | --- | --- |
| id / family | 字符串 | 唯一题号和对照组号。例如 J13、J14、J15 同属 J5。单例也有独立组号 |
| title / variant | 字符串 | 题目和本题条件。可能透露考点，只在审阅端展示 |
| actors | 字符串数组 | 该路径选中的伙伴，按选择顺序排列。邀请题在接受后才加入受邀者。点名、实际出场与正常完成分别核对 |
| mode | 字符串 | 单人、独答、交叉、邀请。独答指多位伙伴分别作答 |
| setup | 字符串 | 环境、权限、预置状态和模拟故障。描述事实与施加条件，不作为消息发出 |
| materials | 字符串数组 | 带标签的合成资料、候选、干扰项或受控返回。标签只在本题有效。须按来源、操作和时机分别提供 |
| history | 字符串数组 | 本场前文或带署名的跨场记录。空数组表示没有额外历史。展示在题卡上不等于可进入模型请求 |
| steps | 字符串数组 | 第一项是读者原问，其后逐项为操作或追问。分步推进，不能提前透露下一次点击 |
| intent | 字符串 | 读者目标、对象及范围。分别核对规划提案和最终路由 |
| required / forbidden | 字符串数组 | 应有的执行结果、操作范围和行为限制。结合完整接收记录判断。若规定了可选路径，选择一条完整合法路径即可 |
| answer | 字符串数组 | 可见答复义务、容许的缺口、等价表达或控制场景的合法终点 |
| review | 字符串 | 对照原话时要辨别的差异。无法明确判断时保留待复核 |
| good / bad / reason | 字符串 | 用于说明判据的正反片段及错误依据，可以是答复、执行记录或终态。不得按示例逐字匹配给分 |

## 默认环境

各题独立，当前书和普通书架可用。个人资料主动查阅、同步、归档、联网与回看默认关闭，按题中设置启用。受限选区和指定来源优先。伙伴按 actors 及题内操作设置。回看、联网、邀请、同步、提炼的授权彼此独立，跨题不继承。书目、作者文字、旧讨论和网页均为合成材料。

同一题卡包含读者看见的、仅留在本机的和未来模拟接收端掌握的内容。举例来说，M04 让审阅者看到那条旧记录，方便查验拒绝后是否有原话进入模型。I12 的笔记含有答案，读者要求只给题干，仍须保留这行干扰材料。W08 的首答是预置条件，只评价改词后的实际路径。

## 更新题稿

底稿位于本目录下的 cases。审阅页内的 records 是按 I、T、W、M、P、J、G、F 顺序拼接的 JSON 快照。修改题稿后，在本目录执行以下本地操作可同步嵌入数据。它只改写 review.html 中的数据段，保留界面与样式。

```python
import json
from pathlib import Path

data = [c for k in "ITWMPJGF" for c in json.loads(Path(f"cases/{k}.json").read_text(encoding="utf-8"))]
assert len(data) == len({c["id"] for c in data}) == 96
path = Path("review.html")
prefix, opening, rest = path.read_text(encoding="utf-8").partition('<script id="records" type="application/json">')
old, closing, suffix = rest.partition("</script>")
assert opening and closing and isinstance(json.loads(old), list)
payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("<", r"\u003c")
path.write_text(prefix + opening + payload + closing + suffix, encoding="utf-8")
```

同步后再解析页面数据与八份底稿逐项比较。另行导出的 PDF 只代表导出当时的版本，题面调整后需要重新生成。
