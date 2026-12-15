#!/bin/sh
# Stage disposable, checksum-verified upstream releases outside the client and its lockfile.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/cryptochat-bindings.XXXXXXXX")
cd "$work"

verify() {
  printf '%s  %s\n' "$1" "$2" | shasum -a 256 -c - >&2
}

case "${1:-}" in
  browser)
    matrix=$(npm pack --silent --ignore-scripts @matrix-org/matrix-sdk-crypto-wasm@18.9.2)
    wire=$(npm pack --silent --ignore-scripts @wireapp/core-crypto@12.0.0)
    verify 51cb6b67df94109472005c457aaf705cf91f7c9917c1f1cc024d747cefba1995 "$matrix"
    verify ffe8a2e4fa326553cadcaf4c921f0157f54b62c7f79bbaedb3e7217d86e5dab5 "$wire"
    mkdir -p web/matrix web/wire
    tar -xzf "$matrix" -C web/matrix --strip-components=1 package/index.mjs \
      package/pkg/matrix_sdk_crypto_wasm_bg.js package/pkg/matrix_sdk_crypto_wasm_bg.wasm
    tar -xzf "$wire" -C web/wire --strip-components=2 package/dist/corecrypto.js \
      package/dist/worker.js package/dist/core_crypto_ffi.wasm
    cp "$here/index.html" "$here/check.js" web/
    ;;
  simulator)
    for asset in WireCoreCrypto WireCoreCryptoUniffi; do
      curl --fail --silent --show-error --location --output "$asset.zip" \
        "https://github.com/wireapp/core-crypto/releases/download/v12.0.0/$asset.xcframework.zip"
    done
    verify 0752ad29fdf222b70a597be02061d85f2072c960d288148fa0dc065952a286e0 WireCoreCrypto.zip
    verify 4cc03a566e0f2991519a511f8667ca75b0c903e09d98249349a638490484ec46 WireCoreCryptoUniffi.zip
    unzip -q WireCoreCrypto.zip
    unzip -q WireCoreCryptoUniffi.zip
    cp "$here/StoreCheck.swift" .
    ;;
  *) echo 'Expected browser or simulator' >&2; exit 2 ;;
esac
printf '%s\n' "$work"
