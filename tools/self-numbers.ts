// A program that computes the same reports about numbers while it is being built and while it runs: every operation of
// every type on values around its borders. It prints the lines that differ.
type Ints = { type: string; bits: number; isSigned: boolean };

const ints: Ints[] = [8, 16, 32, 64].flatMap((bits) => [true, false].map((isSigned) => ({ type: `${isSigned ? "i" : "u"}${bits}`, bits, isSigned })));

function bordersOf({ bits, isSigned }: Ints): bigint[] {
  const wide = BigInt(bits);
  const [least, most] = isSigned ? [-(1n << (wide - 1n)), (1n << (wide - 1n)) - 1n] : [0n, (1n << wide) - 1n];
  const middle = 1n << (wide / 2n);
  return [...new Set([least, least + 1n, -1n, 0n, 1n, 2n, 3n, 7n, middle - 1n, middle, most / 2n, most / 2n + 1n, most / 3n, most - 1n, most])].filter((value) => value >= least && value <= most);
}

const report = (type: string, values: string[], one: string[], two: string[], more: string[] = []): string => `
fn ${type}_report -> list<str>
	made(list<str>) []
	values(list<${type}>) [${values.join(", ")}]
	for a in values
		made add "${one.map((part) => `{${part}}`).join(" ")}"
${more.map((line) => `\t\t${line}\n`).join("")}		for b in values
			made add "${two.map((part) => `{${part}}`).join(" ")}"
	ret made
`;

function intReport(kind: Ints): string {
  const { type, bits } = kind;
  const casts = ints.map((other) => `to_${other.type}:safe a or 1`);
  const one = ["a", "a to_float", "math.bit_not a", "math.count_ones a", "math.leading_zeros a", "math.trailing_zeros a", ...casts];
  const two = [
    ...["wrapping_add", "wrapping_sub", "wrapping_mul", "saturating_add", "saturating_sub", "min", "max"].map((name) => `a ${name} b`),
    ...["bit_and", "bit_or", "bit_xor"].map((name) => `math.${name} a b`),
    ...["add", "sub", "mul", "div"].map((name) => `checked_${name}:safe a b or 1`),
    ...["<", "<=", "==", "!=", ">", ">="].map((op) => `a ${op} b`),
  ];
  const shifts = `made add "{math.shift_left a by} {math.shift_right a by} {math.rotate_left a by}"`;
  return report(type, bordersOf(kind).map(String), one, two, [`for by in 0..${bits - 1}`, `\t${shifts}`]);
}

const floats = ["0.0", "-0.0", "1.0", "-1.0", "0.1", "2.5", "-3.5", "0.49999999999999994", "4294967296.5", "9.2e18", "-9.3e18", "1.8e19", "math.inf", "-math.inf", "math.nan"];

function floatReport(type: string, values: string[]): string {
  // The sign of NaN is the business of the processor, and the shortest text of any other number is exact.
  const one = ["a", "to_int:safe a or 1", "a abs", "a floor", "a ceil", "a round", "math.trunc a", "math.sqrt a", "-a", "a.to_f32"];
  const two = [...["+", "-", "*", "/", "%"].map((op) => `a ${op} b`), "math.mul_add a b a", ...["<", "<=", "==", "!=", ">", ">="].map((op) => `a ${op} b`)];
  return report(type, values, one, two);
}

export function numbersProgram(): string {
  const types = [...ints.map(({ type }) => type), "float", "f32"];
  const reports = [...ints.map(intReport), floatReport("float", [...floats, "1e308", "5e-324", "9007199254740993.0"]), floatReport("f32", [...floats.map((value) => (value.includes("math") ? `(${value}).to_f32` : value)), "3e38", "1e-45", "16777217.0"])];
  return `use std/math
${reports.join("")}
fn compare name(str) early(list<str>) late(list<str>)
	assert early.len == late.len and early.len > 10
	for at, line in early
		if line != (late get at or "")
			print "{name} {at}: {line} | {late get at or ""}"

${types.map((type) => `${type.toUpperCase()}:const ${type}_report`).join("\n")}

main
${types.map((type) => `\tcompare "${type}" ${type.toUpperCase()} (${type}_report)`).join("\n")}
	print "done"
`;
}
