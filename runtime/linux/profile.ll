; What Linux adds to runtime/profile.ll.

declare i32 @raise(i32)

; Ctrl+C and the wish of the system to end the program. When the counters are written down, the signal comes again and
; does what it does without the profiler, so whoever has started the program sees the same end of it.
define internal void @syn_profile_breaker(i32 %signal) nounwind {
  call void @syn_profile_end()
  %usual = call ptr @signal(i32 %signal, ptr null)
  %sent = call i32 @raise(i32 %signal)
  ret void
}
