; `exit` in a program without tasks: the functions in progress release what they have, one after another, and then the
; program ends. With tasks the same is in runtime/tasks.ll.

; 1 - every function that sees it releases what it has and returns.
@syn_cut = internal global i64 0
; How many calls in progress nobody may leave in the middle.
@syn_depth = internal global i64 0
; The status and one more; 0 - nobody has asked for the end.
@syn_quit_mark = internal global i64 0

!0 = !{!"branch_weights", i32 1, i32 1048576}

define internal i1 @syn_is_cut() nounwind alwaysinline {
  %flag = load i64, ptr @syn_cut
  %is_cut = icmp ne i64 %flag, 0
  ret i1 %is_cut
}

define internal void @syn_shield(i64 %by) nounwind alwaysinline {
  %depth = load i64, ptr @syn_depth
  %next = add i64 %depth, %by
  store i64 %next, ptr @syn_depth
  ret void
}

define internal void @syn_unwinding(i64 %flag, i64 %by) nounwind alwaysinline {
  store i64 %flag, ptr @syn_cut
  call void @syn_shield(i64 %by)
  ret void
}

; Where nobody may leave, the program ends at once.
define internal void @syn_quit(i64 %code) nounwind cold noinline {
  %depth = load i64, ptr @syn_depth
  %is_free = icmp eq i64 %depth, 0
  br i1 %is_free, label %leave, label %now

leave:
  %mark = add i64 %code, 1
  store i64 %mark, ptr @syn_quit_mark
  ret void

now:
  %status = trunc i64 %code to i32
  call void @syn_exit(i32 %status)
  unreachable
}

; After `main`: the status that has been asked for is the one that counts.
define internal void @syn_quit_end() nounwind {
  %mark = load i64, ptr @syn_quit_mark
  %is_asked = icmp ne i64 %mark, 0
  br i1 %is_asked, label %now, label %no

now:
  %code = sub i64 %mark, 1
  %status = trunc i64 %code to i32
  call void @syn_exit(i32 %status)
  unreachable

no:
  ret void
}
