; What Windows adds to runtime/tasks.ll.

declare dllimport i8 @TryAcquireSRWLockExclusive(ptr)
declare dllimport void @Sleep(i32)

; Takes a lock of the library when it is free: see std/os/task_win64.synd.
define internal i1 @syn_out_try(ptr %lock) nounwind {
  %tried = call i8 @TryAcquireSRWLockExclusive(ptr %lock)
  %is_free = icmp ne i8 %tried, 0
  ret i1 %is_free
}

; Waits for a millisecond.
define internal void @syn_nap() nounwind {
  call void @Sleep(i32 1)
  ret void
}

; What tells Windows about thread_local variables, usually a part of the CRT.
@_tls_index = global i32 0
@_tls_start = global i8 0, section ".tls"
@_tls_end = global i8 0, section ".tls$ZZZ"
@_tls_used = constant { ptr, ptr, ptr, ptr, i32, i32 } { ptr @_tls_start, ptr @_tls_end, ptr @_tls_index, ptr null, i32 0, i32 0 }, section ".rdata$T", align 8

; What Windows calls on a thread of its own when Ctrl+C is pressed or the console is closed. Returns whether the program
; takes care of that itself.
define internal i32 @syn_breaker(i32 %event) nounwind {
  %at = getelementptr inbounds [64 x i64], ptr @syn_globals, i64 0, i64 23
  %word = load atomic i64, ptr %at seq_cst, align 8
  %is_free = icmp eq i64 %word, 0
  br i1 %is_free, label %none, label %call
none:
  ret i32 0
call:
  %value = inttoptr i64 %word to ptr
  %code = load ptr, ptr %value
  %env_at = getelementptr inbounds i8, ptr %value, i64 8
  %env = load ptr, ptr %env_at
  call void %code(ptr %env)
  ret i32 1
}
