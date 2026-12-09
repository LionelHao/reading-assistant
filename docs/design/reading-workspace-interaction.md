# 阅读助理界面与交互稿

[打开可点击交互稿](reading-workspace-prototype.html)

适用于本机 macOS 版阅读助理。默认呈现书架首页，选中资料后进入独立阅读页。交互稿用六份示例资料展示网页、TXT 和 PDF 三种类型。

## 首页 · 我的书架

- 顶栏提供「导入资料」与「设置」。首页主区横向使用整个窗口，展示已导入资料的数量、继续阅读入口和资料卡片。
- 卡片显示封面、资料名、类型和阅读状态。已有封面随资料展示，其余按资料类型生成默认封面。PDF 显示读到的页码，网页和 TXT 显示阅读进度。新导入资料排到最前面。
- 「继续阅读」展示最近打开的资料与保存位置。点它或点相应卡片都从上次位置打开。书架可按全部、网页、TXT、PDF 筛选，也可按标题或作者搜索。返回首页恢复离开前的筛选、关键词和滚动位置。
- 每张资料卡右上角的「⋯」打开该资料的操作菜单，卡片其他区域仍进入阅读。点「标星」后，封面左上角显示星标，「已标星」筛选可集中查看。再次打开菜单可取消标星。标星状态保存在本机。
- 点「删除资料…」打开带书名的确认框，默认焦点在「取消」。确认后从书架移除本机资料及阅读位置，同时更新数量、筛选、侧栏和继续阅读入口。已经保存的对话保留为历史记录。知识库归档按原路径查看。交互稿的删除范围是示例书架，可尝试取消和确认两条路径。
- 书架为空时，主区显示「导入资料」入口。筛选或搜索无结果时，保留当前条件并显示无匹配状态。尚未开始阅读时，隐藏继续阅读区域。

## 阅读页 · 专注阅读

- 通过卡片或「继续阅读」进入阅读页。正文居中，页首显示标题与来源，默认收起左侧栏。网页和 TXT 保留可选文字及段落排版。有章节的资料提供「目录」，PDF 保留分页、输入页码跳转和页面缩放适配窗口。
- 顶栏左侧始终显示「返回书架」和「侧栏」。右侧显示适用于当前资料的目录或页码控件，以及「讨论」。正文可滚动，顶栏保持可用。
- 点「侧栏」从左侧临时覆盖正文边缘，宽度约 320 px。它显示全量资料列表并标记当前资料，也提供导入、知识库同步和设置。展开与收起时保持正文列宽、滚动位置和 PDF 页码。可点关闭按钮、遮罩或按 Esc 收起。
- 侧栏点另一份资料时保存当前进度，打开目标资料并收起侧栏。点当前资料只收起侧栏。点「← 书架」回到首页。
- 保存最近阅读资料与每份资料的位置。本次设计提议每次重新启动先回到首页，需要继续时点「继续阅读」。正式实现使用现有正文锚点、资料版本与 PDF 页码恢复位置。交互稿使用演示环境的本地浏览器存储。

## 选区讨论与原文标记

1. 圈选正文后，选区边缘显示一个对话气泡按钮。点气泡打开右侧选区讨论，自动带入引用的原文并聚焦输入框。
2. 发出第一条消息时保存讨论，原文对应的文字显示浅黄色底色与下划线。仅打开面板、取消或浏览时，选区仍是临时状态。
3. 点击已标记的原文打开该选区的完整历史，可继续提问，也可点「回到原文」定位。再次圈选完全相同的范围时继续原讨论。不同的范围各自保留历史，重叠部分点开后先显示相关讨论列表。
4. 顶栏「讨论」入口提供本书历史与全文讨论。标记和讨论随资料存储，切换资料或重启后可恢复。网页和 TXT 按原文范围定位，PDF 同时记录页码。正式接入时按资料版本和已有选区锚点回读。

## 导入、讨论与知识库

| 操作 | 从哪里进入 | 用户看到的反馈 |
| --- | --- | --- |
| 导入网页、TXT、PDF | 首页右上角或阅读页侧栏 | 网页链接和本地文件两个入口。本地文件可拖入或多选。首页导入后显示新卡片，阅读中导入后留在当前资料。导入过程显示状态，失败保留输入与重试入口。已有的登录或验证提示沿用当前应用的处理。 |
| 讨论 | 选区旁的气泡、已标记的原文或顶栏「讨论」 | 右侧展示引用、历史和输入框。正式应用继续提供流式回复、引文回读和授权归档。 |
| 知识库同步 | 阅读页侧栏中的「知识库同步」 | 显示固定仓库 LionelHao/dev-brain，资料进入 20-Areas/阅读/书籍/，观点进入 20-Areas/观点/。提供检查连接、启用或暂停文本同步，以及有待处理任务时的重试和状态。 |
| 授权归档 | 讨论内的归档操作 | 显示批准范围和集中观点目录。确认后才归档讨论和提炼观点。 |
| 设置 | 首页顶栏或阅读页侧栏 | 打开设置弹窗。当前模型配置等能力继续使用现有设置界面。 |

左侧栏、目录和讨论面板一次展开一个。窄窗口保持书架入口与讨论入口可见，首页按宽度自动换列，阅读页正文占满可用区域。弹窗支持键盘和 Esc，关闭面板后焦点回到相应入口。

## 验收路径

1. 打开交互稿，查看六份资料。切换网页、TXT、PDF 筛选，再搜索一个书名并清空搜索。
2. 点击「把注意力还给阅读」，确认进入正文且左栏关闭。滚动一段后展开侧栏，再点正文外侧遮罩收起，检查正文位置。
3. 从侧栏切换到「纸上的研究方法」，翻到第 2 页，再换回第一篇。确认切换后侧栏关闭，正文回到之前的位置。
4. 点击左上角「← 书架」。检查首页恢复，再点「继续阅读」。刷新交互稿也会先回首页，可继续之前的位置。
5. 在书架点任一资料的「⋯」，标星后切换到「已标星」。取消标星后检查筛选结果。用另一份示例资料试一次取消删除，再确认删除，检查书架和侧栏。
6. 打开「把注意力还给阅读」，点击已有黄色标记，读取示例讨论。再选另一句话，点选区旁气泡并试发一条问题。关闭面板后点新标记，核对原文和刚才的问题。刷新后从书架重新打开，检查标记与讨论仍可回读。
7. 从首页点「导入资料」，填入示例链接并导入。也可尝试输入 `https://example.invalid/article` 触发失败，再更正链接重试。

交互稿内的正文、模型回复、同步和设置都是演示内容。导入使用样例正文。评审通过后再将书架首页、阅读布局和侧栏接入 macOS 应用的真实资料和既有功能。

## 视觉素材

[继续阅读插图](../../src/renderer/assets/reading-hero.jpg) · [示例封面图集](../../src/renderer/assets/reading-covers.jpg)

<details>
<summary>ImageGen 生成提示词</summary>

Use case: illustration-story. Asset type: a wide calm editorial illustration at the right of a Chinese macOS reading-library desktop interface. Generate just the artwork, no UI, no typography, no text of any language, no numbers, no borders. A windswept evergreen at the lower right on a dark mossy ridge, distant receding mountain silhouettes, soft pale oval moon near the upper-right center and still ink-green lake, wide open lighter mist on the left. Hand-printed contemporary linocut and Japanese woodblock feel, very detailed natural fibrous paper grain, a beautifully simple landscape with visible texture. Restrained deep pine, eucalyptus, olive and warm pale sage, moody but light enough for an editorial workspace. Wide panoramic 3:2 full-bleed image. No book, no device, no foreground furniture.

Use case: illustration-story. Asset type: one artwork atlas for six small fictional editorial book cover backgrounds in a reading interface. Create a precise, edge-to-edge 3-column by 2-row grid on a 3:2 canvas, with six equal square panels and absolutely no gutter, white margins or borders. Six distinct editorial photographs and linocuts. Top left: dense misty pine in deep evergreen; top middle: a single mountain summit beneath terracotta evening sky; top right: pale parchment abstract butter-colored geometric stair forms in crisp sunlight; bottom left: blue-gray coastal cliffs over ink-dark water; bottom middle: warm olive tabletop with subtly textured woven paper and a single soft fern shadow; bottom right: smoky lavender ink hillside with a moon and grain. Make each panel polished and legible when cropped. Maintain a cohesive high-end printed literary book aesthetic, soft lighting, strong darkening in bottom half to accommodate off-white text later. NO TEXT whatsoever, NO letters, NO logos, NO numbers, NO frame, no photographed books. Artwork only.

</details>
