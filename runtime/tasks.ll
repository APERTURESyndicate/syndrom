; The part of the runtime that only programs with tasks have: words of a thread and the way into a fiber.
; The scheduler itself is written in Syndrom: std/core/task.synd.

; 0 - nothing; 1 - how many calls in progress have to end before the task may be cut short, those of a `defer` on the
; ordinary way out in the high half; 2 - the task that runs; 3 - its worker; 4 - the fiber that runs, where the system does
; not know that itself; 5 - whether this thread is the one that writes out what has been printed; 6 - what a trap leaves its
; words in when it ends only what runs under `_guarded`; 7 - how many calls in progress cannot be left in the middle by a
; trap.
@syn_tls = internal thread_local(localexec) global [8 x i64] zeroinitializer, align 8
; 1 - the task is being cut short: every function that sees it releases what it has and returns. It stands by itself, and
; nobody takes its address, so LLVM knows that no other store changes it.
@syn_cut = internal thread_local(localexec) global i64 0, align 8

declare nonnull ptr @llvm.threadlocal.address.p0(ptr nonnull)

!0 = !{!"branch_weights", i32 1, i32 1048576}

define internal ptr @syn_words() nounwind alwaysinline {
  %words = call ptr @llvm.threadlocal.address.p0(ptr @syn_tls)
  ret ptr %words
}

define internal i1 @syn_is_cut() nounwind alwaysinline {
  %cut = call ptr @llvm.threadlocal.address.p0(ptr @syn_cut)
  %flag = load i64, ptr %cut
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

; Under `_guarded` a trap ends only what runs there: its words are kept, and every function in progress releases what it has
; and returns. Where somebody in between cannot be left in the middle, the program ends as usual.
;guarddefine internal void @syn_trap_soft(ptr %reason, i64 %len, ptr %place) nounwind cold noinline {
;guard  %words = call ptr @syn_words()
;guard  %guard_at = getelementptr inbounds i8, ptr %words, i64 48
;guard  %guard = load i64, ptr %guard_at
;guard  %firm_at = getelementptr inbounds i8, ptr %words, i64 56
;guard  %firm = load i64, ptr %firm_at
;guard  %is_guarded = icmp ne i64 %guard, 0
;guard  %is_free = icmp eq i64 %firm, 0
;guard  %is_soft = and i1 %is_guarded, %is_free
;guard  br i1 %is_soft, label %soft, label %hard
;guard
;guardsoft:
;guard  %is_noted = call i1 @syn_guard_note(ptr %reason, i64 %len, ptr %place)
;guard  br i1 %is_noted, label %leave, label %hard
;guard
;guardleave:
;guard  %cut = call ptr @llvm.threadlocal.address.p0(ptr @syn_cut)
;guard  store i64 1, ptr %cut
;guard  ret void
;guard
;guardhard:
;guard  call void @syn_trap_at(ptr %reason, i64 %len, ptr %place)
;guard  unreachable
;guard}
;guard
;guarddefine internal void @syn_firm(i64 %by) nounwind alwaysinline {
;guard  %words = call ptr @llvm.threadlocal.address.p0(ptr @syn_tls)
;guard  %at = getelementptr inbounds i8, ptr %words, i64 56
;guard  %depth = load i64, ptr %at
;guard  %next = add i64 %depth, %by
;guard  store i64 %next, ptr %at
;guard  ret void
;guard}

; While the frame is being released, its task may wait again and cannot be cut short a second time.
define internal void @syn_unwinding(i64 %flag, i64 %by) nounwind alwaysinline {
  %cut = call ptr @llvm.threadlocal.address.p0(ptr @syn_cut)
  store i64 %flag, ptr %cut
  call void @syn_shield(i64 %by)
  ret void
}

; Before the last words of the program: nobody else prints any more, and what another thread has begun to write is written.
; The lock stays taken. A program may trap while it prints, and the output may have nobody who reads it: there is no waiting
; for ever.
define internal void @syn_out_hold() nounwind cold noinline {
entry:
  %words = call ptr @syn_words()
  %mine_at = getelementptr inbounds i8, ptr %words, i64 40
  %mine = load i64, ptr %mine_at
  %is_mine = icmp ne i64 %mine, 0
  br i1 %is_mine, label %exit, label %look

look:
  store i64 1, ptr %mine_at
  %threads_at = getelementptr inbounds [64 x i64], ptr @syn_globals, i64 0, i64 11
  %threads = load atomic i64, ptr %threads_at seq_cst, align 8
  %is_alone = icmp eq i64 %threads, 0
  br i1 %is_alone, label %exit, label %try

try:
  %tries = phi i64 [ 0, %look ], [ %tries.next, %wait ]
  %is_free = call i1 @syn_out_try(ptr getelementptr inbounds ([64 x i64], ptr @syn_globals, i64 0, i64 15))
  %is_enough = icmp eq i64 %tries, 500
  %is_over = or i1 %is_free, %is_enough
  br i1 %is_over, label %exit, label %wait

wait:
  call void @syn_nap()
  %tries.next = add i64 %tries, 1
  br label %try

exit:
  ret void
}

; Runs a function value to its end and returns whether it has been cut short.
define internal i1 @syn_run(ptr %value) nounwind noinline {
  %code = load ptr, ptr %value
  %env_at = getelementptr inbounds i8, ptr %value, i64 8
  %env = load ptr, ptr %env_at
  call void %code(ptr %env)
  %is_cut = call i1 @syn_is_cut()
  %cut = call ptr @llvm.threadlocal.address.p0(ptr @syn_cut)
  store i64 0, ptr %cut
;quit  %words = call ptr @syn_words()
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
  %calls = and i64 %depth, 4294967295
  %is_free = icmp eq i64 %calls, 0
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

; What a fiber or a thread starts with: the argument is the address of a function value. Only a thread comes to the end.
define internal i32 @syn_begin(ptr %value) nounwind {
  %code = load ptr, ptr %value
  %env_at = getelementptr inbounds i8, ptr %value, i64 8
  %env = load ptr, ptr %env_at
  call void %code(ptr %env)
  call void @heap_leave()
  ret i32 0
}

; What the thread has kept goes to the others: the blocks, and the rest of the big one as blocks of 512 bytes. Those of a
; middle size go back to the system.
define internal void @heap_leave() nounwind noinline {
entry:
  %left_at = getelementptr inbounds i8, ptr @heap_kept, i64 8
  br label %rest

rest:
  %left = load i64, ptr %left_at
  %is_enough = icmp uge i64 %left, 512
  br i1 %is_enough, label %cut, label %size

cut:
  %data = load ptr, ptr @heap_kept
  %after = getelementptr inbounds i8, ptr %data, i64 512
  store ptr %after, ptr @heap_kept
  %left.next = sub i64 %left, 512
  store i64 %left.next, ptr %left_at
  call void @heap_free(ptr allocptr %data, i64 512)
  br label %rest

size:
  %step = phi i64 [ 1, %rest ], [ %step, %size ], [ %step.next, %next ]
  call void @heap_share(i64 %step)
  %last_at = getelementptr inbounds [33 x { ptr, i64 }], ptr @heap_kept, i64 0, i64 %step
  %last = load ptr, ptr %last_at
  %is_given = icmp eq ptr %last, null
  br i1 %is_given, label %next, label %size

next:
  %step.next = add i64 %step, 1
  %is_last = icmp eq i64 %step, 32
  br i1 %is_last, label %kind, label %size

kind:
  %kind.at = phi i64 [ 0, %next ], [ %kind.at, %free ], [ %kind.next, %empty ]
  %one_at = getelementptr inbounds [20 x { ptr, i64 }], ptr @heap_middle, i64 0, i64 %kind.at
  %one = load ptr, ptr %one_at
  %no_one = icmp eq ptr %one, null
  br i1 %no_one, label %empty, label %free

free:
  %one.before = load ptr, ptr %one
  store ptr %one.before, ptr %one_at
  call void @raw_free(ptr %one)
  br label %kind

empty:
  %kept_at = getelementptr inbounds i8, ptr %one_at, i64 8
  store i64 0, ptr %kept_at
  %kind.next = add i64 %kind.at, 1
  %is_all = icmp eq i64 %kind.next, 20
  br i1 %is_all, label %exit, label %kind

exit:
  ret void
}
