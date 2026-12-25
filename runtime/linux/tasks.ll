; What Linux adds to runtime/tasks.ll: threads and the change of fibers, which the system itself does not know.

declare i32 @pthread_create(ptr, ptr, ptr, ptr)
declare i32 @pthread_attr_init(ptr)
declare i32 @pthread_attr_setdetachstate(ptr, i32)

; Starts a thread that nobody waits for; returns zero when it runs.
define internal i32 @syn_thread_new(ptr %value) nounwind {
  %thread = alloca i64
  %attributes = alloca [64 x i8], align 8
  %ready = call i32 @pthread_attr_init(ptr %attributes)
  %detached = call i32 @pthread_attr_setdetachstate(ptr %attributes, i32 1)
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

; Keeps what a call has to keep on the stack that is left, and takes it from the stack that `to` leads to.
; The first argument is where the top of the old stack is written.
module asm ".text"
module asm ".globl syn_switch"
module asm ".hidden syn_switch"
module asm ".type syn_switch, @function"
module asm ".p2align 4"
module asm "syn_switch:"
module asm "  pushq %rbp"
module asm "  pushq %rbx"
module asm "  pushq %r12"
module asm "  pushq %r13"
module asm "  pushq %r14"
module asm "  pushq %r15"
module asm "  subq $8, %rsp"
module asm "  stmxcsr (%rsp)"
module asm "  fnstcw 4(%rsp)"
module asm "  movq %rsp, (%rdi)"
module asm "  movq %rsi, %rsp"
module asm "  ldmxcsr (%rsp)"
module asm "  fldcw 4(%rsp)"
module asm "  addq $8, %rsp"
module asm "  popq %r15"
module asm "  popq %r14"
module asm "  popq %r13"
module asm "  popq %r12"
module asm "  popq %rbx"
module asm "  popq %rbp"
module asm "  retq"

; A new fiber comes here from its first change: rbx is the address of the function value it runs.
module asm ".globl syn_fiber"
module asm ".hidden syn_fiber"
module asm ".type syn_fiber, @function"
module asm "syn_fiber:"
module asm "  movq %rbx, %rdi"
module asm "  callq syn_begin_fiber"
module asm "  hlt"

declare hidden void @syn_switch(ptr, ptr)
declare hidden void @syn_fiber()

; Takes a lock of the library when it is free: see std/os/linux_port.synd.
define internal i1 @syn_out_try(ptr %lock) nounwind {
  %tried = cmpxchg ptr %lock, i64 0, i64 1 seq_cst seq_cst, align 8
  %is_free = extractvalue { i64, i1 } %tried, 1
  ret i1 %is_free
}

; Waits for a millisecond.
define internal void @syn_nap() nounwind {
  %nothing = call i32 @poll(ptr null, i64 0, i32 1)
  ret void
}

define hidden void @syn_begin_fiber(ptr %value) nounwind {
  %code = call i32 @syn_begin(ptr %value)
  ret void
}

; Prepares a stack that ends at `end`, so that a change to the returned address begins the function value on it.
define internal ptr @syn_fiber_top(ptr %end, ptr %value) nounwind {
  %top = getelementptr i8, ptr %end, i64 -80
  call void @llvm.memset.p0.i64(ptr %top, i8 0, i64 80, i1 false)
  ; The usual ways of counting with fractions: every exception off, to the nearest.
  store i32 8064, ptr %top
  %word_at = getelementptr i8, ptr %top, i64 4
  store i16 895, ptr %word_at
  %value_at = getelementptr i8, ptr %top, i64 40
  store ptr %value, ptr %value_at
  %begin_at = getelementptr i8, ptr %top, i64 56
  store ptr @syn_fiber, ptr %begin_at
  ret ptr %top
}

; What the system calls on Ctrl+C: it only leaves a sign in a pipe. A thread of the library waits for it there and calls
; what the program wants to be called: hardly anything may be done here.
@break_pipe = internal global i32 0

define internal void @syn_breaker(i32 %signal) nounwind {
  %code_at = call ptr @__errno_location()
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
