// Self-hosted pdf.js worker. Webpack sees `new URL(..., import.meta.url)`,
// copies the worker into build/static/media and returns its same-origin URL,
// so no third-party CDN code runs with the app's origin.
//
// Kept in its own module (loaded with a dynamic import) because Jest runs
// CommonJS and cannot parse `import.meta`; tests never load the worker.
const pdfWorkerSrc: string = new URL(
  'pdfjs-dist/legacy/build/pdf.worker.min.mjs',
  import.meta.url,
).toString();

export default pdfWorkerSrc;
