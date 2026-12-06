const { LiveConnection } = require('tiklive/core');
const Effect = require('effect/Effect');
const Fiber = require('effect/Fiber');
const Layer = require('effect/Layer');
const Stream = require('effect/Stream');

function mapLiveUser(user = {}, event = {}) {
  const avatar = user.avatarThumb || user.avatarMedium || user.avatarLarge;
  return {
    userId: user.userId || user.idStr || user.id || event.userId,
    nickname: user.nickname || event.nickname,
    uniqueId: user.uniqueId || user.displayId || event.uniqueId,
    avatar: user.profilePictureUrl || avatar?.urlList?.[0] || event.profilePictureUrl || null,
  };
}

function mapLiveEvent(event) {
  if (!event) return null;

  const type = {
    chat: 'comment',
    member: 'join',
    roomUser: 'viewers',
  }[event.type] || event.type;
  const identity = () => mapLiveUser(event.user, event);

  switch (type) {
    case 'comment':
      return { type: 'comment', data: { ...identity(), comment: event.comment } };
    case 'gift': {
      if (event.streaking ?? (
        (event.gift?.type ?? event.giftDetails?.giftType ?? event.giftType) === 1
        && !event.repeatEnd
      )) return null;
      const cantidad = Number(event.repeatCount) || 1;
      const diamondCount = Number(
        event.gift?.diamondCount ?? event.giftDetails?.diamondCount ?? event.diamondCount,
      ) || 0;
      const giftId = event.giftId ?? event.gift?.id;
      return {
        type: 'gift',
        data: {
          ...identity(),
          giftName: event.gift?.name || event.giftDetails?.giftName
            || event.giftName || `Regalo ${giftId}`,
          giftId,
          cantidad,
          diamantes: Number(event.totalDiamonds) || diamondCount * cantidad,
        },
      };
    }
    case 'like':
      return {
        type: 'like',
        data: {
          ...identity(),
          likes: event.likeCount ?? event.count,
          total: event.totalLikeCount ?? event.total,
        },
      };
    case 'share':
    case 'join':
    case 'follow':
      return { type, data: identity() };
    case 'viewers':
      return {
        type: 'viewers',
        data: { viewerCount: event.viewerCount ?? event.totalUser ?? event.total },
      };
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
