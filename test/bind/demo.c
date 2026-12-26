// The library of demo.h, which test/bind.test.ts builds with clang and calls.
#include "demo.h"

struct demo_box {
	int value;
};

static struct demo_box the_box;

demo_box *demo_open(int start) {
	the_box.value = start;
	return &the_box;
}

int demo_get(const demo_box *box) { return box->value; }
void demo_close(demo_box *box) { box->value = 0; }

int demo_open_into(int start, demo_box **box) {
	*box = demo_open(start);
	return 0;
}

int demo_sum(demo_point point) { return point.x + point.y; }

demo_point demo_point_at(int x, int y) {
	demo_point made = {x, y};
	return made;
}

size_t demo_length(const char *text) {
	size_t length = 0;
	while (text[length]) length++;
	return length;
}

void demo_fill(uint8_t *bytes, size_t count, unsigned char value) {
	for (volatile size_t at = 0; at < count; at++) bytes[at] = value;
}

int64_t demo_wide(long a, unsigned long long b, _Bool c, enum demo_color d, float e, double f) {
	return a + (int64_t)b + c + d + (int64_t)e + (int64_t)f;
}

void demo_holder_fill(demo_holder *holder) {
	holder->corners[1].y = 9;
	holder->head.id = 4;
	holder->name = "held";
	holder->size = 12;
	holder->match = 1;
}

int demo_apply(int (*change)(int), int value, int self, int match) {
	return (change ? change(value) : value) + self * 10 + match * 100;
}

int demo_packed_value(demo_packed packed) { return packed.tag + packed.value; }

int demo_any_read(union demo_any *any) { return any ? any->i : -1; }

int _fltused = 0;
