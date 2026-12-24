import { expect, test } from "bun:test";
import { parseExpect } from "./expect.ts";

test("parseExpect: exit code and stdout", () => {
  expect(parseExpect("exit 0\n1\n2\n")).toEqual({ exit: 0, stdout: "1\n2\n" });
});

test("parseExpect: the stderr prefix from the second line", () => {
  expect(parseExpect("exit 101\nstderr: trap: integer overflow\n")).toEqual({
    exit: 101,
    stderr: "trap: integer overflow",
    stdout: "",
  });
});

test("parseExpect: `stderr:` below the second line is stdout", () => {
  expect(parseExpect("exit 3\nx\nstderr: y\n")).toEqual({ exit: 3, stdout: "x\nstderr: y\n" });
});

test("parseExpect: CRLF is read as LF, empty lines of stdout are kept", () => {
  expect(parseExpect("exit 0\r\n\r\na\r\n\r\n")).toEqual({ exit: 0, stdout: "\na\n\n" });
});

test("parseExpect: without an exit line it is an error", () => {
  expect(() => parseExpect("hello\n")).toThrow("exit N");
});
