const { LiveConnection } = require('tiklive/core');
const Effect = require('effect/Effect');
const Fiber = require('effect/Fiber');
const Layer = require('effect/Layer');
const Stream = require('effect/Stream');

function mapLiveUser(user = {}) {
  return {
    userId: user.userId,
    nickname: user.nickname,
    uniqueId: user.uniqueId,
    avatar: user.profilePictureUrl || null,
  };
}

function mapLiveEvent(event) {
  if (!event) return null;

  switch (event.type) {
    case 'chat':
      return {
        type: 'comment',
        data: { ...mapLiveUser(event.user), comment: event.comment },
      };
    case 'gift':
      if (event.streaking) return null;
      return {
        type: 'gift',
        data: {
          ...mapLiveUser(event.user),
          giftName: event.giftName || `Regalo ${event.giftId}`,
          giftId: event.giftId,
          cantidad: Number(event.repeatCount) || 1,
          diamantes: Number(event.totalDiamonds)
            || (Number(event.diamondCount) || 0) * (Number(event.repeatCount) || 1),
        },
      };
    case 'like':
      return {
        type: 'like',
        data: {
          ...mapLiveUser(event.user),
          likes: event.likeCount,
          total: event.totalLikeCount,
        },
      };
    case 'follow':
    case 'share':
    case 'join':
      return { type: event.type, data: mapLiveUser(event.user) };
    case 'viewers':
      return { type: 'viewers', data: { viewerCount: event.viewerCount } };
    default:
      return null;
  }
}

function dispatchConnectionEvent(event, handlers) {
  if (event._tag === 'Connected') {
    handlers.onConnected?.(event);
  } else if (event._tag === 'Disconnected') {
    handlers.onDisconnected?.(event);
  } else if (event._tag === 'Event') {
    const mapped = mapLiveEvent(event.event);
    if (mapped) handlers.onEvent?.(mapped);
  }
}

function startLiveConnection(username, handlers, runtime = {}) {
  const connect = runtime.connect || LiveConnection.connect;
  const connectionLayer = runtime.layer || LiveConnection.layer;
  const stream = connect(username, { includeHistory: false });
  const program = Stream.runForEach(stream, (event) => Effect.sync(() => {
    dispatchConnectionEvent(event, handlers);
  })).pipe(
    Effect.provide(connectionLayer()),
    Effect.catch((error) => Effect.sync(() => handlers.onError?.(error))),
  );
  const fiber = Effect.runFork(program);

  return {
    stop: () => Effect.runPromiseExit(Fiber.interrupt(fiber)),
    done: Effect.runPromiseExit(Fiber.join(fiber)),
  };
}

module.exports = { dispatchConnectionEvent, mapLiveEvent, startLiveConnection };
