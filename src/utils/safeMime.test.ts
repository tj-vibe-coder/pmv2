import { safeMimeType, withSafeMimeType, FALLBACK_MIME } from './safeMime';

describe('safeMimeType', () => {
  it('maps allowed extensions', () => {
    expect(safeMimeType('receipt.PDF', 'text/html')).toBe('application/pdf');
    expect(safeMimeType('a.jpg')).toBe('image/jpeg');
    expect(safeMimeType('a.jpeg')).toBe('image/jpeg');
    expect(safeMimeType('a.png')).toBe('image/png');
    expect(safeMimeType('a.webp')).toBe('image/webp');
    expect(safeMimeType('a.gif')).toBe('image/gif');
    expect(safeMimeType('IMG_1.HEIC')).toBe('image/heic');
    expect(safeMimeType('IMG_1.heif')).toBe('image/heif');
  });

  it('downgrades script-capable or unknown extensions', () => {
    expect(safeMimeType('x.html', 'text/html')).toBe(FALLBACK_MIME);
    expect(safeMimeType('x.svg', 'image/svg+xml')).toBe(FALLBACK_MIME);
    expect(safeMimeType('x.xml', 'application/xml')).toBe(FALLBACK_MIME);
    expect(safeMimeType('x.js', 'text/javascript')).toBe(FALLBACK_MIME);
    expect(safeMimeType('x.pdf.html', 'application/pdf')).toBe(FALLBACK_MIME);
    expect(safeMimeType('x.docx', 'image/png')).toBe(FALLBACK_MIME);
  });

  it('falls back to an allow-listed returned type when there is no extension', () => {
    expect(safeMimeType(undefined, 'image/png')).toBe('image/png');
    expect(safeMimeType('', 'application/pdf; charset=binary')).toBe('application/pdf');
    expect(safeMimeType('noext', 'image/jpg')).toBe('image/jpeg');
    expect(safeMimeType(undefined, 'text/html')).toBe(FALLBACK_MIME);
    expect(safeMimeType(undefined, 'image/svg+xml')).toBe(FALLBACK_MIME);
    expect(safeMimeType(undefined, '')).toBe(FALLBACK_MIME);
    expect(safeMimeType(null, null)).toBe(FALLBACK_MIME);
  });
});

describe('withSafeMimeType', () => {
  it('re-types an HTML blob served for a .pdf name', () => {
    const out = withSafeMimeType(new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), 'r.pdf');
    expect(out.type).toBe('application/pdf');
  });

  it('turns an untyped html blob into a download', () => {
    const out = withSafeMimeType(new Blob(['<svg onload=alert(1)>'], { type: 'image/svg+xml' }));
    expect(out.type).toBe(FALLBACK_MIME);
    expect(out.size).toBe(21);
  });

  it('keeps an already-safe blob as-is', () => {
    const blob = new Blob(['x'], { type: 'image/png' });
    expect(withSafeMimeType(blob)).toBe(blob);
  });
});
