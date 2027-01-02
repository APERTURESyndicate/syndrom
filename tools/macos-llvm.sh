#!/bin/bash
# Takes out of the official LLVM for a Mac with Apple silicon what Syndrom needs of it: clang, the linker and the headers
# that belong to clang itself. The whole archive is 1.4 GB, and only this is written to the disk.
#   bash tools/macos-llvm.sh <folder>
# The programs are then in <folder>/bin, which SYNDROM_LLVM can name. It works on Linux too.
set -euo pipefail
folder=${1:?the folder to put LLVM into}
version=22.1.0
name=LLVM-$version-macOS-ARM64
wanted=cd5e615f4dab23d0239359cd343202c5f6ceeaf072c245a3c685d73afac09646
url=https://github.com/llvm/llvm-project/releases/download/llvmorg-$version/$name.tar.xz

sum() { if command -v sha256sum > /dev/null; then sha256sum; else shasum -a 256; fi; }

mkdir -p "$folder"
# The hash is taken of the same stream: nothing may run before it has been compared.
new=$(mktemp -d "$folder/new-XXXXXX")
trap 'rm -rf "$new"' EXIT
mkfifo "$new/stream"
sum < "$new/stream" > "$new/sum" &
curl -fsSL --retry 3 "$url" | tee "$new/stream" |
  tar -xJf - -C "$new" "$name/bin/clang" "$name/bin/clang-${version%%.*}" "$name/bin/lld" "$name/lib/clang/${version%%.*}/include"
wait $!
if [ "$(cut -d ' ' -f 1 "$new/sum")" != "$wanted" ]; then
  echo "$url is not the file that is expected" >&2
  exit 1
fi
rm -rf "$folder/bin" "$folder/lib"
mv "$new/$name/bin" "$new/$name/lib" "$folder"
ls -lL "$folder/bin"
