import { useEffect, useState } from "react";
import { PptxView } from "./PptxView";
import { TabPillButtonUI, PillButtonUI } from "@mike/ui";

const meta = { title: "Documents / PPTX viewer" };
export default meta;

/**
 * Local-only PPTX viewer: a deck selected on this machine. The file is read
 * through a browser blob URL and is not uploaded anywhere.
 */
export function ViewPresentation() {
    const [url, setUrl] = useState<string | null>(null);
    const [name, setName] = useState("No deck selected");
    const [narrow, setNarrow] = useState(false);
    const [quote, setQuote] = useState("");
    const [shownQuote, setShownQuote] = useState("");
    useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
    return (
        <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
                <TabPillButtonUI active={narrow} onClick={() => setNarrow(!narrow)}>Narrow panel</TabPillButtonUI>
                <PillButtonUI tone="white" onClick={() => {
                    setName("Invalid deck.pptx");
                    setUrl(URL.createObjectURL(new Blob(["invalid pptx"])));
                }}>Try invalid file</PillButtonUI>
                <label className="text-xs">
                    Open local PPTX
                    <input type="file" accept=".pptx" className="ml-2 rounded focus-visible:outline-2 focus-visible:outline-blue-500/40"
                        onChange={(event) => {
                            const file = event.target.files?.[0];
                            if (file) { setName(file.name); setUrl(URL.createObjectURL(file)); }
                        }} />
                </label>
                <form className="flex items-center gap-2 text-xs" onSubmit={(event) => { event.preventDefault(); setShownQuote(quote); }}>
                    <label>
                        Citation
                        <input value={quote} onChange={(event) => setQuote(event.target.value)}
                            className="ml-2 w-64 rounded border px-1 focus-visible:outline-2 focus-visible:outline-blue-500/40" />
                    </label>
                    <PillButtonUI type="submit" tone="white">Show citation</PillButtonUI>
                </form>
            </div>
            <p className="text-sm">{name}</p>
            <div style={{ width: narrow ? 400 : 950, maxWidth: "100%", height: 620 }} className="flex overflow-hidden rounded-lg bg-app-surface">
                {url && <PptxView documentId={url} displayUrl={url} cacheBytes={false} filename={name}
                    quotes={shownQuote ? [{ quote: shownQuote }] : []} />}
            </div>
        </div>
    );
}
