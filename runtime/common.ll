; The part of the runtime that is the same everywhere: output, traps and the heap. It is a part of every program's own
; module, so that LLVM sees through it. Lines that begin with `;profile` are for `synd profile` alone: see
; profile.ll.
;
; A system adds its own part, runtime/<system>/rt.ll. It defines the entry point, which calls `syn_go`, and
;   leave(status)             ends the program
;   write_some(1|2, data, n)  writes to stdout or stderr; how many bytes have gone out, 0 after a failure
;   out_kind()                1 - stdout is a console, 2 - a file or a pipe, 3 - there is none
;   raw_alloc, raw_realloc, raw_free   blocks aligned to 16 bytes, null when there is no memory
;   syn_cycles()              the counter of the processor, or whatever goes on as evenly
;   memcmp                    of C, with a size of 64 bits

declare i64 @llvm.umin.i64(i64, i64)
declare i64 @llvm.readcyclecounter()
declare { i64, i1 } @llvm.umul.with.overflow.i64(i64, i64)
;profile declare i64 @llvm.usub.sat.i64(i64, i64)
declare void @llvm.memcpy.p0.p0.i64(ptr, ptr, i64, i1)

@trap_head = private constant [6 x i8] c"trap: "
@trap_at = private constant [4 x i8] c" at "
@newline = private constant [1 x i8] c"\0A"
@stack_overflow = private constant [14 x i8] c"stack overflow"
@out_of_memory = private constant [13 x i8] c"out of memory"
@stdout_lost = private constant [22 x i8] c"cannot write to stdout"

@syn_hash_seed = internal global i64 0
; Words of the library that live as long as the program.
@syn_globals = internal global [64 x i64] zeroinitializer

; What has been printed and not written yet. The modes: 0 - not asked yet, 1 - a console, which gets every line
; at once, 2 - a file or a pipe, 3 - no stdout at all: the output has nowhere to go and is dropped.
@out_mode = internal global i32 0
@out_len = internal global i64 0
@out_data = internal global [65536 x i8] zeroinitializer

; Runs the program. The seed keeps the order of a hash table from being guessed; no secret depends on it.
define internal void @syn_go(i64 %seed) noreturn nounwind {
  store i64 %seed, ptr @syn_hash_seed
;profile  call void @syn_profile_start()
  %code = call i64 @syn_main()
;quit  call void @syn_quit_end()
  %status = trunc i64 %code to i32
  call void @syn_exit(i32 %status)
  unreachable
}

; Every exit goes through here. After a stack overflow it runs on what the system has kept for that.
define internal void @syn_exit(i32 %status) noreturn nounwind cold {
  call void @syn_flush()
;profile  call void @syn_profile_end()
  call void @leave(i32 %status)
  unreachable
}

define internal void @syn_abort() noreturn nounwind cold {
;profile  call void @syn_profile_end()
  call void @leave(i32 134)
  unreachable
}

; `place` is the length and the text of `file:line:col`, or null.
define internal void @syn_trap_at(ptr %reason, i64 %len, ptr %place) noreturn nounwind cold noinline {
  call void @syn_flush()
  call void @syn_put_error(ptr @trap_head, i64 6)
  call void @syn_put_error(ptr %reason, i64 %len)
  %nowhere = icmp eq ptr %place, null
  br i1 %nowhere, label %end, label %show

show:
  %place_len = load i64, ptr %place
  %place_text = getelementptr i8, ptr %place, i64 8
  call void @syn_put_error(ptr @trap_at, i64 4)
  call void @syn_put_error(ptr %place_text, i64 %place_len)
  br label %end

end:
  call void @syn_put_error(ptr @newline, i64 1)
  call void @syn_exit(i32 101)
  unreachable
}

; Returns false as soon as nothing can be written.
define internal i1 @write_all(i32 %which, ptr %text, i64 %len) nounwind {
entry:
  br label %next

next:
  %done = phi i64 [ 0, %entry ], [ %done.next, %write ]
  %left = sub i64 %len, %done
  %finished = icmp eq i64 %left, 0
  br i1 %finished, label %exit, label %write

write:
  %from = getelementptr i8, ptr %text, i64 %done
  %count = call i64 @write_some(i32 %which, ptr %from, i64 %left)
  %done.next = add i64 %done, %count
  %stuck = icmp eq i64 %count, 0
  br i1 %stuck, label %exit, label %next

exit:
  %complete = phi i1 [ true, %next ], [ false, %write ]
  ret i1 %complete
}

; There is nowhere to report a failure to write to stderr.
define internal void @syn_put_error(ptr %text, i64 %len) nounwind cold {
  %complete = call i1 @write_all(i32 2, ptr %text, i64 %len)
  ret void
}

define internal void @syn_flush() nounwind {
  %len = load i64, ptr @out_len
  %empty = icmp eq i64 %len, 0
  br i1 %empty, label %exit, label %write

write:
  store i64 0, ptr @out_len
  call void @write_out(ptr @out_data, i64 %len)
  br label %exit

exit:
  ret void
}

define internal void @write_out(ptr %text, i64 %len) nounwind {
  %complete = call i1 @write_all(i32 1, ptr %text, i64 %len)
  br i1 %complete, label %exit, label %lost

lost:
  ; Nothing more is written, or the message below would come here again.
  store i32 3, ptr @out_mode
  call void @syn_trap_at(ptr @stdout_lost, i64 22, ptr null)
  unreachable

exit:
  ret void
}

define internal void @syn_put(ptr %text, i64 %len) nounwind {
  %mode = load i32, ptr @out_mode
  %is_file = icmp eq i32 %mode, 2
  br i1 %is_file, label %file, label %other

file:
  %used = load i64, ptr @out_len
  %total = add i64 %used, %len
  %fits = icmp ule i64 %total, 65536
  br i1 %fits, label %keep, label %full

keep:
  %to = getelementptr inbounds i8, ptr @out_data, i64 %used
  call void @llvm.memcpy.p0.p0.i64(ptr %to, ptr %text, i64 %len, i1 false)
  store i64 %total, ptr @out_len
  ret void

full:
  call void @put_full(ptr %text, i64 %len)
  ret void

other:
  call void @put_other(ptr %text, i64 %len)
  ret void
}

define internal void @put_full(ptr %text, i64 %len) nounwind noinline {
  call void @syn_flush()
  %fits = icmp ule i64 %len, 65536
  br i1 %fits, label %keep, label %write

keep:
  call void @llvm.memcpy.p0.p0.i64(ptr @out_data, ptr %text, i64 %len, i1 false)
  store i64 %len, ptr @out_len
  ret void

write:
  call void @write_out(ptr %text, i64 %len)
  ret void
}

define internal void @put_other(ptr %text, i64 %len) nounwind noinline cold {
  %mode = load i32, ptr @out_mode
  switch i32 %mode, label %exit [
    i32 0, label %ask
    i32 1, label %console
  ]

ask:
  %kind = call i32 @out_kind()
  store i32 %kind, ptr @out_mode
  call void @syn_put(ptr %text, i64 %len)
  ret void

console:
  %used = load i64, ptr @out_len
  %total = add i64 %used, %len
  %fits = icmp ule i64 %total, 65536
  br i1 %fits, label %keep, label %full

keep:
  %to = getelementptr inbounds i8, ptr @out_data, i64 %used
  call void @llvm.memcpy.p0.p0.i64(ptr %to, ptr %text, i64 %len, i1 false)
  store i64 %total, ptr @out_len
  br label %check

full:
  call void @put_full(ptr %text, i64 %len)
  br label %check

check:
  %empty = icmp eq i64 %len, 0
  br i1 %empty, label %exit, label %last

last:
  %last_at = sub i64 %len, 1
  %last_ptr = getelementptr inbounds i8, ptr %text, i64 %last_at
  %last_byte = load i8, ptr %last_ptr
  %is_line = icmp eq i8 %last_byte, 10
  br i1 %is_line, label %flush, label %exit

flush:
  call void @syn_flush()
  br label %exit

exit:
  ret void
}

; The heap. An empty block has an address that is never read: its alignment, so it is not null.

define internal noalias nonnull ptr @syn_alloc(i64 %count, i64 %size, i64 %align) nounwind {
  %pair = call { i64, i1 } @llvm.umul.with.overflow.i64(i64 %count, i64 %size)
  %bytes = extractvalue { i64, i1 } %pair, 0
  %over = extractvalue { i64, i1 } %pair, 1
  br i1 %over, label %lost, label %check

lost:
  call void @syn_trap_at(ptr @out_of_memory, i64 13, ptr null)
  unreachable

check:
  %empty = icmp eq i64 %bytes, 0
  br i1 %empty, label %none, label %some

none:
  %dangling = inttoptr i64 %align to ptr
  ret ptr %dangling

some:
  %data = call ptr @heap_alloc(i64 %bytes, i64 %align)
  ret ptr %data
}

define internal nonnull ptr @syn_realloc(ptr %data, i64 %old, i64 %count, i64 %size, i64 %align) nounwind {
  %pair = call { i64, i1 } @llvm.umul.with.overflow.i64(i64 %count, i64 %size)
  %bytes = extractvalue { i64, i1 } %pair, 0
  %over = extractvalue { i64, i1 } %pair, 1
  br i1 %over, label %lost, label %check

lost:
  call void @syn_trap_at(ptr @out_of_memory, i64 13, ptr null)
  unreachable

check:
  %old_bytes = mul nuw i64 %old, %size
  %was_empty = icmp eq i64 %old_bytes, 0
  %is_empty = icmp eq i64 %bytes, 0
  %is_wide = icmp ugt i64 %align, 16
  %no_old = or i1 %was_empty, %is_empty
  %anew = or i1 %no_old, %is_wide
  br i1 %anew, label %move, label %grow

move:
  %fresh = call ptr @syn_alloc(i64 %count, i64 %size, i64 %align)
  %kept = call i64 @llvm.umin.i64(i64 %old_bytes, i64 %bytes)
  call void @llvm.memcpy.p0.p0.i64(ptr %fresh, ptr %data, i64 %kept, i1 false)
  call void @syn_free(ptr %data, i64 %old, i64 %size, i64 %align)
  ret ptr %fresh

grow:
;profile  %more = call i64 @llvm.usub.sat.i64(i64 %bytes, i64 %old_bytes)
;profile  call void @syn_note(i64 %more)
  %grown = call ptr @raw_realloc(ptr %data, i64 %bytes)
  %failed = icmp eq ptr %grown, null
  br i1 %failed, label %lost, label %done

done:
  ret ptr %grown
}

define internal void @syn_free(ptr %data, i64 %count, i64 %size, i64 %align) nounwind {
  %bytes = mul nuw i64 %count, %size
  %empty = icmp eq i64 %bytes, 0
  br i1 %empty, label %exit, label %free

free:
  call void @heap_free(ptr allocptr %data, i64 %align)
  br label %exit

exit:
  ret void
}

; LLVM may leave out a block that is taken and freed for nothing.
define internal noalias nonnull ptr @heap_alloc(i64 %bytes, i64 allocalign %align) nounwind noinline allockind("alloc,uninitialized,aligned") allocsize(0) "alloc-family"="syn" {
;profile  call void @syn_note(i64 %bytes)
  %is_wide = icmp ugt i64 %align, 16
  br i1 %is_wide, label %wide, label %plain

plain:
  %data = call ptr @raw_alloc(i64 %bytes)
  %failed = icmp eq ptr %data, null
  br i1 %failed, label %lost, label %done

done:
  ret ptr %data

; The system aligns to 16 bytes. For more, the real start of the block is kept right before the data.
wide:
  %more = add i64 %bytes, %align
  %raw = call ptr @raw_alloc(i64 %more)
  %wide_failed = icmp eq ptr %raw, null
  br i1 %wide_failed, label %lost, label %place

place:
  %start = ptrtoint ptr %raw to i64
  %mask = sub i64 0, %align
  %base = and i64 %start, %mask
  %skip = sub i64 %base, %start
  %shift = add i64 %skip, %align
  %aligned = getelementptr i8, ptr %raw, i64 %shift
  %note = getelementptr i8, ptr %aligned, i64 -8
  store ptr %raw, ptr %note
  ret ptr %aligned

lost:
  call void @syn_trap_at(ptr @out_of_memory, i64 13, ptr null)
  unreachable
}

define internal void @heap_free(ptr allocptr %data, i64 %align) nounwind noinline allockind("free") "alloc-family"="syn" {
  %is_wide = icmp ugt i64 %align, 16
  br i1 %is_wide, label %wide, label %plain

wide:
  %note = getelementptr i8, ptr %data, i64 -8
  %raw = load ptr, ptr %note
  br label %plain

plain:
  %block = phi ptr [ %data, %0 ], [ %raw, %wide ]
  call void @raw_free(ptr %block)
  ret void
}

; A value of a function type: the code, what it has captured, and what releases that, or null.
define internal void @syn_drop_fn(ptr %value) nounwind {
  %release_at = getelementptr inbounds i8, ptr %value, i64 16
  %release = load ptr, ptr %release_at
  %nothing = icmp eq ptr %release, null
  br i1 %nothing, label %exit, label %free

free:
  %env_at = getelementptr inbounds i8, ptr %value, i64 8
  %env = load ptr, ptr %env_at
  call void %release(ptr %env)
  br label %exit

exit:
  ret void
}

; What a library in C is given to call: the argument is the address of a function value that answers with a number.
; Whatever else C passes is not looked at.
define internal i32 @syn_ask_proc(ptr %value) nounwind {
  %code = load ptr, ptr %value
  %env_at = getelementptr inbounds i8, ptr %value, i64 8
  %env = load ptr, ptr %env_at
  %answer = call i64 %code(ptr %env)
  %word = trunc i64 %answer to i32
  ret i32 %word
}
