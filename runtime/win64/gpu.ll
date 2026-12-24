; The part of the runtime that only programs with std/gpu have.

; What Windows calls with every message of a window: it calls the function value whose address lies in the word
; _GPU_LISTENER of std/core/_words.synd.
define internal i64 @syn_window_proc(ptr %window, i32 %message, i64 %first, i64 %second) nounwind {
  %at = getelementptr inbounds [64 x i64], ptr @syn_globals, i64 0, i64 41
  %value = load ptr, ptr %at
  %code = load ptr, ptr %value
  %env_at = getelementptr inbounds i8, ptr %value, i64 8
  %env = load ptr, ptr %env_at
  %answer = call i64 %code(ptr %env, ptr %window, i32 %message, i64 %first, i64 %second)
  ret i64 %answer
}
