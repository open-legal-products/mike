// "Export everything": one archive of everything a person keeps in one
// workspace, built by the export worker.
//
// It holds every JSON export (the account export and each feature's), the
// workspace's memory, and the bytes of every stored file those exports
// list: each document's versions, playbook guides and reference documents,
// and the frames of browsers the assistant drove. A manifest says what is
// where and what could not be included.
//
// Memory stays bounded whatever the person keeps. Each JSON export is built,
// written to a scratch file and dropped before the next; the ZIP is
// streamed to a scratch file, one stored file at a time, and uploaded from
// there. An archive larger than PART_MAX_BYTES is split into numbered parts,
// each a complete ZIP of its own.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
    buildUserAccountExport,
    buildUserChatsExport,
    buildUserLibraryExport,
    buildUserPlaybooksExport,
    buildUserProjectsExport,
    buildUserSkillsExport,
    buildUserTabularReviewsExport,
} from "./buildJsonExport";
import type { JsonExportType } from "./exportContracts";
import { collectMemoryEntries, archiveSegment, type MemoryArchiveEntry } from "../../lib/memory/archive";
import { mapWithConcurrency } from "../../lib/concurrency";
import { MAX_ZIP_EXPORT_BYTES, uniqueArchiveFilename } from "../../lib/zipExport";
import type { Db } from "../../lib/supabase";

/**
 * The most file bytes one part holds: the limit a ZIP download already has
 * (lib/zipExport.ts), and well inside the 4 GiB a ZIP without ZIP64 can
 * address.
 */
export const PART_MAX_BYTES = MAX_ZIP_EXPORT_BYTES;
/** A ZIP without ZIP64 holds at most 65,535 entries. */
export const PART_MAX_ENTRIES = 60_000;

/** The JSON exports the archive carries, in the order they are listed. */
const DATA_EXPORTS: JsonExportType[] = [
    "account",
    "projects",
    "library",
    "chats",
    "tabular-reviews",
    "playbooks",
    "skills",
];

type JsonBuilder = (
    db: Db,
    userId: string,
    userEmail: string | null,
    orgId: string | null,
) => Promise<unknown>;

const JSON_BUILDERS: Record<JsonExportType, JsonBuilder> = {
    account: buildUserAccountExport,
    chats: buildUserChatsExport,
    "tabular-reviews": buildUserTabularReviewsExport,
    projects: buildUserProjectsExport,
    library: buildUserLibraryExport,
    playbooks: buildUserPlaybooksExport,
    skills: buildUserSkillsExport,
};

/** One stored file the exports list, and where it goes in the archive. */
export type ArchiveFile = {
    key: string;
    /** Path inside the archive, unique. */
    path: string;
    kind: "document_version" | "playbook_guide" | "playbook_reference" | "browser_frame";
    /** Ids that tie the file to the JSON exports' rows. */
    refs: Record<string, string | number | boolean | null>;
};

type ManifestFile = ArchiveFile & { size_bytes: number };
type NotIncluded = Omit<ArchiveFile, "path"> & { reason: "missing" | "too_large"; size_bytes?: number };

export type ArchiveDeps = {
    /** The object's size, or null when storage has no such object. */
    head: (key: string) => Promise<{ size: number } | null>;
    /** A stream that reads the object only once it is consumed. */
    open: (key: string) => Readable;
    upload: (key: string, filePath: string, contentType: string) => Promise<void>;
    remove: (key: string) => Promise<void>;
    partMaxBytes?: number;
    partMaxEntries?: number;
    /** Stored files checked at once. */
    headConcurrency?: number;
};

export type ArchivePart = {
    storage_path: string;
    filename: string;
    size_bytes: number;
};

type Row = Record<string, unknown>;

const asRows = (value: unknown): Row[] => (Array.isArray(value) ? (value as Row[]) : []);
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

function folder(name: unknown, id: unknown, fallback: string): string {
    const shortId = (text(id) ?? "").replace(/[^a-zA-Z0-9-]/g, "").slice(0, 8);
    const label = archiveSegment(text(name) ?? fallback);
    return shortId ? `${label}--${shortId}` : label;
}

function withVersion(filename: string, versionNumber: unknown): string {
    if (typeof versionNumber !== "number") return filename;
    const dot = filename.lastIndexOf(".");
    const stem = dot > 0 ? filename.slice(0, dot) : filename;
    const extension = dot > 0 ? filename.slice(dot) : "";
    return `${stem} [V${versionNumber}]${extension}`;
}

/**
 * Collects the stored files the JSON exports list, deduplicated by storage
 * key, each under the folder of what it belongs to. Exports are fed in one
 * at a time so none has to be kept once it is written out.
 */
export class ArchiveFileCollector {
    private readonly files = new Map<string, ArchiveFile>();
    private readonly namesByFolder = new Map<string, Set<string>>();
    private readonly projectNames = new Map<string, string>();
    private readonly skillNames = new Map<string, string>();

    list(): ArchiveFile[] {
        return [...this.files.values()];
    }

    private add(directory: string, filename: string, file: Omit<ArchiveFile, "path">) {
        if (this.files.has(file.key)) return;
        let used = this.namesByFolder.get(directory);
        if (!used) {
            used = new Set();
            this.namesByFolder.set(directory, used);
        }
        const name = uniqueArchiveFilename(filename, used);
        this.files.set(file.key, { ...file, path: `${directory}/${name}` });
    }

    /** Documents and their versions, from the account or skills export. */
    addDocuments(data: Row) {
        for (const project of asRows(data.projects)) {
            if (text(project.id)) this.projectNames.set(project.id as string, folder(project.name, project.id, "Project"));
        }
        for (const skill of asRows(data.skills)) {
            if (text(skill.id)) this.skillNames.set(skill.id as string, folder(skill.name, skill.id, "Skill"));
        }
        const documents = [...asRows(data.documents), ...asRows(data.skill_assets)];
        const byId = new Map(documents.map((document) => [document.id, document]));
        const versions = asRows(data.document_versions)
            .filter((version) => !version.deleted_at && byId.has(version.document_id))
            .sort((left, right) => Number(right.version_number ?? 0) - Number(left.version_number ?? 0));
        for (const version of versions) {
            const key = text(version.storage_path);
            if (!key) continue;
            const document = byId.get(version.document_id) as Row;
            const projectId = text(document.project_id);
            const skillId = text(document.skill_id);
            const directory = projectId
                ? `files/projects/${this.projectNames.get(projectId) ?? folder(null, projectId, "Project")}`
                : skillId
                  ? `files/skills/${this.skillNames.get(skillId) ?? folder(null, skillId, "Skill")}`
                  : document.library_kind === "template"
                    ? "files/library/templates"
                    : "files/library/files";
            const current = document.current_version_id === version.id;
            const filename = text(version.filename) ?? "Untitled document";
            this.add(
                current ? directory : `${directory}/Earlier versions`,
                current ? filename : withVersion(filename, version.version_number),
                {
                    key,
                    kind: "document_version",
                    refs: {
                        document_id: text(document.id),
                        version_id: text(version.id),
                        version_number: typeof version.version_number === "number" ? version.version_number : null,
                        current,
                    },
                },
            );
        }
    }

    /** The playbooks export: each imported guide and reference document. */
    addPlaybooks(data: Row) {
        const names = new Map<string, string>();
        for (const playbook of asRows(data.playbooks)) {
            const id = text(playbook.id);
            if (!id) continue;
            const directory = `files/playbooks/${folder(playbook.name, id, "Playbook")}`;
            names.set(id, directory);
            const key = text(playbook.source_storage_key);
            if (key)
                this.add(directory, text(playbook.source_filename) ?? "Imported guide", {
                    key,
                    kind: "playbook_guide",
                    refs: { playbook_id: id },
                });
        }
        for (const source of asRows(data.playbook_sources)) {
            const key = text(source.storage_key);
            const playbookId = text(source.playbook_id);
            if (!key || !playbookId || !names.has(playbookId)) continue;
            this.add(`${names.get(playbookId)}/Reference documents`, text(source.filename) ?? "Reference document", {
                key,
                kind: "playbook_reference",
                refs: { playbook_id: playbookId, playbook_source_id: text(source.id) },
            });
        }
    }

    /** The chats export: frames of the browsers the assistant drove. */
    addChats(data: Row) {
        const assistant = (data.assistant_chats ?? {}) as Row;
        const titles = new Map(asRows(assistant.chats).map((chat) => [chat.id, folder(chat.title, chat.id, "Chat")]));
        for (const frame of asRows(assistant.browser_frames)) {
            const key = text(frame.storage_key);
            const chatId = text(frame.chat_id);
            if (!key || !chatId) continue;
            const extension = path.extname(key) || ".jpg";
            this.add(
                `files/chats/${titles.get(chatId) ?? folder(null, chatId, "Chat")}/Browser frames`,
                `${text(frame.created_at)?.replace(/[:.]/g, "-") ?? "frame"}${extension}`,
                { key, kind: "browser_frame", refs: { chat_id: chatId, frame_id: text(frame.id) } },
            );
        }
    }
}

/**
 * Assign files to parts in order: a part closes when the next file would
 * take it past the byte or entry limit. Part 1 also holds the data and
 * memory entries.
 */
export function planParts(
    files: ManifestFile[],
    fixedEntries: number,
    limits: { bytes: number; entries: number },
): ManifestFile[][] {
    const parts: ManifestFile[][] = [[]];
    // The manifest is one more entry in every part.
    let entries = fixedEntries + 1;
    let bytes = 0;
    for (const file of files) {
        const current = parts[parts.length - 1];
        if (current.length > 0 && (bytes + file.size_bytes > limits.bytes || entries + 1 > limits.entries)) {
            parts.push([file]);
            bytes = file.size_bytes;
            entries = 2;
        } else {
            current.push(file);
            bytes += file.size_bytes;
            entries += 1;
        }
    }
    return parts;
}

function archiveFilename(userId: string, orgId: string | null, stamp: string, part: number, parts: number) {
    const workspace = orgId ? `-org-${orgId.slice(0, 8)}` : "";
    const suffix = parts > 1 ? `-part-${part}-of-${parts}` : "";
    return `mike-export-everything-${userId.slice(0, 8)}${workspace}-${stamp}${suffix}.zip`;
}

/** Write one ZIP to `target` without holding its contents in memory. */
async function writeZip(
    target: string,
    entries: Array<{ path: string; source: () => Readable | string; store?: boolean }>,
): Promise<void> {
    const JSZip = (await import("jszip")).default;
    const zip = new JSZip();
    // The pipeline below does not own these: a failed write leaves them open.
    const streams: Readable[] = [];
    try {
        for (const entry of entries) {
            // JSZip reads a stream input only when generation reaches it, so
            // one stored file is open at a time.
            // JSZip reads a string under `binary` as one byte per character, which
            // would cut every character past U+00FF down to a control byte. Text
            // goes in as its UTF-8 bytes; streams are already bytes.
            const source = entry.source();
            if (typeof source !== "string") streams.push(source);
            zip.file(entry.path, typeof source === "string" ? Buffer.from(source, "utf8") : source, {
                binary: true,
                compression: entry.store ? "STORE" : "DEFLATE",
                // Only the files planParts counted: no folder records beside them.
                createFolders: false,
            });
        }
        await pipeline(
            zip.generateNodeStream({ type: "nodebuffer", streamFiles: true, compression: "DEFLATE" }) as unknown as Readable,
            createWriteStream(target),
        );
    } finally {
        for (const stream of streams) stream.destroy();
    }
}

/**
 * Build the archive for one workspace (`orgId` null is Personal) and upload
 * its parts under `exports/<userId>/<jobId>-part-<n>.zip`. A retried job
 * writes the same keys, so it replaces what an earlier attempt uploaded.
 */
export async function buildEverythingArchive(
    db: Db,
    input: { jobId: string; userId: string; userEmail: string | null; orgId: string | null },
    deps: ArchiveDeps,
): Promise<ArchivePart[]> {
    const { jobId, userId, userEmail, orgId } = input;
    const partMaxBytes = deps.partMaxBytes ?? PART_MAX_BYTES;
    const partMaxEntries = deps.partMaxEntries ?? PART_MAX_ENTRIES;
    const exportedAt = new Date().toISOString();
    const stamp = exportedAt.replace(/[:.]/g, "-");
    const scratch = await mkdtemp(path.join(tmpdir(), "mike-export-"));
    const uploaded: string[] = [];
    try {
        // 1. Each JSON export, built and written out one at a time.
        const collector = new ArchiveFileCollector();
        const dataEntries: Array<{ path: string; file: string }> = [];
        for (const type of DATA_EXPORTS) {
            const data = (await JSON_BUILDERS[type](db, userId, userEmail, orgId)) as Row;
            if (type === "account" || type === "skills") collector.addDocuments(data);
            if (type === "playbooks") collector.addPlaybooks(data);
            if (type === "chats") collector.addChats(data);
            const file = path.join(scratch, `${type}.json`);
            await writeFile(file, JSON.stringify(data, null, 2), "utf8");
            dataEntries.push({ path: `data/${type}.json`, file });
        }
        const memory: MemoryArchiveEntry[] = await collectMemoryEntries(db, userId, userEmail, orgId);

        // 2. What storage holds of each file, and how big it is.
        const notIncluded: NotIncluded[] = [];
        const present: ManifestFile[] = [];
        const checked = await mapWithConcurrency(collector.list(), deps.headConcurrency ?? 8, async (file) => ({
            file,
            head: await deps.head(file.key),
        }));
        for (const { file, head } of checked) {
            const { path: _path, ...described } = file;
            if (!head) notIncluded.push({ ...described, reason: "missing" });
            else if (head.size > partMaxBytes) notIncluded.push({ ...described, reason: "too_large", size_bytes: head.size });
            else present.push({ ...file, size_bytes: head.size });
        }

        // 3. Parts, each streamed to a scratch file and uploaded.
        const fixedEntries = dataEntries.length + memory.length;
        const plan = planParts(present, fixedEntries, { bytes: partMaxBytes, entries: partMaxEntries });
        const parts: ArchivePart[] = [];
        for (let index = 0; index < plan.length; index += 1) {
            const number = index + 1;
            const manifest = {
                format: "mike-export-everything",
                version: 1,
                exported_at: exportedAt,
                user: { id: userId, email: userEmail },
                workspace: orgId ? { organization_id: orgId } : { personal: true },
                part: number,
                parts: plan.length,
                notes: [
                    "data/ holds the JSON exports: account.json is everything in this workspace, and each other file is one feature's share of it.",
                    "memory/ holds the memory export as Markdown.",
                    "files/ holds the stored files those exports list: each document's current version, its earlier versions under 'Earlier versions', playbook guides and reference documents, and browser frames.",
                    "Files are spread over the parts in order; data/ and memory/ are in part 1.",
                ],
                ...(number === 1
                    ? {
                          data: dataEntries.map((entry) => entry.path),
                          memory: memory.map((entry) => `memory/${entry.path}`),
                      }
                    : {}),
                files: plan[index],
                not_included: notIncluded,
            };
            const entries: Array<{ path: string; source: () => Readable | string; store?: boolean }> = [];
            if (number === 1) {
                for (const entry of dataEntries) entries.push({ path: entry.path, source: () => createReadStream(entry.file) });
                for (const entry of memory) entries.push({ path: `memory/${entry.path}`, source: () => entry.content });
            }
            for (const file of plan[index]) entries.push({ path: file.path, source: () => deps.open(file.key), store: true });
            entries.push({ path: "manifest.json", source: () => JSON.stringify(manifest, null, 2) });

            const target = path.join(scratch, `part-${number}.zip`);
            await writeZip(target, entries);
            const storagePath = `exports/${userId}/${jobId}-part-${number}.zip`;
            await deps.upload(storagePath, target, "application/zip");
            uploaded.push(storagePath);
            parts.push({
                storage_path: storagePath,
                filename: archiveFilename(userId, orgId, stamp, number, plan.length),
                size_bytes: (await stat(target)).size,
            });
            await rm(target, { force: true });
        }
        return parts;
    } catch (error) {
        // An attempt that failed part-way leaves no part behind; a retry
        // starts again.
        await Promise.allSettled(uploaded.map((key) => deps.remove(key)));
        throw error;
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}
