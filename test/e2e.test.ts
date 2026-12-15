/**
 * End to end, in Node/Bun: compileFirmware against a pack built by pack/build.ts, served from
 * disk. Skipped when the pack (or a board of it) is missing. Per case:
 *
 *  1. byte identity with a NATIVE link over the same stripped pack files: the native ld of the
 *     PlatformIO toolchain, same argv, the wasm-compiled sketch objects, the full (not lazily
 *     reduced) framework archives → the ELF must equal the wasm ld's ELF;
 *  2. against `pio run` (test/reference-build.ts): AVR .hex identical (pio built without LTO);
 *     ESP32 app image identical outside the fields that hash the ELF's debug info (SHA-256 at
 *     0xb0, checksum, appended digest), bootloader/partitions/boot_app0 identical.
 *
 *   PACK=.build/packs/<version> bun test test/e2e.test.ts
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, REPO } from "../pack/common.ts";
import { compileFirmware } from "../src/compile";
import { elfToEspImage } from "../src/esp-image";
import { elfToEsp8266Image } from "../src/esp8266-image";
import type { BoardManifest } from "../src/manifest";
import { ElfFile } from "../src/elf";
import { classifyImageDiff } from "./corpus/run";
import { compareWithNative, diffCount, linkObjects, nativeLink } from "./native-link";
import { diskFetch, PACK_BASE } from "./node-fetch";
import { referenceBuild, sketchFiles } from "./reference-build";

const cfg = loadConfig();
const PACK = process.env.PACK ?? join(REPO, ".build/packs", cfg.packVersion);
const CASES: Array<[string, string]> = [
    ["blink", "uno"],
    ["oled_uno", "uno"],
    ["multi", "uno"],
    // PlatformIO's project layout: include/ (a header that pulls in Wire) and private libraries in lib/
    ["projectdirs", "uno"],
    ["projectdirs", "esp32dev"],
    ["blink", "nano"],
    ["blink", "nano-old"],
    ["blink", "mega"],
    ["blink", "leonardo"],
    ["blink", "esp32dev"],
    ["wifi", "esp32dev"],
    ["blink", "esp32-s3"],
    ["wifi", "esp32-s3"],
    ["blink", "esp32-c3"],
    ["wifi", "esp32-c3"],
    ["blink", "esp32-c6"],
    ["wifi", "esp32-c6"],
    ["blink", "nano-esp32"],
    ["wifi", "nano-esp32"],
    ["blink", "nodemcu"],
    ["wifi8266", "nodemcu"],
    ["blink", "d1-mini"],
];

const manifestOf = (board: string): BoardManifest | null => {
    const p = join(PACK, "boards", `${board}.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
};
/**
 * One case: compile, link byte-identically to a native ld over the same files, match `pio run`.
 * `buildFlags`: platformio.ini build_flags (wasm: the file; pio: the env line). Returns the result.
 */
async function checkCase(sketch: string, board: string, m: BoardManifest, buildFlags?: string[]) {
    const files = buildFlags ? [...sketchFiles(sketch), { path: "platformio.ini", content: `[env:${board}]\nbuild_flags =\n${buildFlags.map((f) => `    ${f}`).join("\n")}\n` }] : sketchFiles(sketch);
    const r = await compileFirmware({ board, files }, { packBaseUrl: PACK_BASE, fetch: diskFetch(PACK), keepIntermediates: true, cacheStorage: false });
    if (!r.ok) console.log(r.errors, r.log.slice(-3000));
    expect(r.ok).toBe(true);
    const elfPath = `${m!.fs.cwd}/${m!.fs.buildDir}/firmware.elf`;
    const elf = r.intermediates!.get(elfPath)!;
    // 1. native link over the same files: what the wasm link used (`r.link`: also libraries built
    // in the browser — lib_deps, private lib/ ones), else the pack libraries in LDF post-order
    const native = r.link
        ? nativeLink(PACK, m!, r.intermediates!, r.link.objects, r.link.archives)
        : nativeLink(
              PACK, m!, r.intermediates!,
              linkObjects(m!, r.intermediates!, r.stats!.libraries),
              r.stats!.libraries.map((n) => m!.libraries.find((l) => l.name === n)).filter((l) => l?.archive).map((l) => l!.archive!.path),
          );
    const why = compareWithNative(m!, elf, native);
    expect(why).toBeNull();
    if (diffCount(elf, native.elf)) console.log(`${sketch}.${board}: ELF equal to the native link up to the path of ld's own file symbols`);

    // 2. pio
    const ref = referenceBuild(sketch, board, false, buildFlags ? [`build_flags = ${buildFlags.join(" ")}`] : []);
    if (m!.output.kind === "hex") {
        const hex = new TextDecoder().decode(r.files.find((f) => f.name === "firmware.hex")!.data);
        expect(hex).toBe(readFileSync(join(ref, "firmware.hex"), "utf8"));
    } else if (m!.output.kind === "esp8266-image") {
        const app = r.files.find((f) => f.name === "firmware.bin")!.data;
        const eboot = new Uint8Array(readFileSync(join(PACK, m!.output.eboot.file)));
        expect(diffCount(app, elfToEsp8266Image(native.elf, eboot, m!.output.image))).toBe(0);
        expect(diffCount(app, new Uint8Array(readFileSync(join(ref, "firmware.bin"))))).toBe(0);
    } else {
        const app = r.files.find((f) => f.name === "firmware.bin")!.data;
        const nativeApp = await elfToEspImage(native.elf, m!.output.image);
        const masked0 = (i: number) => (i >= 0xb0 && i < 0xd0) || i >= nativeApp.length - 33;
        expect(diffCount(app, nativeApp, masked0)).toBe(0);
        const pio = new Uint8Array(readFileSync(join(ref, "firmware.bin")));
        expect(app.length).toBe(pio.length);
        // masked: ELF SHA-256 (0xb0..0xd0), checksum byte, digest (last 32); differences
        // inside .eh_frame are the known --strip-debug effect (FDEs of discarded COMDAT copies)
        const c = classifyImageDiff(app, pio, new ElfFile(elf));
        if (c.ehFrame) console.log(`${sketch}.${board}: ${c.ehFrame} bytes in .eh_frame differ from pio (known --strip-debug effect)`);
        expect([...c.other]).toEqual([]);
        for (const f of ["bootloader.bin", "partitions.bin"]) expect(diffCount(r.files.find((x) => x.name === f)!.data, new Uint8Array(readFileSync(join(ref, f))))).toBe(0);
    }
    return r;
}

describe.each(CASES)("e2e %s on %s", (sketch, board) => {
    const m = manifestOf(board);
    const t = m ? test : test.skip;
    t("compiles, links byte-identically to native ld, matches pio", () => checkCase(sketch, board, m!), 600_000);
});

/**
 * build_flags reach the core and the pack libraries, as in `pio run` (src/rebuild.ts): the
 * units they change are compiled again; the image must still match pio's.
 */
const FLAG_CASES: Array<[string, string, string[], string[]]> = [
    // ESP32-S3 with native USB only: Serial is the USB CDC (HWCDCSerial lives in the core)
    ["usbcdc", "esp32-s3", ["-DARDUINO_USB_MODE=1", "-DARDUINO_USB_CDC_ON_BOOT=1"], ["FrameworkArduino"]],
    // ESP32-C3: its board defines no ARDUINO_USB_MODE, so like `pio run` it needs both (with only
    // CDC_ON_BOOT, Serial maps to USBSerial, the OTG class the C3 lacks, and pio fails too)
    ["usbcdc", "esp32-c3", ["-DARDUINO_USB_MODE=1", "-DARDUINO_USB_CDC_ON_BOOT=1"], ["FrameworkArduino"]],
    // log level: core and the WiFi libraries
    ["wifi", "esp32dev", ["-DCORE_DEBUG_LEVEL=5"], ["FrameworkArduino", "WiFi"]],
    // a core buffer size and another optimisation level (every core unit)
    ["blink", "uno", ["-DSERIAL_RX_BUFFER_SIZE=256", "-O2"], ["FrameworkArduino"]],
    // a macro nothing in the core uses: nothing is compiled again
    ["blink", "nodemcu", ["-DMY_SKETCH_OPTION=3"], []],
];
describe.each(FLAG_CASES)("build_flags: %s on %s %p", (sketch, board, flags, groups) => {
    const m = manifestOf(board);
    const t = m?.rebuild ? test : test.skip;
    t(
        "core and libraries compiled again where the flags change them, matches pio",
        async () => {
            const r = await checkCase(sketch, board, m!, flags);
            for (const g of groups) expect(r.stats!.rebuilt?.groups ?? []).toContain(g);
            if (!groups.length) expect(r.stats!.rebuilt).toBeUndefined();
        },
        1_200_000,
    );
});

describe("diagnostics", () => {
    const t = manifestOf("uno") ? test : test.skip;
    t("compiler errors point into the sketch's own files", async () => {
        const files = [
            { path: "Broken.ino", content: '#include "helper.h"\n\nvoid setup() {\n  pinMode(13, OUTPUT);\n  undefinedThing(1);\n}\n\nvoid loop() {}\n' },
            { path: "helper.h", content: "#pragma once\nint helper(int);\n" },
            { path: "helper.cpp", content: '#include "helper.h"\nint helper(int x) { int unused; return x }\n' },
        ];
        const r = await compileFirmware({ board: "uno", files }, { packBaseUrl: PACK_BASE, fetch: diskFetch(PACK), cacheStorage: false });
        expect(r.ok).toBe(false);
        expect(r.errors).toContainEqual(expect.objectContaining({ file: "Broken.ino", line: 5, column: 3 }));
        expect(r.errors).toContainEqual(expect.objectContaining({ file: "helper.cpp", line: 2 }));
    });
    t("undefined references come from the linker", async () => {
        const files = [{ path: "Link.ino", content: "void missing();\nvoid setup() { missing(); }\nvoid loop() {}\n" }];
        const r = await compileFirmware({ board: "uno", files }, { packBaseUrl: PACK_BASE, fetch: diskFetch(PACK), cacheStorage: false });
        expect(r.ok).toBe(false);
        expect(r.errors.map((e) => e.message)).toContainEqual(expect.stringContaining("undefined reference to `missing()'"));
    });
});

describe("prewarm", () => {
    const t = manifestOf("uno") ? test : test.skip;
    t("downloads the pack up front; a compile without libraries then fetches nothing", async () => {
        const { prewarm, resetCompilers } = await import("../src/compile");
        resetCompilers();
        const counter = { bytes: 0, requests: 0 };
        const opts = { packBaseUrl: PACK_BASE, fetch: diskFetch(PACK, counter), cacheStorage: false };
        const progress: number[] = [];
        await prewarm("uno", { ...opts, onProgress: (p) => p.phase === "download" && progress.push(p.loaded) });
        expect(counter.bytes).toBeGreaterThan(1_000_000);
        // progress counts the pack files (not index.json / the manifest)
        expect(progress.at(-1)!).toBeGreaterThan(counter.bytes - 100_000);
        const before = counter.requests;
        const r = await compileFirmware({ board: "uno", files: sketchFiles("blink") }, opts);
        expect(r.ok).toBe(true);
        expect(counter.requests).toBe(before);
        expect(r.stats!.downloadedBytes).toBe(0);
    });
});
