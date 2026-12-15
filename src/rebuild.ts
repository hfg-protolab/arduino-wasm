/**
 * build_flags that reach the precompiled core and pack libraries.
 *
 * `pio run` compiles the Arduino core (libFrameworkArduino.a, the variant) and every library
 * the sketch uses with the project's build_flags. The pack ships them precompiled without any,
 * plus a rebuild index (pack/rebuild.ts, `RebuildIndex`): every translation unit's compile
 * lines, its source, and the macros its preprocessing depends on. A unit is compiled again only
 * when the flags can change it:
 *
 *   - a flag that changes code generation (`-O`, `-f`, `-m`, `-std`, `-include`, …): every unit;
 *   - `-D`/`-U` only: the units whose preprocessing expanded or tested that macro (`-dU`), or
 *     whose preprocessed text has it as a plain identifier — any other unit is the same with
 *     and without the flag, and keeps the pack's object (byte-identical to native).
 *
 * The new objects replace the pack's at the same place (archive member, library object), so
 * the link line and the archive member order stay PlatformIO's.
 */
import { readArchive, writeArchive } from "./ar";
import { hashSet, type ParsedFlags } from "./flags";
import type { LibraryEntry, RebuildGroup, RebuildIndex, RebuildUnit } from "./manifest";

export interface RebuildJob {
    group: RebuildGroup;
    unit: RebuildUnit;
    template: RebuildIndex["templates"][number];
}

const identSets = new WeakMap<RebuildGroup, (name: string) => boolean>();

/** The units to compile again for `flags` (groups of libraries the sketch does not use are skipped). */
export function rebuildPlan(index: RebuildIndex, flags: ParsedFlags, used: LibraryEntry[]): RebuildJob[] {
    const usedNames = new Set(used.map((l) => l.name));
    const macros = new Set(flags.macros);
    const jobs: RebuildJob[] = [];
    for (const g of index.groups) {
        if (g.library && !usedNames.has(g.library)) continue;
        let idents = identSets.get(g);
        if (!idents) identSets.set(g, (idents = hashSet(g.idents)));
        const identHit = [...macros].some((n) => idents!(n));
        for (const u of g.units) {
            const t = index.templates[u.t]!;
            if (t.kind === "s") continue; // plain assembler: no preprocessor, PlatformIO passes it none of the flags
            const byMacro = identHit || u.m.some((i) => macros.has(index.strings[i]!));
            // .S units only get defines and include dirs (ASPPFLAGS), not code generation flags
            const byCodegen = flags.codegen && t.kind !== "S";
            if (byMacro || byCodegen) jobs.push({ group: g, unit: u, template: t });
        }
    }
    return jobs;
}

/**
 * `data` (an archive) with members replaced (index → new object), member names and order kept,
 * the armap written like GNU ar's (every member's global definitions, in member order).
 */
export function patchArchive(data: Uint8Array, replace: Map<number, Uint8Array>): Uint8Array {
    if (!replace.size) return data;
    const ar = readArchive(data);
    const members = ar.members.map((mm, i) => ({ name: mm.name, data: replace.get(i) ?? mm.data }));
    return writeArchive(members);
}
