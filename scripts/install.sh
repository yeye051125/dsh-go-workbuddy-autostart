#!/bin/sh
# 在手机的 dsh-go Ubuntu 环境里执行：把插件装进本机引擎。
set -eu

HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
DEST="$HOME_DIR/dsh-go/plugins/local-workbuddy-credits"
SRC="$(cd "$(dirname "$0")/.." && pwd)/package"

if [ ! -f "$SRC/package.json" ]; then
  echo "找不到 package/，请在项目根目录下运行。" >&2
  exit 1
fi

mkdir -p "$(dirname "$DEST")"
if [ -e "$DEST" ]; then
  echo "已存在 $DEST，先备份到 ${DEST}.bak"
  rm -rf "${DEST}.bak"
  mv "$DEST" "${DEST}.bak"
fi
cp -r "$SRC" "$DEST"
echo "已复制到 $DEST"

if command -v dsh >/dev/null 2>&1; then
  dsh plugin --profile web add "$DEST" || echo "注册失败：也可以在 App 的插件页手动安装" >&2
else
  echo "没找到 dsh 命令，请在 App 里手动安装该目录。" >&2
fi

echo
echo "完成。到 App 的引擎页重启引擎后生效（插件的 lib/ 只在引擎启动时加载）。"
