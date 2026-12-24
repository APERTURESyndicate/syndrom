; Runtime for WebAssembly: what runtime/common.ll asks for. The host is the module that `synd build` writes beside the
; program (runtime/wasm/glue.js), or the machine for plugins.

declare i32 @syndrom.write(i32, ptr, i32) nounwind "wasm-import-module"="syndrom" "wasm-import-name"="write"
; It throws, so nothing after it runs.
declare void @syndrom.leave(i32) noreturn nounwind "wasm-import-module"="syndrom" "wasm-import-name"="leave"
declare void @syndrom.entropy(ptr, i32) nounwind "wasm-import-module"="syndrom" "wasm-import-name"="entropy"
declare double @syndrom.rest(double, double) nounwind memory(none) "wasm-import-module"="syndrom" "wasm-import-name"="rest"
declare double @syndrom.fma(double, double, double) nounwind memory(none) "wasm-import-module"="syndrom" "wasm-import-name"="fma"
declare float @syndrom.fmaf(float, float, float) nounwind memory(none) "wasm-import-module"="syndrom" "wasm-import-name"="fmaf"
declare i32 @llvm.wasm.memory.size.i32(i32)
declare i32 @llvm.wasm.memory.grow.i32(i32, i32)

@__heap_base = external global i8
; Read as if anything could stand there: LLVM would take the heap for that one byte.
@heap_start = internal global ptr @__heap_base

; The free blocks: a bit for every list that is not empty, the end of the heap, the lists.
@heap_state = internal global [200 x i64] zeroinitializer

define hidden void @syn_begin() nounwind "wasm-export-name"="$begin" {
  call void @syndrom.entropy(ptr @syn_hash_seed, i32 8)
  ret void
}

; The memory stays as it is after `main`: the functions of the program may be called further.
define hidden i32 @syn_start() nounwind "wasm-export-name"="$main" {
  %code = call i64 @syn_main()
;quit  call void @syn_quit_end()
  call void @syn_flush()
  %status = trunc i64 %code to i32
  ret i32 %status
}

define internal void @leave(i32 %status) noreturn nounwind cold {
  call void @syndrom.leave(i32 %status)
  unreachable
}

define internal i64 @write_some(i32 %which, ptr %text, i64 %len) nounwind {
  %size = trunc i64 %len to i32
  %count = call i32 @syndrom.write(i32 %which, ptr %text, i32 %size)
  %wide = zext i32 %count to i64
  ret i64 %wide
}

; The host gets every line as soon as it is whole.
define internal i32 @out_kind() nounwind noinline cold {
  ret i32 1
}

; The heap itself is std/os/wasm_heap.synd.
define internal ptr @raw_alloc(i64 %bytes) nounwind {
  %data = call ptr @heap_take(i64 %bytes)
  ret ptr %data
}

define internal ptr @raw_realloc(ptr %data, i64 %bytes) nounwind {
  %grown = call ptr @heap_resize(ptr %data, i64 %bytes)
  ret ptr %grown
}

define internal void @raw_free(ptr %data) nounwind {
  call void @heap_give(ptr %data)
  ret void
}

define internal ptr @syn_heap() nounwind alwaysinline {
  ret ptr @heap_state
}

define internal i64 @syn_heap_base() nounwind alwaysinline {
  %start = load volatile ptr, ptr @heap_start
  %base = ptrtoint ptr %start to i64
  ret i64 %base
}

define internal i64 @syn_memory_end() nounwind alwaysinline {
  %pages = call i32 @llvm.wasm.memory.size.i32(i32 0)
  %wide = zext i32 %pages to i64
  %end = shl i64 %wide, 16
  ret i64 %end
}

; False when the host gives no more.
define internal i8 @syn_memory_grow(i64 %pages) nounwind noinline {
  %count = trunc i64 %pages to i32
  %before = call i32 @llvm.wasm.memory.grow.i32(i32 0, i32 %count)
  %is_grown = icmp ne i32 %before, -1
  %answer = zext i1 %is_grown to i8
  ret i8 %answer
}

define internal i32 @memcmp(ptr readonly captures(none) %a, ptr readonly captures(none) %b, i64 %size) nounwind memory(argmem: read) {
entry:
  %wide = and i64 %size, -8
  br label %words

words:
  %at = phi i64 [ 0, %entry ], [ %at.next, %same ]
  %is_over = icmp eq i64 %at, %wide
  br i1 %is_over, label %bytes, label %word

word:
  %pa = getelementptr inbounds i8, ptr %a, i64 %at
  %pb = getelementptr inbounds i8, ptr %b, i64 %at
  %va = load i64, ptr %pa, align 1
  %vb = load i64, ptr %pb, align 1
  %is_same = icmp eq i64 %va, %vb
  br i1 %is_same, label %same, label %bytes

same:
  %at.next = add i64 %at, 8
  br label %words

bytes:
  %from = phi i64 [ %at, %words ], [ %at, %word ]
  br label %byte

byte:
  %i = phi i64 [ %from, %bytes ], [ %i.next, %equal ]
  %is_done = icmp eq i64 %i, %size
  br i1 %is_done, label %none, label %look

look:
  %qa = getelementptr inbounds i8, ptr %a, i64 %i
  %qb = getelementptr inbounds i8, ptr %b, i64 %i
  %ca = load i8, ptr %qa
  %cb = load i8, ptr %qb
  %is_equal = icmp eq i8 %ca, %cb
  br i1 %is_equal, label %equal, label %differ

equal:
  %i.next = add i64 %i, 1
  br label %byte

differ:
  %wa = zext i8 %ca to i32
  %wb = zext i8 %cb to i32
  %answer = sub i32 %wa, %wb
  ret i32 %answer

none:
  ret i32 0
}

; What LLVM calls where the machine has no instruction. The linker leaves out those that nothing needs.

define hidden double @fmod(double %a, double %b) nounwind {
  %rest = call double @syndrom.rest(double %a, double %b)
  ret double %rest
}

define hidden float @fmodf(float %a, float %b) nounwind {
  %x = fpext float %a to double
  %y = fpext float %b to double
  %rest = call double @syndrom.rest(double %x, double %y)
  %short = fptrunc double %rest to float
  ret float %short
}

define hidden double @fma(double %a, double %b, double %c) nounwind {
  %made = call double @syndrom.fma(double %a, double %b, double %c)
  ret double %made
}

define hidden float @fmaf(float %a, float %b, float %c) nounwind {
  %made = call float @syndrom.fmaf(float %a, float %b, float %c)
  ret float %made
}

define hidden i32 @strlen(ptr %text) nounwind "no-builtins" {
entry:
  br label %next

next:
  %at = phi i32 [ 0, %entry ], [ %at.next, %next ]
  %place = getelementptr i8, ptr %text, i32 %at
  %byte = load i8, ptr %place
  %at.next = add i32 %at, 1
  %is_end = icmp eq i8 %byte, 0
  br i1 %is_end, label %exit, label %next

exit:
  ret i32 %at
}

; The product of two numbers of 128 bits, by halves of 32. The optimiser would see what is meant and put a call of this
; very function here.
define hidden void @__multi3(ptr sret(i128) align 16 %to, i64 %al, i64 %ah, i64 %bl, i64 %bh) nounwind noinline optnone {
  %a0 = and i64 %al, 4294967295
  %a1 = lshr i64 %al, 32
  %b0 = and i64 %bl, 4294967295
  %b1 = lshr i64 %bl, 32
  %p00 = mul i64 %a0, %b0
  %p01 = mul i64 %a0, %b1
  %p10 = mul i64 %a1, %b0
  %p11 = mul i64 %a1, %b1
  %c0 = lshr i64 %p00, 32
  %m0 = add i64 %p10, %c0
  %m1 = and i64 %m0, 4294967295
  %m2 = lshr i64 %m0, 32
  %m3 = add i64 %p01, %m1
  %m4 = lshr i64 %m3, 32
  %h0 = add i64 %p11, %m2
  %h1 = add i64 %h0, %m4
  %l0 = mul i64 %al, %bl
  %x0 = mul i64 %al, %bh
  %x1 = mul i64 %ah, %bl
  %h2 = add i64 %h1, %x0
  %h3 = add i64 %h2, %x1
  store i64 %l0, ptr %to
  %high_at = getelementptr inbounds i8, ptr %to, i32 8
  store i64 %h3, ptr %high_at
  ret void
}

define internal i64 @syn_cycles() nounwind alwaysinline {
  %now = call i64 @llvm.readcyclecounter()
  ret i64 %now
}

; The one thread takes free locks as a task that nothing else runs beside. Whatever is not used is left out.
@syn_tls = internal global [8 x i64] zeroinitializer, align 8

define internal ptr @syn_words() nounwind alwaysinline {
  ret ptr @syn_tls
}

; A task never starts here: the compiler refuses `task`.
define internal i1 @syn_run(ptr %value) nounwind {
  ret i1 false
}
