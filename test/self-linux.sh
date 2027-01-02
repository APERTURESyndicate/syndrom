# What test/self-linux.test.ts runs in Linux and test/self-macos.test.ts on a Mac: the compiler of self/ there. The first
# argument is the repository, the second one the folder that has the compiler and gets the answers. The bash of macOS is
# 3.2, and its programs take other flags than those of GNU.
root=$1
out=$2
system=linux-x64
if [ "$(uname -s)" = Darwin ]; then system=macos-arm64; fi
# The folder for temporary files is behind a link on a Mac, and programs say where they really are.
home=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$home"' EXIT
mkdir -p "$home/lib" "$home/bin" "$home/built" "$home/tmp" "$home/мой проект/src/deep" "$home/geo"
cp "$out/synd" "$home/synd" && chmod +x "$home/synd"
cp -r "$root/std" "$root/runtime" "$home/lib"
mkdir -p "$home/conformance" && cp -r "$root/conformance/run" "$home/conformance"
# Started by its name through a link, it still finds the library beside itself.
ln -s "$home/synd" "$home/bin/synd"
export PATH="$home/bin:$PATH" TMPDIR="$home/tmp" SYND_HOME="$home/own"
# An LLVM that is not in a usual place lies beside the compiler, as in a release.
if [ -n "$SYNDROM_LLVM" ]; then ln -s "$SYNDROM_LLVM" "$home/llvm"; fi
unset SYNDROM_HOME SYNDROM_LLVM
# The processor draws, and nobody hears the sound.
printf 'pcm.!default { type null }\n' > "$home/asound.conf"
export SYNDROM_GPU=warp LP_NUM_THREADS=1 ALSA_CONFIG_PATH="$home/asound.conf"

# ---- Programs: the code for two systems, and what they do when they are built here ----

sum() { if command -v sha256sum > /dev/null; then sha256sum; else shasum -a 256; fi; }
# 30 seconds and not more.
limited() { if command -v timeout > /dev/null; then timeout -k 2 30 "$@"; else perl -e 'alarm 30; exec @ARGV' "$@"; fi; }
rights() { if [ $system = linux-x64 ]; then stat -c '%a' "$1"; else stat -f '%Lp' "$1"; fi; }

one() {
  name=$1
  file=conformance/run/$name.synd
  for target in $system windows-x64; do
    synd build --emit ir --target $target "$file" 2> /dev/null | sum | cut -d' ' -f1 > "$out/$name.$target"
  done
  grep -q "^$name$" "$out/built" || return 0
  synd build "$file" --out "$home/built/$name" 2> "$out/$name.said"
  limited "$home/built/$name" > "$out/$name.out" 2> "$out/$name.err" < /dev/null
  echo $? > "$out/$name.code"
}
export -f one sum limited
export out home system
cd "$home"
# The same bash: another one may not understand the functions that this one exports.
xargs -P 4 -I '{}' "$BASH" -c 'one "$1"' _ '{}' < "$out/all"

# ---- Commands ----

exec > "$out/commands" 2>&1
set -m
say() { echo "== $*"; }
do_it() {
  say "$@"
  "$@"
  echo "exit $?"
}
wait_for() {
  for _ in $(seq 300); do
    grep -q "$1" "$2" 2> /dev/null && return
    sleep 0.1
  done
  echo "timed out waiting for: $1"
  cat "$2"
}
# Ctrl+C reaches the whole group of a console.
press() {
  kill -INT -- "-$1"
  wait "$1" 2> /dev/null
  echo "exit $?"
}

printf 'project\n  name "geo"\n  entry "lib.synd"\n' > "$home/geo/project.synx"
printf 'fn:pub area w(int) h(int) -> int\n\tret w * h\n' > "$home/geo/lib.synd"
cd "$home/мой проект"
printf 'project\n  name "app"\n  entry "src/main.synd"\ndeps\n  geo "path:../geo"\n' > project.synx
printf 'use pkg/geo\nuse src/deep/tax\nmain\n\tprint (geo.area 3 4)\n\tprint (tax.of 200 10)\n\tfor a in args\n\t\tprint a\n' > src/main.synd
printf 'fn:pub of sum(int) rate(int) -> int\n\tret sum   * rate / 100\n\ntest "tax"\n\tassert (of 200 10) == 20\n\ntest "a miss"\n\tassert (of 1 1) == 5\n' > src/deep/tax.synd
do_it synd check
do_it synd fmt --check
chmod 640 src/deep/tax.synd
do_it synd fmt
rights src/deep/tax.synd
do_it synd lint
do_it synd lock
do_it synd run -- 'два слова'
say synd test
synd test | sed 's/ ([0-9]* ms)//'
do_it synd build --release
echo "$(rights out/app) out/app"
do_it out/app
do_it synd doc
do_it synd doc src/deep/tax.synd
printf 'fn:pub area w(int) h(int) -> int\n\tret h * w\n' > "$home/geo/lib.synd"
do_it synd check
rm synd.lock.synx
SYNDROM_LLVM=/nowhere do_it synd build
do_it synd build --out src/main.synd src/main.synd

cd "$home"
hot() { printf 'use std/io\nfn:hot word -> str\n\tret "%s"\nmain\n\tloop\n\t\tprint word\n\t\tio.flush\n\t\tsleep 20\n' "$1" > hot.synd; }
say run --hot
hot first
if [ $system = linux-x64 ]; then
  synd run --hot hot.synd > hot.out 2> hot.err &
  wait_for first hot.out
  hot second
  wait_for second hot.out
  press $!
  sed 's/in [0-9]* ms/in N ms/' hot.err
else
  synd run --hot hot.synd
  echo "exit $?"
fi

printf 'main\n\tprint "ready"\n\tloop\n\t\tsleep 10\n' > wait.synd
say Ctrl+C: run
synd run wait.synd > wait.out 2>&1 &
wait_for ready wait.out
press $!
# These come to `synd` alone, and it passes them on.
for signal in TERM HUP; do
  say "$signal: run"
  synd run wait.synd > wait.out 2>&1 &
  wait_for ready wait.out
  child=$(pgrep -P $!)
  kill -$signal $!
  wait $! 2> /dev/null
  echo "exit $?"
  kill -0 "$child" 2> /dev/null && echo "the program is still there"
done
# Here the server gets the same request twice at once, and still answers what it has begun.
cat > serves.synd <<'END'
use std/net
main
	server 47991 shutdown: 5_s
		route get "/"
			print "ready"
			sleep 700
			ret "answer"
	print "stopped"
END
say "TERM to the group: server"
synd run serves.synd > serves.out 2>&1 &
until exec 3<> /dev/tcp/127.0.0.1/47991; do sleep 0.1; done 2> /dev/null
printf 'GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' >&3
wait_for ready serves.out
kill -TERM -- "-$!"
wait $! 2> /dev/null
echo "exit $?"
tail -n 1 <&3
exec 3>&-
echo
cat serves.out
printf 'test "waits"\n\twrite_file:safe "%s" "" or unit\n\tloop\n\t\tsleep 10\n' "$home/begun" > waits.synd
say Ctrl+C: test
synd test waits.synd > waits.out 2>&1 &
for _ in $(seq 300); do [ -e "$home/begun" ] && break; sleep 0.1; done
press $!
cat waits.out
say "temporary folders"
ls -A "$TMPDIR"
exec > /dev/null 2>&1
sed "s|$home|~|g" "$out/commands" > "$out/commands.short" && mv "$out/commands.short" "$out/commands"
