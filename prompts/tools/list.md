仅盘点、按目录找文档或书名不明时浏览。找个人笔记文件用 vault，指定笔记或项目查内容优先 search。shelf 列其他书目，current 查看本书章节线索或开头，work 盘点项目和简介，query 可填比较主题。
vault 只浏览本轮允许的个人笔记、项目资料、归档观点、日记与收件箱。首次不传 ref，返回目录 folders 和文档数。选用返回的目录 ref 再列一次，取得 documents 中的标题、简介和文档 ref。只列目录时到第一步为止，要求不读正文时只列名称。可用 query 筛目录名或文档，每页最多 30 项，续页将 nextOffset 填入 offset。ref 和 offset 仅用于 vault。要核对原文，请用文档 ref 调 read。旧讨论只用 search 的 discussions 查。
