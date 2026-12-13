#!/usr/bin/env bash
# 在电脑上执行：把这个目录推送到 GitHub。
# 用法：./scripts/publish.sh [仓库名] [public|private]
set -euo pipefail

cd "$(dirname "$0")/.."
NAME="${1:-dsh-go-workbuddy-autostart}"
VIS="${2:-public}"

if ! command -v git >/dev/null 2>&1; then
  echo "请先安装 git" >&2
  exit 1
fi

# 首次提交（已有 .git 就跳过）
if [ ! -d .git ]; then
  git init -b main
  git add -A
  git commit -m "dsh-go · WorkBuddy 自动关联启动"
fi

if command -v gh >/dev/null 2>&1; then
  if gh auth status >/dev/null 2>&1; then
    if gh repo view "$NAME" >/dev/null 2>&1; then
      echo "远端仓库 $NAME 已存在，改为推送"
      remote="$(gh repo view "$NAME" --json sshUrl -q .sshUrl 2>/dev/null || true)"
      [ -n "${remote:-}" ] && git remote get-url origin >/dev/null 2>&1 || git remote add origin "$remote"
      git push -u origin main
    else
      gh repo create "$NAME" "--$VIS" --source=. --push --description "dsh-go 启动时自动关联 WorkBuddy 控制器"
    fi
    gh repo view "$NAME" --web >/dev/null 2>&1 || true
    echo "完成：https://github.com/$(gh api user -q .login)/$NAME"
    exit 0
  fi
  echo "gh 未登录，先执行：gh auth login" >&2
fi

cat <<MSG
没有可用的 gh CLI（或未登录），手动推送即可：

  git remote add origin git@github.com:<你的用户名>/$NAME.git
  git push -u origin main

MSG
