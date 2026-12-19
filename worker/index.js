/**
 * SAST — Cloudflare Worker (sast-auth): přihlášení přes Discord + bezpečné odesílání formulářů.
 *
 * 1) Přihlášení (GET /?code=...): ověří člena na Discord serveru a roli SAST, zjistí hodnost
 *    a vrátí na web PODEPSANOU propustku (token) platnou 12 hodin.
 * 2) Formuláře (POST /submit/<patrol|booking|traffic|complaint>): drží webhooky v tajných
 *    proměnných. Patrol, booking a traffic vyžadují platnou propustku; stížnost je veřejná.
 *
 * TAJNÉ ÚDAJE se nastavují v Cloudflare (Settings → Variables and Secrets → Secret), NIKDY v kódu:
 *   CLIENT_SECRET, BOT_TOKEN, SESSION_SECRET (náhodný řetězec, např. `openssl rand -hex 32`),
 *   WEBHOOK_PATROL, WEBHOOK_BOOKING, WEBHOOK_TRAFFIC, WEBHOOK_COMPLAINT, WEBHOOK_DISPATCH
 *   volitelně DISPATCH_KEY (hlášení přímo z herního serveru), DISPATCH_PING_ROLE (ID role pro tichý ping)
 * Proměnné (nejsou tajné): ALLOWED_ORIGINS, AVATAR_URL, volitelně GUILD_ID
 *
 * 3) Oznámení a soukromé zprávy (jen Captain a výš): GET /members, POST /announce, POST /dm.
 * 4) Roster (GET /roster pro příslušníky, POST /roster jen Captain a výš) — KV binding ROSTER.
 */

// Veřejná nastavení (identifikátory, žádná tajemství)
const CLIENT_ID = "1579503372019699865";
const REQUIRED_ROLE_ID = "1579511675122483350";   // role pro vstup do interní části webu
// Kanály pro oznámení (Captain a výš): OOC a IC
const ANNOUNCE_CHANNELS = { ooc: "1546913029122171023", ic: "1579514046959460494" };
// ID serveru se zjistí z IC kanálu přes bota (nebo nastav proměnnou GUILD_ID)
let GUILD_ID = "";
async function resolveGuild(env) {
    if (GUILD_ID) return GUILD_ID;
    if (env.GUILD_ID && /^\d+$/.test(env.GUILD_ID)) return (GUILD_ID = env.GUILD_ID);
    const r = await fetch(`https://discord.com/api/channels/${ANNOUNCE_CHANNELS.ic}`, { headers: { Authorization: `Bot ${env.BOT_TOKEN}` } });
    if (r.ok) { const c = await r.json(); if (c.guild_id) GUILD_ID = c.guild_id; }
    return GUILD_ID;
}
const WORKER_URL = "https://sast-auth.ajvyk1976.workers.dev";
const SITE_URL = "http://sasp.fun";   // adresa webu (po zprovoznění HTTPS změň na https://sasp.fun)
const TOKEN_TTL_SECONDS = 12 * 60 * 60;

const FORMS = {
    patrol:    { secret: 'WEBHOOK_PATROL',    username: 'SAST Patrol Records',   auth: true },
    booking:   { secret: 'WEBHOOK_BOOKING',   username: 'SAST Booking System',   auth: true },
    traffic:   { secret: 'WEBHOOK_TRAFFIC',   username: 'SAST Traffic Records',  auth: true },
    complaint: { secret: 'WEBHOOK_COMPLAINT', username: 'SAST Internal Affairs', auth: false },
};

// Hodnosti Captain a výš smí posílat oznámení a soukromé zprávy
const COMMAND_RE = /\b(captain|commander|commissioner|chief|undersheriff)\b|\bassistant sheriff\b|^\W*sheriff\W*$/i;   // Captain, Area Commander, Commander, Staff/Asst./Deputy Commissioner, Commissioner
// Role, které nejsou hodnost (nepočítají se do hodnosti na webu)
const IGNORE_RE = /^$|trooper on duty|local trooper|high command|a-team|government officials/i;
const MAX_DM_RECIPIENTS = 20;   // limit Cloudflare: 50 podpožadavků na jedno volání (1 + 2 na příjemce)
const MAX_MESSAGE_CHARS = 1800;

const MAX_BODY_BYTES = 30_000;
const MAX_EMBED_CHARS = 5800;

/* ---------- pomocné funkce: base64url + podpis ---------- */
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function hmacKey(secret, usage) {
    return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usage);
}
async function signToken(payload, secret) {
    const body = b64u(enc.encode(JSON.stringify(payload)));
    const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret, ['sign']), enc.encode(body));
    return body + '.' + b64u(sig);
}
/** Vrátí payload, pokud je podpis platný a propustka nevypršela, jinak null. */
async function verifyToken(token, secret) {
    try {
        if (!token || !secret) return null;
        const [body, sig] = token.split('.');
        if (!body || !sig) return null;
        const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret, ['verify']), b64uToBytes(sig), enc.encode(body));
        if (!ok) return null;
        const payload = JSON.parse(new TextDecoder().decode(b64uToBytes(body)));
        if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
        return payload;
    } catch (_) { return null; }
}

/* ---------- přihlášení přes Discord ---------- */
async function handleLogin(url, env) {
    const fail = (code) => Response.redirect(`${SITE_URL}/login.html?error=${code}`, 302);
    const code = url.searchParams.get('code');
    if (!code) return fail('no_code');
    if (!env.CLIENT_SECRET || !env.SESSION_SECRET) return fail('server_config');

    let tokenData;
    try {
        const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: CLIENT_ID,
                client_secret: env.CLIENT_SECRET,
                grant_type: 'authorization_code',
                code,
                redirect_uri: WORKER_URL,
            }),
        });
        tokenData = await tokenRes.json();
    } catch (_) { return fail('auth_failed'); }
    if (!tokenData || !tokenData.access_token) return fail('auth_failed');

    if (!(await resolveGuild(env))) return fail('server_config');

    // Člen serveru? Jinak je to civilista (přihlášený přes Discord, ale bez přístupu do interního systému).
    let member = null;
    const memberRes = await fetch(`https://discord.com/api/users/@me/guilds/${GUILD_ID}/member`, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (memberRes.ok) member = await memberRes.json();

    if (!member) {
        const meRes = await fetch('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${tokenData.access_token}` },
        });
        if (!meRes.ok) return fail('auth_failed');
        const me = await meRes.json();
        member = { roles: [], user: me };
    }

    const isOfficer = Array.isArray(member.roles) && member.roles.includes(REQUIRED_ROLE_ID);

    // Nejvyšší hodnost podle rolí na serveru (přes bota) – jen pro příslušníky
    let rank = 'Civilista';
    let isCommand = false;
    if (isOfficer) {
        rank = 'Příslušník LSSD';
        try {
            const rolesRes = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/roles`, {
                headers: { Authorization: `Bot ${env.BOT_TOKEN}` },
            });
            if (rolesRes.ok) {
                const all = await rolesRes.json();
                const mine = all
                    .filter(r => member.roles.includes(r.id) && r.id !== REQUIRED_ROLE_ID && r.name !== '@everyone' && !IGNORE_RE.test(r.name.replace(/[-=*|\u2010-\u2015\u2500-\u257F_\s]/g, '').length ? r.name.trim() : ''))
                    .sort((a, b) => b.position - a.position);
                if (mine.length) rank = mine[0].name.replace(/[-=*|]/g, '').trim();
                isCommand = mine.some(r => COMMAND_RE.test(r.name.normalize('NFKD').toLowerCase().replace(/[^a-z. ]/g, ' ').replace(/ +/g, ' ').trim()));
            }
        } catch (_) { /* zůstane výchozí hodnost */ }
    }

    const name = member.nick || (member.user && (member.user.global_name || member.user.username)) || 'Neznámý příslušník';
    // Profilovka z Discordu (serverová, jinak globální, jinak výchozí)
    const uid = member.user && member.user.id;
    let avatar = '';
    if (uid && member.avatar) avatar = `https://cdn.discordapp.com/guilds/${GUILD_ID}/users/${uid}/avatars/${member.avatar}.png?size=128`;
    else if (uid && member.user.avatar) avatar = `https://cdn.discordapp.com/avatars/${uid}/${member.user.avatar}.png?size=128`;
    else if (uid && /^\d+$/.test(uid)) avatar = `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(uid) >> 22n) % 6n)}.png`;

    const token = await signToken({
        u: name, r: rank, a: isOfficer ? 1 : 0, c: isCommand ? 1 : 0, av: avatar, id: member.user && member.user.id,
        exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
    }, env.SESSION_SECRET);

    return Response.redirect(`${SITE_URL}/index.html?auth=ok&token=${encodeURIComponent(token)}`, 302);
}

/* ---------- formuláře: kontrola a odeslání na webhook ---------- */
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const httpsUrl = (v) => (typeof v === 'string' && /^https:\/\/[^\s]{1,2000}$/.test(v) ? v : undefined);

function cleanEmbed(e) {
    if (!e || typeof e !== 'object') return null;
    const out = {};
    if (str(e.title, 256)) out.title = str(e.title, 256);
    if (str(e.description, 2000)) out.description = str(e.description, 2000);
    if (Number.isInteger(e.color) && e.color >= 0 && e.color <= 0xFFFFFF) out.color = e.color;
    if (typeof e.timestamp === 'string' && !Number.isNaN(Date.parse(e.timestamp))) out.timestamp = new Date(e.timestamp).toISOString();
    if (e.author && str(e.author.name, 256)) {
        out.author = { name: str(e.author.name, 256) };
        if (httpsUrl(e.author.icon_url)) out.author.icon_url = e.author.icon_url;
    }
    if (e.footer && str(e.footer.text, 1800)) {
        out.footer = { text: str(e.footer.text, 1800) };
        if (httpsUrl(e.footer.icon_url)) out.footer.icon_url = e.footer.icon_url;
    }
    if (e.thumbnail && httpsUrl(e.thumbnail.url)) out.thumbnail = { url: e.thumbnail.url };
    if (e.image && httpsUrl(e.image.url)) out.image = { url: e.image.url };
    if (Array.isArray(e.fields)) {
        out.fields = e.fields.slice(0, 25)
            .map(f => ({ name: str(f && f.name, 256), value: str(f && f.value, 1024), inline: !!(f && f.inline) }))
            .filter(f => f.name && f.value);
    }
    const size = (out.title || '').length + (out.description || '').length +
        (out.author ? out.author.name.length : 0) + (out.footer ? out.footer.text.length : 0) +
        (out.fields || []).reduce((n, f) => n + f.name.length + f.value.length, 0);
    if (size > MAX_EMBED_CHARS || !out.title || !out.fields || !out.fields.length) return null;
    return out;
}

function cors(origin) {
    return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Max-Age': '86400',
        'Vary': 'Origin',
    };
}
const reply = (status, origin, text) => new Response(text || null, { status, headers: origin ? cors(origin) : {} });

async function handleSubmit(request, url, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);

    if (request.method === 'OPTIONS') return originOk ? reply(204, origin) : reply(403, null);

    const m = url.pathname.match(/^\/submit\/([a-z]+)$/);
    if (request.method !== 'POST' || !m || !FORMS[m[1]]) return reply(404, originOk ? origin : null);
    if (!originOk) return reply(403, null, 'Forbidden');

    const form = FORMS[m[1]];
    const target = env[form.secret];
    if (!target) return reply(500, origin, 'Not configured');

    // Přihlášený příslušník (jen u interních formulářů)
    let who = null;
    if (form.auth) {
        const header = request.headers.get('Authorization') || '';
        who = await verifyToken(header.replace(/^Bearer\s+/i, ''), env.SESSION_SECRET);
        if (!who) return reply(401, origin, 'Unauthorized');
        if (who.a !== 1) return reply(403, origin, 'Forbidden');
    }

    if (env.RATE_LIMITER) {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        const { success } = await env.RATE_LIMITER.limit({ key: ip + ':' + m[1] });
        if (!success) return reply(429, origin, 'Too many requests');
    }

    const len = Number(request.headers.get('Content-Length') || 0);
    if (len > MAX_BODY_BYTES) return reply(413, origin);
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return reply(413, origin);

    let body;
    try { body = JSON.parse(raw); } catch (_) { return reply(400, origin, 'Bad JSON'); }
    if (!body || !Array.isArray(body.embeds) || body.embeds.length !== 1) return reply(400, origin, 'Bad payload');

    const embed = cleanEmbed(body.embeds[0]);
    if (!embed) return reply(400, origin, 'Bad embed');

    // Ověřený odesílatel se zapíše do patičky. Z formuláře ho podvrhnout nejde.
    if (who) {
        const sender = `Odeslal: ${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})`;
        embed.footer = { text: ((embed.footer && embed.footer.text) ? embed.footer.text + '  •  ' : '') + sender, icon_url: embed.footer && embed.footer.icon_url };
        if (!embed.footer.icon_url) delete embed.footer.icon_url;
    }

    const payload = { username: form.username, allowed_mentions: { parse: [] }, embeds: [embed] };
    if (httpsUrl(env.AVATAR_URL)) payload.avatar_url = env.AVATAR_URL;

    let res;
    try {
        res = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    } catch (_) { return reply(502, origin, 'Upstream error'); }
    return res.ok ? reply(204, origin) : reply(502, origin, 'Upstream error');
}

/* ---------- Oznámení a soukromé zprávy (jen Captain a výš) ---------- */
const json = (status, origin, obj) => new Response(JSON.stringify(obj), { status, headers: { ...(origin ? cors(origin) : {}), 'Content-Type': 'application/json' } });
const botHeaders = (env) => ({ Authorization: `Bot ${env.BOT_TOKEN}`, 'Content-Type': 'application/json' });

function officialEmbed(kind, text, who, env) {
    const logo = httpsUrl(env.AVATAR_URL) || `${SITE_URL}/logo.png`;
    const dm = kind === 'dm';
    const no = (dm ? 'SAST-PZ-' : 'SAST-OZN-') + Math.floor(100000 + Math.random() * 900000);
    return {
        author: { name: 'LOS SANTOS COUNTY SHERIFF\'S DEPARTMENT', icon_url: logo },
        title: dm ? 'SOUKROMÁ ZPRÁVA' : 'OZNÁMENÍ',
        description: '**Sheriff\'s Department**\n\n' + text,
        color: 0x1e3a8a,
        thumbnail: { url: logo },
        fields: [
            { name: 'Odesílatel', value: `${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})`, inline: true },
            { name: 'Číslo dokumentu', value: no, inline: true },
        ],
        footer: { text: 'Oficiální sdělení  •  Pouze pro služební použití', icon_url: logo },
        timestamp: new Date().toISOString(),
    };
}

async function listOfficers(env) {
    if (!(await resolveGuild(env))) throw new Error('no_guild');
    const out = [];
    let after = '0';
    for (let i = 0; i < 5; i++) {
        const r = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/members?limit=1000&after=${after}`, { headers: botHeaders(env) });
        if (!r.ok) throw new Error('members ' + r.status);
        const page = await r.json();
        for (const m of page) {
            if (!m.user || m.user.bot || !Array.isArray(m.roles) || !m.roles.includes(REQUIRED_ROLE_ID)) continue;
            out.push({ id: m.user.id, name: m.nick || m.user.global_name || m.user.username,
                av: m.user.avatar ? `https://cdn.discordapp.com/avatars/${m.user.id}/${m.user.avatar}.png?size=64` : '' });
        }
        if (page.length < 1000) break;
        after = page[page.length - 1].user.id;
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'cs'));
}

async function handleMessaging(request, url, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    if (request.method === 'OPTIONS') return originOk ? reply(204, origin) : reply(403, null);
    if (!originOk) return reply(403, null, 'Forbidden');
    if (!env.BOT_TOKEN) return json(500, origin, { error: 'not_configured' });

    const path = url.pathname;
    const wantsGet = path === '/members';
    if ((wantsGet && request.method !== 'GET') || (!wantsGet && request.method !== 'POST')) return reply(405, origin);

    const header = request.headers.get('Authorization') || '';
    const who = await verifyToken(header.replace(/^Bearer\s+/i, ''), env.SESSION_SECRET);
    if (!who) return json(401, origin, { error: 'unauthorized' });
    if (who.a !== 1 || who.c !== 1) return json(403, origin, { error: 'forbidden' });

    if (env.RATE_LIMITER) {
        const { success } = await env.RATE_LIMITER.limit({ key: String(who.id) + ':msg' });
        if (!success) return json(429, origin, { error: 'rate_limited' });
    }

    if (path === '/members') {
        try { return json(200, origin, { members: await listOfficers(env) }); }
        catch (_) { return json(502, origin, { error: 'members_failed' }); }
    }

    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json(413, origin, { error: 'too_large' });
    let body;
    try { body = JSON.parse(raw); } catch (_) { return json(400, origin, { error: 'bad_json' }); }
    const text = typeof body.text === 'string' ? body.text.trim().slice(0, MAX_MESSAGE_CHARS) : '';
    if (!text) return json(400, origin, { error: 'empty' });

    if (path === '/announce') {
        const target = ['ooc', 'ic', 'both'].includes(body.channel) ? body.channel : 'ooc';
        const channels = target === 'both' ? [ANNOUNCE_CHANNELS.ooc, ANNOUNCE_CHANNELS.ic] : [ANNOUNCE_CHANNELS[target]];
        const failed = [];
        for (const channel of channels) {
            const r = await fetch(`https://discord.com/api/channels/${channel}/messages`, {
                method: 'POST', headers: botHeaders(env),
                body: JSON.stringify({ content: '@everyone', allowed_mentions: { parse: ['everyone'] }, embeds: [officialEmbed('announce', text, who, env)] }),
            });
            if (!r.ok) failed.push('discord_' + r.status);
        }
        return failed.length ? json(502, origin, { error: failed[0] }) : json(200, origin, { ok: true });
    }

    if (path === '/dm') {
        const ids = [...new Set(Array.isArray(body.userIds) ? body.userIds.map(String) : [])].filter(i => /^\d{5,25}$/.test(i));
        if (!ids.length) return json(400, origin, { error: 'no_recipients' });
        if (ids.length > MAX_DM_RECIPIENTS) return json(400, origin, { error: 'too_many', max: MAX_DM_RECIPIENTS });
        let officers;
        try { officers = await listOfficers(env); } catch (_) { return json(502, origin, { error: 'members_failed' }); }
        const byId = new Map(officers.map(o => [o.id, o]));
        const results = [];
        for (const id of ids) {
            const person = byId.get(id);
            if (!person) { results.push({ id, ok: false, error: 'not_member' }); continue; }   // jen členové SAST
            try {
                const ch = await fetch('https://discord.com/api/users/@me/channels', { method: 'POST', headers: botHeaders(env), body: JSON.stringify({ recipient_id: id }) });
                if (!ch.ok) { results.push({ id, name: person.name, ok: false, error: 'dm_channel' }); continue; }
                const dm = await ch.json();
                const r = await fetch(`https://discord.com/api/channels/${dm.id}/messages`, {
                    method: 'POST', headers: botHeaders(env),
                    body: JSON.stringify({ allowed_mentions: { parse: [] }, embeds: [officialEmbed('dm', text, who, env)] }),
                });
                results.push({ id, name: person.name, ok: r.ok, error: r.ok ? undefined : (r.status === 403 ? 'closed_dms' : 'discord_' + r.status) });
            } catch (_) { results.push({ id, name: person.name, ok: false, error: 'network' }); }
        }
        return json(200, origin, { results });
    }
    return reply(404, origin);
}

/* ---------- Roster příslušníků (čtou všichni příslušníci, upravuje Captain a výš) ---------- */
// Úložiště: Cloudflare KV, binding ROSTER
const ROSTER_LIMITS = { sections: 40, rows: 400, certs: 20, str: 120, info: 300 };
const rs = (v, max) => (typeof v === 'string' ? Array.from(v, ch => (ch.charCodeAt(0) < 32 ? ' ' : ch)).join('').trim().slice(0, max) : '');

function cleanRoster(d) {
    if (!d || typeof d !== 'object' || !Array.isArray(d.sections)) return null;
    const certs = (Array.isArray(d.certs) ? d.certs : []).map(c => rs(c, 12)).filter(Boolean).slice(0, ROSTER_LIMITS.certs);
    let total = 0;
    const sections = d.sections.slice(0, ROSTER_LIMITS.sections).map(sec => {
        const rows = (Array.isArray(sec && sec.rows) ? sec.rows : []).map(r => {
            r = r && typeof r === 'object' ? r : {};
            return {
                rank: rs(r.rank, ROSTER_LIMITS.str), callsign: rs(r.callsign, 40), badge: rs(r.badge, 20),
                name: rs(r.name, ROSTER_LIMITS.str), discord: rs(r.discord, 60), shift: rs(r.shift, 60),
                certs: (Array.isArray(r.certs) ? r.certs : []).map(c => rs(c, 12)).filter(c => certs.includes(c)),
                joined: rs(r.joined, 30), strikes: rs(r.strikes, 10), info: rs(r.info, ROSTER_LIMITS.info),
            };
        });
        total += rows.length;
        return { title: rs(sec && sec.title, 60), rows };
    });
    if (total > ROSTER_LIMITS.rows) return null;
    return { certs, sections };
}

async function handleRoster(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    if (request.method === 'OPTIONS') return originOk ? reply(204, origin) : reply(403, null);
    if (!originOk) return reply(403, null, 'Forbidden');
    if (!env.ROSTER) return json(500, origin, { error: 'no_storage' });

    const header = request.headers.get('Authorization') || '';
    const who = await verifyToken(header.replace(/^Bearer\s+/i, ''), env.SESSION_SECRET);
    if (!who) return json(401, origin, { error: 'unauthorized' });
    if (who.a !== 1) return json(403, origin, { error: 'forbidden' });

    if (request.method === 'GET') {
        const stored = await env.ROSTER.get('roster', 'json');
        return json(200, origin, { roster: stored ? stored.data : null, meta: stored ? stored.meta : null, canEdit: who.c === 1 });
    }
    if (request.method !== 'POST') return reply(405, origin);
    if (who.c !== 1) return json(403, origin, { error: 'forbidden' });

    if (env.RATE_LIMITER) {
        const { success } = await env.RATE_LIMITER.limit({ key: String(who.id) + ':roster' });
        if (!success) return json(429, origin, { error: 'rate_limited' });
    }
    const raw = await request.text();
    if (raw.length > 400_000) return json(413, origin, { error: 'too_large' });
    let body;
    try { body = JSON.parse(raw); } catch (_) { return json(400, origin, { error: 'bad_json' }); }
    const data = cleanRoster(body && body.roster);
    if (!data) return json(400, origin, { error: 'bad_roster' });

    const prev = await env.ROSTER.get('roster');
    if (prev) await env.ROSTER.put('roster:prev', prev);
    const meta = { by: `${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})`, at: new Date().toISOString() };
    await env.ROSTER.put('roster', JSON.stringify({ data, meta }));
    return json(200, origin, { ok: true, meta });
}

/* ---------- Přehled vedení a kontaktů z rosteru (Commissioner až Captain, s ?contacts=1 i Lieutenant a Sergeant) ---------- */
const LEAD_RANKS = ['commissioner', 'deputy commissioner', 'asst. commissioner', 'assistant commissioner', 'staff commissioner', 'commander', 'area commander', 'captain'];
const CONTACT_RANKS = LEAD_RANKS.concat(['lieutenant', 'sergeant']);
async function handleLeaders(request, url, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const cors0 = allowed.includes(origin) ? cors(origin) : {};
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors0 });
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: cors0 });
    const contacts = url.searchParams.get('contacts') === '1';
    // Discord kontakty jen pro přihlášené (platná propustka z webu)
    const header = request.headers.get('Authorization') || '';
    const who = contacts ? await verifyToken(header.replace(/^Bearer\s+/i, ''), env.SESSION_SECRET) : null;
    const ranks = contacts ? CONTACT_RANKS : LEAD_RANKS;
    const stored = env.ROSTER ? await env.ROSTER.get('roster', 'json') : null;
    const leaders = [];
    if (stored && stored.data && Array.isArray(stored.data.sections)) {
        for (const sec of stored.data.sections) for (const r of (sec.rows || [])) {
            const rank = String(r.rank || '').trim();
            if (!r.name || !ranks.includes(rank.toLowerCase())) continue;
            const funcs = rank.toLowerCase() === 'captain' ? [r.shift, r.info].map(x => String(x || '').trim()).filter(Boolean) : [];
            const item = { rank, name: String(r.name).trim(), funcs };
            if (who && r.discord) item.discord = String(r.discord).trim();
            leaders.push(item);
        }
    }
    return new Response(JSON.stringify({ leaders }), { status: 200, headers: { ...cors0, 'Content-Type': 'application/json', 'Cache-Control': who ? 'private, no-store' : 'public, max-age=60' } });
}

/* ---------- Zabrání a založení divize: dotazník, schválení vedením sboru (Captain a výš), správa divize jejím velitelem ---------- */
const RANK_ORDER = ['trooper trainee', 'junior trooper', 'trooper i', 'trooper ii', 'trooper iii', 'state trooper', 'senior state trooper',
    'sergeant', 'lieutenant', 'captain', 'area commander', 'commander', 'staff commissioner', 'asst. commissioner', 'assistant commissioner', 'deputy commissioner', 'commissioner'];
const CLAIMABLE = { AMD: 'sergeant', FW: 'senior state trooper', 'K-9': 'sergeant', ASB: 'captain' };
const rankLevel = (r) => {
    const k = String(r || '').toLowerCase().replace(/[^a-z0-9. -]/g, '').replace(/\s+/g, ' ').trim();
    const i = RANK_ORDER.indexOf(k === 'assistant commissioner' ? 'asst. commissioner' : k);
    return i < 0 ? -1 : (k === 'commissioner' ? RANK_ORDER.length : i);
};

const DEFAULT_CLAIM_QS = ['Proč chceš vést právě tuto divizi?', 'Jaké máš v této oblasti zkušenosti?', 'Jaké máš plány a cíle pro divizi?', 'Kolik času týdně můžeš divizi věnovat?'];
const CREATE_QS = ['Proč chceš divizi založit a co sboru přinese?', 'Jaká bude náplň a činnost divize?', 'Kolik členů plánuješ a jak je budeš nabírat?', 'Kolik času týdně můžeš divizi věnovat?'];
async function gate(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    if (request.method === 'OPTIONS') return { res: originOk ? reply(204, origin) : reply(403, null) };
    if (!originOk) return { res: reply(403, null, 'Forbidden') };
    if (!env.ROSTER) return { res: json(500, origin, { error: 'no_storage' }) };
    const header = request.headers.get('Authorization') || '';
    const who = await verifyToken(header.replace(/^Bearer\s+/i, ''), env.SESSION_SECRET);
    if (!who) return { res: json(401, origin, { error: 'unauthorized' }) };
    if (who.a !== 1) return { res: json(403, origin, { error: 'forbidden' }) };
    return { origin, who };
}
async function loadDivs(env) {
    const s = await env.ROSTER.get('content:divisions', 'json');
    return s && s.data && Array.isArray(s.data.list) ? s : null;
}
async function saveDivs(env, stored, who) {
    const prev = await env.ROSTER.get('content:divisions');
    if (prev) await env.ROSTER.put('content:divisions:prev', prev);
    const data = cleanContent('divisions', stored.data);
    const meta = { by: `${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})`, at: new Date().toISOString() };
    await env.ROSTER.put('content:divisions', JSON.stringify({ data, meta }));
    return data;
}
const normName = (s) => String(s || '').normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^A-Za-z]+/g, ' ').trim().toLowerCase();
function isManager(div, who) {
    if (!div) return false;
    if (div.owner && who.id && String(div.owner.id) === String(who.id)) return true;
    const me = ' ' + normName(who.u) + ' ';
    return (div.leaders || []).some(l => { const n = normName(l.name); return n.length >= 5 && me.includes(' ' + n + ' '); });
}
const minRank = (div) => div.claimMin || CLAIMABLE[div.code] || '';
function claimEmbed(env, rq) {
    const logo = httpsUrl(env.AVATAR_URL) || `${SITE_URL}/logo.png`;
    const d = rq.div || {};
    const fields = [
        { name: 'Divize', value: `${d.icon ? d.icon + ' ' : ''}${d.name}${d.code ? ' (' + d.code + ')' : ''}`.slice(0, 1024), inline: true },
        { name: 'Žadatel', value: `${rq.user.name} (${rq.user.rank})${rq.user.id ? ' <@' + rq.user.id + '>' : ''}`.slice(0, 1024), inline: true },
    ];
    if (rq.type === 'create' && d.desc) fields.push({ name: 'Popis divize', value: d.desc.slice(0, 1024) });
    rq.answers.forEach(x => fields.push({ name: x.q.slice(0, 256), value: (x.a || '—').slice(0, 1024) }));
    if (rq.status && rq.status !== 'pending') fields.splice(23, 0, { name: rq.status === 'approved' ? '✅ Schváleno' : '❌ Zamítnuto', value: `${rq.decidedBy}${rq.note ? ' — ' + rq.note : ''}`.slice(0, 1024) });
    return {
        author: { name: 'LOS SANTOS COUNTY SHERIFF\'S DEPARTMENT', icon_url: logo },
        title: rq.type === 'create' ? 'ŽÁDOST O ZALOŽENÍ DIVIZE' : 'ŽÁDOST O ZABRÁNÍ DIVIZE',
        description: rq.status === 'pending' ? 'Čeká na schválení vedením sboru.' : '',
        color: rq.status === 'approved' ? 0x16a34a : rq.status === 'rejected' ? 0xdc2626 : 0xc59b27, thumbnail: { url: logo }, fields: fields.slice(0, 25),
        footer: { text: 'Žádost ' + rq.rid }, timestamp: rq.at,
    };
}
const claimButtons = (rq) => [{ type: 1, components: [
    { type: 2, style: 3, label: '✅ Schválit', custom_id: 'claim:y:' + rq.rid },
    { type: 2, style: 4, label: '❌ Zamítnout', custom_id: 'claim:n:' + rq.rid },
] }];
async function notifyRequest(env, rq) {
    const ch = await hookChannel(env.WEBHOOK_CLAIMS);
    const posted = await botPost(env, ch, { embeds: [claimEmbed(env, rq)], components: claimButtons(rq) });
    if (posted) { rq.msg = { ch, id: posted.id }; return true; }
    rq.botErr = botPost.err;
    // bot do kanálu nemůže psát: pošle se přes webhook s odkazy na web
    const link = `${SITE_URL}/internaldivision.html`;
    const embed = claimEmbed(env, rq);
    embed.description += ` [✅ Schválit](${link}#schvalit-${rq.rid}) · [❌ Zamítnout](${link}#zamitnout-${rq.rid})`;
    const payload = { username: 'SAST Divize', allowed_mentions: { parse: [] }, embeds: [embed] };
    if (httpsUrl(env.AVATAR_URL)) payload.avatar_url = env.AVATAR_URL;
    return postHook(env.WEBHOOK_CLAIMS, payload);
}
async function notifyDecision(env, rq, editMessage) {
    const ok = rq.status === 'approved';
    const d = rq.div || {};
    const embed = {
        title: ok ? (rq.type === 'create' ? '✅ DIVIZE ZALOŽENA' : '✅ DIVIZE SCHVÁLENA') : '❌ ŽÁDOST O DIVIZI ZAMÍTNUTA',
        description: `${rq.user.name} (${rq.user.rank}) — ${d.icon ? d.icon + ' ' : ''}${d.name}${d.code ? ' (' + d.code + ')' : ''}`.slice(0, 2000),
        color: ok ? 0x16a34a : 0xdc2626,
        fields: rq.note ? [{ name: 'Poznámka vedení', value: rq.note.slice(0, 1024) }] : [],
        footer: { text: `Rozhodl: ${rq.decidedBy}`.slice(0, 2000) }, timestamp: rq.decidedAt,
    };
    const payload = { username: 'SAST Divize', allowed_mentions: { parse: [] }, embeds: [embed] };
    if (httpsUrl(env.AVATAR_URL)) payload.avatar_url = env.AVATAR_URL;
    if (rq.msg) {
        if (editMessage) { try { await fetch(`https://discord.com/api/channels/${rq.msg.ch}/messages/${rq.msg.id}`, { method: 'PATCH', headers: botHeaders(env), body: JSON.stringify({ embeds: [claimEmbed(env, rq)], components: [] }) }); } catch (_) { } }
    } else await postHook(env.WEBHOOK_CLAIMS, payload);
    await sendDM(env, rq.user.id, { embeds: [embed] });
}
// Schválení / zamítnutí žádosti o divizi (z webu i z tlačítka v Discordu)
async function decideClaim(env, reqs, rq, stored, approve, who, note) {
    const list = stored.data.list;
    const now = new Date().toISOString();
    let div = null;
    if (approve) {
        if (rq.type === 'claim') {
            div = list.find(d => d.id === rq.divId);
            if (!div) return { error: 'no_division' };
            if (div.owner) return { error: 'taken' };
        } else {
            if (list.length >= 40) return { error: 'too_many' };
            let id = (rq.div.code || rq.div.name).replace(/[^A-Za-z0-9-]/g, '').slice(0, 20) || 'DIV';
            while (list.some(d => d.id === id)) id = id.slice(0, 18) + Math.floor(Math.random() * 90 + 10);
            div = { id, code: rq.div.code, icon: rq.div.icon, name: rq.div.name, desc: rq.div.desc, leaders: [], status: 'V přípravě',
                claimMin: 'none', claimQs: [], recruit: { open: false, questions: [] } };
            list.push(div);
            rq.divId = id;
        }
        div.owner = { id: rq.user.id, name: rq.user.name, rank: rq.user.rank };
        div.leaders = [{ role: 'Velitel', name: rq.user.name }].concat((div.leaders || []).filter(l => !/^velitel$/i.test(l.role || '')));
        await saveDivs(env, stored, who);
    }
    rq.status = approve ? 'approved' : 'rejected';
    rq.decidedBy = `${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})`;
    rq.decidedAt = now;
    rq.note = cs(note, 300);
    if (approve && rq.type === 'claim') reqs.forEach(r => {
        if (r !== rq && r.status === 'pending' && r.type === 'claim' && r.divId === rq.divId) {
            r.status = 'rejected'; r.decidedBy = rq.decidedBy; r.decidedAt = now; r.note = 'Divizi už převzal jiný příslušník.';
        }
    });
    await env.ROSTER.put('claimreq', JSON.stringify(reqs));
    return { div };
}
async function handleClaims(request, url, env) {
    const g = await gate(request, env);
    if (g.res) return g.res;
    const { origin, who } = g;
    const reqs = (await env.ROSTER.get('claimreq', 'json')) || [];
    const cmd = who.c === 1;
    const uid = String(who.id || '');
    if (request.method === 'GET') {
        const mine = reqs.filter(r => r.user && r.user.id === uid);
        return json(200, origin, { requests: cmd ? reqs : mine, myLevel: rankLevel(who.r), ranks: RANK_ORDER, defaults: CLAIMABLE,
            claimQs: DEFAULT_CLAIM_QS, createQs: CREATE_QS, command: cmd });
    }
    if (request.method !== 'POST') return reply(405, origin);
    if (env.RATE_LIMITER) {
        const { success } = await env.RATE_LIMITER.limit({ key: uid + ':claims' });
        if (!success) return json(429, origin, { error: 'rate_limited' });
    }
    let body;
    try { body = JSON.parse(await request.text()); } catch (_) { return json(400, origin, { error: 'bad_json' }); }
    body = body || {};
    const stored = await loadDivs(env);
    if (!stored) return json(409, origin, { error: 'not_ready' });
    const list = stored.data.list;
    const now = new Date().toISOString();
    // POST /claims/decide {rid, approve, note} — schválení / zamítnutí vedením sboru (Captain a výš)
    if (url.pathname === '/claims/decide') {
        if (!cmd) return json(403, origin, { error: 'forbidden' });
        const rq = reqs.find(r => r.rid === String(body.rid || ''));
        if (!rq) return json(404, origin, { error: 'no_request' });
        if (rq.status !== 'pending') return json(409, origin, { error: 'decided', request: rq });
        const res = await decideClaim(env, reqs, rq, stored, body.approve === true, who, body.note);
        if (res.error) return json(res.error === 'taken' ? 409 : res.error === 'too_many' ? 400 : 404, origin, { error: res.error });
        await notifyDecision(env, rq, true);
        return json(200, origin, { ok: true, request: rq, division: res.div });
    }

    // POST /claims {id, answers} — žádost o zabrání divize; {custom:{name, code, icon, desc}, answers} — žádost o založení vlastní divize
    if (reqs.filter(r => r.status === 'pending' && r.user && r.user.id === uid).length >= 3) return json(429, origin, { error: 'too_many_pending' });
    const answersIn = Array.isArray(body.answers) ? body.answers : [];
    let rq, qs;
    if (body.custom) {
        const c = body.custom;
        const div = { name: cs(c.name, 80), code: cs(c.code, 12), icon: cs(c.icon, 8), desc: cs(c.desc, 1000) };
        if (!div.name) return json(400, origin, { error: 'no_name' });
        const low = (v) => String(v || '').toLowerCase();
        if (list.some(d => low(d.name) === low(div.name) || (div.code && low(d.code) === low(div.code)))) return json(409, origin, { error: 'exists' });
        rq = { type: 'create', div };
        qs = CREATE_QS;
    } else {
        const div = list.find(d => d.id === String(body.id || ''));
        if (!div) return json(404, origin, { error: 'no_division' });
        const min = minRank(div);
        if (!min || min === 'none') return json(400, origin, { error: 'not_claimable' });
        if (div.owner) return json(409, origin, { error: 'taken' });
        if (rankLevel(who.r) < RANK_ORDER.indexOf(min)) return json(403, origin, { error: 'rank_too_low', min });
        if (reqs.some(r => r.status === 'pending' && r.type === 'claim' && r.divId === div.id && r.user.id === uid)) return json(409, origin, { error: 'already_pending' });
        rq = { type: 'claim', divId: div.id, div: { name: div.name, code: div.code, icon: div.icon } };
        qs = (div.claimQs && div.claimQs.length) ? div.claimQs : DEFAULT_CLAIM_QS;
    }
    rq.answers = qs.map((q, i) => ({ q, a: cs(answersIn[i], 1000) }));
    if (rq.answers.every(x => !x.a)) return json(400, origin, { error: 'empty' });
    rq.rid = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    rq.user = { id: uid, name: String(who.u).slice(0, 60), rank: String(who.r).slice(0, 40) };
    rq.status = 'pending';
    rq.at = now;
    const cutoff = Date.now() - 30 * 864e5;
    const kept = reqs.filter(r => r.status === 'pending' || Date.parse(r.decidedAt || r.at) > cutoff);
    const notified = await notifyRequest(env, rq);
    kept.unshift(rq);
    await env.ROSTER.put('claimreq', JSON.stringify(kept.slice(0, 150)));
    return json(200, origin, { ok: true, request: rq, notified });
}

/* ---------- Upravitelný obsah webu (Vedení, Vozový park) — čtení: viz CONTENT, zápis: Captain a výš ---------- */
const CONTENT = { vedeni: { public: true }, fleet: { public: false }, media: { public: true }, divisions: { public: true } };
// Celé stránky upravitelné editorem sasp-edit.js (Captain a výš). Klient obsah před zobrazením znovu čistí.
const PAGE_KEYS = ['index', 'o-nas', 'historie', 'galerie', 'kontakty', 'sop'];
for (const p of PAGE_KEYS) CONTENT['page-' + p] = { public: true };
const MAX_PAGE_HTML = 250_000;
// Obranná vrstva: odstraní skripty, vložené rámce, obsluhy událostí a javascript:/data: adresy
const cleanPageHtml = (h) => String(h)
    .replace(/<(script|style|iframe|frame|object|embed|template|noscript|svg|math)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(script|style|iframe|frame|object|embed|template|noscript|svg|math|link|meta|base|form|input|button|textarea|select)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["']?)\s*(javascript|vbscript|data):/gi, '$1=$2#blocked:');
const cs = (v, max) => (typeof v === 'string' ? Array.from(v, ch => (ch.charCodeAt(0) < 32 && ch.charCodeAt(0) !== 10 ? ' ' : ch)).join('').trim().slice(0, max) : '');
const IMG_ID = /^[a-z0-9]{8,32}$/;

function cleanContent(key, d) {
    if (key.startsWith('page-')) {
        if (!d || typeof d.html !== 'string' || d.html.length > MAX_PAGE_HTML) return null;
        return { html: cleanPageHtml(d.html) };
    }
    if (key === 'vedeni') {
        if (!d || !Array.isArray(d.cards)) return null;
        return { cards: d.cards.slice(0, 40).map(c => ({
            role: cs(c && c.role, 60), name: cs(c && c.name, 80), desc: cs(c && c.desc, 600),
            funcs: (Array.isArray(c && c.funcs) ? c.funcs : []).map(f => cs(f, 80)).filter(Boolean).slice(0, 6),
        })).filter(c => c.role || c.name) };
    }
    if (key === 'fleet') {
        if (!d || !Array.isArray(d.divisions) || !Array.isArray(d.vehicles)) return null;
        const divisions = d.divisions.slice(0, 40).map(x => ({ id: cs(x && x.id, 24), name: cs(x && x.name, 60) })).filter(x => x.id && x.name);
        const ids = divisions.map(x => x.id);
        const vehicles = d.vehicles.slice(0, 300).map(v => ({
            id: cs(v && v.id, 24), name: cs(v && v.name, 80), purpose: cs(v && v.purpose, 300), status: cs(v && v.status, 40),
            division: ids.includes(v && v.division) ? v.division : '',
            ranks: (Array.isArray(v && v.ranks) ? v.ranks : []).map(r => cs(r, 40)).filter(Boolean).slice(0, 20),
            img: IMG_ID.test(String(v && v.img || '')) ? v.img : '',
        })).filter(v => v.id && v.name);
        return { divisions, vehicles };
    }
    if (key === 'divisions') {
        if (!d || !Array.isArray(d.list)) return null;
        return { list: d.list.slice(0, 40).map(x => ({
            id: cs(x && x.id, 24).replace(/[^A-Za-z0-9-]/g, ''), code: cs(x && x.code, 12), icon: cs(x && x.icon, 8),
            name: cs(x && x.name, 80), desc: cs(x && x.desc, 1000),
            leaders: (Array.isArray(x && x.leaders) ? x.leaders : []).slice(0, 6).map(l => ({ role: cs(l && l.role, 40), name: cs(l && l.name, 60) })).filter(l => l.name),
            recruit: { open: !!(x && x.recruit && x.recruit.open),
                questions: (Array.isArray(x && x.recruit && x.recruit.questions) ? x.recruit.questions : []).map(q => cs(q, 200)).filter(Boolean).slice(0, 15) },
            status: cs(x && x.status, 40),
            owner: x && x.owner && /^\d{5,25}$/.test(String(x.owner.id || '')) ? { id: String(x.owner.id), name: cs(x.owner.name, 60), rank: cs(x.owner.rank, 40) } : null,
            claimMin: x && (x.claimMin === 'none' || RANK_ORDER.includes(x.claimMin)) ? x.claimMin : '',
            claimQs: (Array.isArray(x && x.claimQs) ? x.claimQs : []).map(q => cs(q, 200)).filter(Boolean).slice(0, 10),
            invite: x && INVITE_RE.test(String(x.invite || '').trim()) ? String(x.invite).trim() : '',
        })).filter(x => x.id && x.name) };
    }
    if (key === 'media') {
        if (!d || !Array.isArray(d.posts)) return null;
        const CATS = ['press', 'event', 'wanted', 'public'];
        return { posts: d.posts.slice(0, 200).map(p => ({
            id: cs(p && p.id, 24), cat: CATS.includes(p && p.cat) ? p.cat : 'press',
            title: cs(p && p.title, 150), date: cs(p && p.date, 40), place: cs(p && p.place, 120), text: cs(p && p.text, 5000),
            images: (Array.isArray(p && p.images) ? p.images : []).filter(i => IMG_ID.test(String(i))).slice(0, 10),
            by: cs(p && p.by, 100),
        })).filter(p => p.id && p.title) };
    }
    return null;
}

async function handleContent(request, url, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    const m = url.pathname.match(/^\/content\/([a-z-]+)$/);
    const key = m && Object.prototype.hasOwnProperty.call(CONTENT, m[1]) ? m[1] : null;
    if (request.method === 'OPTIONS') return originOk ? reply(204, origin) : reply(403, null);
    if (!originOk) return reply(403, null, 'Forbidden');
    if (!key) return json(404, origin, { error: 'unknown' });
    if (!env.ROSTER) return json(500, origin, { error: 'no_storage' });

    const header = request.headers.get('Authorization') || '';
    const who = await verifyToken(header.replace(/^Bearer\s+/i, ''), env.SESSION_SECRET);

    if (request.method === 'GET') {
        if (!CONTENT[key].public && !who) return json(401, origin, { error: 'unauthorized' });
        const stored = await env.ROSTER.get('content:' + key, 'json');
        return json(200, origin, { data: stored ? stored.data : null, meta: stored ? stored.meta : null, canEdit: !!(who && who.a === 1 && who.c === 1) });
    }
    if (request.method !== 'POST') return reply(405, origin);
    if (!who) return json(401, origin, { error: 'unauthorized' });
    if (who.a !== 1 || who.c !== 1) return json(403, origin, { error: 'forbidden' });
    if (env.RATE_LIMITER) {
        const { success } = await env.RATE_LIMITER.limit({ key: String(who.id) + ':content' });
        if (!success) return json(429, origin, { error: 'rate_limited' });
    }
    const raw = await request.text();
    if (raw.length > 300_000) return json(413, origin, { error: 'too_large' });
    let body;
    try { body = JSON.parse(raw); } catch (_) { return json(400, origin, { error: 'bad_json' }); }
    const data = cleanContent(key, body && body.data);
    if (!data) return json(400, origin, { error: 'bad_data' });
    const prev = await env.ROSTER.get('content:' + key);
    if (prev) await env.ROSTER.put('content:' + key + ':prev', prev);
    const meta = { by: `${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})`, at: new Date().toISOString() };
    await env.ROSTER.put('content:' + key, JSON.stringify({ data, meta }));
    return json(200, origin, { ok: true, meta });
}

/* Obrázky vozidel: POST /img (Captain a výš, data:image/jpeg|png|webp;base64), GET /img/<id> veřejně */
async function handleImage(request, url, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    if (request.method === 'GET') {
        const id = url.pathname.split('/')[2] || '';
        if (!IMG_ID.test(id) || !env.ROSTER) return new Response('Not found', { status: 404 });
        const rec = await env.ROSTER.get('img:' + id, 'json');
        if (!rec) return new Response('Not found', { status: 404 });
        const bytes = Uint8Array.from(atob(rec.b64), c => c.charCodeAt(0));
        return new Response(bytes, { headers: { 'Content-Type': rec.type, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' } });
    }
    if (request.method === 'OPTIONS') return originOk ? reply(204, origin) : reply(403, null);
    if (!originOk) return reply(403, null, 'Forbidden');
    if (request.method !== 'POST' || url.pathname !== '/img') return reply(405, origin);
    if (!env.ROSTER) return json(500, origin, { error: 'no_storage' });
    const header = request.headers.get('Authorization') || '';
    const who = await verifyToken(header.replace(/^Bearer\s+/i, ''), env.SESSION_SECRET);
    if (!who) return json(401, origin, { error: 'unauthorized' });
    if (who.a !== 1 || who.c !== 1) return json(403, origin, { error: 'forbidden' });
    if (env.RATE_LIMITER) {
        const { success } = await env.RATE_LIMITER.limit({ key: String(who.id) + ':img' });
        if (!success) return json(429, origin, { error: 'rate_limited' });
    }
    const raw = await request.text();
    if (raw.length > 1_500_000) return json(413, origin, { error: 'too_large' });
    let body;
    try { body = JSON.parse(raw); } catch (_) { return json(400, origin, { error: 'bad_json' }); }
    const mm = String(body && body.data || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!mm) return json(400, origin, { error: 'bad_image' });
    const id = Array.from(crypto.getRandomValues(new Uint8Array(10)), b => b.toString(16).padStart(2, '0')).join('');
    await env.ROSTER.put('img:' + id, JSON.stringify({ type: mm[1], b64: mm[2], by: String(who.u).slice(0, 60) }));
    return json(200, origin, { ok: true, id, url: `${WORKER_URL}/img/${id}` });
}

/* ---------- Nábor do divizí: webhook nastavuje Captain a výš, přihlášky posílá kdokoli z příslušníků ---------- */
const WEBHOOK_RE = /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,100}$/;
async function handleRecruit(request, url, env) {
    const g = await gate(request, env);
    if (g.res) return g.res;
    const { origin, who } = g;
    const hooks = (await env.ROSTER.get('divhooks', 'json')) || {};
    const stored = await loadDivs(env);
    const list = stored ? stored.data.list : [];
    const canManage = (div) => who.c === 1 || isManager(div, who);

    // GET /divhooks — které divize mají webhook (Captain a výš všechny, velitel divize svoji; URL se nevrací)
    if (url.pathname === '/divhooks' && request.method === 'GET') {
        const set = {};
        Object.keys(hooks).forEach(k => { if (who.c === 1 || isManager(list.find(d => d.id === k), who)) set[k] = true; });
        const mine = list.filter(d => isManager(d, who)).map(d => d.id);
        return json(200, origin, { hooks: set, mine });
    }
    if (request.method !== 'POST') return reply(405, origin);
    if (env.RATE_LIMITER) {
        const { success } = await env.RATE_LIMITER.limit({ key: String(who.id) + ':recruit' });
        if (!success) return json(429, origin, { error: 'rate_limited' });
    }
    let body;
    try { body = JSON.parse(await request.text()); } catch (_) { return json(400, origin, { error: 'bad_json' }); }
    body = body || {};
    const id = String(body.id || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 24);
    if (!id) return json(400, origin, { error: 'bad_id' });
    const div = list.find(d => d.id === id);

    // POST /divhooks {id, url} — webhook náboru divize (Captain a výš nebo velitel divize)
    if (url.pathname === '/divhooks') {
        if (!canManage(div)) return json(403, origin, { error: 'forbidden' });
        const u = String(body.url || '').trim();
        if (!u) delete hooks[id];
        else if (!WEBHOOK_RE.test(u)) return json(400, origin, { error: 'bad_webhook' });
        else hooks[id] = u;
        await env.ROSTER.put('divhooks', JSON.stringify(hooks));
        return json(200, origin, { ok: true, set: !!hooks[id] });
    }

    // POST /division/manage {id, data} — velitel divize upravuje svoji divizi (stav, popis, velení, nábor)
    if (url.pathname === '/division/manage') {
        if (!div) return json(404, origin, { error: 'no_division' });
        if (!canManage(div)) return json(403, origin, { error: 'forbidden' });
        const p = body.data || {};
        const merged = Object.assign({}, div, {
            icon: p.icon != null ? p.icon : div.icon, name: p.name || div.name, desc: p.desc != null ? p.desc : div.desc,
            status: p.status != null ? p.status : div.status, leaders: Array.isArray(p.leaders) ? p.leaders : div.leaders,
            recruit: p.recruit || div.recruit, invite: p.invite != null ? p.invite : div.invite,
        });
        const clean = cleanContent('divisions', { list: [merged] });
        if (!clean || !clean.list.length) return json(400, origin, { error: 'bad_data' });
        const nd = clean.list[0];
        if (div.owner && !nd.leaders.some(l => l.name === div.owner.name)) nd.leaders.unshift({ role: 'Velitel', name: div.owner.name });
        nd.leaders = nd.leaders.slice(0, 6);
        list[list.indexOf(div)] = nd;
        await saveDivs(env, stored, who);
        return json(200, origin, { ok: true, division: nd });
    }

    // POST /apply {id, answers:[...]} — přihláška do divize: bot ji pošle do kanálu webhooku divize s tlačítky Přijmout / Zamítnout
    if (url.pathname === '/apply') {
        if (!div) return json(404, origin, { error: 'no_division' });
        if (!div.recruit || !div.recruit.open) return json(403, origin, { error: 'closed' });
        if (!hooks[id]) return json(500, origin, { error: 'no_webhook' });
        const apps = (await env.ROSTER.get('divapps', 'json')) || [];
        const uid = String(who.id || '');
        if (apps.some(a => a.status === 'pending' && a.divId === id && a.user.id === uid)) return json(409, origin, { error: 'already_pending' });
        const answers = Array.isArray(body.answers) ? body.answers : [];
        const qs = (div.recruit.questions && div.recruit.questions.length) ? div.recruit.questions : ['Proč se chceš přidat do divize?'];
        const app = { aid: crypto.randomUUID().replace(/-/g, '').slice(0, 12), divId: id, div: { name: div.name, code: div.code, icon: div.icon },
            user: { id: uid, name: String(who.u).slice(0, 60), rank: String(who.r).slice(0, 40) },
            answers: qs.slice(0, 15).map((q, i) => ({ q, a: cs(answers[i], 1000) })), status: 'pending', at: new Date().toISOString() };
        if (app.answers.every(x => !x.a)) return json(400, origin, { error: 'empty' });
        const ch = await hookChannel(hooks[id]);
        const posted = await botPost(env, ch, { embeds: [appEmbed(env, app)], components: appButtons(app) });
        if (posted) app.msg = { ch, id: posted.id };
        else {
            app.botErr = botPost.err;
            // bot do kanálu nemůže psát: pošle se přes webhook s odkazy na web
            const link = `${SITE_URL}/internaldivision.html`;
            const embed = appEmbed(env, app);
            embed.description = `${embed.description} [✅ Přijmout](${link}#prijmout-${app.aid}) · [❌ Zamítnout](${link}#odmitnout-${app.aid})`;
            const payload = { username: `SAST Nábor — ${div.code || div.name}`.slice(0, 80), allowed_mentions: { parse: [] }, embeds: [embed] };
            if (httpsUrl(env.AVATAR_URL)) payload.avatar_url = env.AVATAR_URL;
            if (!(await postHook(hooks[id], payload))) return json(502, origin, { error: 'upstream' });
        }
        const cutoff = Date.now() - 30 * 864e5;
        const kept = apps.filter(a => a.status === 'pending' || Date.parse(a.decidedAt || a.at) > cutoff);
        kept.unshift(app);
        await env.ROSTER.put('divapps', JSON.stringify(kept.slice(0, 300)));
        return json(200, origin, { ok: true, app });
    }
    return reply(404, origin);
}

/* ---------- Přihlášky do divizí: přijetí / zamítnutí tlačítkem v Discordu nebo na webu (velitel divize, Captain a výš),
   výsledek a pozvánka na Discord divize jdou uchazeči soukromou zprávou od bota ---------- */
const INVITE_RE = /^https:\/\/(?:discord\.gg|(?:www\.)?discord(?:app)?\.com\/invite)\/[A-Za-z0-9-]{2,40}$/;
async function postHook(hook, payload) {
    if (!hook || !WEBHOOK_RE.test(hook)) return false;
    try {
        const r = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        return r.ok;
    } catch (_) { return false; }
}
async function hookChannel(hook) {
    if (!hook || !WEBHOOK_RE.test(hook)) return '';
    try { const r = await fetch(hook); if (!r.ok) return ''; const j = await r.json(); return String(j.channel_id || ''); } catch (_) { return ''; }
}
async function botPost(env, channel, msg) {
    if (!env.BOT_TOKEN) { botPost.err = 'chybí BOT_TOKEN'; return null; }
    if (!/^\d{5,25}$/.test(channel || '')) { botPost.err = 'nepodařilo se zjistit kanál webhooku'; return null; }
    try {
        const r = await fetch(`https://discord.com/api/channels/${channel}/messages`, { method: 'POST', headers: botHeaders(env), body: JSON.stringify(Object.assign({ allowed_mentions: { parse: [] } }, msg)) });
        if (r.ok) { botPost.err = ''; return await r.json(); }
        const e = await r.json().catch(() => ({}));
        botPost.err = `Discord ${r.status}${e.code ? ' / ' + e.code : ''}${e.message ? ' ' + String(e.message).slice(0, 80) : ''}`;
        return null;
    } catch (_) { botPost.err = 'chyba sítě'; return null; }
}
async function sendDM(env, userId, msg) {
    if (!env.BOT_TOKEN || !/^\d{5,25}$/.test(userId || '')) return false;
    try {
        const ch = await fetch('https://discord.com/api/users/@me/channels', { method: 'POST', headers: botHeaders(env), body: JSON.stringify({ recipient_id: userId }) });
        if (!ch.ok) return false;
        const dm = await ch.json();
        return !!(await botPost(env, dm.id, msg));
    } catch (_) { return false; }
}
function appEmbed(env, app) {
    const logo = httpsUrl(env.AVATAR_URL) || `${SITE_URL}/logo.png`;
    const done = app.status !== 'pending';
    const fields = app.answers.map(x => ({ name: x.q.slice(0, 256), value: (x.a || '—').slice(0, 1024) })).slice(0, 24);
    if (done) fields.push({ name: app.status === 'approved' ? '✅ Přijato' : '❌ Zamítnuto', value: `${app.decidedBy}${app.note ? ' — ' + app.note : ''}`.slice(0, 1024) });
    return {
        author: { name: 'LOS SANTOS COUNTY SHERIFF\'S DEPARTMENT', icon_url: logo },
        title: `PŘIHLÁŠKA DO DIVIZE — ${app.div.name}`.slice(0, 256),
        description: app.user.id ? `Discord: <@${app.user.id}>` : '',
        color: done ? (app.status === 'approved' ? 0x16a34a : 0xdc2626) : 0x1e3a8a, thumbnail: { url: logo }, fields,
        footer: { text: `Uchazeč: ${app.user.name} (${app.user.rank}) · ${app.aid}` }, timestamp: app.at,
    };
}
const appButtons = (app) => [{ type: 1, components: [
    { type: 2, style: 3, label: '✅ Přijmout', custom_id: 'app:y:' + app.aid },
    { type: 2, style: 4, label: '❌ Zamítnout', custom_id: 'app:n:' + app.aid },
] }];
function decideApp(app, approve, by, note) {
    app.status = approve ? 'approved' : 'rejected';
    app.decidedBy = String(by).slice(0, 100);
    app.decidedAt = new Date().toISOString();
    app.note = cs(note, 300);
}
// Po rozhodnutí: zpráva uchazeči (u přijetí s pozvánkou na Discord divize) a úprava zprávy s přihláškou
async function finishApp(env, app, div, editMessage) {
    const inv = div && INVITE_RE.test(div.invite || '') ? div.invite : '';
    const ok = app.status === 'approved';
    const name = `${app.div.icon ? app.div.icon + ' ' : ''}${app.div.name}`;
    const fields = [];
    if (app.note) fields.push({ name: 'Poznámka', value: app.note.slice(0, 1024) });
    if (ok && inv) fields.push({ name: 'Discord divize', value: inv });
    const embed = {
        title: (ok ? `✅ PŘIHLÁŠKA PŘIJATA — ${name}` : `❌ PŘIHLÁŠKA ZAMÍTNUTA — ${name}`).slice(0, 256),
        description: ok ? (inv ? 'Byl jsi přijat do divize. Připoj se na její Discord přes pozvánku níže.' : 'Byl jsi přijat do divize. Další informace ti pošle velitel divize.')
            : 'Tvoje přihláška do divize byla zamítnuta.',
        color: ok ? 0x16a34a : 0xdc2626, fields,
        footer: { text: `Rozhodl: ${app.decidedBy}`.slice(0, 2000) }, timestamp: app.decidedAt,
    };
    const dm = { embeds: [embed] };
    if (ok && inv) dm.components = [{ type: 1, components: [{ type: 2, style: 5, label: 'Připojit se na Discord divize', url: inv }] }];
    const dmOk = await sendDM(env, app.user.id, dm);
    if (editMessage && app.msg) {
        try { await fetch(`https://discord.com/api/channels/${app.msg.ch}/messages/${app.msg.id}`, { method: 'PATCH', headers: botHeaders(env), body: JSON.stringify({ embeds: [appEmbed(env, app)], components: [] }) }); } catch (_) { }
    }
    return dmOk;
}
async function handleApps(request, url, env) {
    const g = await gate(request, env);
    if (g.res) return g.res;
    const { origin, who } = g;
    const apps = (await env.ROSTER.get('divapps', 'json')) || [];
    const stored = await loadDivs(env);
    const list = stored ? stored.data.list : [];
    const uid = String(who.id || '');
    const canManage = (divId) => who.c === 1 || isManager(list.find(d => d.id === divId), who);
    if (request.method === 'GET') {
        return json(200, origin, { apps: apps.filter(a => canManage(a.divId) || a.user.id === uid).map(a => Object.assign({}, a, { manage: canManage(a.divId) })) });
    }
    if (request.method !== 'POST' || url.pathname !== '/apps/decide') return reply(405, origin);
    if (env.RATE_LIMITER) {
        const { success } = await env.RATE_LIMITER.limit({ key: uid + ':apps' });
        if (!success) return json(429, origin, { error: 'rate_limited' });
    }
    let body;
    try { body = JSON.parse(await request.text()); } catch (_) { return json(400, origin, { error: 'bad_json' }); }
    body = body || {};
    const app = apps.find(a => a.aid === String(body.aid || ''));
    if (!app) return json(404, origin, { error: 'no_app' });
    if (!canManage(app.divId)) return json(403, origin, { error: 'forbidden' });
    if (app.status !== 'pending') return json(409, origin, { error: 'decided', app });
    decideApp(app, body.approve === true, `${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})`, body.note);
    await env.ROSTER.put('divapps', JSON.stringify(apps));
    const div = list.find(d => d.id === app.divId);
    const dm = await finishApp(env, app, div, true);
    return json(200, origin, { ok: true, app: Object.assign({}, app, { manage: true }), dm, invite: !!(div && INVITE_RE.test(div.invite || '')) });
}

/* ---------- Tlačítka ve zprávách bota (Discord Developer Portal: Interactions Endpoint URL = <WORKER_URL>/interactions) ---------- */
const DISCORD_PUBLIC_KEY = 'b6c519b6523405890c2813cf94048ca669395f154bf8a513516423b6068ad78b';   // veřejný klíč aplikace SAST Portal (není tajný)
const hexBytes = (h) => new Uint8Array((String(h || '').match(/[0-9a-f]{2}/gi) || []).map(b => parseInt(b, 16)));
async function verifyDiscord(request, env, raw) {
    const sig = request.headers.get('X-Signature-Ed25519') || '';
    const ts = request.headers.get('X-Signature-Timestamp') || '';
    const pk = env.DISCORD_PUBLIC_KEY || DISCORD_PUBLIC_KEY;
    if (!pk || !sig || !ts) return false;
    for (const alg of [{ name: 'Ed25519' }, { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' }]) {
        try {
            const key = await crypto.subtle.importKey('raw', hexBytes(pk), alg, false, ['verify']);
            return await crypto.subtle.verify(alg, key, hexBytes(sig), enc.encode(ts + raw));
        } catch (_) { }
    }
    return false;
}
async function handleInteraction(request, env, ctx) {
    if (request.method !== 'POST') return new Response('SAST Portal interactions', { status: 200 });
    const raw = await request.text();
    if (!(await verifyDiscord(request, env, raw))) return new Response('invalid request signature', { status: 401 });
    const it = JSON.parse(raw);
    const out = (o) => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
    const eph = (t) => out({ type: 4, data: { content: t, flags: 64 } });
    if (it.type === 1) return out({ type: 1 });
    const m = it.type === 3 && it.data ? String(it.data.custom_id || '').match(/^(app|claim):([yn]):([a-z0-9]{6,24})$/) : null;
    if (!m) return eph('Neznámá akce.');
    if (!env.ROSTER) return eph('Úložiště není dostupné.');
    const member = it.member || {};
    const user = member.user || it.user || {};
    const nick = member.nick || user.global_name || user.username || 'Discord';
    // Captain a výš podle rolí na serveru, kde se kliklo
    let cmd = false, rank = '';
    if (it.guild_id && Array.isArray(member.roles) && member.roles.length) {
        try {
            const r = await fetch(`https://discord.com/api/guilds/${it.guild_id}/roles`, { headers: botHeaders(env) });
            if (r.ok) (await r.json()).filter(x => member.roles.includes(x.id)).sort((a, b) => b.position - a.position).forEach(x => {
                const n = String(x.name).normalize('NFKD').toLowerCase().replace(/[^a-z. ]/g, ' ').replace(/ +/g, ' ').trim();
                if (COMMAND_RE.test(n)) { cmd = true; if (!rank) rank = String(x.name).trim(); }
            });
        } catch (_) { }
    }
    const stored = await loadDivs(env);
    const approve = m[2] === 'y';
    let done;
    if (m[1] === 'claim') {
        const reqs = (await env.ROSTER.get('claimreq', 'json')) || [];
        const rq = reqs.find(r => r.rid === m[3]);
        if (!rq) return eph('Žádost nebyla nalezena.');
        if (!cmd) return eph('⛔ Žádosti o divize schvaluje jen vedení sboru (Captain a výš).');
        if (rq.status !== 'pending') return out({ type: 7, data: { embeds: [claimEmbed(env, rq)], components: [] } });
        if (!stored) return eph('Divize zatím nejsou připravené.');
        const res = await decideClaim(env, reqs, rq, stored, approve, { u: nick, r: rank || 'Discord' }, '');
        if (res.error) return eph(res.error === 'taken' ? 'Divizi už někdo převzal.' : res.error === 'too_many' ? 'Divizí je už moc (max. 40).' : 'Divize nebyla nalezena.');
        done = notifyDecision(env, rq, false);
        if (ctx && ctx.waitUntil) ctx.waitUntil(done); else await done;
        return out({ type: 7, data: { embeds: [claimEmbed(env, rq)], components: [] } });
    }
    const apps = (await env.ROSTER.get('divapps', 'json')) || [];
    const app = apps.find(a => a.aid === m[3]);
    if (!app) return eph('Přihláška nebyla nalezena.');
    const div = stored ? stored.data.list.find(d => d.id === app.divId) : null;
    if (!cmd && !isManager(div, { id: user.id, u: nick })) return eph('⛔ Přihlášku může vyřídit jen velitel divize nebo Captain a výš.');
    if (app.status !== 'pending') return out({ type: 7, data: { embeds: [appEmbed(env, app)], components: [] } });
    decideApp(app, approve, rank ? `${nick} (${rank})` : nick, '');
    await env.ROSTER.put('divapps', JSON.stringify(apps));
    done = finishApp(env, app, div, false);
    if (ctx && ctx.waitUntil) ctx.waitUntil(done); else await done;
    return out({ type: 7, data: { embeds: [appEmbed(env, app)], components: [] } });
}

/* ---------- Dispatch: panic button a hlášení (příslušníci), stav v KV `dispatch`, Discord přes WEBHOOK_DISPATCH ----------
   GET  /dispatch                      → aktivní a nedávno ukončená hlášení
   POST /dispatch { action, ... }      → panic | create | respond | onscene | leave | close | note | locate
   POST /dispatch/game (X-Dispatch-Key) → panic/hlášení přímo z herního serveru (volitelné, secret DISPATCH_KEY)
   Při každém panic buttonu jde do Discordu tichý ping (zpráva s příznakem SUPPRESS_NOTIFICATIONS) roli SAST
   nebo roli z proměnné DISPATCH_PING_ROLE; zpráva se pak průběžně upravuje (kdo reaguje, stav, mapa). */
// Herní server NewEra (cd_dispatch): klíč je jen na herním serveru, tady je jeho SHA-256 otisk (není tajný)
const GAME_KEY_SHA256 = 'a48de4432015fcce8837aaae60984e87b3e123d1e46be731e7a0fb41a2b75163';
const DISPATCH_KEEP_CLOSED = 25;
const DISPATCH_MAX_ACTIVE = 20;
const DISPATCH_MAX_LOG = 60;
const DISPATCH_MAP_MAX = 700_000;   // bajty JPEG výřezu mapy
const SILENT = 4096;                // Discord: SUPPRESS_NOTIFICATIONS (zpráva bez upozornění)
const PRIORITIES = { 1: 'Priorita 1 — okamžitě', 2: 'Priorita 2 — urgentní', 3: 'Priorita 3 — běžné' };
const dTxt = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
const dLong = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max) : '');
const dNum = (v) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 20000 ? Math.round(v * 10) / 10 : null);
const md = (s) => String(s || '').replace(/([\\*_~`|>#@<\[\]()])/g, '\\$1');

async function loadDispatch(env) {
    const s = await env.ROSTER.get('dispatch', 'json');
    return s && Array.isArray(s.calls) ? s : { calls: [] };
}
async function saveDispatch(env, st) {
    const active = st.calls.filter(c => c.status === 'active');
    const closed = st.calls.filter(c => c.status !== 'active').sort((a, b) => (b.closedAt || '').localeCompare(a.closedAt || '')).slice(0, DISPATCH_KEEP_CLOSED);
    st.calls = active.concat(closed);
    st.rev = (st.rev || 0) + 1;
    await env.ROSTER.put('dispatch', JSON.stringify(st));
}
function dispatchNo() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `SAST-DP-${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${String(Math.floor(1000 + Math.random() * 9000))}`;
}
const unitOf = (who) => ({ id: String(who.id || ''), u: dTxt(String(who.u || 'Neznámý'), 60), r: dTxt(String(who.r || ''), 40) });
const unitLabel = (x) => `${md(x.u)}${x.r ? ' (' + md(x.r) + ')' : ''}${x.id && /^\d+$/.test(x.id) ? ' <@' + x.id + '>' : ''}`;
const ts = (iso) => `<t:${Math.floor(new Date(iso).getTime() / 1000)}:t>`;
function cleanLoc(b) {
    const loc = b && typeof b.loc === 'object' && b.loc ? b.loc : {};
    const out = { text: dTxt(loc.text, 120) };
    const x = dNum(loc.x), y = dNum(loc.y);
    if (x !== null && y !== null) { out.x = x; out.y = y; }
    return out;
}
function addLog(call, who, text) {
    call.log.push({ at: new Date().toISOString(), u: who ? dTxt(String(who.u || ''), 60) : 'Systém', text: dTxt(text, 300) });
    if (call.log.length > DISPATCH_MAX_LOG) call.log = call.log.slice(-DISPATCH_MAX_LOG);
}

function dispatchEmbed(env, call) {
    const logo = httpsUrl(env.AVATAR_URL) || `${SITE_URL}/logo.png`;
    const panic = call.type === 'panic';
    const closed = call.status !== 'active';
    const now = call.units.filter(u => !u.left);
    const past = call.units.filter(u => u.left);
    const loc = [call.loc.text ? md(call.loc.text) : 'Neupřesněno'];
    if (call.loc.x != null) loc.push(`Souřadnice: \`${call.loc.x}, ${call.loc.y}\``);
    const fields = [
        { name: 'O co se jedná', value: (md(call.title) + (call.detail ? '\n' + md(call.detail) : '')).slice(0, 1024) || '—' },
        { name: 'Lokalita', value: loc.join('\n').slice(0, 1024), inline: true },
        { name: panic ? 'Panic button stiskl' : 'Vyhlásil', value: `${unitLabel(call.by)}\n${ts(call.at)}`.slice(0, 1024), inline: true },
        { name: `Reagují nyní (${now.length})`, value: (now.length ? now.map(u => `${u.state === 'onscene' ? 'Na místě' : 'Na cestě'} · ${unitLabel(u)}`).join('\n') : 'Zatím nikdo').slice(0, 1024) },
    ];
    if (past.length) fields.push({ name: `Reagovali (${past.length})`, value: past.map(u => `${unitLabel(u)} · ${ts(u.at)}–${ts(u.left)}`).join('\n').slice(0, 1024) });
    if (!panic) fields.splice(1, 0, { name: 'Priorita', value: PRIORITIES[call.prio] || PRIORITIES[2], inline: true });
    if (closed) fields.push({ name: 'Ukončeno', value: `${md(call.closedBy || 'Systém')} · ${ts(call.closedAt)}`.slice(0, 1024) });
    const e = {
        author: { name: 'SAN ANDREAS STATE TROOPERS · DISPATCH', icon_url: logo },
        title: `${closed ? 'UKONČENO — ' : ''}${panic ? 'PANIC BUTTON — ' + call.by.u : 'HLÁŠENÍ — ' + call.title}`.slice(0, 256),
        url: `${SITE_URL}/dispatch.html?call=${call.id}`,
        color: closed ? 0x6b7280 : (panic ? 0xb42318 : (call.prio === 1 ? 0xd97706 : 0x1e3a8a)),
        fields,
        footer: { text: `${call.no} · Mapa a detail: dispatch v interním systému` },
        timestamp: call.at,
    };
    if (call.map) e.image = { url: 'attachment://mapa.jpg' };
    return e;
}

// Odeslání / úprava zprávy přes webhook; mapa jako příloha (multipart)
async function dispatchDiscord(env, call, mapBytes) {
    const hook = env.WEBHOOK_DISPATCH;
    if (!hook || !WEBHOOK_RE.test(hook)) return;
    const isNew = !call.msg;
    const role = /^\d{5,25}$/.test(env.DISPATCH_PING_ROLE || '') ? env.DISPATCH_PING_ROLE : REQUIRED_ROLE_ID;
    const payload = { embeds: [dispatchEmbed(env, call)] };
    if (isNew) {
        payload.username = 'SAST Dispatch';
        payload.avatar_url = httpsUrl(env.AVATAR_URL) || `${SITE_URL}/logo.png`;
        payload.flags = SILENT;
        if (call.type === 'panic') {
            payload.content = `<@&${role}> **PANIC BUTTON** — ${md(call.by.u)}${call.loc.text ? ' · ' + md(call.loc.text) : ''}`.slice(0, 1900);
            payload.allowed_mentions = { roles: [role] };
        } else {
            payload.allowed_mentions = { parse: [] };
        }
    } else {
        payload.allowed_mentions = { parse: [] };
    }
    if (mapBytes) payload.attachments = [{ id: 0, filename: 'mapa.jpg' }];
    let body, headers = {};
    if (mapBytes) {
        body = new FormData();
        body.append('payload_json', JSON.stringify(payload));
        body.append('files[0]', new Blob([mapBytes], { type: 'image/jpeg' }), 'mapa.jpg');
    } else {
        body = JSON.stringify(payload);
        headers['Content-Type'] = 'application/json';
    }
    try {
        const u = isNew ? `${hook}?wait=true` : `${hook}/messages/${call.msg}`;
        const r = await fetch(u, { method: isNew ? 'POST' : 'PATCH', headers, body });
        if (isNew && r.ok) { const m = await r.json(); if (m && m.id) call.msg = String(m.id); }
    } catch (_) { }
}

function decodeMap(v) {
    if (typeof v !== 'string') return null;
    const m = v.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
    if (!m || m[1].length > DISPATCH_MAP_MAX * 1.4) return null;
    try {
        const bytes = Uint8Array.from(atob(m[1]), c => c.charCodeAt(0));
        return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? bytes : null;
    } catch (_) { return null; }
}

function newCall(who, b, panic) {
    const at = new Date().toISOString();
    const by = unitOf(who);
    const call = {
        id: crypto.randomUUID().replace(/-/g, '').slice(0, 16),
        no: dispatchNo(), type: panic ? 'panic' : 'call', status: 'active',
        title: panic ? (dTxt(b.title, 100) || 'Příslušník v nouzi') : dTxt(b.title, 100),
        detail: dLong(b.detail, 600), prio: panic ? 1 : ([1, 2, 3].includes(b.prio) ? b.prio : 2),
        loc: cleanLoc(b), by, at, units: [], log: [],
    };
    addLog(call, who, panic ? 'Stisknut panic button' : 'Hlášení vytvořeno');
    return call;
}

async function dispatchAction(env, who, b, ctx, isCommand) {
    const st = await loadDispatch(env);
    const action = String(b.action || '');
    const map = decodeMap(b.map);
    let call;
    if (action === 'panic' || action === 'create') {
        if (action === 'create' && !dTxt(b.title, 100)) return { status: 400, body: { error: 'missing_title' } };
        if (st.calls.filter(c => c.status === 'active').length >= DISPATCH_MAX_ACTIVE) return { status: 409, body: { error: 'too_many_active' } };
        call = newCall(who, b, action === 'panic');
        if (map) call.map = true;
        st.calls.unshift(call);
        await dispatchDiscord(env, call, map);   // čekáme kvůli ID zprávy (další úpravy)
        await saveDispatch(env, st);
        return { status: 200, body: { ok: true, call, rev: st.rev } };
    }
    call = st.calls.find(c => c.id === b.id);
    if (!call) return { status: 404, body: { error: 'not_found' } };
    if (call.status !== 'active') return { status: 409, body: { error: 'closed' } };
    const uid = String(who.id || '');
    const me = call.units.find(u => u.id === uid && !u.left);
    const now = new Date().toISOString();
    let sendMap = null;
    if (action === 'respond' || action === 'onscene') {
        const state = action === 'onscene' ? 'onscene' : 'enroute';
        if (me) { if (me.state === state) return { status: 200, body: { ok: true, call, rev: st.rev } }; me.state = state; }
        else {
            const back = call.units.filter(u => u.id === uid && u.left).pop();   // znovu se připojil
            if (back) { delete back.left; back.state = state; }
            else call.units.push(Object.assign(unitOf(who), { state, at: now }));
        }
        addLog(call, who, state === 'onscene' ? 'Na místě' : 'Reaguje, na cestě');
    } else if (action === 'leave') {
        if (!me) return { status: 200, body: { ok: true, call, rev: st.rev } };
        me.left = now;
        addLog(call, who, 'Odpojil se od hlášení');
    } else if (action === 'note') {
        const t = dTxt(b.text, 300);
        if (!t) return { status: 400, body: { error: 'empty' } };
        addLog(call, who, t);
        // jen záznam do průběhu, zpráva v Discordu se neupravuje
        await saveDispatch(env, st);
        return { status: 200, body: { ok: true, call, rev: st.rev } };
    } else if (action === 'locate') {
        if (!(me || (uid && call.by.id === uid) || isCommand)) return { status: 403, body: { error: 'forbidden' } };
        call.loc = cleanLoc(b);
        if (map) { call.map = true; sendMap = map; }
        addLog(call, who, 'Lokalita upřesněna' + (call.loc.text ? ': ' + call.loc.text : ''));
    } else if (action === 'close') {
        if (!(me || (uid && call.by.id === uid) || isCommand)) return { status: 403, body: { error: 'forbidden' } };
        call.status = 'closed'; call.closedAt = now; call.closedBy = dTxt(String(who.u || ''), 60);
        call.units.forEach(u => { if (!u.left) u.left = now; });
        addLog(call, who, 'Hlášení ukončeno' + (dTxt(b.text, 200) ? ': ' + dTxt(b.text, 200) : ''));
    } else {
        return { status: 400, body: { error: 'bad_action' } };
    }
    await saveDispatch(env, st);
    const upd = dispatchDiscord(env, call, sendMap);
    if (ctx && ctx.waitUntil) ctx.waitUntil(upd); else await upd;
    return { status: 200, body: { ok: true, call, rev: st.rev } };
}

async function handleDispatch(request, url, env, ctx) {
    // Herní server (FiveM apod.): bez prohlížeče, ověření sdíleným klíčem
    if (url.pathname === '/dispatch/game') {
        if (request.method !== 'POST') return new Response(null, { status: 405 });
        const key = request.headers.get('X-Dispatch-Key') || '';
        const keyHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(key)))).map(b => b.toString(16).padStart(2, '0')).join('');
        const okKey = key.length >= 16 && (key === env.DISPATCH_KEY || keyHash === GAME_KEY_SHA256);
        if (!okKey) return new Response('Forbidden', { status: 403 });
        if (!env.ROSTER) return new Response('no_storage', { status: 500 });
        let b; try { b = JSON.parse(await request.text()); } catch (_) { return new Response('bad_json', { status: 400 }); }
        const who = { id: /^\d{5,25}$/.test(String(b.discord || '')) ? String(b.discord) : '', u: dTxt(b.name, 60) || 'Neznámý příslušník', r: dTxt(b.rank, 40) };
        const loc = { text: dTxt(b.street, 120), x: dNum(b.x), y: dNum(b.y) };
        const res = await dispatchAction(env, who, { action: b.action === 'call' ? 'create' : 'panic', title: b.title, detail: b.detail, prio: b.prio, loc }, ctx, false);
        return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    }
    const g = await gate(request, env);
    if (g.res) return g.res;
    const { origin, who } = g;
    if (request.method === 'GET') {
        const st = await loadDispatch(env);
        return json(200, origin, { calls: st.calls, rev: st.rev || 0, me: String(who.id || ''), command: who.c === 1 });
    }
    if (request.method !== 'POST') return reply(405, origin);
    const raw = await request.text();
    if (raw.length > DISPATCH_MAP_MAX * 1.4 + 10_000) return json(413, origin, { error: 'too_large' });
    let b; try { b = JSON.parse(raw); } catch (_) { return json(400, origin, { error: 'bad_json' }); }
    if (env.RATE_LIMITER && (b.action === 'create' || b.action === 'note')) {
        const { success } = await env.RATE_LIMITER.limit({ key: String(who.id) + ':dispatch' });
        if (!success) return json(429, origin, { error: 'rate_limited' });
    }
    const res = await dispatchAction(env, who, b || {}, ctx, who.c === 1);
    return json(res.status, origin, res.body);
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (url.pathname === '/interactions') return handleInteraction(request, env, ctx);
        if (url.pathname.startsWith('/submit/')) return handleSubmit(request, url, env);
        if (url.pathname === '/dispatch' || url.pathname === '/dispatch/game') return handleDispatch(request, url, env, ctx);
        if (url.pathname === '/roster') return handleRoster(request, env);
        if (url.pathname === '/leaders') return handleLeaders(request, url, env);
        if (url.pathname === '/claims' || url.pathname === '/claims/decide') return handleClaims(request, url, env);
        if (url.pathname.startsWith('/content/')) return handleContent(request, url, env);
        if (url.pathname === '/img' || url.pathname.startsWith('/img/')) return handleImage(request, url, env);
        if (['/divhooks', '/apply', '/division/manage'].includes(url.pathname)) return handleRecruit(request, url, env);
        if (url.pathname === '/apps' || url.pathname === '/apps/decide') return handleApps(request, url, env);
        if (['/members', '/announce', '/dm'].includes(url.pathname)) return handleMessaging(request, url, env);
        if (url.pathname === '/' && request.method === 'GET') return handleLogin(url, env);
        return new Response('Not found', { status: 404 });
    },
};
