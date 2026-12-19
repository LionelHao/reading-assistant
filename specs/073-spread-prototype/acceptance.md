# 073 双页预览原型验收

2026-12-17 · Mac 本机 Chrome 159.0.8154.107 无头浏览器 · [交互稿](../../docs/design/spread-prototype.html) · [试读说明](../../docs/design/spread-interaction.md)

- AC-1 通过。[图文书籍](../../docs/design/spread-preview/book.png)和[写作文稿](../../docs/design/spread-preview/writing.png)均能连续翻页。分别翻到不同位置，切回各自原处。目录实跳第三章，进度条跳首尾，末页不越界。
- AC-2 通过。点击、方向键、模拟横向滚轮事件、触摸横扫和鼠标拖动均已试验。连续滚轮事件只翻一幅，纵向滚动不翻页。短拖 38 像素回弹，长拖 360 像素完成。纸页正反面及前后翻转已逐帧抽看。无动效和浏览器模拟系统减弱动态效果均直接切换。[动效对照](../../docs/design/spread-preview/motion.mp4)按原型的时序采帧，1440 × 960，60 帧/秒，共 757 帧。未测物理触控板手感和设备实时帧率。
- AC-3 通过。两份样稿分别在 1440 × 960、1140 × 790、1024 × 768、900 × 740、640 × 460 和 390 × 844 下遍历每一幅。按正文及小节标题的字符矩形检查先后、出现次数和裁切边界。第一次在 390 宽发现页边按钮移位后书页宽度归零，固定书页所在网格列后复测 12 组均无漏字、重复或越界。另测切换字体、字号、行距、单双页、奇数末页、[讨论收窄后恢复原句](../../docs/design/spread-preview/narrowpanel.png)。窗口宽度 320 至 1440 的十组切换中原定位字符仍在当前幅。
- AC-4 通过。实际拖选「我第一次见到」打开摘录，点两份样稿的已有划线，验证讨论展开、折叠、关闭、两稿输入隔离。改稿取消、空稿拦截、修改预览、单换行标题、模拟输入法组词期间的 Esc、编辑时背景焦点隔离和刷新还原均通过。无浏览器脚本错误、非本地请求或真实模型调用。未测试真实文稿、完整 Markdown、Electron、Safari、PDF 或手机应用。

## 同样字号下每屏能看多少正文

同一份原型，1440 × 960，宋体 20 px，行高 1.83。按可见段落字符统计，含标点，去掉标题、插图和版面不满的首尾两屏。每组取中间所有屏的平均值，四舍五入。仅反映这两份样稿与这组窗口设置。

| 样稿 | 单页每屏 | 双页每屏 | 单页各屏计数，含首尾 | 双页各屏计数，含首尾 |
| --- | ---: | ---: | --- | --- |
| 海风里的信 | 405 | 654 | 146、410、410、354、480、337、443、347、457、408 | 494、638、680、680、617、683 |
| 写文章需要多少读者 | 370 | 659 | 337、340、368、369、366、394、382、64 | 626、636、643、699、16 |

## 范围与检查

规格一致性在写原型前已通过。按锁文件在独立临时目录执行 npm ci，保留原工作区依赖。npm run check 通过 949 个测试和 36 个离线场景。git diff --check 通过。交付为本地评审文件，无正式程序构建、安装包替换、删除或发布。

## 插图来源

内置 imagegen 生成原创水彩，以 WebP 封装为[海岬灯塔](../../docs/design/spread-preview/coast.webp)。生成使用以下文字提示，没有传入书籍文件或截图。

> Use case: illustration-story. Create a beautiful original traditional watercolor and fine pen travel-journal vignette printed on pure white paper, a single illustration for the opening of a literary essay. Wide landscape 2.2:1 aspect. A tall, slender white lighthouse with a small vermilion red lantern roof and a tiny cream red-roofed keeper's cottage on a rugged sunlit rocky promontory rising from the right, a few windswept dark pine trees, deep green low plants and ochre grass. Farther left, a small wooden fishing boat in a luminous blue-green sea, soft distant blue headlands fading into the mist, three soaring gulls, soft clouds, white surf on rocks. View across the water. Lighthouse stands just right of center, clear and recognizable in a small print. An airy and poetic southern Chinese coastal morning, skilled loose wet-on-wet watercolor, lively dry brush, subtle thin dark brown ink contours, granulated pigments, visible unpainted white highlights. Rich ultramarine, sea turquoise, sage and pine greens, small warm touches of terracotta. The whole painting has naturally irregular brushy white edges on all four sides fading into the pure white page, very narrow empty margins. No box, no hard rectangular crop. Standalone artwork only. No text, no calligraphy, no signature, no stamp, no borders, no book mockup, no shadows.
