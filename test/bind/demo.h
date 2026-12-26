// The header that test/bind.test.ts binds: every kind of declaration there is.
#ifndef DEMO_H
#define DEMO_H

#include <stddef.h>
#include <stdint.h>
#include "demo_types.h"

#define DEMO_VERSION 3
#define DEMO_HEX 0x10u
#define DEMO_SHIFTED (DEMO_VERSION | (1 << 8))
#define DEMO_NEGATIVE (-5)
#define DEMO_HUGE 0xffffffffffffffffULL
#define DEMO_RATIO 1.5f
#define DEMO_NAME "demo \"one\" {two}" "\n"
#define DEMO_ALIAS DEMO_SHIFTED
#define fail 7
#define DEMO_SQUARE(x) ((x) * (x))
#define DEMO_CAST ((demo_callback)-1)
#define DEMO_EMPTY

enum demo_color {
	DEMO_RED,
	DEMO_GREEN = 5,
	DEMO_BLUE,
};

typedef struct demo_box demo_box;
typedef void (*demo_callback)(void *, int);

#pragma pack(push, 1)
typedef struct {
	char tag;
	int value;
} demo_packed;
#pragma pack(pop)

#pragma pack(push, 2)
struct demo_odd {
	char tag;
	int value;
};
#pragma pack(pop)

union demo_any {
	int i;
	float f;
};

struct demo_bits {
	unsigned low : 3;
};

typedef struct demo_holder {
	demo_point corners[2];
	struct {
		short id;
	} head;
	const char *name;
	demo_callback on_change;
	struct demo_holder *next;
	demo_box *box;
	long size;
	bool match;
} demo_holder;

// Makes a box with `start` in it; NULL when there is no memory.
demo_box *demo_open(int start);

/*
 * The number in the box.
 * A second line of the comment.
 *
 * What stands after an empty line is not taken.
 */
int demo_get(const demo_box *box);
void demo_close(demo_box *box);
int demo_open_into(int start, demo_box **box);

/** The two sides added. */
int demo_sum(demo_point point);
demo_point demo_point_at(int x, int y);
size_t demo_length(const char *text);
void demo_fill(uint8_t *bytes, size_t count, unsigned char value);
int64_t demo_wide(long a, unsigned long long b, _Bool c, enum demo_color d, float e, double f);
void demo_holder_fill(demo_holder *holder);
int demo_apply(int (*change)(int), int value, int self, int match);
int demo_packed_value(demo_packed packed);

int demo_printf(const char *format, ...);
static inline int demo_twice(int value) { return value * 2; }
int demo_bits_read(struct demo_bits bits);
int demo_any_read(union demo_any *any);
void match(void);
extern int demo_counter;

#endif
