#!/bin/bash
# Runs on a Mac the check programs that tools/macos-pack.ts has built, and prints only the differences and the total.
#   bash run.sh          all the programs
#   bash run.sh net      only those with net in the name
# Everything printed stays in result.txt.
# The bash of macOS is 3.2, and there is no `timeout`.

here=$(cd "$(dirname "$0")" && pwd)
work="$here/work"
seconds=60

# Runs the case with this number and leaves $work/<number>/wrong if it went otherwise than it should.
one() {
  local dir="$work/$1" program index folder exit title ticks=0 code
  IFS='|' read -r program index folder exit title <<EOF
$(sed -n "${1}p" "$here/cases")
EOF
  rm -rf "$dir"
  mkdir -p "$dir/own"
  if [ "$folder" = own ]; then cd "$dir/own" || exit 1; else cd "$work/common" || exit 1; fi
  if [ -n "$index" ]; then export SYNDROM_TEST="$index"; fi
  # A group of its own: the program does not start with SIGINT ignored, and it can be killed with all that it has started.
  set -m
  "$here/bin/$program" > "$dir/out" 2> "$dir/err" < /dev/null &
  local id=$!
  # Most programs end at once, so the first looks are frequent.
  while kill -0 $id 2> /dev/null; do
    ticks=$((ticks + 1))
    if [ $ticks -le 20 ]; then sleep 0.02; else sleep 0.1; fi
    if [ $ticks -gt $((seconds * 10)) ]; then
      kill -9 -$id
      echo "did not finish in $seconds s" > "$dir/late"
      break
    fi
  done
  wait $id
  code=$?
  judge "$dir" "$program" "$index" "$exit" "$code" || describe "$dir" "$program" "$title" "$exit" "$code" > "$dir/wrong"
}

# Tests are to end with 0, and the other programs have to say what their .expect does.
judge() {
  local dir="$1" wanted="$here/wanted/$2"
  if [ -e "$dir/late" ] || [ "$5" != "$4" ]; then return 1; fi
  if [ -n "$3" ]; then return 0; fi
  cmp -s "$dir/out" "$wanted.out" || return 1
  if [ ! -e "$wanted.err" ]; then [ ! -s "$dir/err" ]; return; fi
  head -c $(($(wc -c < "$wanted.err"))) "$dir/err" | cmp -s - "$wanted.err"
}

describe() {
  local dir="$1" wanted="$here/wanted/$2"
  echo "✗ $2 '$3': exit code $5, expected $4"
  if [ -e "$dir/late" ]; then sed 's/^/    /' "$dir/late"; fi
  if [ -e "$wanted.out" ]; then
    diff "$wanted.out" "$dir/out" | head -20 | sed 's/^/    /'
    if [ -e "$wanted.err" ]; then echo "    expected in stderr: $(cat "$wanted.err")"; fi
  else
    tail -c 1000 "$dir/out" | sed 's/^/    /'
  fi
  head -c 1000 "$dir/err" | sed 's/^/    /'
  echo
}

if [ "$1" = --one ]; then
  one "$2" 2> /dev/null
  exit 0
fi

# Runs the cases whose numbers come from stdin, so many at once.
several() { xargs -n 1 -P "$1" /bin/bash "$here/run.sh" --one; }

wrongs() { for number in $numbers; do if [ -e "$work/$number/wrong" ]; then echo "$number"; fi; done; }

everything() {
  echo "macOS $(sw_vers -productVersion 2> /dev/null), $(sysctl -n machdep.cpu.brand_string 2> /dev/null)"
  if ! ls /opt/homebrew/lib/libssl.3.dylib /opt/homebrew/opt/openssl@3/lib/libssl.3.dylib /usr/local/lib/libssl.3.dylib /opt/local/lib/libssl.3.dylib 2> /dev/null | grep -q .; then
    echo "OpenSSL 3 not found: the TLS tests (https, websocket) will fail, install it with brew install openssl@3"
  fi
  # Both builds of a file use the same ports, so they do not run at the same time.
  local part numbers="" some first
  for part in '^run-' '^std-.*-debug|' '^std-.*-release|'; do
    some=$(grep -n "$part" "$here/cases" | grep -- "$1" | cut -d: -f1)
    numbers="$numbers $some"
    if [ -n "$some" ]; then echo "$some" | several 6; fi
  done
  first=$(wrongs)
  # What fails beside others and passes alone depends on time, and that is worth knowing too.
  if [ -n "$first" ]; then echo "$first" | several 1; fi
  local last count all shaky=0
  last=$(wrongs)
  for number in $last; do cat "$work/$number/wrong"; done
  for number in $first; do
    if [ -e "$work/$number/wrong" ]; then continue; fi
    shaky=$((shaky + 1))
    echo "~ $(sed -n "${number}p" "$here/cases"): passed only on the second try, alone"
  done
  all=$(echo $numbers | wc -w)
  count=$(echo $last | wc -w)
  echo "total $((all)), passed $((all - count)), failed $((count)), on the second try $shaky"
}

if [ "$(uname -s) $(uname -m)" != "Darwin arm64" ]; then
  echo "these programs are for a Mac on Apple silicon" >&2
  exit 1
fi
if [ "$(sed -n '$=' "$here/cases")" = "" ]; then echo "there is no cases list next to run.sh" >&2; exit 1; fi
# Files that came over the network or from Windows are neither trusted nor executable.
xattr -r -d com.apple.quarantine "$here" 2> /dev/null
chmod +x "$here"/bin/*
chmod -R u+rwx "$work" 2> /dev/null
rm -rf "$work"
mkdir -p "$work/common"
everything "$1" | tee "$here/result.txt"
if tail -n 1 "$here/result.txt" | grep -q ', failed 0,'; then exit 0; fi
exit 1
