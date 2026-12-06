const assert = require('node:assert/strict');
const { test } = require('node:test');
const Layer = require('effect/Layer');
const Stream = require('effect/Stream');
const { mapLiveEvent, startLiveConnection } = require('../tiklive-adapter');

const user = {
  userId: '42',
  uniqueId: 'viewer',
  nickname: 'Viewer',
  profilePictureUrl: 'https://example.com/avatar.jpg',
};

test('maps normalized chat, social, like, and viewer events to API payloads', () => {
  assert.deepEqual(mapLiveEvent({ type: 'chat', user, comment: 'hello' }), {
    type: 'comment',
    data: {
      userId: '42',
      nickname: 'Viewer',
      uniqueId: 'viewer',
      avatar: 'https://example.com/avatar.jpg',
      comment: 'hello',
    },
  });
  assert.deepEqual(mapLiveEvent({ type: 'follow', user }).data, {
    userId: '42',
    nickname: 'Viewer',
    uniqueId: 'viewer',
    avatar: 'https://example.com/avatar.jpg',
  });
  assert.deepEqual(mapLiveEvent({ type: 'share', user }), {
    type: 'share',
    data: {
      userId: '42',
      nickname: 'Viewer',
      uniqueId: 'viewer',
      avatar: 'https://example.com/avatar.jpg',
    },
  });
  assert.deepEqual(mapLiveEvent({ type: 'join', user }), {
    type: 'join',
    data: {
      userId: '42',
      nickname: 'Viewer',
      uniqueId: 'viewer',
      avatar: 'https://example.com/avatar.jpg',
    },
  });
  assert.deepEqual(mapLiveEvent({
    type: 'like', user, likeCount: 3, totalLikeCount: 40,
  }), {
    type: 'like',
    data: {
      userId: '42',
      nickname: 'Viewer',
      uniqueId: 'viewer',
      avatar: 'https://example.com/avatar.jpg',
      likes: 3,
      total: 40,
    },
  });
  assert.deepEqual(mapLiveEvent({ type: 'viewers', viewerCount: 99 }), {
    type: 'viewers',
    data: { viewerCount: 99 },
  });
});

test('normalizes connector event names and payloads to the overlay contract', () => {
  const oldUser = {
    idStr: '42',
    displayId: 'viewer',
    nickname: 'Viewer',
    avatarThumb: { urlList: ['https://example.com/avatar.jpg'] },
  };
  assert.deepEqual(mapLiveEvent({
    type: 'member',
    user: oldUser,
  }), {
    type: 'join',
    data: {
      userId: '42',
      nickname: 'Viewer',
      uniqueId: 'viewer',
      avatar: 'https://example.com/avatar.jpg',
    },
  });
  assert.deepEqual(mapLiveEvent({
    type: 'roomUser',
    viewerCount: 99,
  }), {
    type: 'viewers',
    data: { viewerCount: 99 },
  });
  assert.deepEqual(mapLiveEvent({
    type: 'gift',
    user: oldUser,
    gift: { id: 7, name: 'Rose', diamondCount: 2, type: 1 },
    repeatCount: 3,
    repeatEnd: true,
  }), {
    type: 'gift',
    data: {
      userId: '42',
      nickname: 'Viewer',
      uniqueId: 'viewer',
      avatar: 'https://example.com/avatar.jpg',
      giftName: 'Rose',
      giftId: 7,
      cantidad: 3,
      diamantes: 6,
    },
  });
});

test('counts gift streaks once and retains their combined diamond value', () => {
  const gift = {
    type: 'gift',
    user,
    giftId: 7,
    giftName: 'Rose',
    repeatCount: 4,
    diamondCount: 1,
    totalDiamonds: 4,
  };

  assert.equal(mapLiveEvent({ ...gift, streaking: true }), null);
  assert.deepEqual(mapLiveEvent({ ...gift, streaking: false }), {
    type: 'gift',
    data: {
      userId: '42',
      nickname: 'Viewer',
      uniqueId: 'viewer',
      avatar: 'https://example.com/avatar.jpg',
      giftName: 'Rose',
      giftId: 7,
      cantidad: 4,
      diamantes: 4,
    },
  });
});

test('dispatches connection lifecycle and mapped events from the tiklive stream', async () => {
  const received = [];
  const connectionEvents = [
    { _tag: 'Connected', roomId: '123', room: undefined, wsHost: 'webcast.example' },
    { _tag: 'Event', event: { type: 'chat', user, comment: 'hello' } },
    { _tag: 'Disconnected', reason: 'network', willReconnect: true },
  ];
  const connection = startLiveConnection('streamer', {
    onConnected: (event) => received.push(['connected', event.roomId]),
    onEvent: (event) => received.push(['event', event.type, event.data.comment]),
    onDisconnected: (event) => received.push(['disconnected', event.reason, event.willReconnect]),
    onError: (error) => received.push(['error', error.message]),
  }, {
    connect: (username, options) => {
      assert.equal(username, 'streamer');
      assert.deepEqual(options, { includeHistory: false });
      return Stream.fromIterable(connectionEvents);
    },
    layer: () => Layer.empty,
  });

  await connection.done;
  assert.deepEqual(received, [
    ['connected', '123'],
    ['event', 'comment', 'hello'],
    ['disconnected', 'network', true],
  ]);
});

test('interrupts an active connection on session stop', async () => {
  const received = [];
  const connection = startLiveConnection('streamer', {
    onError: (error) => received.push(error.message),
  }, {
    connect: () => Stream.never,
    layer: () => Layer.empty,
  });

  await connection.stop();
  await connection.done;
  assert.deepEqual(received, []);
});

test('reports connection stream failures to the session handler', async () => {
  const received = [];
  const connection = startLiveConnection('streamer', {
    onError: (error) => received.push(error.message),
  }, {
    connect: () => Stream.fail(new Error('offline')),
    layer: () => Layer.empty,
  });

  await connection.done;
  assert.deepEqual(received, ['offline']);
});
