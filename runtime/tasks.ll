; The part of the runtime that only programs with tasks have: words of a thread and the way into a fiber.
; The scheduler itself is written in Syndrom: std/core/task.synd.

; 0 - the task is being cut short: every function that sees it releases what it has and returns;
; 1 - how many calls in progress have to end before that may begin; 2 - the task that runs; 3 - its worker;
; 4 - the fiber that runs, where the system does not know that itself.
@syn_tls = internal thread_local(localexec) global [8 x i64] zeroinitializer, align 8

declare nonnull ptr @llvm.threadlocal.address.p0(ptr nonnull)

!0 = !{!"branch_weights", i32 1, i32 1048576}

define internal ptr @syn_words() nounwind alwaysinline {
  %words = call ptr @llvm.threadlocal.address.p0(ptr @syn_tls)
  ret ptr %words
}

define internal i1 @syn_is_cut() nounwind alwaysinline {
  %words = call ptr @llvm.threadlocal.address.p0(ptr @syn_tls)
  %flag = load i64, ptr %words
  %is_cut = icmp ne i64 %flag, 0
  ret i1 %is_cut
}

define internal void @syn_shield(i64 %by) nounwind alwaysinline {
  %words = call ptr @llvm.threadlocal.address.p0(ptr @syn_tls)
  %at = getelementptr inbounds i8, ptr %words, i64 8
  %depth = load i64, ptr %at
  %next = add i64 %depth, %by
  store i64 %next, ptr %at
  ret void
}

; While the frame is being released, its task may wait again and cannot be cut short a second time.
define internal void @syn_unwinding(i64 %flag, i64 %by) nounwind alwaysinline {
  %words = call ptr @llvm.threadlocal.address.p0(ptr @syn_tls)
  store i64 %flag, ptr %words
  call void @syn_shield(i64 %by)
  ret void
}

; Runs a function value to its end and returns whether it has been cut short.
define internal i1 @syn_run(ptr %value) nounwind noinline {
  %code = load ptr, ptr %value
  %env_at = getelementptr inbounds i8, ptr %value, i64 8
  %env = load ptr, ptr %env_at
  call void %code(ptr %env)
  %is_cut = call i1 @syn_is_cut()
  %words = call ptr @syn_words()
  store i64 0, ptr %words
;quit  %task_at = getelementptr inbounds i8, ptr %words, i64 16
;quit  %task = load i64, ptr %task_at
;quit  %asker = load atomic i64, ptr @syn_quit_task seq_cst, align 8
;quit  %is_asker = icmp eq i64 %task, %asker
;quit  br i1 %is_asker, label %over, label %on
;quitover:
;quit  call void @syn_quit_end()
;quit  br label %on
;quiton:
  ret i1 %is_cut
}

; `exit`: the program ends when the task that has asked for it has released what it holds.
; The status and one more; 0 - nobody has asked for the end.
@syn_quit_mark = internal global i64 0
; The first who has asked, as in the words of its thread; -1 is nobody.
@syn_quit_task = internal global i64 -1

; Where the task cannot be left in the middle, the program ends at once.
define internal void @syn_quit(i64 %code) nounwind cold noinline {
  %words = call ptr @syn_words()
  %depth_at = getelementptr inbounds i8, ptr %words, i64 8
  %depth = load i64, ptr %depth_at
  %is_free = icmp eq i64 %depth, 0
  br i1 %is_free, label %leave, label %now

leave:
  %mark = add i64 %code, 1
  %tried = cmpxchg ptr @syn_quit_mark, i64 0, i64 %mark seq_cst seq_cst, align 8
  %is_first = extractvalue { i64, i1 } %tried, 1
  br i1 %is_first, label %note, label %end

note:
  %task_at = getelementptr inbounds i8, ptr %words, i64 16
  %task = load i64, ptr %task_at
  store atomic i64 %task, ptr @syn_quit_task seq_cst, align 8
  br label %end

end:
  ret void

now:
  %status = trunc i64 %code to i32
  call void @syn_exit(i32 %status)
  unreachable
}

; After `main` and after the task that has asked: the status that has been asked for is the one that counts.
define internal void @syn_quit_end() nounwind {
  %mark = load atomic i64, ptr @syn_quit_mark seq_cst, align 8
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

; What a fiber or a thread starts with: the argument is the address of a function value.
define internal i32 @syn_begin(ptr %value) nounwind {
  %code = load ptr, ptr %value
  %env_at = getelementptr inbounds i8, ptr %value, i64 8
  %env = load ptr, ptr %env_at
  call void %code(ptr %env)
  ret i32 0
}
