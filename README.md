# dsh-go · WorkBuddy 自动关联启动

**一句话：打开 dsh-go 时，自动把手机上的 WorkBuddy 控制器拉起来。**

dsh-go 的模型请求走本机 WorkBuddy 面板代理（`http://127.0.0.1:7863/v1`），积分也在那个面板里发。控制器没在跑的时候：面板端口不通 → 请求全失败；积分接口读不到 → 余额显示 `--`。这个插件补的就是这一步，你只要开 App，剩下它自己做完。

## 作用

| 时机 | 行为 |
|---|---|
| 引擎启动 | 面板已在跑 → 跳过（约 0.3 秒，不重复开）；没跑 → **在「不打扰后台屏」里把 WorkBuddy 打开**，dsh-go 全程不丢前台 |
| 关联成功 | 输入框上方显示「已关联 WorkBuddy · 可对话」8 秒，然后回到积分 |
| 对话进行中 | 面板掉线自动补救（限频 60 秒一次） |
| 常驻显示 | 输入框上方显示「余 3,942 · 本次 12」，每轮回复在回合脚注记本轮消耗 |
| 手动 | 积分面板里可「启动控制器」「开关自动打开」 |
| 排障 | 每次启动的每段耗时都写进日志 |

## 安装：把下面这句话丢给 dsh-go 的 AI

复制这一段，发给手机 dsh-go 里的 AI，它自己会装：

```
安装这个 dsh-go 插件：https://github.com/yeye051125/dsh-go-workbuddy-autostart
把仓库里的 package 目录复制到 ${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-workbuddy-credits，
执行 dsh plugin --profile web add 那个目录，然后重启引擎。
```

它要执行的就是这三条（也可以是四步，看它怎么选）：

```sh
cd /tmp && curl -fL -o wb.zip https://github.com/yeye051125/dsh-go-workbuddy-autostart/archive/refs/heads/main.zip
unzip -oq wb.zip && cd dsh-go-workbuddy-autostart-main

P="${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-workbuddy-credits"
mkdir -p "$(dirname "$P")" && cp -r package "$P"
dsh plugin --profile web add "$P"
```

最后到 App 的引擎页**重启引擎**——插件的 `lib/` 只在引擎启动时加载，不重启不生效。

> 不想让 AI 动手也行：下载 [main.zip](https://github.com/yeye051125/dsh-go-workbuddy-autostart/archive/refs/heads/main.zip) 或 [v0.3.1 发布包](https://github.com/yeye051125/dsh-go-workbuddy-autostart/releases/download/v0.3.1/dsh-go-workbuddy-autostart.zip)，解压后把 `package` 拷到上面那个路径，再跑 `dsh plugin --profile web add`。

## 装好怎么确认

1. 引擎重启后看日志 `$DSH_HOME/dsh-app/workbuddy-autostart.log`，出现下面两行就算成功：

   ```
   boot: v0.3.1 · panel down · openOnBoot on
   boot: controller ready in 3049ms
   ```

2. App 输入框上方出现「余 · 本次」的积分条，发一句话能正常回。

## 前提

- dsh-go Android 版 + **本机引擎**（插件装在本机才有用，远程主机不适用）
- App 里打开**手机操控**（无障碍）
- 想要「不抢前台」需要开**不打扰模式**（Android 14+，Shizuku / Root / 自连 ADB 任选一个，保持亮屏解锁）；没开也能用，会退回「前台打开 + 按返回键」，代价是 App 会闪一下后台，可能触发「对话同步中断」
- 模型 provider 的 `baseURL` 指向 `http://127.0.0.1:7863/v1`

## 配置

运行时配置在插件目录的 `config.json`，面板里的开关也会改它：

```json
{
  "openOnBoot": true,        // 引擎启动时自动打开
  "backgroundOpen": true,    // 优先用不打扰后台屏
  "returnAfterOpen": true    // 前台打开时，按返回键把界面还给 dsh-go
}
```

## 卸载

```sh
dsh plugin --profile web remove local-workbuddy-credits
rm -rf "${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-workbuddy-credits"
```

## 日志与排障

日志：`$DSH_HOME/dsh-app/workbuddy-autostart.log`。常见两条：

- `refused`：手机操控被别的会话占着，或被「任务中断」挡下；
- `background screen did not serve the panel`：不打扰模式里面板没起服务，会自动退回前台再试一次。

## 原理与已知限制

见 [docs/how-it-works.md](docs/how-it-works.md)。要点：插件直接连 App 的手机桥接（抽象 unix socket + token），按 MCP 协议调用 `open`，并严格遵守 `dsh-go/phone-caller` / `dsh-go/phone-run-end` 生命周期——**少了 run-end 会在 App 里留下「上次任务中断」，之后所有手机操作都会被拒**。

> ⚠️ 用的是 dsh-go 的内部桥接协议，App 升级有可能改变；只支持 Android / 本机引擎。

## 许可

MIT
