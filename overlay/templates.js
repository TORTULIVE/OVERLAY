const fs = require('fs');
const path = require('path');

const templatesDirectory = path.resolve(
  process.env.OVERLAYS_DIR || path.join(__dirname, 'overlays'),
);
const archiveStatePath = path.join(templatesDirectory, '.overlay-admin-state.json');
const storageInitializedPath = path.join(templatesDirectory, '.overlay-storage-initialized');
const watermarkPositions = new Set(['top-left', 'top-right', 'bottom-left', 'bottom-right']);

fs.mkdirSync(templatesDirectory, { recursive: true });

if (templatesDirectory !== path.resolve(path.join(__dirname, 'overlays'))
  && !fs.existsSync(storageInitializedPath)) {
  const bundledDirectory = path.join(__dirname, 'overlays');
  for (const entry of fs.readdirSync(bundledDirectory, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const source = path.join(bundledDirectory, entry.name);
    const destination = path.join(templatesDirectory, entry.name);
    if (fs.existsSync(destination)) continue;
    if (entry.isDirectory()) fs.cpSync(source, destination, { recursive: true, errorOnExist: true });
    else fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  }
  fs.writeFileSync(storageInitializedPath, '', { flag: 'wx', mode: 0o600 });
}

function normalizarSlug(value) {
  const slug = String(value || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) ? slug : null;
}

function readArchiveState() {
  try {
    const state = JSON.parse(fs.readFileSync(archiveStatePath, 'utf8'));
    return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function writeArchiveState(state) {
  const temporaryPath = `${archiveStatePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temporaryPath, archiveStatePath);
}

function findTemplate(slug) {
  const directoryTemplate = path.join(templatesDirectory, slug, 'index.html');
  if (fs.existsSync(directoryTemplate) && fs.statSync(directoryTemplate).isFile()) {
    return directoryTemplate;
  }

  const entries = fs.readdirSync(templatesDirectory, { withFileTypes: true });
  const entry = entries.find((item) => item.isFile()
    && /\.html$/i.test(item.name)
    && path.basename(item.name, path.extname(item.name)).toLowerCase() === slug);
  return entry ? path.join(templatesDirectory, entry.name) : null;
}

function listAllOverlayTemplates() {
  const slugs = new Set();
  for (const entry of fs.readdirSync(templatesDirectory, { withFileTypes: true })) {
    if (entry.isFile() && /\.html$/i.test(entry.name)) {
      const slug = path.basename(entry.name, path.extname(entry.name)).toLowerCase();
      if (normalizarSlug(slug) === slug) slugs.add(slug);
    } else if (entry.isDirectory() && !entry.name.startsWith('.')) {
      const slug = normalizarSlug(entry.name);
      if (slug && findTemplate(slug)) slugs.add(slug);
    }
  }
  const archived = readArchiveState();
  return [...slugs].sort().map((slug) => ({
    slug,
    ...getOverlayPreferences(slug, archived),
  }));
}

function getOverlayPreferences(value, state = readArchiveState()) {
  const slug = normalizarSlug(value);
  const saved = slug ? state[slug] : null;
  return {
    archived: typeof saved === 'boolean' ? saved : saved?.archived === true,
    indicatorEnabled: saved?.indicatorEnabled !== false,
    watermarkEnabled: saved?.watermarkEnabled !== false,
    watermarkPosition: watermarkPositions.has(saved?.watermarkPosition)
      ? saved.watermarkPosition
      : 'bottom-left',
  };
}

function getOverlayTemplate(value) {
  const slug = normalizarSlug(value);
  if (!slug || getOverlayPreferences(slug).archived) return null;
  return findTemplate(slug);
}

function getOverlayAssetsDirectory(value) {
  const slug = normalizarSlug(value);
  if (!slug) return null;
  const directory = path.join(templatesDirectory, slug);
  return fs.existsSync(directory) && fs.statSync(directory).isDirectory() ? directory : null;
}

function listOverlayTemplates() {
  return listAllOverlayTemplates()
    .filter((template) => !template.archived)
    .map((template) => template.slug);
}

function setOverlayArchived(value, archived) {
  return setOverlayPreferences(value, { archived });
}

function setOverlayPreferences(value, changes) {
  const slug = normalizarSlug(value);
  if (!slug || !findTemplate(slug)) return false;
  const state = readArchiveState();
  state[slug] = {
    ...getOverlayPreferences(slug, state),
    ...changes,
  };
  writeArchiveState(state);
  return true;
}

function deleteOverlay(value) {
  const slug = normalizarSlug(value);
  if (!slug || !findTemplate(slug)) return false;

  const directory = path.join(templatesDirectory, slug);
  if (fs.existsSync(directory) && fs.statSync(directory).isDirectory()) {
    fs.rmSync(directory, { recursive: true, force: true });
  }

  for (const entry of fs.readdirSync(templatesDirectory, { withFileTypes: true })) {
    if (entry.isFile()
      && /\.html$/i.test(entry.name)
      && path.basename(entry.name, path.extname(entry.name)).toLowerCase() === slug) {
      fs.unlinkSync(path.join(templatesDirectory, entry.name));
    }
  }

  const state = readArchiveState();
  delete state[slug];
  writeArchiveState(state);
  return true;
}

function getOverlayDirectory(value) {
  const slug = normalizarSlug(value);
  return slug ? path.join(templatesDirectory, slug) : null;
}

module.exports = {
  deleteOverlay,
  getOverlayAssetsDirectory,
  getOverlayDirectory,
  getOverlayPreferences,
  getOverlayTemplate,
  listAllOverlayTemplates,
  listOverlayTemplates,
  normalizarSlug,
  setOverlayArchived,
  setOverlayPreferences,
};
