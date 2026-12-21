# 086 · 离线评审走查

2026-12-20，在 Mac 本机用 Chrome 159.0.8154.108 走查[交互稿](../../docs/design/mobile-prototype.html)与内嵌素材的单文件导出。[查看图文说明](../../docs/design/mobile-interaction.md)。以下只记录原型表现。方案随后获确认，客户端结果见[087 验收](../087-universal-reader/acceptance.md)。

- AC-1 通过。检查[并排视图](../../docs/design/mobile-preview/intro.png)、[手机](../../docs/design/mobile-preview/phone.png)及[平板竖屏与分屏](../../docs/design/mobile-preview/ipad.png)。从平板缩略图选第六页，在横屏、竖屏、窄分屏间切换，定位字符始终在当前幅。另查 320 × 568 至 1440 × 955 六种浏览窗口下八个场景的关键控件宽度与外框边界。
- AC-2 通过。[三列与五列书架](../../docs/design/mobile-preview/shelf.png)使用 12 个样例，含 10 张桌面底图、一张网页横图及一张 PDF 首页。核对搜索零结果与恢复、分类、星标、排序、进书、返回和接读。两份资料可试读，其余仅供浏览封面与详情。
- AC-3 通过。[多页定位](../../docs/design/mobile-preview/pages.png)、目录、进度首尾、点页边、模拟触摸滑动、反向、短拖取消、动效切换及模拟减弱动态效果均已试过。四种画面宽度各测 15、默认及 29 像素字号，每组检查 3,812 个样文字符的页内位置，未见越界。初测从标注上起手横滑未翻页，区分轻触与横移后已复测通过。[PDF 示意](../../docs/design/mobile-preview/pdf.png)用四张原创矢量样页验证缩放、原页切换与第 2 页摘录返回。
- AC-4 通过。实际拖选、[页尾续选](../../docs/design/mobile-preview/select.png)、取消、跨页合为一份摘录、打开标注、[并排与底部讨论](../../docs/design/mobile-preview/chat.png)、展开、放大摘录、保留输入、下拉收起和返回原文均已试验。页尾菜单已移至正文下方。续选终点用预设句末示意，未复现原生拖动手柄。
- AC-5 通过。分别试过[选择已有目录与只读本机](../../docs/design/mobile-preview/cloud.png)，模拟发送和刷新还原。单文件版走查未观察到额外文件请求、外部请求或真实模型调用。九页 PDF 已逐页渲染检查。

## 范围与仓库检查

独立临时目录按锁文件运行 npm ci --offline，保留工作区依赖。npm run check 通过 1,025 个测试和 36 个离线场景。规格编号检查和 git diff --check 通过。未修改应用、共享检索、运行资源或同步协议，无安装包替换、删除、上传或发布。

只在桌面浏览器模拟交互，未测 Safari、原生 iOS、真机手势和键盘、真实 PDF 引擎、设备接入或多设备同步。样章及水彩取自[既有试读稿](../../docs/design/spread-prototype.html)，样册使用[小园记原创矢量稿](../../docs/design/mobile-preview/garden.svg)。
