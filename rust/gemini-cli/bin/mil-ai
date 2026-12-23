#!/bin/sh
# Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
# Starts the program built for this computer. Git Bash gets there without starting other processes, which are slow on Windows.
here="${0%/*}"
if [ "$OS" = "Windows_NT" ]; then exec "$here/mil-ai.exe" "$@"; fi
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) name=mil-ai-linux-x64 ;;
  Linux-aarch64 | Linux-arm64) name=mil-ai-linux-arm64 ;;
  Darwin-x86_64) name=mil-ai-macos-x64 ;;
  Darwin-arm64) name=mil-ai-macos-arm64 ;;
  *) echo "[Mil-AI] There is no version for $(uname -s) $(uname -m)." >&2; exit 1 ;;
esac
exec "$here/$name" "$@"
