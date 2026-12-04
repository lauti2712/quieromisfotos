// ZIP de "Descargar todas" (js/zip-store.js): lo tiene que abrir cualquier descompresor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipWriter, crc32, uniqueNames, splitParts } from '../js/zip-store.js';

test('crc32 conocido', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
});

test('el ZIP se abre y trae los archivos tal cual', async () => {
  const z = zipWriter();
  const a = new Uint8Array(300_000).map((_, i) => i % 251), b = new TextEncoder().encode('hola');
  const [n1, n2] = uniqueNames(['Foto ñandú.jpg', 'foto ñandú.JPG']);
  z.add(n1, a); z.add(n2, b);
  const dir = mkdtempSync(join(tmpdir(), 'qmfzip-'));
  const f = join(dir, 't.zip');
  writeFileSync(f, Buffer.from(await z.blob().arrayBuffer()));
  const out = execFileSync('python3', ['-c', `import zipfile,sys,json
z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
print(json.dumps([[i.filename, i.file_size] for i in z.infolist()]))`, f]).toString();
  assert.deepEqual(JSON.parse(out), [['Foto ñandú.jpg', 300000], ['foto ñandú (2).JPG', 4]]);
});

test('partes por peso', () => {
  const MB = 1024 * 1024;
  const parts = splitParts([{ b: 100 * MB }, { b: 100 * MB }, { b: 100 * MB }, { b: 500 * MB }], 250 * MB);
  assert.deepEqual(parts.map(p => p.length), [2, 1, 1]);
});
