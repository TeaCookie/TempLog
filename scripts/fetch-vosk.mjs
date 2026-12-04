// Puts the Vosk runtime and small English model in public/vendor for the speech proof page.
// A failed download only disables that page; it never fails the app build.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';

const MODEL_URL = 'https://raw.githubusercontent.com/ccoreilly/vosk-browser/a4b0d0fe60359e5ea9800f810f6b6f6c1d2b03c6/models/vosk-model-small-en-us-0.15.tar.gz';
const MODEL_SHA256 = 'f0b24bb92a48ca575b6a96500d6b543f0f079c573dfe85bbe16001fc0404e1d8';
const MODEL_PATH = 'public/vendor/vosk-model-small-en-us-0.15.tar.gz';
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

try {
  await mkdir('public/vendor', { recursive: true });
  await copyFile('node_modules/vosk-browser/dist/vosk.js', 'public/vendor/vosk.js');
  const existing = await readFile(MODEL_PATH).catch(() => null);
  if (!existing || sha256(existing) !== MODEL_SHA256) {
    const response = await fetch(MODEL_URL);
    if (!response.ok) throw new Error(`model download returned ${response.status}`);
    const data = Buffer.from(await response.arrayBuffer());
    if (sha256(data) !== MODEL_SHA256) throw new Error('model checksum mismatch');
    await writeFile(MODEL_PATH, data);
  }
} catch (error) {
  console.warn(`Vosk proof assets unavailable: ${error.message}`);
}
