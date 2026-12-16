// Shared lazy loader for pdf.js. Keeps pdfjs out of the main bundle and
// points it at the self-hosted worker (never a CDN).

let pdfjsPromise: Promise<any> | null = null;

export function loadPdfjs(): Promise<any> {
  if (pdfjsPromise) return pdfjsPromise;
  pdfjsPromise = (async () => {
    const [pdfjs, worker] = await Promise.all([
      import(/* webpackChunkName: "pdfjs" */ 'pdfjs-dist/legacy/build/pdf.mjs'),
      import(/* webpackChunkName: "pdfjs" */ './pdfWorkerSrc'),
    ]);
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    return pdfjs;
  })();
  // Let a failed load be retried instead of caching the rejection.
  pdfjsPromise.catch(() => { pdfjsPromise = null; });
  return pdfjsPromise;
}
