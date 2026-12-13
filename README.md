# dsh-go · WorkBuddy 自动关联启动

给 dsh-go 手机 App 写的一个本地插件：**打开 dsh-go 时，自动把手机上的 WorkBuddy 控制器拉起来**，让 dsh-go 走本机面板代理时积分和模型请求都正常。

> dsh-go 通过 `http://127.0.0.1:7863/v1` 使用 WorkBuddy 账号池的积分；控制器没在跑，积分就读不到、请求也会失败。这个插件补上了这一步。

## 做了什么

| 时机 | 行为 |
|---|---|
| 引擎启动 | 面板通着：跳过（约 0.3 秒完成，不重复开）；没通：**在「不打扰后台屏」里打开 WorkBuddy**，dsh-go 全程不丢前台 |
| 关联成功 | 输入框上方小字显示「已关联 WorkBuddy · 可对话」8 秒，然后回到积分显示 |
| 对话进行中 | 面板掉线会自动补救（限频 60 秒一次） |
| 常驻显示 | 输入框上方显示「余 3,942 · 本次 12」；每轮回复后在回合脚注显示本轮消耗 |
| 手动 | 积分面板里可「启动控制器」「关闭/开启自动打开」 |
| 排障 | 每次启动的每一段耗时都写进日志 |

## 前提

- dsh-go Android 版，**本机引擎**（远程主机不适用，插件装在本机才有用）
- App 里打开**手机操控**（无障碍）
- 想要「不抢前台」需要开启**不打扰模式**（Android 14+，Shizuku / Root / 自连 ADB 任一；保持亮屏解锁）
  - 没开也能用：会退回「前台打开 + 按返回键」，代价是 dsh-go 会闪一下后台，可能触发 App 的「对话同步中断 / 重新同步」
- 模型的 provider `baseURL` 指向 WorkBuddy 面板（`http://127.0.0.1:7863/v1`）

## 安装

复制到插件目录并注册（在手机的 Ubuntu 环境里执行）：

```sh
P="${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-workbuddy-credits"
cp -r package "$P"
dsh plugin --profile web add "$P"
```

然后到 App 的引擎页**重启引擎**（插件的 `lib/` 改动只在引擎启动时加载）。

卸载：

```sh
dsh plugin --profile web remove local-workbuddy-credits
rm -rf "${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-workbuddy-credits"
```

## 配置

运行时配置写在插件目录的 `config.json`（面板里的开关也会改它）：

```json
{
  "openOnBoot": true,        // 引擎启动时自动打开
  "backgroundOpen": true,    // 优先用不打扰后台屏
  "returnAfterOpen": true    // 前台打开时，按返回键把界面还给 dsh-go
}
```

## 日志

`$DSH_HOME/dsh-app/workbuddy-autostart.log`，形如：

```
boot: v0.3.1 · panel down · openOnBoot on
boot: bg-open sent in 1905ms · 已在后台屏打开 …
boot: controller ready in 3049ms
```

出问题先看这份日志：`refused` 一般是手机操控被别的会话占着或被「任务中断」挡下；`background screen did not serve the panel` 是不打扰模式里面板没起服务，会自动退回前台再试一次。

## 原理与已知限制

见 [docs/how-it-works.md](docs/how-it-works.md)。要点：插件直接连 App 的手机桥接（抽象 unix socket + token），按 MCP 协议调用 `open`，并严格遵守 `dsh-go/phone-caller` / `dsh-go/phone-run-end` 生命周期——**少了 run-end 会在 App 里留下「上次任务中断」，之后所有手机操作都会被拒**。

> ⚠️ 用的是 dsh-go 的内部桥接协议，App 升级有可能改变；只支持 Android / 本机引擎。

## 许可

MIT
