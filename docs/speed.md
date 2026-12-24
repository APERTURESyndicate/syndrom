# Speed next to Rust

The same algorithms in Syndrom and in Rust, with the sources of both in `bench/src`. The time is the whole process from
start to exit, ms: best / average / worst of 10 runs, with the programs run in turn. The ratio is between the best ones.
The page is written by `bun tools/bench.ts --rounds 10 --doc`; do not edit it by hand.

| program | Syndrom | Rust | Rust with checks | Syndrom / Rust | .exe, KB (Syndrom, Rust) |
| --- | --- | --- | --- | --- | --- |
| [`fib`](../bench/src/fib.synd) | 917 / 922 / 1022 | 506 / 508 / 603 | 771 / 774 / 1462 | 1.81 | 5, 127 |
| [`matrix`](../bench/src/matrix.synd) | 129 / 130 / 155 | 75 / 76 / 94 | 75 / 76 / 95 | 1.73 | 26, 152 |
| [`nbody`](../bench/src/nbody.synd) | 166 / 167 / 189 | 182 / 183 / 198 | 182 / 184 / 200 | 0.91 | 25, 155 |
| [`sieve`](../bench/src/sieve.synd) | 421 / 440 / 490 | 411 / 427 / 450 | 439 / 455 / 481 | 1.03 | 8, 128 |
| [`sort`](../bench/src/sort.synd) | 153 / 158 / 171 | 151 / 154 / 892 | 150 / 154 / 193 | 1.02 | 7, 134 |
| [`trees`](../bench/src/trees.synd) | 1818 / 1841 / 1934 | 1890 / 1911 / 2094 | 1958 / 1988 / 2069 | 0.96 | 6, 128 |
| [`words`](../bench/src/words.synd) | 493 / 543 / 662 | 601 / 630 / 655 | 599 / 631 / 788 | 0.82 | 8, 132 |

Where the gap is noticeable, the machine code was compared on 2026-12-23:

- `fib`: the same instructions as Rust with checks. The difference in time comes from where the function sits in memory:
  aligned to 64 bytes it takes 767 ms. Without the overflow check Rust turns one of the two calls into a loop, which
  is why its time is half as long.
- `matrix`: in Rust an out-of-bounds access ends the loop, so LLVM moves the check outside and computes two numbers at
  a time. Here `set_at … or unit` means skipping such an element and going on, so the check stays on every step.

- **Hardware:** 12th Gen Intel(R) Core(TM) i7-12700KF, 20 threads, 32 GB; Windows 11 Pro.
- **Syndrom:** `synd build --release`, that is `clang -O2` for `x86-64-v2`, clang version 22.1.0 (https://github.com/llvm/llvm-project 4434dabb69916856b824f68a64b029c67175e532). Overflow, division and bounds are
  always checked: the only checks left out are those the compiler has proved unnecessary.
- **Rust:** rustc 1.93.1 (01f6ddf75 2026-02-11), `-C opt-level=3 -C target-cpu=x86-64-v2 -C codegen-units=1`. By default overflow is not checked in such a build; the "with checks" column is also built with
  `-C overflow-checks=on`, which gives the same guarantees as Syndrom.
- Measured on 2026-12-23 on an ordinary working machine, which is why the average and the worst stand next to the best time.
