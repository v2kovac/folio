# Folio

A slim, fast, 100% local PDF editor, form filler, and signer hosted as a static web app. Files never leave your browser.

**Live app:** https://v2kovac.github.io/folio/

## Features

- **Command palette (`⌘K` / `Ctrl+K`)** — search and run every tool, page action, zoom level, and export from the keyboard
- **Fill interactive PDF forms** — native inputs over AcroForm text fields, checkboxes, radio buttons, and dropdowns
- **Sign documents** — draw, type, or upload signatures and reuse saved signatures across sessions
- **Annotate & edit** — place text, date stamps, checkmarks, highlights, whiteout covers, and freehand ink
- **Page management** — drag-and-drop reorder, rotate, duplicate, delete, and merge additional PDFs
- **Auto-saved recent documents** — documents and edits persist locally in IndexedDB so you can resume right where you left off
- **Clean or flattened export (`⌘S`)** — export editable PDFs or flattened PDFs with locked form fields
- **Light & dark mode** — follows system preference with manual toggle
- **Installable PWA with "Open With"** — install from Chrome/Edge to open `.pdf` files directly via the OS file handler

## Architecture

- Zero UI framework — vanilla TypeScript + Vite
- **Rendering:** `pdfjs-dist` (bundled local worker, HiDPI canvas, lazy page rendering)
- **Export & page ops:** `pdf-lib` (single-pass export with rotation-accurate overlay stamping)
- **Persistence:** IndexedDB (`folio-db`) for documents and saved signatures

## Development

```bash
npm install
npm run dev
npm run build
```

## License

MIT
