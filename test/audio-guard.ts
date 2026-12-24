import type { Output } from "../compiler/src/llvm/module.ts";

// Every block of memory gets pages of its own and ends where they end, so that the first byte read or written past it,
// or after it has been freed, stops the program with an access violation.
const needed = {
  VirtualAlloc: "declare dllimport ptr @VirtualAlloc(ptr, i64, i32, i32)\n",
  VirtualFree: "declare dllimport i32 @VirtualFree(ptr, i64, i32)\n",
  VirtualQuery: "declare dllimport i64 @VirtualQuery(ptr, ptr, i64)\n",
};
const guarded = `
define internal noalias nonnull ptr @heap_alloc(i64 %bytes, i64 %align) nounwind noinline {
  %more = add i64 %bytes, 4095
  %room = and i64 %more, -4096
  %total = add i64 %room, 4096
  %base = call ptr @VirtualAlloc(ptr null, i64 %total, i32 8192, i32 1)
  %data = call ptr @VirtualAlloc(ptr %base, i64 %room, i32 4096, i32 4)
  %failed = icmp eq ptr %data, null
  br i1 %failed, label %lost, label %done

lost:
  call void @syn_trap_at(ptr @out_of_memory, i64 13, ptr null)
  unreachable

done:
  call void @llvm.memset.p0.i64(ptr %data, i8 -51, i64 %room, i1 false)
  %spare = sub i64 %room, %bytes
  %down = sub i64 0, %align
  %from = and i64 %spare, %down
  %place = getelementptr i8, ptr %data, i64 %from
  ret ptr %place
}

define internal void @heap_free(ptr %data, i64 %align) nounwind noinline {
  %about = alloca [6 x i64]
  %size = call i64 @VirtualQuery(ptr %data, ptr %about, i64 48)
  %field = getelementptr i64, ptr %about, i64 1
  %base = load ptr, ptr %field
  %freed = call i32 @VirtualFree(ptr %base, i64 0, i32 32768)
  ret void
}
`;

function without(ll: string, name: string): string {
  const from = ll.search(new RegExp(`^define internal [^\\n]*@${name}\\(`, "m"));
  if (from < 0) throw new Error(`the runtime has no ${name}`);
  return ll.slice(0, from) + ll.slice(ll.indexOf("\n}\n", from) + 3);
}

export function guard(output: Output): Output {
  let ll = output.ll.replaceAll("\r\n", "\n");
  // A block that grows always moves.
  const grow = ll.indexOf("@syn_realloc(ptr %data");
  const wide = "%is_wide = icmp ugt i64 %align, 16";
  const at = ll.indexOf(wide, grow);
  if (grow < 0 || at < 0) throw new Error("syn_realloc changed");
  ll = ll.slice(0, at) + "%is_wide = icmp ugt i64 %align, 0" + ll.slice(at + wide.length);
  ll = without(without(ll, "heap_alloc"), "heap_free") + guarded;
  if (!/declare void @llvm\.memset\.p0\.i64/.test(ll)) ll += "declare void @llvm.memset.p0.i64(ptr, i8, i64, i1)\n";
  const imports = new Map([...output.imports].map(([library, names]) => [library, new Set(names)] as const));
  const kernel = imports.get("kernel32.dll") ?? new Set<string>();
  for (const [name, line] of Object.entries(needed)) {
    // The library may use it too.
    if (!new RegExp(`^declare [^\\n]*@${name}\\(`, "m").test(ll)) ll += line;
    kernel.add(name);
  }
  imports.set("kernel32.dll", kernel);
  return { ...output, ll, imports } as Output;
}
