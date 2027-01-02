// The parts of the compiler that self/ does not have yet, for `synd debug cli …`: self/debug/bridge.synd asks one question
// on the standard input and gets one answer.
import { dirname, resolve } from "node:path";
import { DiagError, type Diag } from "../compiler/src/diag.ts";
import { docPage } from "../compiler/src/doc/html.ts";
import { documentFile, documentLibrary, documentProgram, documentStd } from "../compiler/src/doc/library.ts";
import { showDoc, showModules } from "../compiler/src/doc/text.ts";
import { checkProgram, compileHot, compileProfiled, compileProgram, emitTests } from "../compiler/src/driver/compile.ts";
import { inspect } from "../compiler/src/driver/inspect.ts";
import type { Site } from "../compiler/src/driver/load.ts";
import { findProjectRoot, readProject } from "../compiler/src/driver/project.ts";
import { formatSource } from "../compiler/src/fmt/format.ts";
import { formatSynx } from "../compiler/src/fmt/command.ts";
import { lexFile } from "../compiler/src/lex/lexer.ts";
import { lintFile } from "../compiler/src/lint/rules.ts";
import { parseProgram } from "../compiler/src/parse/parser.ts";
import { findSystem, hostSystem } from "../compiler/src/system.ts";
import { shapeOfOutput, writeJson } from "./self-driver.ts";

type Request = { what: string; file: string; system: string; purpose: string; name: string; line: number | null; source: string; isKnown: boolean };

const request = JSON.parse(await Bun.stdin.text()) as Request;
const { what, file, name, source } = request;
const [isTest, isProfiled, isHot, isTraced = false, isDebug = false, isNamed = false] = request.purpose.split(" ").map((word) => word === "true");

function siteOf(path: string): Site {
  const root = findProjectRoot(dirname(path));
  const project = root === undefined ? undefined : readProject(root);
  const system = request.system ? findSystem(request.system) : project?.system;
  return { ...(project && { root: project.root, packages: project.packages }), ...(system && { system }) };
}

const shapeOf = ({ code, message, span }: Diag): object => ({ code, message, file: span.file, line: span.line, col: span.col, len: span.len });

function answer(): object {
  switch (what) {
    case "check": {
      const { tests, warnings, program } = checkProgram(file, { ...siteOf(file), isTest, isProfiled, isHot, isTraced, isDebug, isNamed });
      return {
        warnings: warnings.map(shapeOf),
        tests: tests.map(({ title, isIsolated, isTried, isBench, span }, at) => ({ title, isIsolated, isTried, isBench, file: span.file, line: span.line, at })),
        places: program.profilePlaces.map(({ name, isFn, span }) => ({ name, isFn, file: span.file, line: span.line })),
      };
    }
    case "program":
      return { output: shapeOfOutput(isProfiled ? compileProfiled(file, undefined, siteOf(file)).output : compileProgram(file, undefined, { ...siteOf(file), isTraced, isDebug, isNamed })) };
    case "tests": {
      const site = siteOf(file);
      const checked = checkProgram(file, { ...site, isTest: true, isTraced, isDebug, isNamed });
      const isAsked = (_: unknown, at: number): boolean => request.line === null || request.line === at;
      return { output: shapeOfOutput(emitTests({ ...checked, tests: checked.tests.filter(isAsked), testSirs: checked.testSirs.filter(isAsked) }, site)) };
    }
    case "hot": {
      const { program, module, shapes, shared } = compileHot(file, undefined, siteOf(file));
      return { build: { program: shapeOfOutput(program), module: shapeOfOutput(module), shapes: Object.fromEntries(shapes), shared_: shared } };
    }
    case "inspect":
      return { answers: inspect(checkProgram(file, { ...siteOf(file), isTest: true }), { name, ...(request.line !== null && { line: request.line }) }) };
    case "format": {
      const said: string[] = [];
      console.error = (text: string) => said.push(text);
      return { text: file.endsWith(".synx") ? formatSynx(file, source) : formatSource(file, source), said: said.join("\n") };
    }
    case "lint": {
      const modules = request.isKnown ? checkProgram(name, { ...siteOf(name), isTest: true }).program.modules : [];
      const module = modules.find((one) => resolve(one.file) === resolve(file));
      const { tokens } = lexFile(file, source);
      const ast = module?.ast ?? parseProgram(file, tokens);
      return { warnings: lintFile({ source, tokens, ast, ...(module && { module }) }).map((diag) => shapeOf({ ...diag, span: { ...diag.span, file } })) };
    }
    case "page":
      return { text: docPage(name, documentProgram(checkProgram(file, siteOf(file)).program.modules)) };
    case "library":
      return { text: docPage(name, documentStd(hostSystem)) };
    case "modules":
      return { text: showModules(documentStd(hostSystem)) };
    case "file":
      return { text: showDoc(documentFile(file)) };
    default: {
      const found = documentLibrary(name, hostSystem);
      return { text: found ? showDoc(found) : null };
    }
  }
}

const nothing = { refused: null, diags: [], warnings: [], tests: [], places: [], output: null, build: null, answers: [], said: "", text: null };
let reply: object;
try {
  reply = answer();
} catch (error) {
  reply = error instanceof DiagError ? { diags: error.diags.map(shapeOf) } : { refused: error instanceof Error ? error.message : String(error) };
}
process.stdout.write(writeJson({ ...nothing, ...reply }));
