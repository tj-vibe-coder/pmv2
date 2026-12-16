import { exportFolderSupported, saveIntoFolder, type ExportFolderHandle } from './exportFolder';

function fakeFolder(existing: string[]) {
  const files = new Map<string, Blob>(existing.map((n) => [n, new Blob(['old'])]));
  const handle: ExportFolderHandle = {
    kind: 'directory',
    name: 'Quotations',
    getFileHandle: async (name, opts) => {
      if (!files.has(name) && !opts?.create) throw new DOMException('not found', 'NotFoundError');
      return {
        createWritable: async () => {
          let data: Blob = new Blob([]);
          return { write: async (b: Blob) => { data = b; }, close: async () => { files.set(name, data); } };
        },
      };
    },
  };
  return { handle, files };
}

describe('saving exports into a chosen folder', () => {
  it('replaces a file with the same name instead of adding a copy', async () => {
    const { handle, files } = fakeFolder(['PCS2612999-DEM-00.pdf']);
    const pdf = new Blob(['new'], { type: 'application/pdf' });
    expect(await saveIntoFolder(handle, 'PCS2612999-DEM-00.pdf', pdf)).toEqual({ replaced: true });
    expect(Array.from(files.keys())).toEqual(['PCS2612999-DEM-00.pdf']);
    expect(files.get('PCS2612999-DEM-00.pdf')).toBe(pdf);
  });

  it('creates the file when it is new', async () => {
    const { handle, files } = fakeFolder([]);
    expect(await saveIntoFolder(handle, 'PCS2612999-DEM-01.pdf', new Blob(['x']))).toEqual({ replaced: false });
    expect(files.has('PCS2612999-DEM-01.pdf')).toBe(true);
  });

  it('is off where the browser has no folder access (falls back to a download)', () => {
    expect(exportFolderSupported()).toBe(false); // jsdom, like phones / Firefox / Safari
  });
});
