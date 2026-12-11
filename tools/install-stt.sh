#!/bin/bash
# Install the better speech engine: transcribe.cpp + Qwen3-ASR 1.7B.
# Puts data/bin/transcribe-cli and data/models/Qwen3-ASR-1.7B-Q8_0.gguf in
# place; the daemon uses them from its next start. Needs git + cmake.
set -euo pipefail
cd "$(dirname "$0")/.."
TAG=v0.6.0
MODEL=Qwen3-ASR-1.7B-Q8_0.gguf
mkdir -p data/bin data/models

if [ ! -x data/bin/transcribe-cli ]; then
  command -v cmake >/dev/null || { echo "cmake missing: brew install cmake"; exit 1; }
  SRC="$(mktemp -d)"
  git clone -q --depth 1 --branch "$TAG" https://github.com/handy-computer/transcribe.cpp "$SRC"
  cmake -S "$SRC" -B "$SRC/build" -DCMAKE_BUILD_TYPE=Release >/dev/null
  cmake --build "$SRC/build" --target transcribe-cli -j 8 >/dev/null
  cp "$SRC/build/bin/transcribe-cli" data/bin/transcribe-cli
  rm -rf "$SRC"
fi

if [ ! -s "data/models/$MODEL" ]; then
  curl -L --fail -o "data/models/$MODEL.part" \
    "https://huggingface.co/handy-computer/Qwen3-ASR-1.7B-gguf/resolve/main/$MODEL"
  mv "data/models/$MODEL.part" "data/models/$MODEL"
fi

echo "installed. Restart Clawd Scribe to use it."
