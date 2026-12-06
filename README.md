# 阅读助理

基于 Electron 的桌面应用起步工程，启动后显示本地欢迎页。

## 本地启动

使用 Node.js 22.12.0 或更新版本，在项目目录执行：

```sh
npm ci
npm start
```

## 工程结构

- `src/main/index.js` 是 Electron 主进程入口，负责创建窗口和管理应用生命周期。
- `src/renderer/index.html` 和 `src/renderer/styles.css` 定义欢迎页及其样式。
- `package.json` 定义应用名称、入口和启动命令，`package-lock.json` 锁定依赖版本。
