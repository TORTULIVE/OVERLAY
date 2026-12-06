const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

test('makes the connection indicator link back to the selector with the current user', () => {
  const bodyChildren = [];
  const elements = [];
  const createElement = (tagName) => {
    const element = {
      tagName,
      children: [],
      dataset: {},
      style: {},
      attributes: {},
      append(...children) { this.children.push(...children); },
      setAttribute(name, value) { this.attributes[name] = value; },
    };
    elements.push(element);
    return element;
  };
  const document = {
    currentScript: { dataset: { indicator: 'true', watermark: 'false' } },
    body: { append: (element) => bodyChildren.push(element) },
    head: { append() {} },
    createElement,
  };
  const window = {
    __overlayConnectionState: { state: 'connected' },
    addEventListener() {},
  };
  const script = fs.readFileSync(path.join(__dirname, 'overlay-chrome.js'), 'utf8');

  vm.runInNewContext(script, {
    document,
    window,
    location: { origin: 'https://overlay.example', search: '?user=%40MyStreamer' },
    URL,
    URLSearchParams,
  });

  const indicator = bodyChildren[0];
  assert.equal(indicator.tagName, 'a');
  assert.equal(indicator.href, '/?user=mystreamer');
  assert.equal(indicator.attributes['aria-live'], 'polite');
  assert.match(indicator.attributes['aria-label'], /Volver al selector/);
  assert.match(elements.find((element) => element.tagName === 'style').textContent, /pointer-events: auto/);
});
