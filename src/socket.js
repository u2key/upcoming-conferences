'use strict';

const { Server } = require('socket.io');
const conferences = require('./services/conferences');
const suggestions = require('./services/suggestions');

// Signed-in sockets: the only ones told about suggestions
const SIGNED_IN = 'signed-in';
// Changes within this time go out as one event, so a site check making many suggestions sends one
const SUGGESTION_EVENT_DELAY_MS = process.env.NODE_ENV === 'test' ? 20 : 500;

/**
 * Attach Socket.io to an HTTP server for real-time conference list updates.
 * @param {import('http').Server} httpServer
 * @returns {import('socket.io').Server}
 */
function attachSocket(httpServer, { sessionMiddleware = null, loadUser = null } = {}) {
  const io = new Server(httpServer, {
    cors: { origin: false },
    path: '/socket.io',
  });

  // Read the login session on the handshake only, as the HTTP routes do
  if (sessionMiddleware && loadUser) {
    const onHandshake = (middleware) => (req, res, next) => (req._query && req._query.sid === undefined ? middleware(req, res, next) : next());
    io.engine.use(onHandshake(sessionMiddleware));
    io.engine.use(onHandshake(loadUser));
  }

  io.on('connection', (socket) => {
    if (socket.request.user) socket.join(SIGNED_IN);

    // Send current public list on connect
    try {
      socket.emit('conferences:update', {
        reason: 'sync',
        conferences: conferences.list({ includeHidden: false }),
      });
    } catch (e) {
      console.warn('[socket] initial sync failed:', e.message);
    }

    socket.on('conferences:refresh', () => {
      try {
        socket.emit('conferences:update', {
          reason: 'refresh',
          conferences: conferences.list({ includeHidden: false }),
        });
      } catch (e) {
        socket.emit('error', { message: e.message });
      }
    });
  });

  /**
   * Broadcast conference changes to all connected clients.
   * @param {{ reason: string, conference?: object, conferences?: object[] }} payload
   */
  function broadcastConferences(payload) {
    const full = {
      reason: payload.reason || 'update',
      conference: payload.conference || null,
      conferences:
        payload.conferences || conferences.list({ includeHidden: false }),
      at: new Date().toISOString(),
    };
    io.emit('conferences:update', full);
  }

  /**
   * Suggestions can quote pasted emails, so the event says only that something
   * changed, and goes to signed-in sockets; they fetch the list through the
   * API, which checks the login again.
   */
  let timer = null;
  let reasons = new Set();
  const onChange = (reason) => {
    reasons.add(reason);
    if (timer) return;
    timer = setTimeout(() => {
      io.to(SIGNED_IN).emit('suggestions:changed', { reasons: [...reasons], at: new Date().toISOString() });
      timer = null;
      reasons = new Set();
    }, SUGGESTION_EVENT_DELAY_MS);
    timer.unref();
  };
  suggestions.changes.on('change', onChange);
  httpServer.on('close', () => suggestions.changes.off('change', onChange));

  return { io, broadcastConferences };
}

module.exports = { attachSocket };
