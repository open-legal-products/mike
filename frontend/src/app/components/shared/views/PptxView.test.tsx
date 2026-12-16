import { useEffect } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticatedFetch } from "@/app/lib/authEvents";
import { downloadBlob } from "@/app/lib/downloadDocument";
import type { PptxRendererProps } from "./EigenpalPptxRenderer";
import { PptxView } from "./PptxView";

vi.mock("@/app/lib/authEvents", () => ({ authenticatedFetch: vi.fn() }));
vi.mock("@/app/lib/mikeApi", () => ({
    getDocumentFileUrl: (id: string, versionId?: string | null) =>
        `/api/document/${id}${versionId ? `?version=${versionId}` : ""}`,
}));
vi.mock("@/app/lib/downloadDocument", () => ({ downloadBlob: vi.fn() }));
vi.mock("./EigenpalPptxRenderer", () => ({
    default: (props: PptxRendererProps) => <MockRenderer {...props} />,
}));

const OPENS = 1;
const REFUSED = 2;
const NEVER_READY = 3;

/** The first byte says how the deck behaves: opens, is refused, or stays loading. */
function MockRenderer({ bytes, quotes, onReady, onRefused }: PptxRendererProps) {
    const kind = new Uint8Array(bytes)[0];
    useEffect(() => {
        if (kind === OPENS) onReady();
        if (kind === REFUSED) {
            onReady();
            onRefused();
        }
    }, [kind, onReady, onRefused]);
    return <div data-testid="pptx-renderer" data-quotes={(quotes ?? []).join("|")}>Deck {kind}</div>;
}

function respondWith(kind: number) {
    vi.mocked(authenticatedFetch).mockImplementation(async () => new Response(new Uint8Array([kind])));
}

const fetchedUrls = () => vi.mocked(authenticatedFetch).mock.calls.map(([url]) => url);

let nextId = 0;
// The bytes cache is module-wide, so each test reads its own document.
const freshId = () => `deck-${++nextId}`;

beforeEach(() => {
    vi.mocked(authenticatedFetch).mockReset();
    vi.mocked(downloadBlob).mockReset();
});
afterEach(cleanup);

describe("PptxView", () => {
    it("shows a loading status until the deck has opened, then the deck", async () => {
        respondWith(NEVER_READY);
        const id = freshId();
        render(<PptxView documentId={id} />);

        expect(screen.getByRole("status", { name: "Loading presentation" })).toBeInTheDocument();
        expect(await screen.findByTestId("pptx-renderer")).toHaveTextContent(`Deck ${NEVER_READY}`);
        // Bytes alone are not enough: the renderer has not reported ready.
        expect(screen.getByRole("status", { name: "Loading presentation" })).toBeInTheDocument();
        expect(fetchedUrls()).toEqual([`/api/document/${id}`]);
    });

    it("reads the deck's own bytes, hides the loading status and offers its download", async () => {
        respondWith(OPENS);
        const onDownloadReady = vi.fn();
        const id = freshId();
        render(
            <PptxView
                documentId={id}
                versionId="v2"
                filename="Board deck"
                onDownloadReady={onDownloadReady}
                quotes={[{ page: 2, quote: "Change of control" }]}
            />,
        );

        const renderer = await screen.findByTestId("pptx-renderer");
        await waitFor(() =>
            expect(screen.queryByRole("status", { name: "Loading presentation" })).toBeNull(),
        );
        expect(fetchedUrls()).toEqual([`/api/document/${id}?version=v2`]);
        expect(renderer).toHaveAttribute("data-quotes", "Change of control");

        const download = onDownloadReady.mock.calls.findLast(([fn]) => typeof fn === "function")?.[0];
        expect(download).toBeTypeOf("function");
        await act(() => download());
        const [blob, name] = vi.mocked(downloadBlob).mock.calls[0];
        expect(name).toBe("Board deck.pptx");
        expect((blob as Blob).type).toBe(
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        );
    });

    it("reads a display URL in place of the stored file", async () => {
        respondWith(OPENS);
        render(<PptxView documentId={freshId()} displayUrl="/skill-addons/a/assets/b/display" />);

        await screen.findByTestId("pptx-renderer");
        expect(fetchedUrls()).toEqual(["/skill-addons/a/assets/b/display"]);
    });

    it("tells the reader when the editor refuses a deck and offers its download", async () => {
        respondWith(REFUSED);
        const user = userEvent.setup();
        render(<PptxView documentId={freshId()} filename="Broken.pptx" />);

        expect(await screen.findByText("Couldn't open this presentation")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Download" }));
        expect(vi.mocked(downloadBlob).mock.calls[0][1]).toBe("Broken.pptx");
        expect(
            screen.getByText("This presentation can't be displayed here. Download it to open it in PowerPoint."),
        ).toBeInTheDocument();
        expect(screen.queryByRole("status", { name: "Loading presentation" })).toBeNull();
    });

    it("shows an error, not a spinner, when the deck cannot be fetched", async () => {
        vi.mocked(authenticatedFetch).mockImplementation(async () => new Response("nope", { status: 500 }));
        render(<PptxView documentId={freshId()} />);

        expect(await screen.findByRole("alert")).toBeInTheDocument();
        expect(screen.queryByRole("status", { name: "Loading presentation" })).toBeNull();
        expect(screen.queryByTestId("pptx-renderer")).toBeNull();
    });
});
