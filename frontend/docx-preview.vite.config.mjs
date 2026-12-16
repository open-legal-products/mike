// The standalone DOCX and PPTX catalogs target the same modern browsers as the app.
// They load the shared packages (@mike/ui, @mike/client) like the primitive
// catalog does, so they start from its resolution settings.
import catalogConfig from "./.ladle/vite.config.mjs";

const config = {
    ...catalogConfig,
    // Supply an empty browser environment for Next's Sentry adapter.
    define: { "process.env": "{}" },
    build: { target: "esnext" },
    optimizeDeps: {
        // Preserve EigenPal's import.meta.url font and WASM assets.
        exclude: [
            "@docx-editor.dev/fonts",
            "@docx-editor.dev/core",
            "@docx-editor.dev/react",
            "@pptx-editor.dev/core",
            "@pptx-editor.dev/react",
        ],
        esbuildOptions: { target: "esnext" },
    },
};

export default config;
