// What a function `:export` may take and give back in a library, which `synd build --lib` makes.
import type { Family } from "../../../std/index.ts";
import type { Adt, Fn } from "../sema/defs.ts";
import { u8Type, type Limit, type Type } from "../sema/types.ts";

// `name` is what the functions of the library itself begin with, `file` is where it goes. `isForPython`: beside it goes a
// module for Python as well.
export type LibraryName = { name: string; file: string; family: Family; isForPython: boolean };

// A text, bytes and a list are an address and a count in C, everything else is one value.
export type LibKind = "unit" | "number" | "bool" | "ptr" | "struct" | "str" | "buf" | "list";

export const isRow = (kind: LibKind): boolean => kind === "str" || kind === "buf" || kind === "list";

export const structOf = (type: Type): Adt | undefined => (type.kind === "adt" && !type.def.module.isStd && type.def.kind === "struct" ? type.def : undefined);

export function kindInC(type: Type): LibKind | undefined {
  if (type.kind === "int" || type.kind === "float") return "number";
  if (type.kind === "bool" || type.kind === "ptr" || type.kind === "unit") return type.kind;
  if (type.kind === "adt" && type.def.module.isStd) {
    const [item] = type.args;
    if (type.def.lang === "str") return "str";
    if (type.def.lang === "buf") return item === u8Type ? "buf" : undefined;
    return type.def.lang === "list" && (item?.kind === "int" || item?.kind === "float") ? "list" : undefined;
  }
  return isStructOfC(type) ? "struct" : undefined;
}

// The compiler of C has to lay it out in the same way, so there is nothing in it that C does not know.
function isStructOfC(type: Type): boolean {
  const def = structOf(type);
  if (!def || !def.markers.has("repr_c") || def.params.length > 0 || def.align !== undefined) return false;
  const fields = def.variants[0]?.fields ?? [];
  return fields.length > 0 && fields.every((field) => isPartOfC(field.type));
}

function isPartOfC(type: Type): boolean {
  // The bounds of fields are looked at one by one when a structure comes in, and an array may have any number of them.
  if (type.kind === "array") return type.size.kind === "count" && type.size.value > 0n && isPartOfC(type.item) && boundsOf("", type.item).length === 0;
  return ["int", "float", "bool", "ptr"].includes(type.kind) || isStructOfC(type);
}

export const fits = (type: Type, isParam: boolean): boolean => kindInC(type) !== undefined && !(isParam && type.kind === "unit");

export const fitsC = (fn: Fn): boolean => fn.params.every(({ type }) => fits(type, true)) && fits(fn.ok, false);

// Both languages, so that the header does for either, and what everybody has from the headers of C itself.
const wordsOfC = new Set(
  (
    "auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed " +
    "sizeof static struct switch typedef union unsigned void volatile while alignas alignof and and_eq asm bitand bitor bool catch char8_t char16_t " +
    "char32_t class compl concept consteval constexpr constinit const_cast co_await co_return co_yield decltype delete dynamic_cast explicit export " +
    "false friend mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public reinterpret_cast requires " +
    "static_assert static_cast template this thread_local throw true try typeid typename typeof using virtual wchar_t xor xor_eq NULL " +
    "size_t ptrdiff_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t " +
    "abort abs accept access acos asin atan atan2 atexit atof atoi atol bcmp bind bsearch bzero calloc cbrt ceil clock close connect copysign cos cosh " +
    "div dlopen dlsym dup erf errno exec exit exp exp2 expm1 fabs fclose fcntl fdim feof ferror fflush fgetc fgets floor fma fmax fmin fmod fmodf fopen " +
    "fork fprintf fputc fputs fread free frexp fscanf fseek fsync ftell fwrite getc getchar getenv getpid gets htonl htons hypot index ioctl isalnum " +
    "isalpha isatty isdigit isfinite isinf islower isnan isspace isupper kill labs ldexp lgamma link listen log log10 log1p log2 longjmp lseek main " +
    "malloc memchr memcmp memcpy memmove memset mkdir mmap modf munmap nan nanosleep ntohl ntohs open pause perror pipe poll pow printf putc putchar " +
    "puts qsort raise rand random read realloc recv remainder remove rename rewind rint rmdir round scanf select send setjmp setsid shutdown sigaction " +
    "signal sin sinh sleep snprintf socket sprintf sqrt srand srandom sscanf stat stderr stdin stdout strcat strchr strcmp strcpy strdup strerror strlen " +
    "strncat strncmp strncpy strrchr strstr strtod strtok strtol strtoul sync syscall system tan tanh tgamma time tolower toupper trunc truncate " +
    "unlink usleep wait waitpid write"
  ).split(" "),
);

export const isWordOfC = (name: string): boolean => wordsOfC.has(name);

// Those that a function takes or gives back, each behind the ones that it consists of.
export function structsOf(fn: Fn): Adt[] {
  const found = new Set<Adt>();
  const look = (type: Type): void => {
    if (type.kind === "array") return look(type.item);
    const def = structOf(type);
    if (!def || found.has(def)) return;
    for (const field of def.variants[0]?.fields ?? []) look(field.type);
    found.add(def);
  };
  for (const { type } of fn.params) look(type);
  look(fn.ok);
  return [...found];
}

// ctypes of Python on Linux does not know that C passes a structure in another way when its fields are not aligned.
export function packedIn(type: Type): Adt | undefined {
  if (type.kind === "array") return packedIn(type.item);
  const def = structOf(type);
  if (!def || def.markers.has("packed")) return def;
  return def.variants[0]?.fields.map((field) => packedIn(field.type)).find((found) => found !== undefined);
}

// A limit of a parameter, or of a field somewhere in it: `path` leads there.
export type Bound = { path: string[]; type: Type; limit: Limit };

export function boundsOf(name: string, type: Type, limit?: Limit): Bound[] {
  const inside = (structOf(type)?.variants[0]?.fields ?? []).flatMap((field) => boundsOf(field.name, field.type, field.limit));
  return [...(limit ? [{ path: [name], type, limit }] : []), ...inside.map((one) => ({ ...one, path: [name, ...one.path] }))];
}
