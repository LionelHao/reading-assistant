"""Local contrast retrieval. A pair is a suggestion to read, never a claim about a person."""
from dataclasses import dataclass
from itertools import combinations
import re
import unicodedata

QUOTED = re.compile(r'“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|《[^》]*》')
INDIRECT = re.compile(r"假如|假设|要是我|据说|转述|复述|讲过这件事|这个例子|书[中里]的我|主角|主人公|如果我")
DECISION = re.compile(
    r"我(?:们)?[^。！？]{0,9}(?:选择|决定|宁可|宁愿|同意|答应|允许|拒绝|不肯|不让|没让|不同意|坚持|反对|不愿|赞成|"
    r"投给|投了|投[他她票]|推荐|支持|否决|挑了|选了|还用|改用|放弃|保留|留下|撤下|撤回|舍不得|不敢|试着|试过|愿意|取下|换回|"
    r"划掉|取消|退选|放下|不再|依旧|照旧|才敢|退还|退掉|没买|不买|没去|说.{0,8}(?:吧|行|可以|不行|不成))")
CONTRAST = re.compile(r"但是|可是|却|偏偏|依然|仍|反而|倒是|尽管|虽然|还[用想要是]|不再|改为|才敢|才愿意")
CONDITION = re.compile(r"因为|所以|只要|只有|除非|否则|前提|如果|要是|条件|取决于|不然|为了")
TIME = re.compile(r"原来|当初|之前|以前|去年|明年|上个月|下个月|过去|现在|当年|接手|将来|从前|一直")
CHANGE = re.compile(r"新|旧|老的|改[成用换制]|换[了成]|取代|代替|以前|现在|从前|原先|后来|原来|过去")
RETENTION = re.compile(r"保留|复原|恢复|还原|看不见|看得见|留[住下底着]|再也|还在|原[件稿样版]|备份|撤[回销下]|"
                       r"还[能可]|不可逆|回不去|找不回|找回|丢失|没了|消失|失去|遮住|盖住|还没丢|留有|挽回|回到|退路|反悔")
ALTER = re.compile(r"修[复补改整]|改[写编动造]|剪[掉辑去]|删[去掉除]|换掉|盖[上住]|一盖|去掉|拿掉|裁掉|取下|重做|还原|复原|涂[抹改]|抹掉|擦掉|覆盖|关闭|撤回")
QUANTITY = re.compile(r"次数|频率|每[轮次天周月]|几次|[一二三四五六七八九十几0-9]+次|总数|数量|多少")
JUDGMENT = re.compile(r"算什么|合格|推荐|投|选|应该|标准|公平|资格|划掉|要求|评分|够不够|赞成|反对|不配|不够")
SPEECH = re.compile(r"原[文话句]|摘[录引]|引[述用]|转[述发]|刊[登发]|照抄|发布|公开|授权|许可|同意|记录|采访|转告|答应")
VIEW = re.compile(r"独立判断|先入为主|标准答案|自己判断|先[听看读]|解释不了|受.{0,6}影响")
INCENTIVE = re.compile(r"认可|名次|奖励|排名|外界评价|打分|榜单|动力|表扬|攀比|激励|掌声|没人看")


@dataclass(frozen=True)
class Frame:
    path: str
    session: str
    version: str
    date: str
    identity: str
    dimensions: frozenset
    strength: int


def frame(q):
    text = QUOTED.sub(" ", unicodedata.normalize("NFKC", q.text))
    if "我" not in text or INDIRECT.search(text):
        return None
    decision = bool(DECISION.search(re.sub(r"我[^。！？]{0,4}(?:以为|猜测|推测|怀疑)[^。！？]*", "", text)))
    contrast = bool(CONTRAST.search(text))
    condition = bool(CONDITION.search(text))
    changing = len(set(CHANGE.findall(text))) >= 2
    # Require combinations of observable features. A shared noun, a question
    # mark or a first-person pronoun cannot activate a comparison by itself.
    dimensions = set()
    if TIME.search(text) and changing and (contrast or re.search(r"对比|比较|跟.{1,12}比|同时|一起|两.{0,6}(?:都|一起|同时)|分别", text)):
        dimensions.add("comparison")
    if decision:
        if changing and contrast:
            dimensions.add("preference")
        if RETENTION.search(text):
            dimensions.add("consequence")
        if ALTER.search(text):
            dimensions.add("intervention")
        if QUANTITY.search(text) and JUDGMENT.search(text):
            dimensions.add("criterion")
        if SPEECH.search(text) and (condition or len(QUOTED.findall(q.text)) >= 2):
            dimensions.add("context")
        if VIEW.search(text):
            dimensions.add("perspective")
        if INCENTIVE.search(text):
            dimensions.add("motivation")
    if not dimensions:
        return None
    identity = re.sub(r"\W+", "", text.casefold())
    strength = int(decision) + int(contrast) + int(condition)
    return Frame(q.path, q.session, q.version, q.created, identity, frozenset(dimensions), strength)


def comparisons(items):
    # Bound comparison work separately for each dimension. Scan all eligible
    # rows before limiting representatives, so rare conditions survive long histories.
    groups = {}
    for q in items:
        item = frame(q)
        if item:
            for dimension in sorted(item.dimensions):
                by_text = groups.setdefault(dimension, {})
                by_text.setdefault(item.identity, item)
    best = None
    for by_text in groups.values():
        rows = sorted(by_text.values(), key=lambda item: (-item.strength, item.date, item.identity))[:32]
        for a, b in combinations(rows, 2):
            if a.session == b.session:
                continue
            shared = a.dimensions & b.dimensions
            if shared == {"intervention"}:
                continue
            score = (len(shared), a.version != b.version, a.date[:4] != b.date[:4], a.strength + b.strength)
            if best is None or score > best[0]:
                best = score, a, b, shared
    if not best:
        return []
    _, a, b, shared = best
    result = sorted([a, b], key=lambda item: item.date)
    # An additional case needs an independent reason to compare. Prefer a
    # different condition in the same decision over a third generic statement.
    others = {c for name in shared for c in groups[name].values()
              if c.session not in (a.session, b.session) and c.identity not in (a.identity, b.identity)}
    if others:
        result.append(max(others, key=lambda c: (len(c.dimensions & shared), c.strength, c.date, c.identity)))
    return [c.path for c in result]
