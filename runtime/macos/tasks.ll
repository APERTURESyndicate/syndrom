; What macOS adds to runtime/tasks.ll: threads and the change of fibers, which the system itself does not know.

declare i32 @pthread_create(ptr, ptr, ptr, ptr)
declare i32 @pthread_attr_init(ptr)
declare i32 @pthread_attr_setdetachstate(ptr, i32)
declare i32 @pthread_attr_setstacksize(ptr, i64)

; Starts a thread that nobody waits for; returns zero when it runs.
define internal i32 @syn_thread_new(ptr %value) nounwind {
  %thread = alloca i64
  %attributes = alloca [64 x i8], align 8
  %ready = call i32 @pthread_attr_init(ptr %attributes)
  ; PTHREAD_CREATE_DETACHED.
  %detached = call i32 @pthread_attr_setdetachstate(ptr %attributes, i32 2)
  ; As much as the first thread has; without this there would be 512 KB.
  %sized = call i32 @pthread_attr_setstacksize(ptr %attributes, i64 8388608)
  %code = call i32 @pthread_create(ptr %thread, ptr %attributes, ptr @syn_thread, ptr %value)
  ret i32 %code
}

define internal ptr @syn_thread(ptr %value) nounwind {
  %room = call ptr @malloc(i64 65536)
  call void @syn_guard_stack(ptr %room)
  %code = call i32 @syn_begin(ptr %value)
  call void @free(ptr %room)
  ret ptr null
}

; Keeps what a call has to keep on the stack that is left, and takes it from the stack that `to` leads to: x19 to x30, the
; lower halves of v8 to v15 and the ways of counting with fractions, which are written only when they differ, for that is
; slow. x18 belongs to the system. The first argument is where the top of the old stack is written.
module asm ".text"
module asm ".private_extern _syn_switch"
module asm ".globl _syn_switch"
module asm ".p2align 4"
module asm "_syn_switch:"
module asm "  sub sp, sp, #176"
module asm "  stp x19, x20, [sp]"
module asm "  stp x21, x22, [sp, #16]"
module asm "  stp x23, x24, [sp, #32]"
module asm "  stp x25, x26, [sp, #48]"
module asm "  stp x27, x28, [sp, #64]"
module asm "  stp x29, x30, [sp, #80]"
module asm "  stp d8, d9, [sp, #96]"
module asm "  stp d10, d11, [sp, #112]"
module asm "  stp d12, d13, [sp, #128]"
module asm "  stp d14, d15, [sp, #144]"
module asm "  mrs x9, fpcr"
module asm "  str x9, [sp, #160]"
module asm "  mov x10, sp"
module asm "  str x10, [x0]"
module asm "  mov sp, x1"
module asm "  ldr x10, [sp, #160]"
module asm "  cmp x9, x10"
module asm "  b.eq Lsyn_same_ways"
module asm "  msr fpcr, x10"
module asm "Lsyn_same_ways:"
module asm "  ldp x19, x20, [sp]"
module asm "  ldp x21, x22, [sp, #16]"
module asm "  ldp x23, x24, [sp, #32]"
module asm "  ldp x25, x26, [sp, #48]"
module asm "  ldp x27, x28, [sp, #64]"
module asm "  ldp x29, x30, [sp, #80]"
module asm "  ldp d8, d9, [sp, #96]"
module asm "  ldp d10, d11, [sp, #112]"
module asm "  ldp d12, d13, [sp, #128]"
module asm "  ldp d14, d15, [sp, #144]"
module asm "  add sp, sp, #176"
module asm "  ret"

; A new fiber comes here from its first change: x19 is the address of the function value it runs.
module asm ".private_extern _syn_fiber"
module asm ".globl _syn_fiber"
module asm ".p2align 2"
module asm "_syn_fiber:"
module asm "  mov x0, x19"
module asm "  bl _syn_begin_fiber"
module asm "  brk #1"

declare hidden void @syn_switch(ptr, ptr)
declare void @syn_fiber()
declare zeroext i1 @os_unfair_lock_trylock(ptr)

; Takes a lock of the library when it is free: see std/os/macos_port.synd.
define internal i1 @syn_out_try(ptr %lock) nounwind {
  %is_free = call zeroext i1 @os_unfair_lock_trylock(ptr %lock)
  ret i1 %is_free
}

; Waits for a millisecond.
define internal void @syn_nap() nounwind {
  %nothing = call i32 @poll(ptr null, i32 0, i32 1)
  ret void
}

define hidden void @syn_begin_fiber(ptr %value) nounwind {
  %code = call i32 @syn_begin(ptr %value)
  ret void
}

; Prepares a stack that ends at `end`, so that a change to the returned address begins the function value on it. Zeros are
; the usual ways of counting with fractions, and a frame of zero ends the walk of a debugger.
define internal ptr @syn_fiber_top(ptr %end, ptr %value) nounwind {
  %top = getelementptr i8, ptr %end, i64 -176
  call void @llvm.memset.p0.i64(ptr %top, i8 0, i64 176, i1 false)
  store ptr %value, ptr %top
  %begin_at = getelementptr i8, ptr %top, i64 88
  store ptr @syn_fiber, ptr %begin_at
  ret ptr %top
}

; What the system calls on Ctrl+C: it only leaves a sign in a pipe. A thread of the library waits for it there and calls
; what the program wants to be called: hardly anything may be done here.
@break_pipe = internal global i32 0

define internal void @syn_breaker(i32 %signal) nounwind {
  %code_at = call ptr @__error()
  %code = load i32, ptr %code_at
  %sign = alloca i8
  store i8 1, ptr %sign
  %pipe = load i32, ptr @break_pipe
  %written = call i64 @write(i32 %pipe, ptr %sign, i64 1)
  store i32 %code, ptr %code_at
  ret void
}

define internal void @syn_break_into(i32 %pipe) nounwind {
  store i32 %pipe, ptr @break_pipe
  ret void
}

; The end of a wait that a thread is told to leave: the signal itself does nothing.
define internal void @syn_nudged(i32 %signal) nounwind {
  ret void
}

define internal ptr @syn_nudge() nounwind {
  ret ptr @syn_nudged
}
