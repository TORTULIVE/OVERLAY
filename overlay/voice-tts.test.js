const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) body += chunk;
  return JSON.parse(body);
}

test('overlay server generates voice locally and validates overlay users', async () => {
  let apiRequest;
  const apiServer = http.createServer(async (request, response) => {
    apiRequest = {
      key: request.headers['x-overlay-gateway-key'],
      body: await readJson(request),
    };
    response.setHeader('Content-Type', 'application/json');
    response.statusCode = apiRequest.body.usuario === 'blocked_user' ? 403 : 200;
    response.end(JSON.stringify({ usuario: apiRequest.body.usuario }));
  });
  const apiPort = await listen(apiServer);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-voice-test-'));
  const fakePiper = path.join(tempDir, 'piper');
  const argsFile = path.join(tempDir, 'piper-args.json');
  const failFile = path.join(tempDir, 'fail-piper');
  const modelsDir = path.join(tempDir, 'models');
  fs.mkdirSync(modelsDir);
  [
    'es_ES-davefx-medium.onnx',
    'es_MX-ald-medium.onnx',
    'es_MX-claude-high.onnx',
    'es_AR-daniela-high.onnx',
  ].forEach((filename) => {
    fs.writeFileSync(path.join(modelsDir, filename), 'test model');
    fs.writeFileSync(path.join(modelsDir, `${filename}.json`), '{}');
  });
  fs.writeFileSync(fakePiper, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "if (fs.existsSync(process.env.PIPER_TEST_FAIL_FILE)) { console.error('INVALID_PROTOBUF: Protobuf parsing failed'); process.exit(1); }",
    "const args = process.argv.slice(2);",
    "const inputPath = args[args.indexOf('-i') + 1];",
    "const outputPath = process.argv[process.argv.indexOf('-f') + 1];",
    "fs.writeFileSync(process.env.PIPER_TEST_ARGS_FILE, JSON.stringify({ args, text: fs.readFileSync(inputPath, 'utf8') }));",
    'fs.writeFileSync(outputPath, Buffer.from([82, 73, 70, 70]));',
    '',
  ].join('\n'), { mode: 0o755 });
  const portProbe = http.createServer();
  const overlayPort = await listen(portProbe);
  await new Promise((resolve, reject) => {
    portProbe.close((error) => (error ? reject(error) : resolve()));
  });

  const overlayServer = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      OVERLAY_PORT: String(overlayPort),
      API_URL: `http://127.0.0.1:${apiPort}`,
      OVERLAY_GATEWAY_KEY: 'test-overlay-gateway-secret',
      OVERLAY_ADMIN_KEY: 'test-overlay-admin-secret',
      OVERLAYS_DIR: path.join(tempDir, 'overlays'),
      PIPER_BIN: fakePiper,
      PIPER_TEST_ARGS_FILE: argsFile,
      PIPER_TEST_FAIL_FILE: failFile,
      VOICE_MODELS_DIR: modelsDir,
    },
    stdio: 'ignore',
  });

  try {
    let response;
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        response = await fetch(`http://127.0.0.1:${overlayPort}/voice/status`);
        break;
      } catch {
        // The overlay server may still be starting.
      }
    }

    assert.ok(response);
    assert.equal(response.status, 200);
    response = await fetch(`http://127.0.0.1:${overlayPort}/app-config.js`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(await response.text(), /"version":"1\.0\.0\+[a-f0-9]{8}"/);
    response = await fetch(`http://127.0.0.1:${overlayPort}/`);
    const homePage = await response.text();
    assert.match(homePage, /id="appVersion"/);
    assert.match(homePage, /id="listenVoiceOne"/);
    assert.match(homePage, /id="listenVoiceTwo"/);
    assert.match(homePage, /id="changeVoice"/);

    response = await fetch(`http://127.0.0.1:${overlayPort}/voice/status`);
    const status = await response.json();
    assert.ok(status.voices.includes('piper-es'));
    assert.equal(status.voice, 'piper-es');

    response = await fetch(
      `http://127.0.0.1:${overlayPort}/voice/preferences?username=test_user`,
    );
    assert.equal(response.status, 200);
    const defaults = await response.json();
    assert.equal(defaults.voice1, 'piper-es');
    assert.equal(defaults.voice2, 'piper-mx-ald');
    assert.equal(defaults.activeVoice, 1);

    response = await fetch(`http://127.0.0.1:${overlayPort}/voice/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'test_user',
        voice1: 'piper-es',
        voice2: 'piper-mx-ald',
        activeVoice: 2,
      }),
    });
    assert.equal(response.status, 200);
    const savedPreferences = JSON.parse(fs.readFileSync(
      path.join(tempDir, 'overlays', '.voice-preferences.json'),
      'utf8',
    ));
    assert.equal(savedPreferences.test_user.activeVoice, 2);

    response = await fetch(`http://127.0.0.1:${overlayPort}/voice/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'test_user',
        voice1: 'piper-es',
        voice2: 'piper-mx-ald',
        activeVoice: 0,
      }),
    });
    assert.equal(response.status, 200);

    response = await fetch(`http://127.0.0.1:${overlayPort}/voice/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'test_user',
        text: 'No debe reproducirse',
      }),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'La lectura de voz está desactivada.');

    response = await fetch(`http://127.0.0.1:${overlayPort}/voice/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'test_user',
        voice1: 'piper-es',
        voice2: 'piper-mx-ald',
        activeVoice: 2,
      }),
    });
    assert.equal(response.status, 200);

    response = await fetch(`http://127.0.0.1:${overlayPort}/voice/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'test_user',
        text: 'Hola',
      }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'audio/wav');
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [82, 73, 70, 70]);
    assert.equal(apiRequest.key, 'test-overlay-gateway-secret');
    assert.deepEqual(apiRequest.body, { usuario: 'test_user' });
    const voiceTwoRequest = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.ok(voiceTwoRequest.args.includes(path.join(modelsDir, 'es_MX-ald-medium.onnx')));
    assert.equal(voiceTwoRequest.text, 'Hola');

    response = await fetch(`http://127.0.0.1:${overlayPort}/voice/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'test_user', text: 'Hola Voz 1', voice: 'piper-es' }),
    });
    assert.equal(response.status, 200);
    const voiceOneRequest = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.ok(voiceOneRequest.args.includes(path.join(modelsDir, 'es_ES-davefx-medium.onnx')));
    assert.equal(voiceOneRequest.text, 'Hola Voz 1');

    response = await fetch(`http://127.0.0.1:${overlayPort}/voice/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'blocked_user', text: 'Hola' }),
    });
    assert.equal(response.status, 403);
    assert.deepEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')), voiceOneRequest);

    const modelPath = path.join(modelsDir, 'es_MX-ald-medium.onnx');
    const modelContent = fs.readFileSync(modelPath);
    fs.writeFileSync(
      modelPath,
      'version https://git-lfs.github.com/spec/v1\noid sha256:deadbeef\nsize 123\n',
    );
    response = await fetch(`http://127.0.0.1:${overlayPort}/voice/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'test_user', text: 'Hola' }),
    });
    assert.equal(response.status, 503);
    let errorResponse = await response.json();
    assert.equal(errorResponse.code, 'voice_model_lfs_pointer');
    assert.match(errorResponse.details, /puntero Git LFS/);
    assert.deepEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')), voiceOneRequest);

    fs.writeFileSync(modelPath, modelContent);
    fs.writeFileSync(failFile, 'fail');
    response = await fetch(`http://127.0.0.1:${overlayPort}/voice/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'test_user', text: 'Hola' }),
    });
    assert.equal(response.status, 503);
    errorResponse = await response.json();
    assert.equal(errorResponse.code, 'voice_model_invalid');
    assert.match(errorResponse.details, /Piper rechazó el modelo ONNX/);
  } finally {
    if (overlayServer.exitCode === null) {
      overlayServer.kill('SIGTERM');
      await once(overlayServer, 'exit');
    }
    await new Promise((resolve) => apiServer.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
