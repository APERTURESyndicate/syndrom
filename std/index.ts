// The standard library is embedded in the compiler: `synd` works from any folder.
// Modules `_os…` are the calls to one system: std/os.
import rights from "./rights.synx" with { type: "text" };
import tables from "./core/_tables.synd" with { type: "text" };
import intrinsics from "./core/_intrinsics.synd" with { type: "text" };
import words from "./core/_words.synd" with { type: "text" };
import tries from "./core/_tries.synd" with { type: "text" };
import bench from "./core/_bench.synd" with { type: "text" };
import traits from "./core/_traits.synd" with { type: "text" };
import result from "./core/result.synd" with { type: "text" };
import num from "./core/num.synd" with { type: "text" };
import float from "./core/float.synd" with { type: "text" };
import str from "./core/str.synd" with { type: "text" };
import list from "./core/list.synd" with { type: "text" };
import map from "./core/map.synd" with { type: "text" };
import array from "./core/array.synd" with { type: "text" };
import grid from "./core/grid.synd" with { type: "text" };
import gen from "./core/gen.synd" with { type: "text" };
import sys from "./core/sys.synd" with { type: "text" };
import line from "./core/_line.synd" with { type: "text" };
import win64 from "./os/win64.synd" with { type: "text" };
import linuxSys from "./os/linux.synd" with { type: "text" };
import posix from "./os/posix.synd" with { type: "text" };
import posixTime from "./os/posix_time.synd" with { type: "text" };
import posixTask from "./os/posix_task.synd" with { type: "text" };
import posixPort from "./os/posix_port.synd" with { type: "text" };
import linuxPort from "./os/linux_port.synd" with { type: "text" };
import macosSys from "./os/macos.synd" with { type: "text" };
import macosPort from "./os/macos_port.synd" with { type: "text" };
import macosWatch from "./os/macos_watch.synd" with { type: "text" };
import posixNet from "./os/posix_net.synd" with { type: "text" };
import posixIo from "./os/posix_io.synd" with { type: "text" };
import osTime from "./os/time_win64.synd" with { type: "text" };
import osTask from "./os/task_win64.synd" with { type: "text" };
import osHot from "./os/hot_win64.synd" with { type: "text" };
import posixHot from "./os/posix_hot.synd" with { type: "text" };
import hot from "./core/_hot.synd" with { type: "text" };
import osProfile from "./os/profile_win64.synd" with { type: "text" };
import profile from "./core/_profile.synd" with { type: "text" };
import share from "./core/_share.synd" with { type: "text" };
import lib from "./core/_lib.synd" with { type: "text" };
import task from "./core/_task.synd" with { type: "text" };
import sync from "./sync.synd" with { type: "text" };
import mem from "./mem.synd" with { type: "text" };
import simd from "./simd.synd" with { type: "text" };
import time from "./time.synd" with { type: "text" };
import osFs from "./os/fs_win64.synd" with { type: "text" };
import osWatch from "./os/watch_win64.synd" with { type: "text" };
import posixProc from "./os/posix_proc.synd" with { type: "text" };
import posixZip from "./os/posix_zip.synd" with { type: "text" };
import posixI18n from "./os/posix_i18n.synd" with { type: "text" };
import posixProfile from "./os/posix_profile.synd" with { type: "text" };
import posixFs from "./os/posix_fs.synd" with { type: "text" };
import linuxWatch from "./os/linux_watch.synd" with { type: "text" };
import linuxAudio from "./os/audio_linux.synd" with { type: "text" };
import linuxGpu from "./os/gpu_linux.synd" with { type: "text" };
import linuxWindow from "./os/window_linux.synd" with { type: "text" };
import linuxWic from "./os/wic_linux.synd" with { type: "text" };
import linuxGlyphs from "./os/glyphs_linux.synd" with { type: "text" };
import linuxUi from "./os/ui_linux.synd" with { type: "text" };
import fs from "./fs.synd" with { type: "text" };
import osIo from "./os/io_win64.synd" with { type: "text" };
import io from "./io.synd" with { type: "text" };
import log from "./log.synd" with { type: "text" };
import osProc from "./os/proc_win64.synd" with { type: "text" };
import proc from "./proc.synd" with { type: "text" };
import math from "./math.synd" with { type: "text" };
import rulesMath from "./rules/math.synd" with { type: "text" };
import unicode from "./core/_unicode.synd" with { type: "text" };
import letters from "./_letters.synd" with { type: "text" };
import text from "./text.synd" with { type: "text" };
import categories from "./core/_categories.synd" with { type: "text" };
import repl from "./repl.synd" with { type: "text" };
import regex from "./regex.synd" with { type: "text" };
import cli from "./cli.synd" with { type: "text" };
import data from "./core/data.synd" with { type: "text" };
import decimal from "./core/_decimal.synd" with { type: "text" };
import fx from "./core/_fx.synd" with { type: "text" };
import fxDecimal from "./core/_fx_decimal.synd" with { type: "text" };
import fxTried from "./core/_fx_tried.synd" with { type: "text" };
import decimalTried from "./core/_decimal_tried.synd" with { type: "text" };
import derive from "./core/_derive.synd" with { type: "text" };
import poolData from "./core/_pool_data.synd" with { type: "text" };
import pack from "./core/_pack.synd" with { type: "text" };
import game from "./core/_game.synd" with { type: "text" };
import show from "./core/_show.synd" with { type: "text" };
import synxStatic from "./core/_synx_static.synd" with { type: "text" };
import json from "./json.synd" with { type: "text" };
import pattern from "./core/_pattern.synd" with { type: "text" };
import synxText from "./core/_synx.synd" with { type: "text" };
import synxActive from "./core/_synx_active.synd" with { type: "text" };
import synxWrite from "./core/_synx_write.synd" with { type: "text" };
import deflate from "./core/_deflate.synd" with { type: "text" };
import synxb from "./core/_synxb.synd" with { type: "text" };
import synxl from "./core/_synxl.synd" with { type: "text" };
import coreSynx from "./core/synx.synd" with { type: "text" };
import synx from "./synx.synd" with { type: "text" };
import names from "./core/_names.synd" with { type: "text" };
import zstd from "./core/_zstd.synd" with { type: "text" };
import osZip from "./os/zip_win64.synd" with { type: "text" };
import zip from "./zip.synd" with { type: "text" };
import tar from "./tar.synd" with { type: "text" };
import osCrypto from "./os/crypto_win64.synd" with { type: "text" };
import crypto from "./crypto.synd" with { type: "text" };
import osDb from "./os/db_win64.synd" with { type: "text" };
import db from "./db.synd" with { type: "text" };
import osNet from "./os/net_win64.synd" with { type: "text" };
import coreNet from "./core/_net.synd" with { type: "text" };
import http from "./core/_http.synd" with { type: "text" };
import osTls from "./os/tls_win64.synd" with { type: "text" };
import net from "./net.synd" with { type: "text" };
import pg from "./_pg.synd" with { type: "text" };
import posixCrypto from "./os/posix_crypto.synd" with { type: "text" };
import posixDb from "./os/posix_db.synd" with { type: "text" };
import opensslTls from "./os/openssl_tls.synd" with { type: "text" };
import sha from "./core/_sha.synd" with { type: "text" };
import aes from "./core/_aes.synd" with { type: "text" };
import sqlite from "./core/_sqlite.synd" with { type: "text" };
import wasm from "./os/wasm.synd" with { type: "text" };
import wasmHeap from "./os/wasm_heap.synd" with { type: "text" };
import wasmIo from "./os/wasm_io.synd" with { type: "text" };
import wasmFs from "./os/wasm_fs.synd" with { type: "text" };
import wasmTime from "./os/wasm_time.synd" with { type: "text" };
import wasmI18n from "./os/wasm_i18n.synd" with { type: "text" };
import wasmCrypto from "./os/wasm_crypto.synd" with { type: "text" };
import wasmExport from "./os/wasm_export.synd" with { type: "text" };
import wasmPort from "./os/wasm_port.synd" with { type: "text" };
import wasmTask from "./os/wasm_task.synd" with { type: "text" };
import osI18n from "./os/i18n_win64.synd" with { type: "text" };
import i18nData from "./_i18n_data.synd" with { type: "text" };
import i18n from "./i18n.synd" with { type: "text" };
import osAudio from "./os/audio_win64.synd" with { type: "text" };
import wav from "./core/_wav.synd" with { type: "text" };
import vorbis from "./core/_vorbis.synd" with { type: "text" };
import mix from "./core/_mix.synd" with { type: "text" };
import audio from "./audio.synd" with { type: "text" };
import osGpu from "./os/gpu_win64.synd" with { type: "text" };
import osWindow from "./os/window_win64.synd" with { type: "text" };
import osImage from "./os/wic_win64.synd" with { type: "text" };
import osGlyphs from "./os/glyphs_win64.synd" with { type: "text" };
import png from "./_png.synd" with { type: "text" };
import jpeg from "./_jpeg.synd" with { type: "text" };
import bmp from "./_bmp.synd" with { type: "text" };
import image from "./image.synd" with { type: "text" };
import gpuWindow from "./core/_gpu_window.synd" with { type: "text" };
import gpu from "./gpu.synd" with { type: "text" };
import shader from "./_shader.synd" with { type: "text" };
import mesh from "./_mesh.synd" with { type: "text" };
import wasmModule from "./core/_wasm.synd" with { type: "text" };
import wasmRun from "./core/_wasm_run.synd" with { type: "text" };
import plugin from "./plugin.synd" with { type: "text" };
import osPlugin from "./os/plugin_win64.synd" with { type: "text" };
import posixPlugin from "./os/posix_plugin.synd" with { type: "text" };
import osUi from "./os/ui_win64.synd" with { type: "text" };
import pageGpu from "./os/gpu_page.synd" with { type: "text" };
import pageWindow from "./os/window_page.synd" with { type: "text" };
import pageGlyphs from "./os/glyphs_page.synd" with { type: "text" };
import pageAudio from "./os/audio_page.synd" with { type: "text" };
import pageUi from "./os/ui_page.synd" with { type: "text" };
import uiTree from "./core/_ui_tree.synd" with { type: "text" };
import uiTags from "./core/_ui_tags.synd" with { type: "text" };
import uiHook from "./core/_ui_hook.synd" with { type: "text" };
import uiLayout from "./core/_ui_layout.synd" with { type: "text" };
import uiEdit from "./core/_ui_edit.synd" with { type: "text" };
import uiHear from "./core/_ui_hear.synd" with { type: "text" };
import uiText from "./core/_ui_text.synd" with { type: "text" };
import uiPaint from "./core/_ui_paint.synd" with { type: "text" };
import ui from "./ui.synd" with { type: "text" };

export type Family = "windows" | "linux" | "macos" | "wasm";
// The library is not quite the same for every program of a family: a plugin asks its host for files, and rules have no
// fractions but the exact ones.
export type FileSet = Family | "plugin" | "rules";

const windowsFiles: Record<string, string> = {
  "std/core/_os": win64,
  "std/core/_os_time": osTime,
  "std/core/_os_task": osTask,
  "std/core/_os_profile": osProfile,
  "std/core/_os_hot": osHot,
  "std/core/_os_fs": osFs,
  "std/core/_os_watch": osWatch,
  "std/core/_os_io": osIo,
  "std/core/_os_proc": osProc,
  "std/core/_os_zip": osZip,
  "std/core/_os_crypto": osCrypto,
  "std/core/_os_db": osDb,
  "std/core/_os_net": osNet,
  "std/core/_os_tls": osTls,
  "std/core/_os_i18n": osI18n,
  "std/core/_os_audio": osAudio,
  "std/core/_os_gpu": osGpu,
  "std/core/_os_window": osWindow,
  "std/core/_os_wic": osImage,
  "std/core/_os_glyphs": osGlyphs,
  "std/core/_os_plugin": osPlugin,
  "std/core/_os_ui": osUi,
};

// What the systems with the calls of POSIX have in common; the differences are in `_sys…`.
const posixFiles: Record<string, string> = {
  "std/core/_os": posix,
  "std/core/_os_time": posixTime,
  "std/core/_os_task": posixTask,
  "std/core/_os_profile": posixProfile,
  "std/core/_os_port": posixPort,
  "std/core/_os_net": posixNet,
  "std/core/_os_io": posixIo,
  "std/core/_os_crypto": posixCrypto,
  "std/core/_os_db": posixDb,
  "std/core/_os_tls": opensslTls,
  "std/core/_os_fs": posixFs,
  "std/core/_os_proc": posixProc,
  "std/core/_os_zip": posixZip,
  "std/core/_os_i18n": posixI18n,
  "std/core/_os_plugin": posixPlugin,
};

const linuxFiles: Record<string, string> = {
  "std/core/_sys": linuxSys,
  "std/core/_sys_port": linuxPort,
  ...posixFiles,
  "std/core/_os_watch": linuxWatch,
  "std/core/_os_hot": posixHot,
  "std/core/_os_audio": linuxAudio,
  "std/core/_os_gpu": linuxGpu,
  "std/core/_os_window": linuxWindow,
  "std/core/_os_wic": linuxWic,
  "std/core/_os_glyphs": linuxGlyphs,
  "std/core/_os_ui": linuxUi,
};

const macosFiles: Record<string, string> = {
  "std/core/_sys": macosSys,
  "std/core/_sys_port": macosPort,
  ...posixFiles,
  "std/core/_os_watch": macosWatch,
};

const wasmFiles: Record<string, string> = {
  "std/core/_os": wasm,
  "std/core/_heap": wasmHeap,
  "std/core/_os_time": wasmTime,
  "std/core/_os_io": wasmIo,
  "std/core/_os_fs": wasmFs,
  "std/core/_os_crypto": wasmCrypto,
  "std/core/_os_i18n": wasmI18n,
  "std/core/_os_export": wasmExport,
  "std/core/_os_port": wasmPort,
  "std/core/_os_task": wasmTask,
};

// What a page has and a plugin does not.
const pageFiles: Record<string, string> = {
  "std/core/_os_gpu": pageGpu,
  "std/core/_os_window": pageWindow,
  "std/core/_os_wic": linuxWic,
  "std/core/_os_glyphs": pageGlyphs,
  "std/core/_os_ui": pageUi,
  "std/core/_os_audio": pageAudio,
};

// What is the same everywhere.
const sharedFiles: Record<string, string> = {
  "std/core/_tables": tables,
  "std/core/_tries": tries,
  "std/core/_bench": bench,
  "std/core/_intrinsics": intrinsics,
  "std/core/_words": words,
  "std/core/_traits": traits,
  "std/core/result": result,
  "std/core/num": num,
  "std/core/float": float,
  "std/core/str": str,
  "std/core/list": list,
  "std/core/map": map,
  "std/core/array": array,
  "std/core/grid": grid,
  "std/core/gen": gen,
  "std/core/sys": sys,
  "std/core/_line": line,
  "std/core/_show": show,
  "std/core/_task": task,
  "std/core/_profile": profile,
  "std/core/_hot": hot,
  "std/core/_share": share,
  "std/core/_lib": lib,
  "std/sync": sync,
  "std/mem": mem,
  "std/simd": simd,
  "std/time": time,
  "std/fs": fs,
  "std/io": io,
  "std/log": log,
  "std/proc": proc,
  "std/math": math,
  "std/core/_unicode": unicode,
  "std/text": text,
  "std/_letters": letters,
  "std/_categories": categories,
  "std/regex": regex,
  "std/repl": repl,
  "std/core/data": data,
  "std/json": json,
  "std/core/_pattern": pattern,
  "std/core/_synx": synxText,
  "std/core/_synx_active": synxActive,
  "std/core/_synx_write": synxWrite,
  "std/core/_deflate": deflate,
  "std/core/_synxb": synxb,
  "std/core/_synxl": synxl,
  "std/core/synx": coreSynx,
  "std/core/_decimal": decimal,
  "std/core/_fx": fx,
  "std/core/_fx_decimal": fxDecimal,
  "std/core/_fx_tried": fxTried,
  "std/core/_decimal_tried": decimalTried,
  "std/core/_derive": derive,
  "std/core/_pool_data": poolData,
  "std/core/_pack": pack,
  "std/core/_game": game,
  "std/core/_synx_static": synxStatic,
  "std/synx": synx,
  "std/_names": names,
  "std/_zstd": zstd,
  "std/zip": zip,
  "std/tar": tar,
  "std/core/_sha": sha,
  "std/core/_aes": aes,
  "std/crypto": crypto,
  "std/core/_sqlite": sqlite,
  "std/db": db,
  "std/cli": cli,
  "std/core/_net": coreNet,
  "std/core/_http": http,
  "std/net": net,
  "std/_pg": pg,
  "std/_i18n_data": i18nData,
  "std/i18n": i18n,
  "std/core/_wav": wav,
  "std/core/_vorbis": vorbis,
  "std/core/_mix": mix,
  "std/audio": audio,
  "std/_png": png,
  "std/_jpeg": jpeg,
  "std/_bmp": bmp,
  "std/image": image,
  "std/core/_gpu_window": gpuWindow,
  "std/gpu": gpu,
  "std/_shader": shader,
  "std/_mesh": mesh,
  "std/core/_wasm": wasmModule,
  "std/core/_wasm_run": wasmRun,
  "std/plugin": plugin,
  "std/core/_ui_tree": uiTree,
  "std/core/_ui_tags": uiTags,
  "std/core/_ui_hook": uiHook,
  "std/core/_ui_layout": uiLayout,
  "std/core/_ui_edit": uiEdit,
  "std/core/_ui_hear": uiHear,
  "std/core/_ui_text": uiText,
  "std/core/_ui_paint": uiPaint,
  "std/ui": ui,
};

// What the library reaches outside the program: compiler/src/check/needs.ts.
export const rightsTable: string = rights;

// What rules take in place of the same modules, also where they are tested.
export const rulesFiles: Record<string, string> = { "std/math": rulesMath };

// What a game has and its rules have not.
const ofGame = "fs io net proc db gpu ui audio image plugin cli log i18n crypto zip sync repl simd mem".split(" ").map((name) => `std/${name}`);

// Modules that would only give errors on a system, though all their parts are there.
export const absentFrom: Record<FileSet, string[]> = { windows: [], linux: [], macos: [], wasm: ["std/fs"], plugin: ["std/fs"], rules: ofGame };

export const stdFiles: Record<FileSet, Record<string, string>> = {
  windows: { ...windowsFiles, ...sharedFiles },
  linux: { ...linuxFiles, ...sharedFiles },
  macos: { ...macosFiles, ...sharedFiles },
  wasm: { ...wasmFiles, ...pageFiles, ...sharedFiles },
  plugin: { ...wasmFiles, ...sharedFiles },
  rules: { ...wasmFiles, ...sharedFiles, ...rulesFiles },
};
