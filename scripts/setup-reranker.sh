#!/usr/bin/env bash
# 一次性安装。推理过程不联网，也不需要激活虚拟环境。
set -euo pipefail
cd "$(dirname "$0")/.."
root=.reading-rag/reranker
revision=953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e
base="https://huggingface.co/BAAI/bge-reranker-v2-m3/resolve/$revision"
mkdir -p "$root/model"
if [[ ! -x "$root/.venv/bin/python" ]]; then
  uv venv --python 3.12 "$root/.venv"
fi
uv pip install --python "$root/.venv/bin/python" torch==2.8.0 transformers==4.57.3 safetensors==0.6.2

cd "$root/model"
verify() {
  printf '%s  %s\n' "$1" "$2" | shasum -a 256 -c -
}

download() (
  local name=$1 digest=$2 tmp
  if [[ -f "$name" ]] && verify "$digest" "$name"; then
    return
  fi
  tmp=$(mktemp "$name.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 -o "$tmp" "$base/$name?download=true"
  verify "$digest" "$tmp"
  mv "$tmp" "$name"
)

download config.json 13dcd6c31d9fec9d1d8e158702072f62d7fa7d312a64b9fe057bec9a08cfe41a
download tokenizer_config.json 7e4c1cc848840aeccdd763458c18dd525eb0f795c992e00ebe9c28554e7db2d4
download special_tokens_map.json 8c785abebea9ae3257b61681b4e6fd8365ceafde980c21970d001e834cf10835
download tokenizer.json 69564b696052886ed0ac63fa393e928384e0f8caada38c1f4864a9bfbf379c15
download model.safetensors d9e3e081faff1eefb84019509b2f5558fd74c1a05a2c7db22f74174fcedb5286
