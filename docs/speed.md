# Speed next to Rust

The same algorithms in Syndrom and in Rust, with the sources of both in `bench/src`. The time is the whole process from
start to exit, ms: best / average / worst of 10 runs, with the programs run in turn. The ratio is between the best ones.
The page is written by `bun tools/bench.ts --rounds 10 --doc`; do not edit it by hand.

| program | Syndrom | Rust | Rust with checks | Syndrom / Rust | .exe, KB (Syndrom, Rust) |
| --- | --- | --- | --- | --- | --- |
| [`fib`](../bench/src/fib.synd) | 990 / 1004 / 1239 | 559 / 569 / 643 | 838 / 853 / 1364 | 1.77 | 6, 127 |
| [`lines`](../bench/src/lines.synd) | 423 / 429 / 501 | 636 / 656 / 1059 | 648 / 696 / 788 | 0.67 | 42, 151 |
| [`matrix`](../bench/src/matrix.synd) | 87 / 91 / 567 | 87 / 92 / 119 | 86 / 92 / 122 | 1.00 | 26, 152 |
| [`nbody`](../bench/src/nbody.synd) | 185 / 195 / 220 | 201 / 210 / 299 | 201 / 210 / 247 | 0.92 | 26, 155 |
| [`numbers`](../bench/src/numbers.synd) | 163 / 171 / 241 | 160 / 165 / 595 | 167 / 172 / 611 | 1.02 | 11, 131 |
| [`search`](../bench/src/search.synd) | 283 / 289 / 457 | 578 / 597 / 653 | 585 / 606 / 647 | 0.49 | 10, 136 |
| [`sieve`](../bench/src/sieve.synd) | 581 / 610 / 716 | 588 / 618 / 693 | 607 / 663 / 689 | 0.99 | 7, 128 |
| [`sort`](../bench/src/sort.synd) | 170 / 177 / 361 | 178 / 190 / 639 | 177 / 185 / 616 | 0.95 | 7, 134 |
| [`table`](../bench/src/table.synd) | 250 / 305 / 628 | 404 / 445 / 1129 | 411 / 452 / 886 | 0.62 | 9, 132 |
| [`trees`](../bench/src/trees.synd) | 526 / 551 / 645 | 2311 / 2402 / 2476 | 2389 / 2472 / 2564 | 0.23 | 7, 128 |
| [`words`](../bench/src/words.synd) | 699 / 770 / 1127 | 1034 / 1112 / 1864 | 1020 / 1097 / 1140 | 0.68 | 9, 132 |

Where the gap is noticeable:

- `fib`: the same instructions as Rust with checks. The difference in time comes from where the function sits in memory:
  aligned to 64 bytes it takes 767 ms. Without the overflow check Rust turns one of the two calls into a loop, which
  is why its time is half as long.
- `trees` and `words` ask for memory in many small pieces. Syndrom cuts them from big blocks itself, Rust by default asks
  Windows for each. With another allocator in Rust the gap would be smaller.
- `search`: a long text is looked through at sixteen places at a time.

- **Hardware:** 12th Gen Intel(R) Core(TM) i7-12700KF, 20 threads, 32 GB; Windows 11 Pro.
- **Syndrom:** `synd build --release`, that is `clang -O2` for `x86-64-v2`, clang version 22.1.0 (https://github.com/llvm/llvm-project 4434dabb69916856b824f68a64b029c67175e532). Overflow, division and bounds are
  always checked: the only checks left out are those the compiler has proved unnecessary.
- **Rust:** rustc 1.93.1 (01f6ddf75 2026-02-11), `-C opt-level=3 -C target-cpu=x86-64-v2 -C codegen-units=1`. By default overflow is not checked in such a build; the "with checks" column is also built with
  `-C overflow-checks=on`, which gives the same guarantees as Syndrom.
- Measured on 2026-12-29 on an ordinary working machine, which is why the average and the worst stand next to the best time.

## The second check of a project

`synd check` remembers what it has found. When nothing has changed it gives the same answer at once, and after an edit inside
the body of a function it checks that body and not the others. An edit of anything that other functions can see (a parameter, a
field, a constant, a new function) is a check from the beginning. What is remembered lies in `checks` of `~/.synd` and goes
after a week. The answer is always that of a check from the beginning: `test/self-again.test.ts` compares the two after
hundreds of random edits.

The time is that of the whole process, ms, the best of 8 runs. In the editor it is from the edit to the errors, with the
pause of 200 ms in which `synd lsp` waits for the next letter. This part is written by
`bun tools/check-speed.ts --rounds 8 --doc`; do not edit it by hand.

| project | lines | from the beginning | one body edited | nothing changed | one body edited, in the editor |
| --- | --- | --- | --- | --- | --- |
| generated, 60 files | 21359 | 268 | 76 | 25 | 235 |
| the compiler itself, `self/` | 83006 | 2091 | 435 | 51 | 503 |
| generated, 400 files | 159999 | 1967 | 421 | 58 | 767 |

`synd test` runs all the tests, `synd test --changed` only those that the edit reaches:

| project | `synd test` | `--changed`, one body edited | `--changed`, nothing changed | tests that the edit reaches |
| --- | --- | --- | --- | --- |
| generated, 60 files | 502 | 450 | 29 | 1 |
| generated, 400 files | 3536 | 2660 | 107 | 1 |

- 12th Gen Intel(R) Core(TM) i7-12700KF, 20 threads; Windows 11 Pro. Measured on 2027-01-02.
