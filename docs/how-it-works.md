# 原理

## 问题

dsh-go 的模型请求走本机 WorkBuddy 面板代理（`http://127.0.0.1:7863/v1`），积分也由同一个面板发放与统计。控制器 App 没在跑时：

- 面板端口不通 → 所有请求失败；
- 积分接口读不到 → 输入框上方的余额显示为 `--`。

所以「开 dsh-go 时把控制器拉起来」就是全部需求。

## 通道：dsh-go 手机桥接

App 每次启动引擎时会写下 `$/var/lib/dsh-app/phone/bridge.json`：

```json
{ "v": 1, "abstract": "dsh-app.phone.<id>", "tcpPort": null, "token": "<hex>" }
```

插件在引擎进程里直接连这个抽象 unix socket，先发一行握手：

```
{"dshPhone":1,"token":"<hex>"}
```

之后就是标准 MCP JSON-RPC：`initialize` → `tools/call`。可用工具里有 `open`（打开应用）、`key`（按系统键）、`notify`、`screen` 等。

## 关键：run 生命周期（踩过的坑）

App 用「会话 + 本次运行」追踪手机任务。每次 `tools/call` 必须在 `_meta` 里带上调用者身份：

```json
{
  "dsh-go/phone-caller": {
    "v": 1,
    "sessionId": "dsh-go-workbuddy",
    "runId": "wb-<时间戳>-<随机>",
    "callId": "wb-...:1",
    "runLifecycle": 1
  }
}
```

调用结束（无论成功失败）再发一条自定义请求收尾：

```json
{"v":1,"sessionId":"dsh-go-workbuddy","runId":"wb-...","completion":"completed"}
```

方法名 `dsh-go/phone-run-end`。

**不带这套元数据就直接调用，会在 App 里留下一个「没结束的任务」**，之后任何手机操作（包括读屏）都会被拒绝：

> 上次手机任务中断或未能保存结束状态…本次未执行。请先在手机操控页核对中断提示。

这个状态只能在 App 的「手机操控」页手动清掉。所以插件里所有桥接调用都走 `phoneTool()`，统一带元数据 + 收尾。

## 不抢前台：不打扰后台屏

在 App 的「手机操控 → 不打扰模式」开启后（Shizuku / Root / 自连 ADB），`open` 支持：

```
open { app: "WorkBuddy", background: true }
→ 已在后台屏打开（屏幕 b1·后台屏）
```

WorkBuddy 跑在后台虚拟屏里，**dsh-go 全程保持前台**，不会触发 App 的「对话同步中断 / 重新同步」。

没有不打扰模式时退回前台方式：`open` → 等 700ms → `key back`（App 明确拒绝打开 dsh-go 自身：`DSH 自己不需要用 open 打开。`，所以只能用返回键）。

## 健康检查与切换

- 面板是否就绪：TCP 连 `127.0.0.1:7863`（300ms 超时），比起 HTTP 更轻、不需要密钥；
- 面板已在跑（比如上次没关）→ 跳过唤起，省约 2 秒，也不在后台屏里叠一份；
- 后台屏打开后面板迟迟不起服务（15 秒）→ 自动退回前台打开一次；
- 对话中发现面板掉线 → 限频补救（60 秒一次），成功后回到就绪状态。

## 插件结构

```
package/
├── package.json        # dshGo 清单：状态条 / 面板 / 回合脚注 / 胶囊
├── cordis.patch.yml    # 注册进 profile
└── lib/index.js        # 全部逻辑（单文件，无依赖）
```

数据面：面板 API `/panel/api/overview`（各账号余额）与 `/panel/api/request_logs`（请求流水，用于算「本次对话」和「本轮」消耗），Bearer 密钥复用 `$DSH_HOME/.credentials.yaml` 里的 provider key，插件自己不存密钥。
