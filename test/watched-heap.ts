// Puts a heap that watches the program between it and the system: a block that is given back twice, a write past its end
// and blocks that are left when `main` is over end the program. New blocks hold 0xCD and old ones 0xDD, so that whatever
// reads them prints something else. Blocks given back are kept, up to half a gigabyte of them.
const live = "0x4C4956455F424C4B";
const dead = "0x444541445F424C4B";

const heap = `
@heap_left = internal global i64 0
@heap_dead = internal global i64 0
@heap_twice = private constant [18 x i8] c"block freed twice "
@heap_alien = private constant [12 x i8] c"not a block "
@heap_past = private constant [21 x i8] c"write past the block "
@heap_leak = private constant [12 x i8] c"blocks left "
declare void @llvm.memset.p0.i64(ptr, i8, i64, i1)

define internal ptr @raw_alloc(i64 %bytes) nounwind noinline {
  %more = add i64 %bytes, 24
  %raw = call ptr @true_alloc(i64 %more)
  %lost = icmp eq ptr %raw, null
  br i1 %lost, label %none, label %mark
none:
  ret ptr null
mark:
  store i64 ${BigInt(live)}, ptr %raw
  %size_at = getelementptr i8, ptr %raw, i64 8
  store i64 %bytes, ptr %size_at
  %data = getelementptr i8, ptr %raw, i64 16
  call void @llvm.memset.p0.i64(ptr %data, i8 -51, i64 %bytes, i1 false)
  %end = getelementptr i8, ptr %data, i64 %bytes
  store i64 ${BigInt(live)}, ptr %end, align 1
  %before = atomicrmw add ptr @heap_left, i64 1 seq_cst
  ret ptr %data
}

define internal ptr @raw_realloc(ptr %data, i64 %bytes) nounwind noinline {
  %fresh = call ptr @raw_alloc(i64 %bytes)
  %size_at = getelementptr i8, ptr %data, i64 -8
  %old = load i64, ptr %size_at
  %kept = call i64 @llvm.umin.i64(i64 %old, i64 %bytes)
  call void @llvm.memcpy.p0.p0.i64(ptr %fresh, ptr %data, i64 %kept, i1 false)
  call void @raw_free(ptr %data)
  ret ptr %fresh
}

define internal void @raw_free(ptr %data) nounwind noinline {
  %raw = getelementptr i8, ptr %data, i64 -16
  %mark = load i64, ptr %raw
  switch i64 %mark, label %alien [
    i64 ${BigInt(live)}, label %known
    i64 ${BigInt(dead)}, label %twice
  ]
alien:
  call void @syn_trap_at(ptr @heap_alien, i64 11, ptr null)
  unreachable
twice:
  call void @syn_trap_at(ptr @heap_twice, i64 17, ptr null)
  unreachable
known:
  %size_at = getelementptr i8, ptr %data, i64 -8
  %bytes = load i64, ptr %size_at
  %end = getelementptr i8, ptr %data, i64 %bytes
  %last = load i64, ptr %end, align 1
  %whole = icmp eq i64 %last, ${BigInt(live)}
  br i1 %whole, label %release, label %past
past:
  call void @syn_trap_at(ptr @heap_past, i64 20, ptr null)
  unreachable
release:
  call void @llvm.memset.p0.i64(ptr %data, i8 -35, i64 %bytes, i1 false)
  store i64 ${BigInt(dead)}, ptr %raw
  %before = atomicrmw sub ptr @heap_left, i64 1 seq_cst
  %kept = atomicrmw add ptr @heap_dead, i64 %bytes seq_cst
  %many = icmp ugt i64 %kept, 536870912
  br i1 %many, label %away, label %exit
away:
  call void @true_free(ptr %raw)
  br label %exit
exit:
  ret void
}

define internal void @heap_report() nounwind noinline {
  %left = load atomic i64, ptr @heap_left seq_cst, align 8
  %clean = icmp eq i64 %left, 0
  br i1 %clean, label %exit, label %leak
leak:
  %digits = alloca [24 x i8]
  br label %next
next:
  %number = phi i64 [ %left, %leak ], [ %rest, %next ]
  %at = phi i64 [ 24, %leak ], [ %place, %next ]
  %place = sub i64 %at, 1
  %rest = udiv i64 %number, 10
  %digit = urem i64 %number, 10
  %sign = add i64 %digit, 48
  %byte = trunc i64 %sign to i8
  %to = getelementptr i8, ptr %digits, i64 %place
  store i8 %byte, ptr %to
  %more = icmp ne i64 %rest, 0
  br i1 %more, label %next, label %say
say:
  %len = sub i64 24, %place
  call void @syn_flush()
  call void @syn_put_error(ptr @heap_leak, i64 12)
  call void @syn_put_error(ptr %to, i64 %len)
  call void @syn_put_error(ptr @newline, i64 1)
  call void @syn_exit(i32 101)
  unreachable
exit:
  ret void
}
`;

export function watchHeap(ll: string): string {
  const own = ll.replace(/^(define internal [^@]*@)raw_(alloc|realloc|free)\(/gm, "$1true_$2(");
  const start = "  %code = call i64 @syn_main()\n";
  if (own === ll || !own.includes(start)) throw new Error("watchHeap: the runtime looks different");
  return own.replace(start, `${start}  call void @heap_report()\n`) + (own.includes("declare void @llvm.memset.p0.i64(") ? heap.replace(/^declare .*\n/m, "") : heap);
}
