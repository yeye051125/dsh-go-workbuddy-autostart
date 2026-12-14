#!/bin/sh
# dsh-go · WorkBuddy 自动关联启动 —— 手机端自检
# 在手机的 Ubuntu 环境里跑：sh scripts/probe.sh
# 输出全是 key=value，AI 或人一眼就能看出卡在哪一步。
set -u

DSH="${DSH_HOME:-$HOME/.dsh}"
PLUGIN="$DSH/dsh-go/plugins/local-workbuddy-credits"
BRIDGE="/var/lib/dsh-app/phone/bridge.json"
LOG="$DSH/dsh-app/workbuddy-autostart.log"

port_open() { # $1 = port
  if command -v nc >/dev/null 2>&1; then
    nc -z 127.0.0.1 "$1" >/dev/null 2>&1 && echo up || echo down
  elif command -v timeout >/dev/null 2>&1; then
    timeout 1 sh -c "exec 3<>/dev/tcp/127.0.0.1/$1" >/dev/null 2>&1 && echo up || echo down
  else
    echo unknown
  fi
}

echo "dsh_home=$DSH"
echo "node=$(command -v node >/dev/null 2>&1 && node -v || echo missing)"
echo "dsh_cli=$(command -v dsh >/dev/null 2>&1 && echo ok || echo missing)"
echo "plugin=$([ -f "$PLUGIN/package.json" ] && echo installed || echo absent)"
echo "plugin_version=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$PLUGIN/package.json" 2>/dev/null | head -n 1)"
echo "plugin_engines_dsh=$(sed -n 's/.*"dsh": *"\([^"]*\)".*/\1/p' "$PLUGIN/package.json" 2>/dev/null | head -n 1)"
echo "dsh_version=$(dsh --version 2>/dev/null || echo unknown)"
echo "diag_file=$([ -f "$DSH/dsh-app/workbuddy-autostart.diag.txt" ] && echo yes || echo no)"

if [ -f "$BRIDGE" ]; then
  TOKEN=$(sed -n 's/.*"token": *"\([^"]*\)".*/\1/p' "$BRIDGE")
  echo "bridge=ok"
  echo "bridge_token=$([ -n "$TOKEN" ] && echo present || echo missing)"
else
  echo "bridge=missing（App 里没开「手机操控」，或引擎不是本机模式）"
fi

echo "panel=$(port_open 7863)"
echo "android=$(getprop ro.build.version.release 2>/dev/null || echo unknown)"
echo "sdk=$(getprop ro.build.version.sdk 2>/dev/null || echo unknown)"
echo "rom=$(getprop ro.product.brand 2>/dev/null || echo unknown)"

if [ -f "$LOG" ]; then
  echo "--- log tail ---"
  tail -n 8 "$LOG"
else
  echo "--- log tail ---"
  echo "(还没有日志：引擎没重启过，或插件没注册)"
fi

if [ -f "$DSH/dsh-app/workbuddy-autostart.diag.txt" ]; then
  echo "--- diag ---"
  cat "$DSH/dsh-app/workbuddy-autostart.diag.txt"
fi

echo "--- 判读 ---"
echo "bridge=missing  → 先开 App 的「手机操控」；远程主机模式不适用"
echo "panel=down      → 控制器没起，插件会去拉；一直 down 就看日志里的 refused / bg-open"
echo "android<14       → 没有「不打扰后台屏」，会退回前台打开 + 返回键"
echo "装不上/升级后失效 → 多半是 engines.dsh 不含当前 dsh 版本：把 plugin_engines_dsh 和 dsh_version 发给 AI 改范围"
echo "diag 里 missing slots → dsh-go 改了 dshGo API：把 diag 原文发给 AI，按 dshGo methods 对齐"
