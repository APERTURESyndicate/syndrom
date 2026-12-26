// A Linux without some of its libraries: put before the C library with LD_PRELOAD by linux.test.ts. `LOST` has the names
// that nobody finds, with a space after each. Built without the headers of the C library.
extern void *dlsym(void *library, const char *name);
extern char *getenv(const char *name);

static int is_lost(const char *name) {
  const char *at = getenv("LOST");
  while (at && *at) {
    const char *with = name;
    while (*at != ' ' && *at && *at == *with) at++, with++;
    if (*at == ' ' && !*with) return 1;
    while (*at && *at != ' ') at++;
    if (*at) at++;
  }
  return 0;
}

void *dlopen(const char *name, int mode) {
  static void *(*real)(const char *, int);
  if (!real) real = (void *(*)(const char *, int))dlsym((void *)-1, "dlopen");
  return name && is_lost(name) ? 0 : real(name, mode);
}
