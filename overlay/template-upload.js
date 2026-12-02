const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const yauzl = require('yauzl');
const {
  getOverlayDirectory,
  listAllOverlayTemplates,
  normalizarSlug,
} = require('./templates');

const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_FILES = 1000;

function openZip(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, {
      lazyEntries: true,
      decodeStrings: true,
      validateEntrySizes: true,
      strictFileNames: true,
    }, (error, zipFile) => {
      if (error) {
        error.status = 400;
        reject(error);
      }
      else resolve(zipFile);
    });
  });
}

function readEntries(zipFile) {
  return new Promise((resolve, reject) => {
    const entries = [];
    let settled = false;
    zipFile.on('error', (error) => {
      if (settled) return;
      settled = true;
      error.status = 400;
      reject(error);
    });
    zipFile.on('entry', (entry) => {
      if (entries.length >= MAX_FILES) {
        settled = true;
        const error = new Error('El ZIP contiene demasiados archivos.');
        error.status = 400;
        reject(error);
        return;
      }
      entries.push(entry);
      zipFile.readEntry();
    });
    zipFile.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(entries);
    });
    zipFile.readEntry();
  });
}

function safeArchivePath(name, isDirectory) {
  if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/') || /^[a-z]:/i.test(name)) {
    throw new Error('El ZIP contiene una ruta no permitida.');
  }
  const withoutCurrentDirectory = name.replace(/^(?:\.\/)+/, '');
  const trimmed = isDirectory ? withoutCurrentDirectory.replace(/\/+$/, '') : withoutCurrentDirectory;
  if (!trimmed && isDirectory) return '';
  const segments = trimmed.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('El ZIP contiene una ruta no permitida.');
  }
  return segments.join('/');
}

async function extractEntries(zipFile, entries, destination) {
  const files = [];
  let totalSize = 0;
  let actualTotalSize = 0;

  for (const entry of entries) {
    const isDirectory = /\/$/.test(entry.fileName);
    const mode = (entry.externalFileAttributes >>> 16) & 0xF000;
    if (mode === 0xA000) throw new Error('El ZIP no puede contener enlaces simbólicos.');
    if (entry.generalPurposeBitFlag & 1) throw new Error('El ZIP no puede estar cifrado.');
    if (isDirectory) {
      safeArchivePath(entry.fileName, true);
      continue;
    }

    const fileName = safeArchivePath(entry.fileName, false);
    if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
      throw new Error('El ZIP usa un método de compresión no admitido.');
    }
    if (entry.uncompressedSize > MAX_FILE_BYTES) {
      throw new Error('Un archivo del ZIP supera el límite de 25 MB.');
    }
    totalSize += entry.uncompressedSize;
    if (totalSize > MAX_UNCOMPRESSED_BYTES) {
      throw new Error('El contenido descomprimido del ZIP supera el límite de 100 MB.');
    }
    files.push({ entry, fileName });
  }

  if (files.length > MAX_FILES) throw new Error('El ZIP contiene demasiados archivos.');

  const hasRootIndex = files.some(({ fileName }) => fileName.toLowerCase() === 'index.html');
  let prefix = '';
  if (!hasRootIndex) {
    const firstSegments = files.map(({ fileName }) => fileName.split('/')[0]);
    const commonSegment = firstSegments[0];
    if (!commonSegment
      || firstSegments.some((segment) => segment !== commonSegment)
      || !files.some(({ fileName }) => fileName.toLowerCase() === `${commonSegment}/index.html`)) {
      throw new Error('El ZIP debe incluir index.html en la raíz o dentro de una única carpeta raíz.');
    }
    prefix = `${commonSegment}/`;
  }

  const extractedPaths = new Set();
  for (const { entry, fileName } of files) {
    let relativePath = prefix ? fileName.slice(prefix.length) : fileName;
    if (!relativePath) continue;
    if (relativePath.toLowerCase() === 'index.html') relativePath = 'index.html';
    if (extractedPaths.has(relativePath)) {
      throw new Error('El ZIP contiene archivos duplicados.');
    }
    extractedPaths.add(relativePath);

    const outputPath = path.resolve(destination, ...relativePath.split('/'));
    if (!outputPath.startsWith(`${destination}${path.sep}`)) {
      throw new Error('El ZIP contiene una ruta no permitida.');
    }
    fs.mkdirSync(path.dirname(outputPath), { recursive: true, mode: 0o750 });
    const readStream = await new Promise((resolve, reject) => {
      zipFile.openReadStream(entry, (error, stream) => {
        if (error) {
          error.status = 400;
          reject(error);
        }
        else resolve(stream);
      });
    });
    let actualFileSize = 0;
    const sizeLimit = new Transform({
      transform(chunk, encoding, callback) {
        actualFileSize += chunk.length;
        actualTotalSize += chunk.length;
        if (actualFileSize > entry.uncompressedSize
          || actualFileSize > MAX_FILE_BYTES
          || actualTotalSize > MAX_UNCOMPRESSED_BYTES) {
          const error = new Error('El ZIP excede el tamaño declarado o el límite permitido.');
          error.status = 400;
          callback(error);
        } else {
          callback(null, chunk);
        }
      },
    });
    await pipeline(readStream, sizeLimit, fs.createWriteStream(outputPath, {
      flags: 'wx',
      mode: 0o640,
    }));
  }

  if (!extractedPaths.has('index.html')) {
    throw new Error('El ZIP debe incluir index.html en la raíz o dentro de una única carpeta raíz.');
  }
}

async function installOverlayZip(value, buffer) {
  const slug = normalizarSlug(value);
  if (!slug) throw new Error('El identificador debe usar letras minúsculas, números y guiones.');
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_ARCHIVE_BYTES) {
    throw new Error('El ZIP debe tener contenido y no superar los 25 MB.');
  }
  if (listAllOverlayTemplates().some((template) => template.slug === slug)) {
    const error = new Error('Ya existe una plantilla con ese identificador.');
    error.status = 409;
    throw error;
  }

  const destination = getOverlayDirectory(slug);
  const staging = path.join(path.dirname(destination), `.${slug}-upload-${randomUUID()}`);
  const zipFile = await openZip(buffer);
  try {
    const entries = await readEntries(zipFile);
    fs.mkdirSync(staging, { recursive: false, mode: 0o750 });
    await extractEntries(zipFile, entries, staging);
    fs.renameSync(staging, destination);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  } finally {
    zipFile.close();
  }
  return slug;
}

module.exports = { installOverlayZip };
