; Tells in which function the stack was over. It is a part of programs with functions that can come back to themselves:
; these lie together, from syn_deep_from() to syn_deep_to(), which rt.ll of the system defines. In front of each are
; sixteen bytes, a mark and the hash of its name in @syn_deep_names: see compiler/src/llvm/module.ts.

@deep_in = private constant [4 x i8] c" in "

; `code` is where the program was and `top` the end of its stack. The newest call of such a function gives the name: its
; address is in `code` or in the stack, the addresses to return to. 512 KB of it are fewer than any stack has.
define internal void @syn_trap_deep(i64 %code, i64 %top) noreturn nounwind cold noinline {
entry:
  %from = call i64 @syn_deep_from()
  %to = call i64 @syn_deep_to()
  %size = sub i64 %to, %from
  %first = and i64 %top, -8
  br label %look

look:
  %address = phi i64 [ %code, %entry ], [ %word, %next ]
  %at = phi i64 [ %first, %entry ], [ %at.next, %next ]
  %far = sub i64 %address, %from
  %is_deep = icmp ult i64 %far, %size
  br i1 %is_deep, label %found, label %more

more:
  %done = sub i64 %at, %first
  %is_over = icmp uge i64 %done, 524288
  br i1 %is_over, label %nowhere, label %next

next:
  %place = inttoptr i64 %at to ptr
  %word = load volatile i64, ptr %place, align 8
  %at.next = add i64 %at, 8
  br label %look

found:
  %down = and i64 %address, -4
  br label %back

back:
  %above = phi i64 [ %down, %found ], [ %mark_at, %test ]
  %step = phi i64 [ 16, %found ], [ 4, %test ]
  %mark_at = sub i64 %above, %step
  %is_out = icmp ult i64 %mark_at, %from
  br i1 %is_out, label %nowhere, label %test

test:
  %mark_place = inttoptr i64 %mark_at to ptr
  %mark = load i64, ptr %mark_place, align 4
  %is_mark = icmp eq i64 %mark, 7381234906521773099
  br i1 %is_mark, label %show, label %back

show:
  %number_at = getelementptr inbounds i8, ptr %mark_place, i64 8
  %number = load i64, ptr %number_at, align 4
  br label %row

row:
  %row_at = phi ptr [ @syn_deep_names, %show ], [ %row.next, %compare ]
  %name_at = getelementptr inbounds i8, ptr %row_at, i64 8
  %name = load ptr, ptr %name_at
  %is_end = icmp eq ptr %name, null
  br i1 %is_end, label %nowhere, label %compare

compare:
  %row_number = load i64, ptr %row_at
  %is_it = icmp eq i64 %row_number, %number
  %row.next = getelementptr inbounds i8, ptr %row_at, i64 16
  br i1 %is_it, label %tell, label %row

tell:
  %name_len = load i64, ptr %name
  %name_text = getelementptr inbounds i8, ptr %name, i64 8
;tasks  call void @syn_out_hold()
  call void @syn_flush()
  call void @syn_put_error(ptr @trap_head, i64 6)
  call void @syn_put_error(ptr @stack_overflow, i64 14)
  call void @syn_put_error(ptr @deep_in, i64 4)
  call void @syn_put_error(ptr %name_text, i64 %name_len)
  call void @syn_put_error(ptr @newline, i64 1)
;path  call void @syn_path(i1 false)
  call void @syn_exit(i32 101)
  unreachable

nowhere:
  call void @syn_trap_at(ptr @stack_overflow, i64 14, ptr null)
  unreachable
}
