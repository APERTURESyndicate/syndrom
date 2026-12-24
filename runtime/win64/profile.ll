; What Windows adds to runtime/profile.ll.

; What Windows calls on a thread of its own when Ctrl+C ends the program.
define internal i32 @syn_profile_breaker(i32 %event) nounwind {
  call void @syn_profile_end()
  ret i32 0
}
