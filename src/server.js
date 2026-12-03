'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');

const config = require('./config');
const { getDb } = require('./db/database');
const { ensureAdmin } = require('./db/init');
const SqliteSessionStore = require('./middleware/session-store');
const { loadUser } = require('./middleware/auth');
const { attachSocket } = require('./socket');
const notifications = require('./services/notifications');
const watcher = require('./services/watcher');

const authRoutes = require('./routes/auth');
const conferenceRoutes = require('./routes/conferences');
const adminRoutes = require('./routes/admin');
const suggestionRoutes = require('./routes/suggestions');

// Ensure DB + default admin exist
getDb();
ensureAdmin();

const app = express();
const server = http.createServer(app);

const sessionStore = new SqliteSessionStore();
// Periodically clean expired sessions
setInterval(() => sessionStore.clearExpired(), 60 * 60 * 1000).unref();

app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
const sessionMiddleware = session({
  store: sessionStore,
  secret: config.sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    // Allow configuring cross-site cookies via env. When enabled, SameSite=None and Secure are required.
    sameSite: config.crossSiteCookies ? 'none' : 'lax',
    secure: config.crossSiteCookies ? true : config.nodeEnv === 'production',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  },
});
app.use(sessionMiddleware);
// Socket.io shares the login session, to send suggestion events to signed-in pages only
const { broadcastConferences } = attachSocket(server, { sessionMiddleware, loadUser });
conferenceRoutes.setBroadcast(broadcastConferences);
adminRoutes.setBroadcast(broadcastConferences);
suggestionRoutes.setBroadcast(broadcastConferences);

// Optionally append Partitioned attribute to Set-Cookie headers for CHIPS support.
if (config.cookiePartitioned) {
  app.use((req, res, next) => {
    const origSetHeader = res.setHeader.bind(res);
    res.setHeader = (name, value) => {
      if (String(name).toLowerCase() === 'set-cookie' && value) {
        let cookies = Array.isArray(value) ? value.slice() : [value];
        cookies = cookies.map((c) => {
          // If Partitioned already present, leave unchanged
          if (/\bPartitioned\b/i.test(c)) return c;
          // Append Partitioned token
          return `${c}; Partitioned`;
        });
        return origSetHeader('Set-Cookie', cookies);
      }
      return origSetHeader(name, value);
    };
    next();
  });
}

app.use(loadUser);

// API routes
app.use('/api/auth', authRoutes);
app.use('/api/conferences', conferenceRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/suggestions', suggestionRoutes);

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// Static frontend
const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir));

// SPA-ish fallback for known pages
app.get(['/admin', '/admin/'], (_req, res) => {
  res.sendFile(path.join(publicDir, 'admin.html'));
});

// Error handler
app.use((err, _req, res, _next) => {
  console.error('[error]', err);
  res.status(err.status || 500).json({ error: err.message || 'Internal Server Error' });
});

function start() {
  server.listen(config.port, () => {
    console.log(`upcoming-conferences listening on http://localhost:${config.port}`);
    console.log(`  env=${config.nodeEnv}  db=${config.dbPath}`);
  });
  notifications.startScheduler();
  watcher.startWatcher();
}

if (require.main === module) {
  start();
}

module.exports = { app, server, start, broadcastConferences };
