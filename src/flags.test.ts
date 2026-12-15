import { describe, expect, test } from "bun:test";
import { encodeHashSet, hashSet, insertAsFlags, insertFlags, parseBuildFlags } from "./flags";

// `xtensa-esp32s3-elf-g++ -###` (GCC 14.2) of
//   -c -mlongcalls -fno-rtti -std=gnu++2b -Os -Wall -gdwarf-4 -DA=1 -Iinc1 -DCORE x.cpp
// templated like the pack's lines, and of the same plus the project flags below.
const TC = "/opt/pio/packages/toolchain-xtensa-esp-elf";
const PRE = ["-imultilib", "esp32s3/no-rtti", "-iprefix", `${TC}/lib/gcc/xtensa-esp-elf/14.2.0/`, "-isysroot", `${TC}/xtensa-esp-elf`];
const POST = ["-quiet", "-dumpbase", "${DUMPBASE}", "-dumpbase-ext", ".cpp", "-mdynconfig=xtensa_esp32s3.so"];
const BASE = ["-quiet", "-I", "inc1", ...PRE, "-D", "A=1", "-D", "CORE", "${SRC}", ...POST, "-mlongcalls", "-gdwarf-4", "-Os", "-Wall", "-std=gnu++23", "-fno-rtti", "-o", "${ASM}"];
const FLAGS = "-DB -O2 -std=gnu++17 -Wextra -fno-exceptions -mtext-section-literals -include foo.h -Iinc2 -DC=3 -UA -Wp,-DZ -Wa,-x";
// the driver's line with the flags appended (`-I inc2` relative: PlatformIO makes it absolute)
const NATIVE = [
    "-quiet", "-I", "inc1", "-I", "/work/project/inc2", ...PRE,
    "-D", "A=1", "-D", "CORE", "-D", "B", "-D", "C=3", "-U", "A", "-include", "foo.h", "-DZ", "${SRC}",
    ...POST, "-mlongcalls", "-mtext-section-literals", "-gdwarf-4", "-Os", "-O2", "-Wall", "-Wextra", "-std=gnu++23", "-std=gnu++17", "-fno-rtti", "-fno-exceptions", "-o", "${ASM}",
];

describe("build_flags", () => {
    test("parse: groups, macros, codegen", () => {
        const p = parseBuildFlags(FLAGS.split(" "), { cwd: "/work/project" });
        expect(p.macros).toEqual(["B", "C", "A"]);
        expect(p.codegen).toBe(true);
        expect(p.as).toEqual(["-x"]);
        expect(p.cpp).toContain("-std=gnu++17");
        expect(p.c).not.toContain("-std=gnu++17");
        expect(p.asmPp).toEqual(["-D", "B", "-I", "/work/project/inc2", "-D", "C=3", "-Wp,-DZ", "-U", "A"]);
        const defsOnly = parseBuildFlags(["-DARDUINO_USB_MODE=1", "-D", "ARDUINO_USB_CDC_ON_BOOT=1", "-Wall", "-ggdb"], { cwd: "/w" });
        expect(defsOnly.codegen).toBe(false);
        expect(defsOnly.macros).toEqual(["ARDUINO_USB_MODE", "ARDUINO_USB_CDC_ON_BOOT"]);
    });

    test("insert where the gcc driver puts them", () => {
        const p = parseBuildFlags(FLAGS.split(" "), { cwd: "/work/project" });
        expect(insertFlags(BASE, p.cpp)).toEqual(NATIVE);
        expect(insertAsFlags(["--longcalls", "-o", "${OBJ}", "${ASM}"], p.as)).toEqual(["--longcalls", "-x", "-o", "${OBJ}", "${ASM}"]);
    });

    test("recorded positions: defines and include dirs where PlatformIO put the probe's markers", () => {
        // Arduino-ESP32's builder appends its own defines after the project's (native pio run -v)
        const t = ["-quiet", "-I", "src", "-I", "/fw/inc", "-D", "PLATFORMIO=60200", "-D", "ARDUINO_USB_MODE=1", "-D", "CJSON_NESTING_LIMIT=1000", "-D", "ARDUINO_CORE_BUILD", "${SRC}", "-Os", "-o", "${ASM}"];
        const p = parseBuildFlags(["-DARDUINO_USB_MODE=1", "-DARDUINO_USB_CDC_ON_BOOT=1", "-UFOO", "-Iinc"], { cwd: "/work/project" });
        expect(insertFlags(t, p.cpp, { d: 9, i: 3 })).toEqual([
            "-quiet", "-I", "src", "-I", "/work/project/inc", "-I", "/fw/inc", "-D", "PLATFORMIO=60200", "-D", "ARDUINO_USB_MODE=1",
            "-D", "ARDUINO_USB_MODE=1", "-D", "ARDUINO_USB_CDC_ON_BOOT=1", "-D", "CJSON_NESTING_LIMIT=1000", "-D", "ARDUINO_CORE_BUILD", "-U", "FOO", "${SRC}", "-Os", "-o", "${ASM}",
        ]);
    });

    test("recorded group positions: on Arduino-AVR the project's CCFLAGS come before the board's", () => {
        // pio run -v (uno): `… -std=gnu++11 -O2 -mmcu=atmega328p -Os -Wall -ffunction-sections …`:
        // the project's -O2 precedes the board's -Os, so -Os wins natively; its -f options follow
        // the C++ flags (-fno-exceptions …) but precede -ffunction-sections.
        const t = ["-quiet", "-D", "F_CPU=16000000L", "${SRC}", "-mmcu=atmega328p", "-Os", "-Wall", "-std=gnu++11",
            "-fno-exceptions", "-fno-threadsafe-statics", "-fpermissive", "-ffunction-sections", "-fdata-sections", "-o", "${ASM}"];
        // FlagPos.post as the pack builder records it from that line (index after/before which)
        const pos = { post: { "1": 4, "3": 5, "4": 6, "6": 11 } };
        const p = parseBuildFlags(["-O2", "-Wextra", "-fno-inline", "-mcall-prologues"], { cwd: "/w" });
        expect(insertFlags(t, p.cpp, pos)).toEqual([
            "-quiet", "-D", "F_CPU=16000000L", "${SRC}", "-mcall-prologues", "-mmcu=atmega328p", "-O2", "-Os", "-Wextra", "-Wall", "-std=gnu++11",
            "-fno-exceptions", "-fno-threadsafe-statics", "-fpermissive", "-fno-inline", "-ffunction-sections", "-fdata-sections", "-o", "${ASM}",
        ]);
        // without recorded positions (older packs): after the group's last option, as before
        expect(insertFlags(t, parseBuildFlags(["-O2"], { cwd: "/w" }).cpp)).toContain("-O2");
        expect(insertFlags(t, parseBuildFlags(["-O2"], { cwd: "/w" }).cpp).indexOf("-O2")).toBe(6);
    });

    test("linker and multilib flags are not applied", () => {
        const p = parseBuildFlags(["-Wl,--gc-sections", "-lm", "-L", "lib", "-frtti", "-fno-rtti"], { cwd: "/w", template: BASE });
        expect(p.ignored).toEqual(["-Wl,--gc-sections", "-lm", "-L", "lib", "-frtti"]);
        expect(p.cpp).toEqual([]);
    });

    test("identifier hash sets", () => {
        const has = hashSet(encodeHashSet(["Serial", "HWCDCSerial", "millis"]));
        expect(has("HWCDCSerial")).toBe(true);
        expect(has("millis")).toBe(true);
        expect(has("ARDUINO_USB_CDC_ON_BOOT")).toBe(false);
    });
});
