/**
 * `build_flags` of a project's platformio.ini, applied the way `pio run` applies them.
 *
 * PlatformIO hands build_flags to SCons' ParseFlags and appends the result to the build
 * environment every translation unit is compiled in — the sketch, every library and the
 * Arduino core (`libFrameworkArduino.a`) alike:
 *
 *   -D/-U          → CPPDEFINES (-U: removed from CPPDEFINES and added after the defines)
 *   -I<dir>        → CPPPATH (made absolute relative to the project)
 *   -include <f>   → CCFLAGS
 *   -std=…++…      → CXXFLAGS (C++ only), other -std=… → CFLAGS (C only)
 *   -Wa,…          → ASFLAGS and CCFLAGS (the driver passes them to `as`)
 *   -Wp,…          → CPPFLAGS (the driver passes them to the preprocessor)
 *   -Wl,… -l -L    → the link (not applied here, see `ParsedFlags.ignored`)
 *   anything else  → CCFLAGS (C and C++)
 *
 * The browser has no gcc driver: the cc1/cc1plus/as command lines are templates the native
 * driver printed (`-###`). `insertFlags` puts extra flags where the driver would: GCC's specs
 * group options by kind (`%{I*} … %{D*&U*} … %{i*} … src … %{m*} %{g*} %{O*} %{W*} %{std*}
 * %{f*}`), each group in command-line order, and PlatformIO's command line has the project's
 * flags after the platform's — so a project flag goes after the last template option of its
 * group (`-O2` after the board's `-Os`: the last one wins, as natively).
 */

/**
 * Marker flags of the pack builder's probe build (`build_flags = -D<MARK_D> -I<MARK_I>`): their
 * place in PlatformIO's compile lines is where a project's defines and include dirs go (the
 * Arduino-ESP32 builder appends its own defines after the project's, so "after the last -D"
 * would be wrong). The templates leave them out and record the position (`FlagPos`).
 */
export const FLAGS_MARK_D = "ARDUINO_WASM_BUILD_FLAGS";
export const FLAGS_MARK_I = "/arduino-wasm-build-flags";
/**
 * The probe's third marker, for CCFLAGS (`-O`, `-f`, `-m`, `-W` …): an unknown `-Wno-` option, so
 * it changes no object. Its place in PlatformIO's native command line is where the project's
 * CCFLAGS block sits; the gcc driver then regroups the options (`%{m*} %{g*} %{O*} %{W*} …`), so
 * per group the project's options go right after the platform options that preceded the block.
 * On Arduino-AVR the block comes FIRST (`-O2 -mmcu=… -Os`: the board's `-Os` wins natively), so
 * "after the last one of the group" would be wrong there.
 */
export const FLAGS_MARK_W = "-Wno-arduino-wasm-build-flags";

/**
 * Where a cc1/cc1plus template takes the project's flags: the index for -D (`d`) and -I (`i`), and
 * per post-source GCC group (`postRank`, as a string key) the index where its project options go
 * (`post`, packs from 2026.12.14 on). Groups without an entry: after the template's last option
 * of that group (PlatformIO's usual order). `-std=` has none: it is CXXFLAGS/CFLAGS, not CCFLAGS.
 */
export interface FlagPos {
    d?: number;
    i?: number;
    post?: Record<string, number>;
}

export interface ParsedFlags {
    /** cc1plus flags (C++ sources), in PlatformIO's order. */
    cpp: string[];
    /** cc1 flags (C sources). */
    c: string[];
    /** Flags of preprocessed assembler (`.S`): defines, include dirs, `-Wp,`. */
    asmPp: string[];
    /** Extra `as` arguments (`-Wa,x,y` → x y), for every source kind but plain `.s`. */
    as: string[];
    /** Macro names that `-D`/`-U` define or undefine. */
    macros: string[];
    /**
     * A flag that can change the code of every translation unit (optimisation, `-f`, `-m`,
     * `-std`, `-include`, `-Wp,`): every core/library unit is rebuilt, not only those whose
     * preprocessing depends on one of `macros`.
     */
    codegen: boolean;
    /** Not applied: linker flags, flags that would select another multilib. */
    ignored: string[];
}

/** Flags that choose the toolchain's multilib (other system libraries): left out unless the template already has them. */
const MULTILIB_RE = /^(-f(no-)?rtti|-mfix-esp32-psram-cache-issue.*|-march=.*|-mabi=.*|-mmcu=.*|-msp8|-mshort-calls)$/;
/** Flags of the link step only. */
const LINK_RE = /^(-Wl,|-l|-L|-T|-u$|-Xlinker$|-static|-nostdlib|-nostartfiles|-nodefaultlibs|-shared|-rdynamic|-s$|--specs=)/;

/**
 * Splits build_flags (already shell-split, `splitFlags`) by where PlatformIO uses them.
 * `cwd` makes relative `-I` dirs absolute (PlatformIO: relative to the project dir).
 * `template` (optional, the sketch's cc1plus line) decides whether a multilib flag is a no-op.
 */
export function parseBuildFlags(flags: string[], opts: { cwd: string; template?: string[] }): ParsedFlags {
    const out: ParsedFlags = { cpp: [], c: [], asmPp: [], as: [], macros: [], codegen: false, ignored: [] };
    const both = (...a: string[]) => {
        out.cpp.push(...a);
        out.c.push(...a);
    };
    const abs = (d: string) => (d.startsWith("/") ? d : normPath(`${opts.cwd}/${d}`));
    // PlatformIO's ProcessFlags moves every -U behind the defines (`_CPPDEFFLAGS`)
    const undefs: string[] = [];
    for (let i = 0; i < flags.length; i++) {
        const f = flags[i]!;
        const next = () => flags[++i];
        if (f === "-D" || f === "-U" || /^-[DU]./.test(f)) {
            const val = f.length > 2 ? f.slice(2) : next();
            if (val === undefined) continue;
            const kind = f.slice(0, 2);
            out.macros.push(val.split("=")[0]!.split("(")[0]!);
            if (kind === "-U") undefs.push(val);
            else {
                both(kind, val);
                out.asmPp.push(kind, val);
            }
        } else if (f === "-I" || /^-I./.test(f)) {
            const d = f.length > 2 ? f.slice(2) : next();
            if (d === undefined) continue;
            both("-I", abs(d));
            out.asmPp.push("-I", abs(d));
        } else if (f === "-include" || f === "-imacros") {
            const file = next();
            if (file === undefined) continue;
            both(f, file);
            out.codegen = true;
        } else if (f.startsWith("-Wa,")) {
            out.as.push(...f.slice(4).split(",").filter(Boolean));
        } else if (f.startsWith("-Wp,")) {
            // kept as one "-Wp,…" unit: insertFlags passes its arguments right before the source
            both(f);
            out.asmPp.push(f);
            out.codegen = true;
        } else if (LINK_RE.test(f)) {
            out.ignored.push(f);
            if ((f === "-Xlinker" || f === "-u" || f === "-l" || f === "-L" || f === "-T") && i + 1 < flags.length) out.ignored.push(next()!);
        } else if (MULTILIB_RE.test(f)) {
            if (opts.template?.includes(f)) continue; // already there: same multilib, nothing changes
            out.ignored.push(f);
        } else if (f.startsWith("-std=") || f === "-ansi") {
            // SCons ParseFlags: -std=c++XX/gnu++XX → CXXFLAGS, other -std → CFLAGS
            if (f.includes("++")) out.cpp.push(f);
            else out.c.push(f);
            out.codegen = true;
        } else if (f === "--param") {
            const p = next();
            if (p !== undefined) both("--param", p);
            out.codegen = true;
        } else if (f.startsWith("-")) {
            both(f);
            // warnings and debug info do not change code; everything else may
            if (!/^(-W|-w$|-pedantic|-g)/.test(f)) out.codegen = true;
        } else out.ignored.push(f);
    }
    for (const u of undefs) {
        both("-U", u);
        out.asmPp.push("-U", u);
    }
    return out;
}

/** GCC's cc1_options order after the source: %{m*} %{g*} %{O*} %{W*&pedantic*} %{w} %{std*&ansi} %{f*} … --param. */
export function postRank(a: string): number | null {
    if (a.startsWith("-m")) return 1;
    if (a.startsWith("-g")) return 2;
    if (a.startsWith("-O")) return 3;
    if (a.startsWith("-W") || a.startsWith("-pedantic") || a === "-w") return 4;
    if (a.startsWith("-std=") || a === "-ansi") return 5;
    if (a.startsWith("-f")) return 6;
    if (a === "--param" || a.startsWith("--param=")) return 7;
    return null;
}

/** Before the source: %{I*} … %{D*&U*&A*} %{i*} (include/imacros) … -Wp args. */
function preRank(a: string): number | null {
    if (a === "-I" || a.startsWith("-I") || a === "${LIBINC}") return 1;
    if (a === "-imultilib" || a === "-iprefix" || a === "-isysroot" || a === "-isystem" || a === "-idirafter" || a === "-iquote") return 2;
    if (a === "-D" || a === "-U" || /^-[DU]./.test(a)) return 3;
    if (a === "-include" || a === "-imacros") return 4;
    return null;
}

/** Options of the templates that take their value as the next argument. */
const TWO_ARG = new Set(["-I", "-D", "-U", "-include", "-imacros", "-imultilib", "-iprefix", "-isysroot", "-isystem", "-idirafter", "-iquote", "-dumpbase", "-dumpbase-ext", "-dumpdir", "-auxbase", "-auxbase-strip", "--param", "-o"]);

/**
 * `flags` (one of `ParsedFlags.cpp/c/asmPp`) inserted into a cc1/cc1plus argv template
 * (with `${SRC}`), each where the native driver would put it.
 */
export function insertFlags(template: string[], flags: string[], pos?: FlagPos): string[] {
    if (!flags.length) return template;
    const out = [...template];
    // the recorded positions as markers in the copy (the later one first), removed at the end
    const D = "\0flags-D";
    const I = "\0flags-I";
    const P = (rank: number) => `\0flags-post-${rank}`;
    const marks: Array<[number, string]> = [];
    if (pos?.d !== undefined) marks.push([pos.d, D]);
    if (pos?.i !== undefined) marks.push([pos.i, I]);
    for (const [rank, at] of Object.entries(pos?.post ?? {})) marks.push([at, P(Number(rank))]);
    // the later position first; at one index the -I marker before the -D one, as before
    marks.sort((a, b) => b[0] - a[0] || (a[1] === I ? -1 : b[1] === I ? 1 : 0));
    for (const [at, mk] of marks) out.splice(at, 0, mk);
    const src = out.indexOf("${SRC}");
    if (src < 0) return [...out, ...flags];
    // split flags into units ("-D", "X" stays one unit)
    const units: string[][] = [];
    for (let i = 0; i < flags.length; i++) {
        const f = flags[i]!;
        if (TWO_ARG.has(f) && i + 1 < flags.length) units.push([f, flags[++i]!]);
        else units.push([f]);
    }
    // -Wp, arguments last: they look like other options (-DZ) but always sit right before the source
    units.sort((a, b) => Number(a[0]!.startsWith("-Wp,")) - Number(b[0]!.startsWith("-Wp,")));
    for (let u of units) {
        const head = u[0]!;
        if (head.startsWith("-Wp,")) {
            u = head.slice(4).split(",").filter(Boolean);
            out.splice(out.indexOf("${SRC}"), 0, ...u);
            continue;
        }
        const pre = preRank(head);
        const s = out.indexOf("${SRC}");
        // a recorded position: right before the marker (in flag order)
        const mk = head === "-D" ? D : head === "-I" ? I : null;
        if (mk && out.includes(mk)) {
            out.splice(out.indexOf(mk), 0, ...u);
            continue;
        }
        if (pre !== null || !postRank(head)) {
            // before the source: after the last option of the same or an earlier group (else
            // before the first option of a later group); other arguments right before the source
            const k = pre ?? 5;
            let at = -1;
            let firstLater = s;
            for (let i = 0; i < s; ) {
                const a = out[i]!;
                const r = preRank(a);
                const width = TWO_ARG.has(a) ? 2 : 1;
                if (r !== null && r <= k) at = i + width;
                else if (r !== null && r > k && firstLater === s) firstLater = i;
                i += width;
            }
            out.splice(k === 5 ? s : at >= 0 ? at : firstLater, 0, ...u);
            continue;
        }
        // after the source: at the group's recorded position (`FlagPos.post`), else after the
        // last option of the same or an earlier group, before -o
        const k = postRank(head)!;
        if (out.includes(P(k))) {
            out.splice(out.indexOf(P(k)), 0, ...u);
            continue;
        }
        const o = out.lastIndexOf("-o");
        const end = o > s ? o : out.length;
        let at = s + 1;
        let rank = 0;
        for (let i = s + 1; i < end; i++) {
            const a = out[i]!;
            const r = postRank(a);
            if (r !== null) rank = r;
            const width = TWO_ARG.has(a) ? 2 : 1;
            if (rank <= k) at = i + width;
            i += width - 1;
        }
        out.splice(at, 0, ...u);
    }
    return out.filter((a) => !a.startsWith("\0flags-"));
}

/** `as` argv template with `-Wa,` arguments (before `-o`, as the driver appends them). */
export function insertAsFlags(template: string[], as: string[]): string[] {
    if (!as.length) return template;
    const o = template.indexOf("-o");
    const out = [...template];
    out.splice(o >= 0 ? o : out.length, 0, ...as);
    return out;
}

const normPath = (p: string) => {
    const parts: string[] = [];
    for (const s of p.split("/")) {
        if (!s || s === ".") continue;
        if (s === "..") parts.pop();
        else parts.push(s);
    }
    return "/" + parts.join("/");
};

/** FNV-1a (32 bit) of an identifier: the rebuild index stores identifier sets as sorted hashes. */
export function identHash(name: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < name.length; i++) {
        h ^= name.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
}

/** Sorted u32 hashes (base64 of little-endian u32s) → membership test. */
export function hashSet(b64: string): (name: string) => boolean {
    const bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("latin1");
    const n = bin.length >> 2;
    const arr = new Uint32Array(n);
    for (let i = 0; i < n; i++) arr[i] = (bin.charCodeAt(4 * i) | (bin.charCodeAt(4 * i + 1) << 8) | (bin.charCodeAt(4 * i + 2) << 16) | (bin.charCodeAt(4 * i + 3) << 24)) >>> 0;
    return (name) => {
        const h = identHash(name);
        let lo = 0;
        let hi = n - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const v = arr[mid]!;
            if (v === h) return true;
            if (v < h) lo = mid + 1;
            else hi = mid - 1;
        }
        return false;
    };
}

/** The inverse of `hashSet` (pack builder): names → base64 of their sorted unique hashes. */
export function encodeHashSet(names: Iterable<string>): string {
    const hs = [...new Set([...names].map(identHash))].sort((a, b) => a - b);
    const bytes = new Uint8Array(hs.length * 4);
    const dv = new DataView(bytes.buffer);
    hs.forEach((h, i) => dv.setUint32(4 * i, h, true));
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
    return typeof btoa === "function" ? btoa(s) : Buffer.from(bytes).toString("base64");
}
