import { exportDocumentFromBuffers, type ExportJobDoc } from './exporter';

interface ExportWorkerRequest {
  doc: ExportJobDoc;
  sourceBuffers: Record<string, ArrayBuffer>;
  flatten: boolean;
}

self.onmessage = async (ev: MessageEvent<ExportWorkerRequest>) => {
  try {
    const { doc, sourceBuffers, flatten } = ev.data;
    const bytes = await exportDocumentFromBuffers(doc, sourceBuffers, { flatten });
    const copy = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.slice().buffer;
    (self as unknown as Worker).postMessage({ ok: true, buffer: copy }, [copy]);
  } catch (err) {
    (self as unknown as Worker).postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
