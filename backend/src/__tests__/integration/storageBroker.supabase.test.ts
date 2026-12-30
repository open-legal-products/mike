import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
    createRlsStack,
    rlsStackAvailable,
    sql,
    throughDataApi,
    type RlsStack,
    type RlsUser,
} from "../helpers/rlsStack";
import type { BrokerUserClient } from "../../lib/storageBroker/authorizer";

// The storage broker end to end: the real HTTP server over the filesystem
// driver in a temporary directory, authorising every call against the real
// stack as the user whose token the API presents, reached through the API's
// broker adapter and the storage facade the ~100 call sites use.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

const SECRET = "s".repeat(64);
const bytes = (text: string): ArrayBuffer => {
    const buffer = Buffer.from(text);
    return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
};
const q = (value: string) => `'${value.replace(/'/g, "''")}'`;

maybeDescribe("storage broker over the filesystem driver", () => {
    let stack: RlsStack;
    let owner: RlsUser;
    let viewer: RlsUser;
    let stranger: RlsUser;
    let root: string;
    let server: Server;
    let baseUrl: string;
    let fetchCalls = 0;
    let closeBrokerDatabase: (() => Promise<void>) | undefined;

    // Loaded after the environment is set: the fs adapter reads its root and
    // the token functions the signing secret.
    let storage: typeof import("../../lib/storage.js");
    let brokerModule: typeof import("../../lib/storage/broker.js");
    let context: typeof import("../../lib/requestContext.js");
    let tokens: typeof import("../../lib/downloadTokens.js");
    let credentials: typeof import("../../lib/auth/credential.js");
    let downloads: typeof import("../../modules/downloads/downloads.service.js");
    let client: import("../../lib/storage/broker.js").BrokerClient;

    const project = randomUUID();
    const doc = randomUUID();
    const session = randomUUID();
    const file = randomUUID();
    let sourceKey: string;
    let stagingKey: string;
    const previousEnv = { ...process.env };

    const disk = (key: string) => path.join(root, ...key.split("/"));
    const put = (key: string, body: string) => {
        mkdirSync(path.dirname(disk(key)), { recursive: true });
        writeFileSync(disk(key), body);
    };
    const as = <T>(user: RlsUser | string, fn: () => Promise<T>) =>
        context.runWithRequestContext(requestOf(typeof user === "string" ? user : user.token), fn);
    /** What requireAuth enters for a request with this token (middleware/auth.ts). */
    const requestOf = (token: string) => ({ accessToken: token, storageCredential: () => credentials.brokerCredential(token) });
    const failure = async (work: Promise<unknown>) => {
        try {
            await work;
        } catch (error) {
            return error as Error & { cause?: { code?: string; status?: number } };
        }
        throw new Error("expected the operation to be refused");
    };

    beforeAll(async () => {
        root = mkdtempSync(path.join(os.tmpdir(), "broker-fs-"));
        process.env.STORAGE_DRIVER = "fs";
        process.env.STORAGE_FS_ROOT = root;
        process.env.DOWNLOAD_SIGNING_SECRET = SECRET;
        process.env.BACKEND_PUBLIC_URL = "https://mike.example/api";
        vi.resetModules();
        storage = await import("../../lib/storage.js");
        brokerModule = await import("../../lib/storage/broker.js");
        context = await import("../../lib/requestContext.js");
        tokens = await import("../../lib/downloadTokens.js");
        credentials = await import("../../lib/auth/credential.js");
        downloads = await import("../../modules/downloads/downloads.service.js");
        const { createFilesystemStorageAdapter } = await import("../../lib/storage/filesystem.js");
        const { createStorageBrokerApp } = await import("../../lib/storageBroker/server.js");
        const { createDatabaseAuthorizer } = await import("../../lib/storageBroker/authorizer.js");
        const { createBrokerUserClient, createBrokerDirectClient, openBrokerDirectDatabase } =
            await import("../../lib/storageBroker/userClient.js");

        // The broker's own client, of whichever kind this stack's data is reached by.
        let clientFor: (token: string) => BrokerUserClient;
        if (throughDataApi) {
            const database = {
                url: process.env.SUPABASE_TEST_URL!,
                publishableKey: process.env.SUPABASE_TEST_ANON_KEY!,
                gateSecret: process.env.SUPABASE_TEST_GATE_SECRET!,
            };
            clientFor = (token) => createBrokerUserClient(database, token);
        } else {
            const database = openBrokerDirectDatabase(process.env.MIKE_USER_DATABASE_URL!);
            await database.verify();
            closeBrokerDatabase = () => database.close();
            clientFor = (token) => createBrokerDirectClient(database, token);
        }
        const app = createStorageBrokerApp({
            adapter: createFilesystemStorageAdapter(),
            authorizer: createDatabaseAuthorizer(clientFor),
            maxUploadBytes: 1024 * 1024,
            spoolDir: root,
            logFailure: () => undefined,
        });
        server = await new Promise<Server>((resolve) => {
            const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
        });
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        client = brokerModule.createBrokerClient({
            baseUrl,
            fetch: (input, init) => {
                fetchCalls++;
                return fetch(input, init);
            },
        });
        storage.setStorageBrokerClient(client);

        stack = createRlsStack();
        owner = await stack.createUser("br-owner");
        viewer = await stack.createUser("br-viewer");
        stranger = await stack.createUser("br-stranger");
        sourceKey = `documents/${owner.id}/${doc}/source.docx`;
        stagingKey = `upload-sessions/${owner.id}/${session}/${file}/staging`;
        sql(`
            insert into public.projects (id, user_id, name) values (${q(project)}, ${q(owner.id)}, 'Broker test');
            insert into public.project_access_grants (project_id, email, role) values (${q(project)}, ${q(viewer.email)}, 'viewer');
            insert into public.documents (id, project_id, user_id, status) values (${q(doc)}, ${q(project)}, ${q(owner.id)}, 'ready');
            insert into public.document_versions (document_id, storage_path, version_number, filename, file_type)
              values (${q(doc)}, ${q(sourceKey)}, 1, 'Contract.docx', 'docx');
            insert into public.upload_sessions (id, user_id, purpose, destination, expected_file_count, expected_total_bytes, expires_at)
              values (${q(session)}, ${q(owner.id)}, 'document_create', '{}'::jsonb, 1, 5, now() + interval '30 minutes');
            insert into public.upload_session_files (id, session_id, resource_id, client_id, filename, file_type, content_type, expected_size_bytes, staging_storage_path, sealed_storage_path)
              values (${q(file)}, ${q(session)}, gen_random_uuid(), 'a', 'a.pdf', 'pdf', 'application/pdf', 5, ${q(stagingKey)}, ${q(`upload-sessions/${owner.id}/${session}/${file}/sealed`)});
        `);
        put(sourceKey, "original contract");
    });

    afterAll(async () => {
        storage?.setStorageBrokerClient(null);
        await new Promise((resolve) => server?.close(resolve));
        await closeBrokerDatabase?.();
        sql(`
            delete from public.upload_sessions where id = ${q(session)};
            delete from public.documents where id = ${q(doc)};
            delete from public.projects where id = ${q(project)};
        `);
        await stack?.cleanup();
        rmSync(root, { recursive: true, force: true });
        process.env = previousEnv;
    });

    it("reads an object for each user the database allows, and refuses everyone else", async () => {
        const read = async (user: RlsUser) =>
            Buffer.from((await as(user, () => storage.downloadFile(sourceKey)))!).toString();
        expect(await read(owner)).toBe("original contract");
        expect(await read(viewer)).toBe("original contract");

        const refused = await failure(as(stranger, () => storage.downloadFile(sourceKey)));
        expect(refused).toBeInstanceOf(storage.StorageOperationError);
        expect(refused.cause?.code).toBe("AccessDenied");
        expect(storage.storageFailureClass(refused)).toBe("access_denied");

        const head = await as(viewer, () => storage.headFile(sourceKey));
        expect(head?.size).toBe("original contract".length);
        await expect(as(stranger, () => storage.headFile(sourceKey))).rejects.toBeInstanceOf(
            storage.StorageOperationError,
        );

        const stream = await as(owner, () => storage.openFileStream(sourceKey));
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        expect(Buffer.concat(chunks).toString()).toBe("original contract");
        await expect(as(stranger, () => storage.openFileStream(sourceKey))).rejects.toBeInstanceOf(
            storage.StorageOperationError,
        );
        // A missing object the caller may write is an answer, not a failure.
        expect(await as(owner, () => storage.downloadFile(`documents/${owner.id}/${randomUUID()}/source.pdf`))).toBeNull();
    });

    it("writes only where the database allows, and a refused write leaves the disk untouched", async () => {
        const fresh = `documents/${owner.id}/${randomUUID()}/source.docx`;
        await as(owner, () => storage.uploadFile(fresh, bytes("new document"), "application/octet-stream"));
        expect(readFileSync(disk(fresh), "utf8")).toBe("new document");

        // Another user's namespace.
        const foreign = `documents/${owner.id}/${randomUUID()}/source.docx`;
        const refused = await failure(as(stranger, () => storage.uploadFile(foreign, bytes("x"), "text/plain")));
        expect(refused.cause?.code ?? (refused as { code?: string }).code).toBe("AccessDenied");
        expect(existsSync(disk(foreign))).toBe(false);

        // A stored version is immutable, even for its owner and for a viewer.
        for (const user of [owner, viewer]) {
            await failure(as(user, () => storage.uploadFile(sourceKey, bytes("tampered"), "text/plain")));
        }
        expect(readFileSync(disk(sourceKey), "utf8")).toBe("original contract");

        // From a file on disk, the path the upload worker's conversions use.
        const local = path.join(root, "local.bin");
        writeFileSync(local, "from a path");
        const fromPath = `converted-pdfs/${owner.id}/${randomUUID()}.pdf`;
        await as(owner, () => storage.uploadFileFromPath(fromPath, local, "application/pdf"));
        expect(readFileSync(disk(fromPath), "utf8")).toBe("from a path");
        const notMine = `converted-pdfs/${owner.id}/${randomUUID()}.pdf`;
        await expect(as(stranger, () => storage.uploadFileFromPath(notMine, local, "application/pdf"))).rejects.toBeInstanceOf(
            storage.StorageOperationError,
        );
        expect(existsSync(disk(notMine))).toBe(false);
    });

    it("refuses with no user in context before anything is sent, and refuses a bad token", async () => {
        const before = fetchCalls;
        const noUser = await failure(storage.downloadFile(sourceKey));
        expect(noUser.cause?.code).toBe("Unauthenticated");
        await expect(storage.uploadFile(`documents/${owner.id}/${randomUUID()}/source.docx`, new ArrayBuffer(1), "text/plain")).rejects.toThrow();
        await expect(storage.listFiles(`documents/${owner.id}/`)).rejects.toThrow();
        await expect(storage.createDownloadUrl(sourceKey, "a.docx")).rejects.toThrow();
        expect(fetchCalls).toBe(before);

        const forged = `${owner.token.slice(0, -4)}AAAA`;
        const bad = await failure(as(forged, () => storage.downloadFile(sourceKey)));
        expect(bad.cause?.code).toBe("Unauthenticated");
        const garbage = await failure(as("not-a-jwt", () => storage.downloadFile(sourceKey)));
        expect(garbage.cause?.status).toBe(401);
    });

    it("answers the raw protocol: no token, malformed keys, unknown routes", async () => {
        const noToken = await fetch(`${baseUrl}/v1/object?key=${encodeURIComponent(sourceKey)}`);
        expect(noToken.status).toBe(401);
        const traversal = `documents/${owner.id}/${doc}/../${doc}/source.docx`;
        const bad = await fetch(`${baseUrl}/v1/object?key=${encodeURIComponent(traversal)}`, {
            headers: { authorization: `Bearer ${owner.token}` },
        });
        expect(bad.status).toBe(400);
        expect(await bad.json()).toEqual({ code: "InvalidRequest" });
        const put = await fetch(`${baseUrl}/v1/object?key=${encodeURIComponent(`documents/${owner.id}/${randomUUID()}/source.docx`)}`, {
            method: "PUT",
            headers: { "x-object-write-content-type": "text/plain" },
            body: "no token",
        });
        expect(put.status).toBe(401);
        expect((await fetch(`${baseUrl}/v1/nothing`)).status).toBe(404);
    });

    it("lists only the keys the caller may read", async () => {
        const orphan = `documents/${owner.id}/${randomUUID()}/source.docx`;
        put(orphan, "unreferenced");
        const mine = await as(owner, () => storage.listFiles(`documents/${owner.id}/`));
        expect(mine).toContain(sourceKey);
        expect(mine).toContain(orphan);
        const theirs = await as(stranger, () => storage.listFiles(`documents/${owner.id}/`));
        expect(theirs).toEqual([]);
        const viewers = await as(viewer, () => storage.listFiles(`documents/${owner.id}/`));
        expect(viewers).toEqual([sourceKey]);
    });

    it("deletes only objects no row keeps, for a caller who may write them", async () => {
        const fresh = `documents/${owner.id}/${randomUUID()}/source.docx`;
        put(fresh, "rollback me");
        await expect(as(stranger, () => storage.deleteFile(fresh))).rejects.toBeInstanceOf(storage.StorageOperationError);
        expect(existsSync(disk(fresh))).toBe(true);
        await as(owner, () => storage.deleteFile(fresh));
        expect(existsSync(disk(fresh))).toBe(false);

        await expect(as(owner, () => storage.deleteFile(sourceKey))).rejects.toBeInstanceOf(storage.StorageOperationError);
        expect(existsSync(disk(sourceKey))).toBe(true);
    });

    it("copies from a readable source to a writable target only", async () => {
        const target = `documents/${owner.id}/${randomUUID()}/source.docx`;
        await as(owner, () => storage.copyFile(sourceKey, target));
        expect(readFileSync(disk(target), "utf8")).toBe("original contract");

        const strangerTarget = `documents/${stranger.id}/${randomUUID()}/source.docx`;
        await expect(as(stranger, () => storage.copyFile(sourceKey, strangerTarget))).rejects.toBeInstanceOf(
            storage.StorageOperationError,
        );
        expect(existsSync(disk(strangerTarget))).toBe(false);
        const overwrite = await failure(as(viewer, () => storage.copyFile(sourceKey, sourceKey)));
        expect(overwrite).toBeInstanceOf(storage.StorageOperationError);
    });

    it("signs a short-lived download capability for a reader, redeemed without a user", async () => {
        const url = await as(viewer, () => storage.getSignedUrl(sourceKey, 60, "Contract.docx"));
        expect(url).toMatch(/^https:\/\/mike\.example\/api\/download\/signed\//);
        const token = decodeURIComponent(url!.split("/download/signed/")[1]);
        const blob = await client.openBlob(token, "GET");
        const chunks: Buffer[] = [];
        for await (const chunk of blob!.body!) chunks.push(Buffer.from(chunk));
        expect(Buffer.concat(chunks).toString()).toBe("original contract");
        expect(blob!.filename).toBe("Contract.docx");

        // Through the API's download service, as /download/signed/:token does.
        const resolved = await downloads.resolveBlobDownload(token);
        expect(resolved.ok).toBe(true);

        await expect(as(stranger, () => storage.getSignedUrl(sourceKey, 60))).rejects.toThrow();
        // A capability the API forged with any other secret is refused.
        process.env.DOWNLOAD_SIGNING_SECRET = "f".repeat(64);
        const forged = tokens.signBlobToken(sourceKey, "x.docx", 60);
        process.env.DOWNLOAD_SIGNING_SECRET = SECRET;
        expect(await client.openBlob(forged, "GET")).toBeNull();
    });

    it("signs an upload capability only while the session file awaits it, binding its size", async () => {
        const upload = await as(owner, () => storage.getSignedUpload(stagingKey, "application/pdf", 5, 60));
        const token = decodeURIComponent(upload!.url.split("/download/signed/")[1]);
        expect(await client.storeBlob(token, "application/pdf", Readable.from([Buffer.from("too long")]))).toBe("size_mismatch");
        expect(existsSync(disk(stagingKey))).toBe(false);
        expect(await client.storeBlob(token, "text/plain", Readable.from([Buffer.from("12345")]))).toBe("type_mismatch");
        expect(existsSync(disk(stagingKey))).toBe(false);
        expect(await client.storeBlob(token, "application/pdf", Readable.from([Buffer.from("12345")]))).toBe("stored");
        expect(readFileSync(disk(stagingKey), "utf8")).toBe("12345");

        await expect(as(stranger, () => storage.getSignedUpload(stagingKey, "application/pdf", 5, 60))).rejects.toThrow();
        await expect(as(viewer, () => storage.getSignedUpload(sourceKey, "application/pdf", 5, 60))).rejects.toThrow();
        // Once the file has moved on, the staging key is no longer writable.
        sql(`update public.upload_session_files set status = 'verifying' where id = ${q(file)}`);
        await expect(as(owner, () => storage.getSignedUpload(stagingKey, "application/pdf", 5, 60))).rejects.toThrow();
    });

    it("signs chat download links in the broker and checks access again when one is redeemed", async () => {
        const url = await as(owner, () => storage.createDownloadUrl(sourceKey, "Contract.docx"));
        const link = url.replace(/^\/download\//, "");
        expect(await as(viewer, () => client.redeemDownloadLink(link))).toEqual({ key: sourceKey, filename: "Contract.docx" });
        expect(await as(stranger, () => client.redeemDownloadLink(link))).toBeNull();
        // Only a reader may have one signed.
        await expect(as(stranger, () => storage.createDownloadUrl(sourceKey, "x.docx"))).rejects.toThrow();

        // A link minted before the broker, with the same secret, still works.
        const legacy = tokens.signDownload(sourceKey, "Old link.docx");
        expect(await as(viewer, () => client.redeemDownloadLink(legacy))).toEqual({ key: sourceKey, filename: "Old link.docx" });
        // A forged one does not.
        process.env.DOWNLOAD_SIGNING_SECRET = "f".repeat(64);
        const forged = tokens.signDownload(sourceKey, "x.docx");
        process.env.DOWNLOAD_SIGNING_SECRET = SECRET;
        expect(await as(viewer, () => client.redeemDownloadLink(forged))).toBeNull();

        // Through the API's download service, as GET /download/:token does.
        const served = await as(viewer, () =>
            downloads.resolveTokenDownload(stack.admin as never, { token: link, userId: viewer.id, userEmail: viewer.email }),
        );
        expect(served.ok).toBe(true);

        // The viewer loses access: the same link stops working at once.
        sql(`delete from public.project_access_grants where project_id = ${q(project)} and email = ${q(viewer.email)}`);
        try {
            expect(await as(viewer, () => client.redeemDownloadLink(link))).toBeNull();
            const refused = await as(viewer, () =>
                downloads.resolveTokenDownload(stack.admin as never, { token: link, userId: viewer.id, userEmail: viewer.email }),
            );
            expect(refused).toEqual({ ok: false, kind: "invalid_link" });
        } finally {
            sql(`insert into public.project_access_grants (project_id, email, role) values (${q(project)}, ${q(viewer.email)}, 'viewer')`);
        }
    });
});
