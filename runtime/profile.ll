; The part of the runtime that only `synd profile` puts into a program: how much is taken from the heap, and the ways
; into std/core/_profile.synd. Lines of common.ll that begin with `;profile` belong to it as well. A system adds
; `syn_profile_breaker`, which Ctrl+C calls.

; Of a thread: how many blocks and bytes it has taken, and its handle.
@syn_noted = internal thread_local(localexec) global [3 x i64] zeroinitializer, align 8
; Of the whole program: blocks and bytes.
@syn_noted_all = internal global [2 x i64] zeroinitializer, align 8

define internal void @syn_note(i64 %bytes) nounwind {
  %blocks = load i64, ptr @syn_noted
  %blocks.next = add i64 %blocks, 1
  store i64 %blocks.next, ptr @syn_noted
  %sum_at = getelementptr inbounds i8, ptr @syn_noted, i64 8
  %sum = load i64, ptr %sum_at
  %sum.next = add i64 %sum, %bytes
  store i64 %sum.next, ptr %sum_at
  %all_blocks = atomicrmw add ptr @syn_noted_all, i64 1 monotonic
  %all_bytes_at = getelementptr inbounds i8, ptr @syn_noted_all, i64 8
  %all_bytes = atomicrmw add ptr %all_bytes_at, i64 %bytes monotonic
  ret void
}

; A block that has moved to grow counts only for what it has got more.
define internal void @syn_note_less(i64 %bytes) nounwind {
  %sum_at = getelementptr inbounds i8, ptr @syn_noted, i64 8
  %sum = load i64, ptr %sum_at
  %sum.next = sub i64 %sum, %bytes
  store i64 %sum.next, ptr %sum_at
  %all_bytes_at = getelementptr inbounds i8, ptr @syn_noted_all, i64 8
  %all_bytes = atomicrmw sub ptr %all_bytes_at, i64 %bytes monotonic
  ret void
}
