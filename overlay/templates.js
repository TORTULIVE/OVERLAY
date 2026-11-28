const fs = require('fs');
const path = require('path');

const templatesDirectory = path.join(__dirname, 'overlays');

function normalizarSlug(value) {
  const slug = String(value || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]*$/.test(slug) ? slug : null;
}

function getOverlayTemplate(value) {
  const slug = normalizarSlug(value);
  if (!slug) return null;
  const entry = fs.readdirSync(templatesDirectory, { withFileTypes: true })
    .find((item) => item.isFile()
      && /\.html$/i.test(item.name)
      && path.basename(item.name, path.extname(item.name)).toLowerCase() === slug);
  return entry ? path.join(templatesDirectory, entry.name) : null;
}

function getOverlayAssetsDirectory(value) {
  const slug = normalizarSlug(value);
  return slug ? path.join(templatesDirectory, slug) : null;
}

function listOverlayTemplates() {
  return fs.readdirSync(templatesDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.html$/i.test(entry.name))
    .map((entry) => path.basename(entry.name, path.extname(entry.name)).toLowerCase())
    .filter((slug) => normalizarSlug(slug) === slug)
    .filter((slug, index, slugs) => slugs.indexOf(slug) === index)
    .sort();
}

module.exports = {
  getOverlayAssetsDirectory,
  getOverlayTemplate,
  listOverlayTemplates,
  normalizarSlug,
};
