; The part of the runtime that is the same everywhere: output, traps and the heap. It is a part of every program's own
; module, so that LLVM sees through it. Lines that begin with `;profile` are for `synd profile` alone: see
; profile.ll. Those with `;lib` are for a library that programs in other languages call.
;
; A system adds its own part, runtime/<system>/rt.ll. It defines the entry point, which calls `syn_go`, and
;   leave(status)             ends the program
;   write_some(1|2, data, n)  writes to stdout or stderr; how many bytes have gone out, 0 after a failure
;   out_kind()                1 - stdout is a console, 2 - a file or a pipe, 3 - there is none
;   raw_alloc, raw_realloc, raw_free   blocks aligned to 16 bytes, null when there is no memory
;   syn_cycles()              the counter of the processor, or whatever goes on as evenly
;   syn_prepare()             makes the heap ready and gives the seed of chance
;   syn_lib_lock(), syn_lib_unlock()   in a library: one thread at a time
;   memcmp                    of C, with a size of 64 bits

declare i64 @llvm.ctlz.i64(i64, i1 immarg)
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
;tasks  call void @syn_out_hold()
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

; A library. The program around it calls it from any thread, while the heap and the words here are for one: so a function
; that goes out holds a lock from its beginning to its end, and the first of all makes ready what a program has from its
; start. `lib_depth` counts how deep this thread is inside, for a call that comes back into the library from there.
;lib@lib_depth = internal thread_local global i64 0, align 8
;lib@lib_is_ready = internal global i8 0
;lib; The text of the last error on this thread.
;lib@lib_wrong = internal thread_local global ptr null, align 8
;lib
;libdefine internal ptr @syn_lib_wrong() nounwind {
;lib  ret ptr @lib_wrong
;lib}
;lib
;libdefine internal void @syn_lib_in() nounwind {
;lib  %depth = load i64, ptr @lib_depth
;lib  %depth.next = add i64 %depth, 1
;lib  store i64 %depth.next, ptr @lib_depth
;lib  %is_first = icmp eq i64 %depth, 0
;lib  br i1 %is_first, label %wait, label %exit
;lib
;libwait:
;lib  call void @syn_lib_lock()
;lib  %ready = load i8, ptr @lib_is_ready
;lib  %is_new = icmp eq i8 %ready, 0
;lib  br i1 %is_new, label %prepare, label %exit
;lib
;libprepare:
;lib  store i8 1, ptr @lib_is_ready
;lib  %seed = call i64 @syn_prepare()
;lib  store i64 %seed, ptr @syn_hash_seed
;lib  br label %exit
;lib
;libexit:
;lib  ret void
;lib}
;lib
;lib; What has been printed is seen when the function is over: nobody says when the library is.
;libdefine internal void @syn_lib_out() nounwind {
;lib  %depth = load i64, ptr @lib_depth
;lib  %depth.next = sub i64 %depth, 1
;lib  %is_last = icmp eq i64 %depth.next, 0
;lib  br i1 %is_last, label %leave, label %exit
;lib
;libleave:
;lib  call void @syn_flush()
;lib  call void @syn_lib_unlock()
;lib  br label %exit
;lib
;libexit:
;lib  store i64 %depth.next, ptr @lib_depth
;lib  ret void
;lib}

; `place` is the length and the text of `file:line:col`, or null.
define internal void @syn_trap_at(ptr %reason, i64 %len, ptr %place) noreturn nounwind cold noinline {
;tasks  call void @syn_out_hold()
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
;path  call void @syn_path(i1 %nowhere)
  call void @syn_exit(i32 101)
  unreachable
}
;path; The path to a trap. Every function of the program itself has a record of three words in its frame: the record of who has
;path; called it, its name or null, and where the call stands that it is making. @syn_calls is the last record.
;path@syn_calls = internal thread_local(localexec) global ptr null, align 8
;path@path_in = private unnamed_addr constant [5 x i8] c"  in "
;path@path_from = private unnamed_addr constant [12 x i8] c", called at "
;path@path_at = private unnamed_addr constant [5 x i8] c"  at "
;path@path_and = private unnamed_addr constant [6 x i8] c"  and "
;path@path_same = private unnamed_addr constant [22 x i8] c" more calls like this\0A"
;path@path_more = private unnamed_addr constant [12 x i8] c" more calls\0A"
;path
;pathdefine internal void @syn_call_in(ptr %mine, ptr %name) nounwind alwaysinline {
;path  %top = load ptr, ptr @syn_calls, align 8
;path  store ptr %top, ptr %mine, align 8
;path  %name_at = getelementptr inbounds i8, ptr %mine, i64 8
;path  store ptr %name, ptr %name_at, align 8
;path  %place_at = getelementptr inbounds i8, ptr %mine, i64 16
;path  store ptr null, ptr %place_at, align 8
;path  store ptr %mine, ptr @syn_calls, align 8
;path  ret void
;path}
;path
;pathdefine internal void @syn_call_out(ptr %mine) nounwind alwaysinline {
;path  %top = load ptr, ptr %mine, align 8
;path  store ptr %top, ptr @syn_calls, align 8
;path  ret void
;path}
;path
;path; A text with its length before it; null is no text.
;pathdefine internal void @syn_put_sized(ptr %text) nounwind cold noinline {
;path  %is_null = icmp eq ptr %text, null
;path  br i1 %is_null, label %exit, label %put
;path
;pathput:
;path  %len = load i64, ptr %text, align 8
;path  %from = getelementptr i8, ptr %text, i64 8
;path  call void @syn_put_error(ptr %from, i64 %len)
;path  br label %exit
;path
;pathexit:
;path  ret void
;path}
;path
;path; "  and 12 more calls": nothing for zero.
;pathdefine internal void @syn_path_more(i64 %count, ptr %words, i64 %len) nounwind cold noinline {
;pathentry:
;path  %digits = alloca [20 x i8], align 1
;path  %is_none = icmp eq i64 %count, 0
;path  br i1 %is_none, label %exit, label %next
;path
;pathnext:
;path  %left = phi i64 [ %count, %entry ], [ %left.next, %next ]
;path  %at = phi i64 [ 20, %entry ], [ %at.next, %next ]
;path  %digit = urem i64 %left, 10
;path  %left.next = udiv i64 %left, 10
;path  %at.next = sub i64 %at, 1
;path  %sign = add i64 %digit, 48
;path  %byte = trunc i64 %sign to i8
;path  %to = getelementptr i8, ptr %digits, i64 %at.next
;path  store i8 %byte, ptr %to, align 1
;path  %is_last = icmp eq i64 %left.next, 0
;path  br i1 %is_last, label %put, label %next
;path
;pathput:
;path  %size = sub i64 20, %at.next
;path  call void @syn_put_error(ptr @path_and, i64 6)
;path  call void @syn_put_error(ptr %to, i64 %size)
;path  call void @syn_put_error(ptr %words, i64 %len)
;path  br label %exit
;path
;pathexit:
;path  ret void
;path}
;path
;path; Says who has called whom, the last call first and up to 16 of them. The same call again and again is said once.
;pathdefine internal void @syn_path(i1 %nowhere) nounwind cold noinline {
;pathentry:
;path  %top = load ptr, ptr @syn_calls, align 8
;path  %is_empty = icmp eq ptr %top, null
;path  br i1 %is_empty, label %exit, label %first
;path
;pathfirst:
;path  %near_at = getelementptr i8, ptr %top, i64 16
;path  %near = load ptr, ptr %near_at, align 8
;path  %is_near = icmp ne ptr %near, null
;path  %is_said = and i1 %nowhere, %is_near
;path  br i1 %is_said, label %say, label %next
;path
;pathsay:
;path  call void @syn_put_error(ptr @path_at, i64 5)
;path  call void @syn_put_sized(ptr %near)
;path  call void @syn_put_error(ptr @newline, i64 1)
;path  br label %next
;path
;pathnext:
;path  %mine = phi ptr [ %top, %first ], [ %top, %say ], [ %above, %skip ], [ %above, %show ]
;path  %shown = phi i64 [ 0, %first ], [ 0, %say ], [ %shown, %skip ], [ %shown.next, %show ]
;path  %more = phi i64 [ 0, %first ], [ 0, %say ], [ %more.next, %skip ], [ 0, %show ]
;path  %last_name = phi ptr [ null, %first ], [ null, %say ], [ %last_name, %skip ], [ %name, %show ]
;path  %last_place = phi ptr [ null, %first ], [ null, %say ], [ %last_place, %skip ], [ %place, %show ]
;path  %above = load ptr, ptr %mine, align 8
;path  %is_full = icmp eq i64 %shown, 16
;path  %is_first = icmp eq ptr %above, null
;path  br i1 %is_first, label %end, label %look
;path
;pathlook:
;path  %name_at = getelementptr i8, ptr %mine, i64 8
;path  %name = load ptr, ptr %name_at, align 8
;path  %place_at = getelementptr i8, ptr %above, i64 16
;path  %place = load ptr, ptr %place_at, align 8
;path  %is_same_name = icmp eq ptr %name, %last_name
;path  %is_same_place = icmp eq ptr %place, %last_place
;path  %is_same = and i1 %is_same_name, %is_same_place
;path  %is_over = or i1 %is_same, %is_full
;path  br i1 %is_over, label %skip, label %show
;path
;pathskip:
;path  %more.next = add i64 %more, 1
;path  br label %next
;path
;pathshow:
;path  call void @syn_path_more(i64 %more, ptr @path_same, i64 22)
;path  call void @syn_put_error(ptr @path_in, i64 5)
;path  call void @syn_put_sized(ptr %name)
;path  call void @syn_put_error(ptr @path_from, i64 12)
;path  call void @syn_put_sized(ptr %place)
;path  call void @syn_put_error(ptr @newline, i64 1)
;path  %shown.next = add i64 %shown, 1
;path  br label %next
;path
;pathend:
;path  %words = select i1 %is_full, ptr @path_more, ptr @path_same
;path  %words_len = select i1 %is_full, i64 12, i64 22
;path  call void @syn_path_more(i64 %more, ptr %words, i64 %words_len)
;path  br label %exit
;path
;pathexit:
;path  ret void
;path}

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
  %is_wide = icmp ugt i64 %align, 16
  br i1 %is_wide, label %wide, label %plain

plain:
  %data = call ptr @heap_alloc(i64 %bytes)
  ret ptr %data

wide:
  %data.wide = call ptr @heap_alloc_wide(i64 %bytes, i64 %align)
  ret ptr %data.wide
}

define internal nonnull ptr @syn_realloc(ptr %data, i64 %old, i64 %count, i64 %size, i64 %align) nounwind {
  %pair = call { i64, i1 } @llvm.umul.with.overflow.i64(i64 %count, i64 %size)
  %bytes = extractvalue { i64, i1 } %pair, 0
  %over = extractvalue { i64, i1 } %pair, 1
  br i1 %over, label %lost, label %check

lost:
  call void @syn_trap_at(ptr @out_of_memory, i64 13, ptr null)
  unreachable

; A small block is not known to the system, and one that becomes small must not be; one of a middle size has to be as big
; as all the others of its kind.
check:
  %old_bytes = mul nuw i64 %old, %size
  %was_small = icmp ule i64 %old_bytes, 16384
  %is_small = icmp ule i64 %bytes, 16384
  %is_wide = icmp ugt i64 %align, 16
  %any_small = or i1 %was_small, %is_small
  %anew = or i1 %any_small, %is_wide
  br i1 %anew, label %move, label %grow

move:
  %fresh = call ptr @syn_alloc(i64 %count, i64 %size, i64 %align)
  %kept = call i64 @llvm.umin.i64(i64 %old_bytes, i64 %bytes)
;profile  %grown_by = select i1 %is_wide, i64 0, i64 %kept
;profile  call void @syn_note_less(i64 %grown_by)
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
  br i1 %empty, label %exit, label %some

some:
  %is_wide = icmp ugt i64 %align, 16
  br i1 %is_wide, label %wide, label %plain

plain:
  call void @heap_free(ptr allocptr %data, i64 %bytes)
  br label %exit

wide:
  call void @heap_free_wide(ptr allocptr %data)
  br label %exit

exit:
  ret void
}

; Small blocks, up to 512 bytes, are cut from big ones: to the system it is a long way. Their sizes go in steps of 16
; bytes. A block that is given back waits for whoever asks for the same size next, and begins with the address of the one
; that has come before it. Each thread has its own; a program of one thread does without `thread_local`.
;
; For every step the last block that has come and how many more have come than gone. The first place is for the big
; block that is being cut: where its rest begins and how long that is.
@heap_kept = internal thread_local(localexec) global [33 x { ptr, i64 }] zeroinitializer, align 16
; What the threads have too much of, for all of them, in heaps of blocks: the second word of a block leads to the next heap.
@heap_shared = internal global [33 x ptr] zeroinitializer, align 16
@heap_taken = internal global i64 0

; Blocks of a middle size, up to 16384 bytes, come from the system one by one, and a thread keeps the last of them that it
; has freed: no more than 32 of a kind, the others go back. There are four kinds from one power of two to the next, the
; first is for 640 bytes.
@heap_middle = internal thread_local(localexec) global [20 x { ptr, i64 }] zeroinitializer, align 16

; The kind of a middle block, and how big they are.
define internal { i64, i64 } @heap_kind(i64 %bytes) nounwind alwaysinline {
  %last = sub i64 %bytes, 1
  %zeros = call i64 @llvm.ctlz.i64(i64 %last, i1 true)
  %shift = sub i64 61, %zeros
  %part = lshr i64 %last, %shift
  %part.next = add i64 %part, 1
  %whole = shl i64 %part.next, %shift
  %row = shl i64 %shift, 2
  %place = add i64 %row, %part
  %kind = sub i64 %place, 32
  %half = insertvalue { i64, i64 } poison, i64 %kind, 0
  %both = insertvalue { i64, i64 } %half, i64 %whole, 1
  ret { i64, i64 } %both
}

; LLVM may leave out a block that is taken and freed for nothing.
define internal noalias nonnull align 16 ptr @heap_alloc(i64 %bytes) nounwind noinline allockind("alloc,uninitialized") allocsize(0) "alloc-family"="syn" {
;profile  call void @syn_note(i64 %bytes)
  %is_small = icmp ule i64 %bytes, 512
  br i1 %is_small, label %small, label %big

small:
  %up = add i64 %bytes, 15
  %step = lshr i64 %up, 4
  %last_at = getelementptr inbounds [33 x { ptr, i64 }], ptr @heap_kept, i64 0, i64 %step
  %last = load ptr, ptr %last_at
  %none = icmp eq ptr %last, null
  br i1 %none, label %more, label %take

take:
  %before = load ptr, ptr %last
  store ptr %before, ptr %last_at
  %count_at = getelementptr inbounds i8, ptr %last_at, i64 8
  %count = load i64, ptr %count_at
  %count.next = sub i64 %count, 1
  store i64 %count.next, ptr %count_at
  ret ptr %last

more:
  %cut = call ptr @heap_more(i64 %step)
  ret ptr %cut

big:
  %is_middle = icmp ule i64 %bytes, 16384
  br i1 %is_middle, label %middle, label %huge

middle:
  %both = call { i64, i64 } @heap_kind(i64 %bytes)
  %kind = extractvalue { i64, i64 } %both, 0
  %one_at = getelementptr inbounds [20 x { ptr, i64 }], ptr @heap_middle, i64 0, i64 %kind
  %one = load ptr, ptr %one_at
  %no_one = icmp eq ptr %one, null
  br i1 %no_one, label %ask, label %again

again:
  %one.before = load ptr, ptr %one
  store ptr %one.before, ptr %one_at
  %kept_at = getelementptr inbounds i8, ptr %one_at, i64 8
  %kept = load i64, ptr %kept_at
  %kept.next = sub i64 %kept, 1
  store i64 %kept.next, ptr %kept_at
  ret ptr %one

ask:
  %whole = extractvalue { i64, i64 } %both, 1
  br label %huge

huge:
  %room = phi i64 [ %bytes, %big ], [ %whole, %ask ]
  %data = call ptr @heap_ask(i64 %room)
  ret ptr %data
}

define internal nonnull ptr @heap_ask(i64 %bytes) nounwind {
  %data = call ptr @raw_alloc(i64 %bytes)
  %failed = icmp eq ptr %data, null
  br i1 %failed, label %lost, label %done

done:
  ret ptr %data

lost:
  call void @syn_trap_at(ptr @out_of_memory, i64 13, ptr null)
  unreachable
}

; The thread has no block of this size: it gets a heap of them from the others or cuts one more.
define internal ptr @heap_more(i64 %step) nounwind noinline {
  %shared_at = getelementptr inbounds [33 x ptr], ptr @heap_shared, i64 0, i64 %step
  %seen = load atomic ptr, ptr %shared_at monotonic, align 8
  %nothing = icmp eq ptr %seen, null
  br i1 %nothing, label %cut, label %try

; Nobody waits here: whoever comes second does without.
try:
  %pair = cmpxchg ptr @heap_taken, i64 0, i64 1 acquire monotonic, align 8
  %is_mine = extractvalue { i64, i1 } %pair, 1
  br i1 %is_mine, label %look, label %cut

look:
  %heap = load atomic ptr, ptr %shared_at monotonic, align 8
  %gone = icmp eq ptr %heap, null
  br i1 %gone, label %leave, label %have

leave:
  store atomic i64 0, ptr @heap_taken release, align 8
  br label %cut

have:
  %next_at = getelementptr inbounds i8, ptr %heap, i64 8
  %next = load ptr, ptr %next_at
  store atomic ptr %next, ptr %shared_at monotonic, align 8
  store atomic i64 0, ptr @heap_taken release, align 8
  %before = load ptr, ptr %heap
  %last_at = getelementptr inbounds [33 x { ptr, i64 }], ptr @heap_kept, i64 0, i64 %step
  store ptr %before, ptr %last_at
  %count_at = getelementptr inbounds i8, ptr %last_at, i64 8
  store i64 0, ptr %count_at
  ret ptr %heap

cut:
  %bytes = shl i64 %step, 4
  %left_at = getelementptr inbounds i8, ptr @heap_kept, i64 8
  %left = load i64, ptr %left_at
  %fits = icmp uge i64 %left, %bytes
  br i1 %fits, label %rest, label %fresh

rest:
  %rest_at = load ptr, ptr @heap_kept
  br label %done

fresh:
  %big = call ptr @heap_ask(i64 65536)
  br label %done

done:
  %data = phi ptr [ %rest_at, %rest ], [ %big, %fresh ]
  %room = phi i64 [ %left, %rest ], [ 65536, %fresh ]
  %after = getelementptr inbounds i8, ptr %data, i64 %bytes
  store ptr %after, ptr @heap_kept
  %room.next = sub i64 %room, %bytes
  store i64 %room.next, ptr %left_at
  ret ptr %data
}

define internal void @heap_free(ptr allocptr %data, i64 %bytes) nounwind noinline allockind("free") "alloc-family"="syn" {
  %is_small = icmp ule i64 %bytes, 512
  br i1 %is_small, label %small, label %big

small:
  %up = add i64 %bytes, 15
  %step = lshr i64 %up, 4
  %last_at = getelementptr inbounds [33 x { ptr, i64 }], ptr @heap_kept, i64 0, i64 %step
  %last = load ptr, ptr %last_at
  store ptr %last, ptr %data
  store ptr %data, ptr %last_at
  %count_at = getelementptr inbounds i8, ptr %last_at, i64 8
  %count = load i64, ptr %count_at
  %count.next = add i64 %count, 1
  store i64 %count.next, ptr %count_at
  %is_many = icmp sge i64 %count.next, 256
  br i1 %is_many, label %share, label %exit

share:
  call void @heap_share(i64 %step)
  ret void

big:
  %is_middle = icmp ule i64 %bytes, 16384
  br i1 %is_middle, label %middle, label %back

middle:
  %both = call { i64, i64 } @heap_kind(i64 %bytes)
  %kind = extractvalue { i64, i64 } %both, 0
  %one_at = getelementptr inbounds [20 x { ptr, i64 }], ptr @heap_middle, i64 0, i64 %kind
  %kept_at = getelementptr inbounds i8, ptr %one_at, i64 8
  %kept = load i64, ptr %kept_at
  %has_room = icmp ult i64 %kept, 32
  br i1 %has_room, label %keep, label %back

keep:
  %one = load ptr, ptr %one_at
  store ptr %one, ptr %data
  store ptr %data, ptr %one_at
  %kept.next = add i64 %kept, 1
  store i64 %kept.next, ptr %kept_at
  ret void

back:
  call void @raw_free(ptr %data)
  ret void

exit:
  ret void
}

; Gives all the blocks of this size that the thread has to whoever needs them. When another thread is at it, they stay
; until the next time.
define internal void @heap_share(i64 %step) nounwind noinline {
  %last_at = getelementptr inbounds [33 x { ptr, i64 }], ptr @heap_kept, i64 0, i64 %step
  %count_at = getelementptr inbounds i8, ptr %last_at, i64 8
  store i64 0, ptr %count_at
  %heap = load ptr, ptr %last_at
  %nothing = icmp eq ptr %heap, null
  br i1 %nothing, label %exit, label %try

try:
  %pair = cmpxchg ptr @heap_taken, i64 0, i64 1 acquire monotonic, align 8
  %is_mine = extractvalue { i64, i1 } %pair, 1
  br i1 %is_mine, label %give, label %exit

give:
  %shared_at = getelementptr inbounds [33 x ptr], ptr @heap_shared, i64 0, i64 %step
  %next = load atomic ptr, ptr %shared_at monotonic, align 8
  %next_at = getelementptr inbounds i8, ptr %heap, i64 8
  store ptr %next, ptr %next_at
  store atomic ptr %heap, ptr %shared_at monotonic, align 8
  store atomic i64 0, ptr @heap_taken release, align 8
  store ptr null, ptr %last_at
  br label %exit

exit:
  ret void
}

; The system aligns to 16 bytes. For more, the real start of the block is kept right before the data.
define internal noalias nonnull ptr @heap_alloc_wide(i64 %bytes, i64 allocalign %align) nounwind noinline allockind("alloc,uninitialized,aligned") allocsize(0) "alloc-family"="syn" {
;profile  call void @syn_note(i64 %bytes)
  %more = add i64 %bytes, %align
  %raw = call ptr @heap_ask(i64 %more)
  %start = ptrtoint ptr %raw to i64
  %mask = sub i64 0, %align
  %base = and i64 %start, %mask
  %skip = sub i64 %base, %start
  %shift = add i64 %skip, %align
  %aligned = getelementptr i8, ptr %raw, i64 %shift
  %note = getelementptr i8, ptr %aligned, i64 -8
  store ptr %raw, ptr %note
  ret ptr %aligned
}

define internal void @heap_free_wide(ptr allocptr %data) nounwind noinline allockind("free") "alloc-family"="syn" {
  %note = getelementptr i8, ptr %data, i64 -8
  %raw = load ptr, ptr %note
  call void @raw_free(ptr %raw)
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

; Generators: the code of the function value in a `gen`, whose captured value is the frame of a coroutine. In the frame
; lies the address where the next value goes. One that has come to its end does nothing any more.
;gendeclare i1 @llvm.coro.done(ptr)
;gendeclare void @llvm.coro.resume(ptr)
;gendeclare void @llvm.coro.destroy(ptr)
;gen
;gendefine internal void @syn_gen_next(ptr %gen) nounwind {
;gen  %is_over = call i1 @llvm.coro.done(ptr %gen)
;gen  br i1 %is_over, label %exit, label %go
;gen
;gengo:
;gen  call void @llvm.coro.resume(ptr %gen)
;gen  br label %exit
;gen
;genexit:
;gen  ret void
;gen}
;gen
;gendefine internal void @syn_gen_drop(ptr %gen) nounwind {
;gen  call void @llvm.coro.destroy(ptr %gen)
;gen  ret void
;gen}
