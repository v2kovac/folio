let cachedSamplePromise: Promise<ArrayBuffer> | null = null;

/** Load pre-built static sample.pdf (~8 KB, cached in memory & Service Worker) — zero 438 KB pdf-lib startup cost! */
export async function createSamplePdf(): Promise<ArrayBuffer> {
  if (!cachedSamplePromise) {
    const url = new URL('./sample.pdf', document.baseURI).href;
    cachedSamplePromise = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to fetch sample.pdf (${res.status})`);
        return res.arrayBuffer();
      })
      .catch((err) => {
        cachedSamplePromise = null;
        throw err;
      });
  }
  const buf = await cachedSamplePromise;
  return buf.slice(0);
}
