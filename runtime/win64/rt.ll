; Runtime for Windows x64, linked without a CRT: what runtime/common.ll asks for.

declare i32 @memcmp(ptr readonly captures(none), ptr readonly captures(none), i64) nounwind memory(argmem: read)
declare dllimport ptr @GetStdHandle(i32)
declare dllimport i32 @GetConsoleMode(ptr, ptr)
declare dllimport i32 @WriteFile(ptr, ptr, i32, ptr, ptr)
declare dllimport void @ExitProcess(i32) noreturn
declare dllimport i32 @SetConsoleOutputCP(i32)
declare dllimport i32 @GetConsoleOutputCP()
declare dllimport ptr @AddVectoredExceptionHandler(i32, ptr)
declare dllimport i32 @SetThreadStackGuarantee(ptr)
declare dllimport ptr @GetProcessHeap()
declare dllimport ptr @EncodePointer(ptr)
declare dllimport ptr @HeapAlloc(ptr, i32, i64)
declare dllimport ptr @HeapReAlloc(ptr, i32, ptr, i64)
declare dllimport i32 @HeapFree(ptr, i32, ptr)

; LLVM asks for this name in every program with fractional numbers.
@_fltused = constant i32 0

; The output code page the console had before the program, 0 without a console.
@console_cp = internal global i32 0
@heap = internal global ptr null

define void @syn_start() noreturn nounwind {
  %guarantee = alloca i32
;window  call void @syn_share_console()
  %cp = call i32 @GetConsoleOutputCP()
  store i32 %cp, ptr @console_cp
  %cp_set = call i32 @SetConsoleOutputCP(i32 65001)
  ; Stack left for syn_seh after an overflow.
  store i32 65536, ptr %guarantee
  %guaranteed = call i32 @SetThreadStackGuarantee(ptr %guarantee)
  %handler = call ptr @AddVectoredExceptionHandler(i32 1, ptr @syn_seh)
  %seed = call i64 @syn_prepare()
  call void @syn_go(i64 %seed)
  unreachable
}

define internal i64 @syn_prepare() nounwind {
  %here = alloca i32
  %process_heap = call ptr @GetProcessHeap()
  store ptr %process_heap, ptr @heap
  %cycles = call i64 @syn_cycles()
  %stack = ptrtoint ptr %here to i64
  %mixed = mul i64 %cycles, u0x9E3779B97F4A7C15
  ; The system mixes a random number of its own, one for each process, into the pointer.
  %coded_stack = call ptr @EncodePointer(ptr %here)
  %coded = ptrtoint ptr %coded_stack to i64
  %spread = mul i64 %coded, u0xD6E8FEB86659FD93
  %random = xor i64 %mixed, %spread
  %seed = xor i64 %random, %stack
  ret i64 %seed
}

;libdeclare dllimport void @AcquireSRWLockExclusive(ptr)
;libdeclare dllimport void @ReleaseSRWLockExclusive(ptr)
;lib@lib_lock = internal global ptr null
;lib; What tells Windows about thread_local variables, usually a part of the CRT.
;lib@_tls_index = global i32 0
;lib@_tls_start = global i8 0, section ".tls"
;lib@_tls_end = global i8 0, section ".tls$ZZZ"
;lib@_tls_used = constant { ptr, ptr, ptr, ptr, i32, i32 } { ptr @_tls_start, ptr @_tls_end, ptr @_tls_index, ptr null, i32 0, i32 0 }, section ".rdata$T", align 8
;lib
;libdefine internal void @syn_lib_lock() nounwind {
;lib  call void @AcquireSRWLockExclusive(ptr @lib_lock)
;lib  ret void
;lib}
;lib
;libdefine internal void @syn_lib_unlock() nounwind {
;lib  call void @ReleaseSRWLockExclusive(ptr @lib_lock)
;lib  ret void
;lib}

; The console outlives the program and gets its code page back.
define internal void @leave(i32 %status) noreturn nounwind cold {
  %cp = load i32, ptr @console_cp
  %no_console = icmp eq i32 %cp, 0
  br i1 %no_console, label %exit, label %restore

restore:
  %restored = call i32 @SetConsoleOutputCP(i32 %cp)
  br label %exit

exit:
  call void @ExitProcess(i32 %status)
  unreachable
}

; The linker sorts what .text consists of by the letters after the dollar: the functions of runtime/deep.ll are in
; .text$synr, between these two.
;deepdefine internal void @syn_deep_first() nounwind section ".text$synq" {
;deep  ret void
;deep}
;deepdefine internal void @syn_deep_last() nounwind section ".text$syns" {
;deep  ret void
;deep}
;deepdefine internal i64 @syn_deep_from() nounwind alwaysinline {
;deep  ret i64 ptrtoint (ptr @syn_deep_first to i64)
;deep}
;deepdefine internal i64 @syn_deep_to() nounwind alwaysinline {
;deep  ret i64 ptrtoint (ptr @syn_deep_last to i64)
;deep}

define internal i32 @syn_seh(ptr %info) nounwind {
  %record = load ptr, ptr %info
  %code = load i32, ptr %record
  %overflow = icmp eq i32 %code, u0xC00000FD
  br i1 %overflow, label %trap, label %search

trap:
;deep  %context_at = getelementptr inbounds i8, ptr %info, i64 8
;deep  %context = load ptr, ptr %context_at
;deep  %top_at = getelementptr inbounds i8, ptr %context, i64 152
;deep  %top = load i64, ptr %top_at
;deep  %where_at = getelementptr inbounds i8, ptr %context, i64 248
;deep  %where = load i64, ptr %where_at
;deep  call void @syn_trap_deep(i64 %where, i64 %top)
  call void @syn_trap_at(ptr @stack_overflow, i64 14, ptr null)
  unreachable

search:
  ret i32 0
}

define internal i64 @write_some(i32 %which, ptr %text, i64 %len) nounwind {
  %written = alloca i32
  store i32 0, ptr %written
  ; -11 is stdout, -12 is stderr.
  %name = sub i32 -10, %which
  %handle = call ptr @GetStdHandle(i32 %name)
  %chunk = call i64 @llvm.umin.i64(i64 %len, i64 1073741824)
  %chunk32 = trunc i64 %chunk to i32
;lib  ; The console belongs to the program around the library: it gets its code page back right after the text.
;lib  %cp = call i32 @GetConsoleOutputCP()
;lib  %cp_set = call i32 @SetConsoleOutputCP(i32 65001)
  %ok = call i32 @WriteFile(ptr %handle, ptr %text, i32 %chunk32, ptr %written, ptr null)
;lib  %cp_back = call i32 @SetConsoleOutputCP(i32 %cp)
  %failed = icmp eq i32 %ok, 0
  %count32 = load i32, ptr %written
  %count = zext i32 %count32 to i64
  %result = select i1 %failed, i64 0, i64 %count
  ret i64 %result
}

define internal i32 @out_kind() nounwind noinline cold {
  %console_mode = alloca i32
  %handle = call ptr @GetStdHandle(i32 -11)
  ; A process without stdout has 0 or INVALID_HANDLE_VALUE here.
  %null = icmp eq ptr %handle, null
  %invalid = icmp eq ptr %handle, inttoptr (i64 -1 to ptr)
  %absent = or i1 %null, %invalid
  br i1 %absent, label %none, label %ask

none:
  ret i32 3

ask:
  %answer = call i32 @GetConsoleMode(ptr %handle, ptr %console_mode)
  %is_file = icmp eq i32 %answer, 0
  %kind = select i1 %is_file, i32 2, i32 1
  ret i32 %kind
}

define internal ptr @raw_alloc(i64 %bytes) nounwind alwaysinline {
  %handle = load ptr, ptr @heap
  %data = call ptr @HeapAlloc(ptr %handle, i32 0, i64 %bytes)
  ret ptr %data
}

define internal ptr @raw_realloc(ptr %data, i64 %bytes) nounwind alwaysinline {
  %handle = load ptr, ptr @heap
  %grown = call ptr @HeapReAlloc(ptr %handle, i32 0, ptr %data, i64 %bytes)
  ret ptr %grown
}

define internal void @raw_free(ptr %data) nounwind alwaysinline {
  %handle = load ptr, ptr @heap
  %freed = call i32 @HeapFree(ptr %handle, i32 0, ptr %data)
  ret void
}

; What Windows calls on a thread of its own on Ctrl+C while the program outlives it: the word _PROC_BREAK says that it has
; come. Returns whether that is all: the other events, a closed console for one, end the program as ever.
define internal i32 @syn_break_note(i32 %event) nounwind {
  %is_key = icmp eq i32 %event, 0
  br i1 %is_key, label %note, label %done
note:
  store atomic i64 1, ptr getelementptr inbounds ([64 x i64], ptr @syn_globals, i64 0, i64 47) seq_cst, align 8
  br label %done
done:
  %taken = zext i1 %is_key to i32
  ret i32 %taken
}

; LLVM calls __chkstk before reserving a frame of a page or more: rax holds the
; size and must survive, and every page is touched in order so that the guard
; page moves down instead of being skipped.
module asm ".text"
module asm ".def __chkstk; .scl 2; .type 32; .endef"
module asm ".globl __chkstk"
module asm ".p2align 4"
module asm "__chkstk:"
module asm "  pushq %rcx"
module asm "  pushq %rax"
module asm "  leaq 24(%rsp), %rcx"
module asm "  cmpq $0x1000, %rax"
module asm "  jb 2f"
module asm "1:"
module asm "  subq $0x1000, %rcx"
module asm "  orq $0, (%rcx)"
module asm "  subq $0x1000, %rax"
module asm "  cmpq $0x1000, %rax"
module asm "  ja 1b"
module asm "2:"
module asm "  subq %rax, %rcx"
module asm "  orq $0, (%rcx)"
module asm "  popq %rax"
module asm "  popq %rcx"
module asm "  retq"

define internal i64 @syn_cycles() nounwind alwaysinline {
  %now = call i64 @llvm.readcyclecounter()
  ret i64 %now
}
