const fs = require('node:fs');
const path = require('node:path');

const preferencesDirectory = path.resolve(
  process.env.OVERLAYS_DIR || path.join(__dirname, 'overlays'),
);
const preferencesPath = path.join(preferencesDirectory, '.voice-preferences.json');

function readPreferences() {
  try {
    const data = JSON.parse(fs.readFileSync(preferencesPath, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data)
      ? Object.assign(Object.create(null), data)
      : Object.create(null);
  } catch (error) {
    if (error.code === 'ENOENT') return Object.create(null);
    throw error;
  }
}

function getVoicePreferences(username, voices, defaultVoice) {
  const saved = readPreferences()[username];
  const alternateVoice = voices.find((voice) => voice !== defaultVoice) || defaultVoice;
  return {
    voice1: voices.includes(saved?.voice1) ? saved.voice1 : defaultVoice,
    voice2: voices.includes(saved?.voice2) ? saved.voice2 : alternateVoice,
    activeVoice: [0, 1, 2].includes(saved?.activeVoice)
      ? saved.activeVoice
      : 1,
  };
}

function setVoicePreferences(username, preferences) {
  const state = readPreferences();
  state[username] = preferences;
  fs.mkdirSync(preferencesDirectory, { recursive: true });
  const temporaryPath = `${preferencesPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temporaryPath, preferencesPath);
  return preferences;
}

module.exports = {
  getVoicePreferences,
  setVoicePreferences,
};
