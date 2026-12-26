; Runtime for macOS on Apple silicon, on top of libSystem: what runtime/common.ll asks for.

declare i32 @memcmp(ptr readonly captures(none), ptr readonly captures(none), i64) nounwind memory(argmem: read)
declare void @_exit(i32) noreturn
declare i64 @write(i32, ptr, i64)
declare i32 @isatty(i32)
declare i32 @fcntl(i32, i32, ...)
declare i32 @open(ptr, i32, ...)
declare i32 @poll(ptr, i32, i32)
declare ptr @malloc(i64)
declare ptr @realloc(ptr, i64)
declare void @free(ptr)
declare i32 @sigaltstack(ptr, ptr)
declare i32 @access(ptr, i32)
declare i32 @sigaction(i32, ptr, ptr)
declare ptr @signal(i32, ptr)
declare i32 @kill(i32, i32)
declare i32 @fflush(ptr)
declare i32 @getentropy(ptr, i64)
declare i64 @clock_gettime_nsec_np(i32)
declare ptr @__error()
declare ptr @dlopen(ptr, i32)
declare ptr @dlsym(ptr, ptr)
declare i64 @strlen(ptr)

@dev_null = private constant [10 x i8] c"/dev/null\00"
@argument_count = internal global i32 0
@argument_list = internal global ptr null
; What the handler of an overflow runs on: there is no room left on the stack itself.
@spare_stack = internal global [65536 x i8] zeroinitializer, align 16

; The loader calls it, as LC_MAIN of the file says, when libSystem is ready.
define i32 @main(i32 %count, ptr %list) nounwind {
  store i32 %count, ptr @argument_count
  store ptr %list, ptr @argument_list
  call void @open_streams()
  ; SIGPIPE, SIG_IGN: a reader that has left is noticed by the failed writing, not by the death of the program.
  %pipe = call ptr @signal(i32 13, ptr inttoptr (i64 1 to ptr))
  call void @syn_guard_stack(ptr @spare_stack)
  ; SIGSEGV and SIGBUS: which of them comes of a page that nobody may touch is up to the system.
  call void @watch_faults(i32 11)
  call void @watch_faults(i32 10)
  %seed = call i64 @syn_prepare()
  call void @syn_go(i64 %seed)
  unreachable
}

define internal i64 @syn_prepare() nounwind {
  %seed_at = alloca i64
  store i64 0, ptr %seed_at
  %filled = call i32 @getentropy(ptr %seed_at, i64 8)
  %seed = load i64, ptr %seed_at
  ret i64 %seed
}

;libdeclare void @os_unfair_lock_lock(ptr)
;libdeclare void @os_unfair_lock_unlock(ptr)
;lib@lib_lock = internal global i32 0
;lib
;libdefine internal void @syn_lib_lock() nounwind {
;lib  call void @os_unfair_lock_lock(ptr @lib_lock)
;lib  ret void
;lib}
;lib
;libdefine internal void @syn_lib_unlock() nounwind {
;lib  call void @os_unfair_lock_unlock(ptr @lib_lock)
;lib  ret void
;lib}

; Files that the program opens must not get the numbers of streams that were closed before it started.
define internal void @open_streams() nounwind {
entry:
  br label %next

next:
  %file = phi i32 [ 0, %entry ], [ %file.next, %step ]
  %flags = call i32 (i32, i32, ...) @fcntl(i32 %file, i32 1)
  %is_closed = icmp slt i32 %flags, 0
  br i1 %is_closed, label %fill, label %step

fill:
  %filled = call i32 (ptr, i32, ...) @open(ptr @dev_null, i32 2)
  br label %step

step:
  %file.next = add i32 %file, 1
  %is_over = icmp eq i32 %file.next, 3
  br i1 %is_over, label %exit, label %next

exit:
  ret void
}

; Every thread needs 64 KB of its own for the report about an overflow of its stack; the least is MINSIGSTKSZ, 32 KB.
define internal void @syn_guard_stack(ptr %room) nounwind {
  ; stack_t has the size before the flags here.
  %stack = alloca { ptr, i64, i32 }
  store ptr %room, ptr %stack
  %size_at = getelementptr inbounds i8, ptr %stack, i64 8
  store i64 65536, ptr %size_at
  %flags_at = getelementptr inbounds i8, ptr %stack, i64 16
  store i32 0, ptr %flags_at
  %done = call i32 @sigaltstack(ptr %stack, ptr null)
  ret void
}

; What the system calls on a signal to end while the program outlives it: the word _PROC_BREAK gets its number. Ctrl+C
; has reached the whole console, any other signal only this program, so it goes on to those that it has started. Their
; numbers are in the blocks of the word _PROC_WARDS: the place of the next block and 63 numbers, a zero where there is none.
define internal void @syn_break_note(i32 %signal) nounwind {
entry:
  %code = zext i32 %signal to i64
  store atomic i64 %code, ptr getelementptr inbounds ([64 x i64], ptr @syn_globals, i64 0, i64 47) seq_cst, align 8
  %is_console = icmp eq i32 %signal, 2
  br i1 %is_console, label %exit, label %pass_on

pass_on:
  ; What the signal has interrupted may be about to read its own error.
  %error_at = call ptr @__error()
  %error = load i32, ptr %error_at
  br label %block

block:
  %from = phi ptr [ getelementptr inbounds ([64 x i64], ptr @syn_globals, i64 0, i64 48), %pass_on ], [ %room, %step ]
  %address = load atomic i64, ptr %from seq_cst, align 8
  %room = inttoptr i64 %address to ptr
  %is_over = icmp eq i64 %address, 0
  br i1 %is_over, label %done, label %item

item:
  %at = phi i64 [ 1, %block ], [ %at.next, %step ]
  %place = getelementptr inbounds i64, ptr %room, i64 %at
  %id = load atomic i64, ptr %place seq_cst, align 8
  %is_empty = icmp eq i64 %id, 0
  br i1 %is_empty, label %step, label %send

send:
  %number = trunc i64 %id to i32
  %sent = call i32 @kill(i32 %number, i32 %signal)
  br label %step

step:
  %at.next = add i64 %at, 1
  %is_last = icmp eq i64 %at.next, 64
  br i1 %is_last, label %block, label %item

done:
  store i32 %error, ptr %error_at
  br label %exit

exit:
  ret void
}

; The linker gives these names to the ends of a section.
;deep@"\01section$start$__TEXT$__synr" = external global i8
;deep@"\01section$end$__TEXT$__synr" = external global i8
;deepdefine internal i64 @syn_deep_from() nounwind alwaysinline {
;deep  ret i64 ptrtoint (ptr @"\01section$start$__TEXT$__synr" to i64)
;deep}
;deepdefine internal i64 @syn_deep_to() nounwind alwaysinline {
;deep  ret i64 ptrtoint (ptr @"\01section$end$__TEXT$__synr" to i64)
;deep}

; A function of a C library may go down by a big frame at once and end the stack far below what there is of it, so the
; search begins where something can be read. `access` answers EFAULT where that is not so, and no signal comes of it.
;deepdefine internal i64 @syn_deep_top(i64 %top) nounwind {
;deepentry:
;deep  br label %look
;deep
;deeplook:
;deep  %at = phi i64 [ %top, %entry ], [ %at.next, %next ]
;deep  %count = phi i64 [ 0, %entry ], [ %count.next, %next ]
;deep  %place = inttoptr i64 %at to ptr
;deep  %known = call i32 @access(ptr %place, i32 0)
;deep  %is_known = icmp eq i32 %known, 0
;deep  br i1 %is_known, label %done, label %ask
;deep
;deepask:
;deep  %error_at = call ptr @__error()
;deep  %error = load i32, ptr %error_at
;deep  %is_absent = icmp eq i32 %error, 14
;deep  %is_more = icmp ult i64 %count, 128
;deep  %goes_on = and i1 %is_absent, %is_more
;deep  br i1 %goes_on, label %next, label %done
;deep
;deepnext:
;deep  %page = and i64 %at, -4096
;deep  %at.next = add i64 %page, 4096
;deep  %count.next = add i64 %count, 1
;deep  br label %look
;deep
;deepdone:
;deep  ret i64 %at
;deep}

define internal void @watch_faults(i32 %signal) nounwind {
  ; struct sigaction: the handler, the signals it holds back, the flags.
  %action = alloca { ptr, i32, i32 }
  ; SA_SIGINFO and SA_ONSTACK.
  store { ptr, i32, i32 } { ptr @syn_on_fault, i32 0, i32 65 }, ptr %action
  %done = call i32 @sigaction(i32 %signal, ptr %action, ptr null)
  ret void
}

declare void @llvm.memset.p0.i64(ptr, i8, i64, i1)

; A fault close to the top of the stack means that the stack is over. Any other one is not ours: with the usual handler
; back in place it happens again and ends the program.
define internal void @syn_on_fault(i32 %signal, ptr %info, ptr %context) nounwind {
  ; si_addr of siginfo_t.
  %fault_at = getelementptr inbounds i8, ptr %info, i64 24
  %fault = load i64, ptr %fault_at
  ; uc_mcontext of ucontext_t leads to the registers: 16 bytes about the fault, x0 to x28, fp, lr and sp.
  %registers_at = getelementptr inbounds i8, ptr %context, i64 48
  %registers = load ptr, ptr %registers_at
  %top_at = getelementptr inbounds i8, ptr %registers, i64 264
  %top = load i64, ptr %top_at
  %far = sub i64 %fault, %top
  %shifted = add i64 %far, 65536
  %is_close = icmp ult i64 %shifted, 131072
  br i1 %is_close, label %trap, label %other

trap:
;deep  %where_at = getelementptr inbounds i8, ptr %registers, i64 272
;deep  %where = load i64, ptr %where_at
;deep  %there = call i64 @syn_deep_top(i64 %top)
;deep  call void @syn_trap_deep(i64 %where, i64 %there)
  call void @syn_trap_at(ptr @stack_overflow, i64 14, ptr null)
  unreachable

other:
  %usual = call ptr @signal(i32 %signal, ptr null)
  ret void
}

; A program may not read the counter of the processor here, so the cycles are nanoseconds: CLOCK_UPTIME_RAW.
define internal i64 @syn_cycles() nounwind {
  %now = call i64 @clock_gettime_nsec_np(i32 8)
  ret i64 %now
}

; What C libraries have printed is written out; the rest of the program is over at once.
define internal void @leave(i32 %status) noreturn nounwind cold {
  %written = call i32 @fflush(ptr null)
  call void @_exit(i32 %status)
  unreachable
}

define internal i64 @write_some(i32 %which, ptr %text, i64 %len) nounwind {
entry:
  %wait = alloca { i32, i16, i16 }
  br label %try

try:
  %count = call i64 @write(i32 %which, ptr %text, i64 %len)
  %is_done = icmp sgt i64 %count, 0
  br i1 %is_done, label %done, label %look

done:
  ret i64 %count

look:
  %code_at = call ptr @__error()
  %code = load i32, ptr %code_at
  switch i32 %code, label %lost [
    i32 4, label %try
    i32 35, label %full
  ]

; Somebody has made the stream one that does not wait, so it is waited for here.
full:
  store i32 %which, ptr %wait
  %events_at = getelementptr inbounds i8, ptr %wait, i64 4
  store i32 4, ptr %events_at
  %ready = call i32 @poll(ptr %wait, i32 1, i32 -1)
  br label %try

lost:
  ret i64 0
}

define internal i32 @out_kind() nounwind noinline cold {
  %answer = call i32 @isatty(i32 1)
  %is_console = icmp ne i32 %answer, 0
  %kind = select i1 %is_console, i32 1, i32 2
  ret i32 %kind
}

define internal ptr @raw_alloc(i64 %bytes) nounwind alwaysinline {
  %data = call ptr @malloc(i64 %bytes)
  ret ptr %data
}

define internal ptr @raw_realloc(ptr %data, i64 %bytes) nounwind alwaysinline {
  %grown = call ptr @realloc(ptr %data, i64 %bytes)
  ret ptr %grown
}

define internal void @raw_free(ptr %data) nounwind alwaysinline {
  call void @free(ptr %data)
  ret void
}

@dlopen_failed = private constant [31 x i8] c"a library of the system is lost"

; The address of a function from a library that a program can do without. Whoever calls it has made sure before that the
; library is there. The names of the library stand one after another, each with a zero, an empty one at the end.
define internal ptr @syn_late(ptr %libraries, ptr %name) nounwind noinline cold {
entry:
  br label %next

next:
  %library = phi ptr [ %libraries, %entry ], [ %after, %step ]
  %first = load i8, ptr %library
  %is_over = icmp eq i8 %first, 0
  br i1 %is_over, label %lost, label %open

open:
  %handle = call ptr @dlopen(ptr %library, i32 2)
  %is_absent = icmp eq ptr %handle, null
  br i1 %is_absent, label %step, label %look

look:
  %found = call ptr @dlsym(ptr %handle, ptr %name)
  %is_lost = icmp eq ptr %found, null
  br i1 %is_lost, label %step, label %done

done:
  ret ptr %found

step:
  %size = call i64 @strlen(ptr %library)
  %bytes = add i64 %size, 1
  %after = getelementptr inbounds i8, ptr %library, i64 %bytes
  br label %next

lost:
  call void @syn_trap_at(ptr @dlopen_failed, i64 31, ptr null)
  unreachable
}

; For the library: how many arguments the program has got and where they are.
define internal i32 @syn_argument_count() nounwind {
  %count = load i32, ptr @argument_count
  ret i32 %count
}

define internal ptr @syn_argument_list() nounwind {
  %list = load ptr, ptr @argument_list
  ret ptr %list
}
