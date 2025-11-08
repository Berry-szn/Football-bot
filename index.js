require('dotenv').config();

const pino = require('pino');
const { default: makeWASocket, useSingleFileAuthState, DisconnectReason, delay } = require('@adiwajshing/baileys');
const fetch = require('node-fetch');
const fs = require('fs');

const AUTH_FILE = './auth_info.json';
const SUBS_FILE = './subs.json';

const { state, saveState } = useSingleFileAuthState(AUTH_FILE);

const POLL_INTERVAL = Number(process.env.POLL_INTERVAL) || 15000;
const API_KEY = process.env.FOOT_API_KEY || '';
const API_BASE = process.env.FOOT_API_BASE || 'https://v3.football.api-sports.io';

if (!fs.existsSync(SUBS_FILE)) fs.writeFileSync(SUBS_FILE, JSON.stringify({ subscribers: [] }, null, 2));
console.log('Starting bot… (node', process.version, ')');

const lastMatchState = {};

function loadSubs() {
  try { return JSON.parse(fs.readFileSync(SUBS_FILE)); }
  catch { return { subscribers: [] }; }
}
function saveSubs(obj) { fs.writeFileSync(SUBS_FILE, JSON.stringify(obj, null, 2)); }

async function fetchLiveMatches() {
  if (!API_KEY) return [];
  const url = `${API_BASE}/fixtures?live=all`;
  try {
    const res = await fetch(url, { headers: { 'x-apisports-key': API_KEY }});
    if (!res.ok) {
      const t = await res.text().catch(()=> '');
      console.error('Live fetch failed', res.status, t.slice(0,300));
      return [];
    }
    const data = await res.json();
    return data.response || [];
  } catch (e) {
    console.error('Fetch exception', e?.message || e);
    return [];
  }
}

function formatLiveSummary(matches) {
  if (!matches.length) return 'No live matches right now.';
  return matches.map(m => {
    const min = m.fixture?.status?.elapsed ? `${m.fixture.status.elapsed}'` : '';
    const phase = m.fixture?.status?.long || '';
    return `${m.teams.home.name} ${m.goals.home} - ${m.goals.away} ${m.teams.away.name} (${phase}${min ? ' ' + min : ''})`;
  }).join('\n');
}

async function startSock() {
  // pino logger for more details
  const logger = pino({ level: 'debug' });

  // force a stable browser/version signature
  const sock = makeWASocket({
    auth: state,
    printQRInTerminal: true,
    logger,
    browser: ['Chrome', 'Windows', '10'],
    version: [2, 2228, 8],
  });

  sock.ev.on('creds.update', saveState);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      logger.info('QR received — scan it with WhatsApp (Linked devices → Link a device)');
    }
    logger.info({ connection, lastDisconnect }, 'connection.update');
    if (connection === 'open') logger.info('✅ WhatsApp connected');
    if (connection === 'close') {
      const reason = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error || lastDisconnect;
      logger.warn({ reason }, '❌ WhatsApp disconnected');
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    const m = messages?.[0];
    if (!m || m.key.fromMe) return;
    const from = m.key.remoteJid;
    const text = (m.message?.conversation || m.message?.extendedTextMessage?.text || '').trim().toLowerCase();

    if (text === 'sub' || text.startsWith('subscribe') || text.startsWith('start')) {
      const s = loadSubs();
      if (!s.subscribers.includes(from)) { s.subscribers.push(from); saveSubs(s); }
      await sock.sendMessage(from, { text: "Subscribed to ⚽ live updates! Send 'live' for current scores, 'stop' to unsubscribe." });
      return;
    }
    if (text === 'stop' || text === 'unsubscribe') {
      const s = loadSubs(); s.subscribers = s.subscribers.filter(x => x !== from); saveSubs(s);
      await sock.sendMessage(from, { text: "Unsubscribed. Send 'subscribe' anytime to re-join." });
      return;
    }
    if (text === 'live' || text.startsWith('scores')) {
      const matches = await fetchLiveMatches();
      await sock.sendMessage(from, { text: formatLiveSummary(matches) });
      return;
    }
    await sock.sendMessage(from, { text: "Hi! Commands: 'subscribe' / 'sub', 'live', 'stop'." });
  });

  // Polling loop (only notifies if subs exist)
  setInterval(async () => {
    try {
      const matches = await fetchLiveMatches();
      if (!matches.length) return;
      const subs = loadSubs().subscribers;
      if (!subs.length) return;

      for (const m of matches) {
        const id = m.fixture?.id;
        if (!id) continue;
        const score = `${m.goals.home}-${m.goals.away}`;
        const prev = lastMatchState[id];
        if (prev !== score) {
          lastMatchState[id] = score;
          const minutes = m.fixture?.status?.elapsed ? `${m.fixture.status.elapsed}'` : '';
          const phase = m.fixture?.status?.long || '';
          const text =
            `${m.teams.home.name} ${m.goals.home} - ${m.goals.away} ${m.teams.away.name}\n` +
            `${phase}${minutes ? ' ' + minutes : ''}`;
          for (const to of subs) {
            try { await sock.sendMessage(to, { text }); }
            catch (e) { logger.error({ err: e }, 'send error'); }
          }
        }
      }
    } catch (e) { logger.error({ err: e }, 'poll error'); }
  }, POLL_INTERVAL);

  return sock;
}

(async () => {
  try {
    await startSock();
  } catch (e) {
    console.error('Fatal startup error', e?.message || e);
  }
})();
