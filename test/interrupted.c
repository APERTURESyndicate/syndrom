// A Linux on which a signal cuts short every few calls, and where no more than a few bytes go through at once: put before
// the C library with LD_PRELOAD by linux.test.ts. Built without its headers, so the types are written out.
typedef long word;
extern void *dlsym(void *library, const char *name);
extern int *__errno_location(void);
extern int unsetenv(const char *name);
extern int fstat(int file, void *to);

static word calls;

// The programs that the test itself starts, `sh` for one, go as usual.
__attribute__((constructor)) static void begin(void) { unsetenv("LD_PRELOAD"); }

static int every(int count) { return __atomic_add_fetch(&calls, 1, __ATOMIC_RELAXED) % count == 0; }

static int is_cut_short(void) {
  if (!every(5)) return 0;
  *__errno_location() = 4;
  return 1;
}

// A file, a pipe or a socket. An eventfd and an inotify know no parts, nor do they wait here.
static int has_parts(int file) {
  char found[144];
  int before = *__errno_location();
  unsigned kind = fstat(file, found) == 0 ? *(unsigned *)(found + 24) & 0170000 : 0;
  *__errno_location() = before;
  return kind == 0100000 || kind == 0010000 || kind == 0140000;
}

// The last words of a connection are short, and the system takes them whole or not at all.
static unsigned long part(unsigned long size) { return size > 64 && every(3) ? 7 : size; }

// The function of the C library that this one stands before; -1 for whoever is cut short.
#define REAL(name, ...) \
  static word (*real)(__VA_ARGS__); \
  if (!real) real = (word(*)(__VA_ARGS__))dlsym((void *)-1, name)

word read(int file, void *to, unsigned long size) {
  REAL("read", int, void *, unsigned long);
  if (!has_parts(file)) return real(file, to, size);
  return is_cut_short() ? -1 : real(file, to, part(size));
}

word write(int file, const void *from, unsigned long size) {
  REAL("write", int, const void *, unsigned long);
  if (!has_parts(file)) return real(file, from, size);
  return is_cut_short() ? -1 : real(file, from, part(size));
}

word recv(int file, void *to, unsigned long size, int flags) {
  REAL("recv", int, void *, unsigned long, int);
  return is_cut_short() ? -1 : real(file, to, part(size), flags);
}

word send(int file, const void *from, unsigned long size, int flags) {
  REAL("send", int, const void *, unsigned long, int);
  return is_cut_short() ? -1 : real(file, from, part(size), flags);
}

word copy_file_range(int from, word *at, int to, word *place, unsigned long size, unsigned flags) {
  REAL("copy_file_range", int, word *, int, word *, unsigned long, unsigned);
  return is_cut_short() ? -1 : real(from, at, to, place, part(size), flags);
}

// The numbers below are 32 bits wide, and only that half of the answer is certain.
int open(const char *path, int flags, int mode) {
  REAL("open", const char *, int, ...);
  return is_cut_short() ? -1 : (int)real(path, flags, mode);
}

int openat(int folder, const char *path, int flags, int mode) {
  REAL("openat", int, const char *, int, ...);
  return is_cut_short() ? -1 : (int)real(folder, path, flags, mode);
}

int epoll_wait(int port, void *events, int count, int ms) {
  REAL("epoll_wait", int, void *, int, int);
  return is_cut_short() ? -1 : (int)real(port, events, count, ms);
}

int poll(void *files, unsigned long count, int ms) {
  REAL("poll", void *, unsigned long, int);
  return is_cut_short() ? -1 : (int)real(files, count, ms);
}

int accept4(int file, void *address, void *size, int flags) {
  REAL("accept4", int, void *, void *, int);
  return is_cut_short() ? -1 : (int)real(file, address, size, flags);
}

int waitid(int kind, int id, void *answer, int how) {
  REAL("waitid", int, int, void *, int);
  return is_cut_short() ? -1 : (int)real(kind, id, answer, how);
}

int flock(int file, int what) {
  REAL("flock", int, int);
  return is_cut_short() ? -1 : (int)real(file, what);
}

int fsync(int file) {
  REAL("fsync", int);
  return is_cut_short() ? -1 : (int)real(file);
}
