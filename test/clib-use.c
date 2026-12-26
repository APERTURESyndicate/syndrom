// A program in C that uses the libraries of conformance/clib: test/clib.test.ts builds and starts it. Without the headers
// of a C library, for it has to be made on Windows by clang alone.
#include "odd.h"
#include "packed.h"
#include "shapes.h"

#define expect(test) do { if (!(test)) return __LINE__; } while (0)

static bool is_same(const char *text, size_t len, const char *wanted) {
    size_t at = 0;
    for (; wanted[at]; at++) if (at >= len || text[at] != wanted[at]) return false;
    // A zero stands behind every text and all bytes.
    return at == len && text[len] == 0;
}

static size_t length(const char *text) {
    size_t len = 0;
    while (text[len]) len++;
    return len;
}

static bool has_failed(const char *(*last_error)(void), const char *wanted) {
    const char *text = last_error();
    return is_same(text, length(text), wanted);
}

static int use_shapes(void) {
    expect(has_failed(shapes_last_error, ""));
    expect(add(2, 3) == 5 && twice(1.5) == 3.0 && half(3.0f) == 1.5f);
    expect(flip(true) == false && flip(false) == true);
    expect(i8s(-5, 65535) == -6);

    size_t len = 99;
    char *text = hello("Lyra", 4, &len);
    expect(is_same(text, len, "Hello, Lyra!"));
    shapes_free(text);
    text = hello(NULL, 0, NULL);
    expect(is_same(text, 8, "Hello, !"));
    shapes_free(text);
    shapes_free(NULL);

    double items[] = {1, 2.5};
    expect(total(items, 2) == 3.5 && total(NULL, 0) == 0);
    int32_t *four_squares = squares(4, &len);
    expect(len == 4 && four_squares[0] == 1 && four_squares[3] == 16);
    shapes_free(four_squares);
    uint8_t bytes[] = {0, 255};
    uint8_t *same_bytes = upper(bytes, 2, &len);
    expect(len == 2 && same_bytes[0] == 0 && same_bytes[1] == 255);
    shapes_free(same_bytes);

    int64_t number = 7;
    expect(parse("42", 2, &number) && number == 42 && parse("42", 2, NULL));
    expect(!parse("x", 1, &number) && number == 42 && length(shapes_last_error()) > 4);
    expect(!parse("\xff", 1, &number) && has_failed(shapes_last_error, "`text` is not UTF-8"));
    expect(!parse(NULL, 1, &number) && has_failed(shapes_last_error, "`text` is NULL"));
    char *name = NULL;
    expect(!name_of(0, &name, &len) && name == NULL && has_failed(shapes_last_error, "there is no name zero"));
    expect(name_of(5, &name, &len) && is_same(name, len, "name 5"));
    shapes_free(name);
    // Nobody is interested in the result.
    expect(name_of(5, NULL, NULL));
    expect(expect_even(2) && !expect_even(3) && has_failed(shapes_last_error, "3 is odd"));

    Point p = move_by((Point){1, 2}, 10, 20), middle_one;
    expect(p.x == 11 && p.y == 22);
    expect(middle(p, (Point){0, 0}, &middle_one) && middle_one.x == 5.5 && middle_one.y == 11);
    Mix m = mix((Mix){1, -2, {3, 4}, {1, 2, 3, 4}, false});
    expect(m.a == 2 && m.b == -4 && m.at.x == 4 && m.at.y == 3 && m.four[3] == 4 && m.yes);
    Small s = small((Small){1, 2, 3});
    expect(s.a == 3 && s.b == 2 && s.c == 1);
    Tight t = tight((Tight){1, 2});
    expect(sizeof(Tight) == 5 && t.a == 2 && t.b == 3);
    expect(level(10) == 10);
    return 0;
}

static uint8_t *bytes_place(void) {
    static uint8_t bytes[2];
    return bytes;
}

static int use_odd(void) {
    lonely();
    expect(lambda(1, 2, -3, 4) == 4);
    expect(twins("ab", 2, 10, 100) == 112);
    Color color = brighter((Color){0.25f, 0, 9}, 0.5f);
    // A bound with `:clamp` changes the value.
    expect(color.red == 0.75f && color.int_ == 5);
    char *text;
    size_t len;
    expect(bright((Color){0.5f, 0, 3}, "soft", 4, &text, &len) && is_same(text, len, "soft 0.5 3"));
    odd_free(text);
    expect(!bright((Color){1.5f, 0, 3}, "soft", 4, &text, &len) && has_failed(odd_last_error, "`color.red` is out of <0..1>"));
    expect(!bright((Color){0.5f, 0, 3}, "sof", 3, &text, &len) && has_failed(odd_last_error, "`mode` is out of <enum: soft, hard>"));
    expect(hard("hard", 4) && !hard("soft", 4));
    expect(narrow(0.5, 101, 1) == -98.5);

    Room room = {{{{{{1, 1}, {2, 2}}, 7, true}}}, bytes_place(), {0, 0, 1}, 5};
    room.corners[2][1].at[1].b = 77;
    room.corners[2][1].class_ = true;
    Corner corner = near(room, 2);
    expect(corner.at[1].b == 77 && corner.class_ && near(room, 0).register_ == 0);
    Room more;
    expect(keep_in(room, 3, &more) && more._kept == 8 && more.name == room.name && more.corners[0][0].register_ == 7);
    room._kept = 11;
    expect(!keep_in(room, 3, &more) && has_failed(odd_last_error, "`room._kept` is out of <-10..10>"));

    Four f = four((Four){1, 2, 3, 4}, (Four){10, 20, 30, 40}, 0.5f);
    expect(f.a == 11 && f.b == 22 && f.c == 33 && f.d == 4.5f);
    nonlocal n = bytes_of((nonlocal){1, 2, 3}, (nonlocal){4, 5, 6});
    expect(n.a == 5 && n.b == 7 && n.c == 9);
    Halves h = {1, 10};
    h = many(h, h, h, h, 1000, h, 0.5f, true);
    expect(h.a == 5.5 && h.b == 1150);
    int32_t numbers[] = {3, 4};
    expect(second(numbers) == 4 && same(bytes_place()) == bytes_place() && same(NULL) == NULL);
    expect(count("a", 1) == 1 && heap(3) == 3);

    uint64_t items[] = {4, 0};
    float *halves;
    expect(flags(items, 1, &halves, &len) && len == 1 && halves[0] == 2);
    odd_free(halves);
    expect(!flags(items, 2, &halves, &len) && has_failed(odd_last_error, "zero"));
    // Every library keeps its own errors.
    expect(!expect_even(5) && has_failed(shapes_last_error, "5 is odd") && has_failed(odd_last_error, "zero"));
    uint8_t *packed;
    expect(pack("ab", 2, &packed, &len) && is_same((char *)packed, len, "ab"));
    odd_free(packed);
    return 0;
}

#ifdef _WIN32
__declspec(dllexport)
#endif
int check(void) {
    int line = use_shapes();
    if (line == 0) line = use_odd();
    say("from C", 6);
    return line;
}

#ifdef _WIN32
// The code of clang asks for it when there are fractions.
int _fltused;
__declspec(dllimport) _Noreturn void ExitProcess(unsigned code);
void start(void) { ExitProcess((unsigned)check()); }
#endif
