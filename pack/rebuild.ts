/**
 * Pack builder: the `rebuild` index of a board (docs/pack-format.md, "Rebuilding with build_flags").
 *
 * `pio run` compiles the Arduino core (libFrameworkArduino.a, the variant) and every library
 * with the project's build_flags; the pack ships them precompiled without any. For each of
 * their translation units this records what compiling it again in the browser needs:
 *
 *   - the compile lines (`-###` of PlatformIO's own line, templated like the sketch's),
 *   - the source and the headers it includes that the header bundles lack (one blob per group),
 *   - the macros its preprocessing expanded or tested (`-E -dU`): a `-D`/`-U` of any other
 *     name cannot change the unit, so its precompiled object stays (byte-identical to native),
 *   - every identifier of its preprocessed output (a `-D` of a name used as a plain
 *     identifier changes the unit too), as a hash set per group,
 *   - where its object goes: an archive member (libFrameworkArduino.a, AVR/ESP8266 library
 *     archives) or a library object (pioarduino links library objects one by one).
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { readArchive } from "../src/ar";
import { writeBundle } from "../src/bundle";
import { encodeHashSet, FLAGS_MARK_D, FLAGS_MARK_I, FLAGS_MARK_W, type FlagPos } from "../src/flags";
import type { FileRef, LibraryEntry, RebuildGroup, RebuildIndex, RebuildUnit } from "../src/manifest";
import { type BoardConfig, MB, PKG, pool, readBytes, runAsync, shellSplit, toolchainPackage, WORK } from "./common.ts";

type Tmpl = (steps: string[][], src: string, obj: string, ccName: string, opts?: { keepIncludes?: boolean; line?: string }) => { cc: string[]; as: string[]; flagPos: FlagPos };

export interface RebuildInput {
    b: BoardConfig;
    proj: string;
    /** ".pio/build/<env>" */
    bdir: string;
    /** native → virtual path */
    v: (s: string) => string;
    /** Every compile line of the probe (all attempts: a retry only recompiles what changed). */
    lines: string[];
    libraries: LibraryEntry[];
    /** Member names of an archive ld links, by virtual absolute path; null if the link does not use it. */
    archiveMembers: (virtualPath: string) => string[] | null;
    /** Native paths of every header in the board's header bundles. */
    bundled: Set<string>;
    driverSteps: (cmdLine: string) => string[][];
    tmpl: Tmpl;
    put: (data: Uint8Array, ext: string) => FileRef;
}

const SRC_RE = /\.(c|cc|cpp|cxx|c\+\+|S|spp|SPP|sx|s)$/;

export async function buildRebuildIndex(x: RebuildInput): Promise<FileRef> {
    const { b, proj, bdir, v } = x;
    const t0 = Date.now();
    // last line per object (a retried probe compiles an object again with the same flags)
    const lineOf = new Map<string, string>();
    for (const l of x.lines) {
        if (!/ -c /.test(l) || !l.includes(` -o `)) continue;
        const argv = shellSplit(l);
        const o = argv[argv.indexOf("-o") + 1];
        if (o && o.startsWith(`${bdir}/`) && !o.startsWith(`${bdir}/src/`) && o.endsWith(".o") && argv.includes("-c")) lineOf.set(o, l);
    }
    // where each object goes
    interface Pending {
        obj: string;
        line: string;
        group: string;
        library?: string;
        archive?: string;
        member?: number;
    }
    const pending: Pending[] = [];
    const memberTaken = new Map<string, Set<number>>();
    const missingLines: string[] = [];
    const skipped = new Set<string>();
    // pack library objects (pioarduino)
    for (const l of x.libraries)
        for (const o of l.objects ?? []) {
            const line = lineOf.get(o.path);
            if (!line) missingLines.push(o.path);
            else pending.push({ obj: o.path, line, group: l.name, library: l.name });
        }
    const libObjPaths = new Set(x.libraries.flatMap((l) => (l.objects ?? []).map((o) => o.path)));
    for (const [obj, line] of [...lineOf].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (libObjPaths.has(obj)) continue;
        const rel = obj.slice(bdir.length + 1).split("/");
        // FrameworkArduino/x.cpp.o → libFrameworkArduino.a; lib123/Name/x.cpp.o → lib123/libName.a
        const arRel = /^lib[0-9a-f]{3}$/.test(rel[0]!) ? `${bdir}/${rel[0]}/lib${rel[1]}.a` : `${bdir}/lib${rel[0]}.a`;
        const arV = v(join(proj, arRel));
        const members = x.archiveMembers(arV);
        if (!members) {
            // not on the link line (an empty variant archive, a dropped library)
            skipped.add(arRel);
            continue;
        }
        const name = basename(obj);
        const taken = memberTaken.get(arV) ?? memberTaken.set(arV, new Set()).get(arV)!;
        const mi = members.findIndex((n, i) => n === name && !taken.has(i));
        if (mi < 0) throw new Error(`[${b.id}] rebuild: ${obj} is not a member of ${arRel}`);
        taken.add(mi);
        const lib = x.libraries.find((l) => l.archive?.path === arRel);
        pending.push({ obj, line, group: lib?.name ?? rel[0]!, ...(lib ? { library: lib.name } : {}), archive: arV, member: mi });
    }
    if (skipped.size) console.log(`[${b.id}] rebuild: not linked, left out: ${[...skipped].join(", ")}`);
    if (missingLines.length) throw new Error(`[${b.id}] rebuild: no compile line for ${missingLines.length} library objects (${missingLines.slice(0, 5).join(", ")}): probe with --force-probe`);
    for (const [arV, taken] of memberTaken) {
        const n = x.archiveMembers(arV)!.length;
        if (taken.size !== n) console.log(`[${b.id}] rebuild: ${arV}: ${taken.size} of ${n} members have a compile line`);
    }

    // per unit: templates (-###), -E -dU (macros, identifiers), -MD (headers)
    const work = join(WORK, "rebuild", b.id);
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    const bin = join(PKG, toolchainPackage(b), "bin");
    const index: RebuildIndex = { strings: [], templates: [], groups: [] };
    const strId = new Map<string, number>();
    const sid = (s: string) => {
        let i = strId.get(s);
        if (i === undefined) {
            i = index.strings.push(s) - 1;
            strId.set(s, i);
        }
        return i;
    };
    const tmplId = new Map<string, number>();
    const results = await pool(pending, availableParallelism(), async (p, i) => {
        const argv = shellSplit(p.line);
        const src = argv[argv.length - 1]!;
        if (!SRC_RE.test(src)) throw new Error(`[${b.id}] rebuild: no source at the end of ${p.line.slice(0, 200)}`);
        const kind: "cpp" | "c" | "S" | "s" = /\.c$/.test(src) ? "c" : /\.s$/.test(src) ? "s" : /\.(S|spp|SPP|sx)$/.test(src) ? "S" : "cpp";
        // native preprocessing: what the unit's output can depend on
        const pre: string[] = [];
        for (let k = 1; k < argv.length - 1; k++) {
            const a = argv[k]!;
            if (a === "-o") {
                k++;
                continue;
            }
            if (a === "-c" || a === "-MMD" || a === "-MD" || a === `-D${FLAGS_MARK_D}` || a === `-I${FLAGS_MARK_I}` || a === FLAGS_MARK_W) continue;
            if (a === "-MF" || a === "-MT" || a === "-MQ") {
                k++;
                continue;
            }
            pre.push(a);
        }
        const iFile = join(work, `${i}.i`);
        const dFile = join(work, `${i}.d`);
        const macros = new Set<string>();
        const idents = new Set<string>();
        const deps: string[] = [];
        if (kind !== "s") {
            const r = await runAsync(join(bin, argv[0]!), [...pre, "-E", "-dU", "-MD", "-MF", dFile, "-o", iFile, src], { cwd: proj });
            if (r.code !== 0) throw new Error(`[${b.id}] rebuild: preprocessing ${src} failed:\n${r.stderr.slice(0, 2000)}`);
            const text = readFileSync(iFile, "latin1");
            for (const line of text.split("\n")) {
                if (line.startsWith("#")) {
                    const m = /^#(?:define|undef) ([A-Za-z_]\w*)/.exec(line);
                    if (m) macros.add(m[1]!);
                    continue;
                }
                for (const id of line.matchAll(/[A-Za-z_]\w*/g)) idents.add(id[0]);
            }
            const d = readFileSync(dFile, "utf8").replace(/\\\n/g, " ").replace(/^[^:]*:/, "");
            for (const f of d.split(/(?<!\\)\s+/)) if (f) deps.push(resolvePath(proj, f.replace(/\\ /g, " ")));
            rmSync(iFile, { force: true });
        }
        // compile lines
        let t: { cc: "cc1plus" | "cc1" | null; ccArgv: string[]; as: string[]; kind: typeof kind; flagPos?: FlagPos };
        const steps = x.driverSteps(p.line);
        if (kind === "s" && !steps.some((s) => /cc1/.test(basename(s[0]!)))) {
            const as = steps.find((s) => /(^|-)as$/.test(basename(s[0]!)))!;
            const asArgv: string[] = [];
            for (let k = 1; k < as.length; k++) {
                const a = as[k]!;
                if (a === "-I" && as[k + 1] === FLAGS_MARK_I) {
                    k++;
                } else if (a === "-o") {
                    asArgv.push("-o", "${OBJ}");
                    k++;
                } else if (a === src) asArgv.push("${SRC}");
                else asArgv.push(v(a));
            }
            t = { cc: null, ccArgv: [], as: asArgv, kind };
        } else {
            const ccName = kind === "cpp" ? "cc1plus" : "cc1";
            const tt = x.tmpl(steps, src, p.obj, ccName, { keepIncludes: true, line: p.line });
            t = { cc: ccName, ccArgv: tt.cc, as: tt.as, kind, flagPos: tt.flagPos };
        }
        return { p, src, t, macros, idents, deps };
    });

    // groups
    const groups = new Map<string, { g: RebuildGroup; files: Map<string, string>; idents: Set<string> }>();
    for (const r of results) {
        const key = JSON.stringify(r.t);
        let ti = tmplId.get(key);
        if (ti === undefined) {
            ti = index.templates.push(r.t) - 1;
            tmplId.set(key, ti);
        }
        let g = groups.get(r.p.group);
        if (!g) {
            g = { g: { name: r.p.group, ...(r.p.library ? { library: r.p.library } : {}), blob: null as unknown as FileRef, idents: "", units: [] }, files: new Map(), idents: new Set() };
            groups.set(r.p.group, g);
        }
        const srcAbs = resolvePath(proj, r.src);
        g.files.set(v(srcAbs), srcAbs);
        for (const d of r.deps) if (d !== srcAbs && !x.bundled.has(d) && existsSync(d)) g.files.set(v(d), d);
        for (const id of r.idents) g.idents.add(id);
        const unit: RebuildUnit = { src: v(r.src), obj: r.p.obj, t: ti, m: [...r.macros].sort().map(sid), ...(r.p.archive ? { archive: r.p.archive, member: r.p.member } : {}) };
        g.g.units.push(unit);
    }
    let blobBytes = 0;
    for (const { g, files, idents } of groups.values()) {
        const entries = [...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, native]) => ({ path, data: readBytes(native) }));
        g.blob = x.put(writeBundle(entries), "awb");
        blobBytes += g.blob.size;
        g.idents = encodeHashSet(idents);
        index.groups.push(g);
    }
    rmSync(work, { recursive: true, force: true });
    const ref = x.put(new TextEncoder().encode(JSON.stringify(index)), "json");
    const units = index.groups.reduce((s, g) => s + g.units.length, 0);
    console.log(`[${b.id}] rebuild index: ${index.groups.length} groups, ${units} units, ${index.templates.length} templates, ${MB(ref.size)} MB index, ${MB(blobBytes)} MB sources+headers (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    void dirname;
    return ref;
}
