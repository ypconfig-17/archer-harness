#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 || ! -f "$1" || ! -f "$2" ]]; then
  echo '用法：verify-mac-package.sh <DMG> <ZIP>，两个产物都必须存在。' >&2
  exit 1
fi

dmg=$1
zip=$2
temp_dir=$(mktemp -d)
mount_dir="$temp_dir/dmg"
mounted=false

cleanup() {
  if [[ "$mounted" == true ]]; then
    hdiutil detach "$mount_dir" >/dev/null || return 1
  fi
  rm -r -- "$temp_dir"
}
trap cleanup EXIT

verify_app() {
  local app=$1
  codesign --verify --deep --strict --verbose=2 "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=2 "$app"
}

# 验证用户收到的安装包和解压后的应用，防止只检查打包暂存目录而漏掉交付问题。
hdiutil verify "$dmg"
codesign --verify --strict --verbose=2 "$dmg"
xcrun stapler validate "$dmg"
hdiutil attach -readonly -nobrowse -mountpoint "$mount_dir" "$dmg"
mounted=true
verify_app "$mount_dir/Archer.app"

ditto -x -k "$zip" "$temp_dir/zip"
verify_app "$temp_dir/zip/Archer.app"
