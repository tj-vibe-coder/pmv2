/**
 * Files fetched from OneDrive are shown through same-origin blob: URLs (the
 * receipt viewer puts PDFs in an iframe). A blob typed text/html or
 * image/svg+xml would run its script in this app's origin, so stored files
 * are re-typed from an allow-list; anything else becomes a plain download.
 */
const BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
};

const ALLOWED_TYPES: Record<string, string> = {
  'application/pdf': 'application/pdf',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/png': 'image/png',
  'image/webp': 'image/webp',
  'image/gif': 'image/gif',
  'image/bmp': 'image/bmp',
  'image/heic': 'image/heic',
  'image/heif': 'image/heif',
};

export const FALLBACK_MIME = 'application/octet-stream';

function extensionOf(filename: string | undefined | null): string {
  if (!filename) return '';
  const base = filename.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).trim().toLowerCase() : '';
}

/**
 * The MIME type a stored file may be shown as. The filename's extension wins
 * when there is one; with no extension the server's type is used, but only if
 * it is on the allow-list.
 */
export function safeMimeType(filename?: string | null, returnedType?: string | null): string {
  const ext = extensionOf(filename);
  if (ext) return BY_EXTENSION[ext] ?? FALLBACK_MIME;
  const type = (returnedType || '').split(';')[0].trim().toLowerCase();
  return ALLOWED_TYPES[type] ?? FALLBACK_MIME;
}

/** Re-wraps a blob's bytes with a safe MIME type (see safeMimeType). */
export function withSafeMimeType(blob: Blob, filename?: string | null): Blob {
  const type = safeMimeType(filename, blob.type);
  if (blob.type === type) return blob;
  return new Blob([blob], { type });
}
