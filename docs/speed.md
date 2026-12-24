# Speed next to Rust

The same algorithms in Syndrom and in Rust, with the sources of both in `bench/src`. The time is the whole process from
start to exit, ms: best / average / worst of 10 runs, with the programs run in turn. The ratio is between the best ones.
The page is written by `bun tools/bench.ts --rounds 10 --doc`; do not edit it by hand.

| program | Syndrom | Rust | Rust with checks | Syndrom / Rust | .exe, KB (Syndrom, Rust) |
| --- | --- | --- | --- | --- | --- |
| [`fib`](../bench/src/fib.synd) | 968 / 988 / 1091 | 514 / 522 / 590 | 777 / 798 / 1331 | 1.88 | 6, 127 |
| [`lines`](../bench/src/lines.synd) | 369 / 375 / 460 | 561 / 569 / 1013 | 570 / 581 / 615 | 0.66 | 43, 151 |
| [`matrix`](../bench/src/matrix.synd) | 110 / 114 / 265 | 73 / 77 / 97 | 72 / 75 / 100 | 1.51 | 27, 152 |
| [`nbody`](../bench/src/nbody.synd) | 167 / 168 / 184 | 180 / 183 / 204 | 181 / 183 / 210 | 0.92 | 26, 155 |
| [`numbers`](../bench/src/numbers.synd) | 161 / 162 / 192 | 146 / 150 / 643 | 149 / 153 / 574 | 1.10 | 10, 131 |
| [`search`](../bench/src/search.synd) | 229 / 233 / 290 | 487 / 499 / 523 | 488 / 500 / 539 | 0.47 | 10, 136 |
| [`sieve`](../bench/src/sieve.synd) | 419 / 448 / 553 | 419 / 436 / 454 | 450 / 471 / 502 | 1.00 | 8, 128 |
| [`sort`](../bench/src/sort.synd) | 151 / 152 / 314 | 148 / 150 / 10189 | 147 / 149 / 641 | 1.02 | 8, 134 |
| [`table`](../bench/src/table.synd) | 163 / 208 / 296 | 190 / 226 / 10263 | 200 / 233 / 612 | 0.86 | 8, 132 |
| [`trees`](../bench/src/trees.synd) | 422 / 436 / 516 | 1921 / 1972 / 2020 | 1990 / 2021 / 2093 | 0.22 | 6, 128 |
| [`words`](../bench/src/words.synd) | 355 / 368 / 528 | 633 / 646 / 1101 | 630 / 639 / 1133 | 0.56 | 9, 132 |

Where the gap is noticeable:

- `fib`: the same instructions as Rust with checks. The difference in time comes from where the function sits in memory:
  aligned to 64 bytes it takes 767 ms. Without the overflow check Rust turns one of the two calls into a loop, which
  is why its time is half as long.
- `trees` and `words` ask for memory in many small pieces. Syndrom cuts them from big blocks itself, Rust by default asks
  Windows for each. With another allocator in Rust the gap would be smaller.
- `search`: a long text is looked through at sixteen places at a time.
- `matrix`: in Rust an out-of-bounds access ends the loop, so LLVM moves the check outside and computes two numbers at
  a time. Here `set_at … or unit` means skipping such an element and going on, so the check stays on every step.

- **Hardware:** 12th Gen Intel(R) Core(TM) i7-12700KF, 20 threads, 32 GB; Windows 11 Pro.
- **Syndrom:** `synd build --release`, that is `clang -O2` for `x86-64-v2`, clang version 22.1.0 (https://github.com/llvm/llvm-project 4434dabb69916856b824f68a64b029c67175e532). Overflow, division and bounds are
  always checked: the only checks left out are those the compiler has proved unnecessary.
- **Rust:** rustc 1.93.1 (01f6ddf75 2026-02-11), `-C opt-level=3 -C target-cpu=x86-64-v2 -C codegen-units=1`. By default overflow is not checked in such a build; the "with checks" column is also built with
  `-C overflow-checks=on`, which gives the same guarantees as Syndrom.
- Measured on 2026-12-24 on an ordinary working machine, which is why the average and the worst stand next to the best time.
