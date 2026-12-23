/**
 * LSPD — Cloudflare Worker (sast-auth): přihlášení přes Discord + bezpečné odesílání formulářů.
 *
 * 1) Přihlášení (GET /?code=...): ověří člena na Discord serveru a roli LSPD, zjistí hodnost
 *    a vrátí na web PODEPSANOU propustku (token) platnou 12 hodin.
 * 2) Formuláře (POST /submit/<patrol|complaint|recruit>): drží webhooky v tajných
 *    proměnných. Patrol vyžaduje platnou propustku příslušníka; stížnost je veřejná.
 *
 * TAJNÉ ÚDAJE se nastavují v Cloudflare (Settings → Variables and Secrets → Secret), NIKDY v kódu:
 *   CLIENT_SECRET, BOT_TOKEN, SESSION_SECRET (náhodný řetězec, např. `openssl rand -hex 32`),
 *   WEBHOOK_PATROL, WEBHOOK_COMPLAINT, WEBHOOK_RECRUIT (náborové přihlášky),
 *   WEBHOOK_OOC a WEBHOOK_IC (oznámení; bez nich je do kanálu píše bot)
 * Proměnné (nejsou tajné): ALLOWED_ORIGINS, volitelně GUILD_ID (AVATAR_URL se už nepoužívá, logo je LOGO_URL)
 *
 * 3) Oznámení a soukromé zprávy (jen Captain a výš): GET /members, POST /announce, POST /dm.
 * 4) Roster (GET /roster pro příslušníky, POST /roster jen Captain a výš) — KV binding ROSTER.
 */

// Veřejná nastavení (identifikátory, žádná tajemství)
const CLIENT_ID = "1579503372019699865";
const REQUIRED_ROLE_ID = "1512901258489499836";   // role pro vstup do interní části webu
// Kanály pro oznámení (Captain a výš): OOC a IC
const ANNOUNCE_CHANNELS = { ooc: "1512901260309692564", ic: "1512901260767006827" };
// Discord server LSPD (Los Santos Police Department I Storm RP). Jiný server lze nastavit proměnnou GUILD_ID.
const HOME_GUILD = "1512901258489499829";
let GUILD_ID = "";
let guildError = "";   // proč se server nenašel (kód chyby pro login.html)
async function resolveGuild(env) {
    if (GUILD_ID) return GUILD_ID;
    const id = env.GUILD_ID && /^\d+$/.test(env.GUILD_ID) ? env.GUILD_ID : HOME_GUILD;
    const headers = { Authorization: `Bot ${env.BOT_TOKEN}` };
    guildError = '';
    const r = await fetch(`https://discord.com/api/guilds/${id}/roles`, { headers });
    if (!r.ok) { guildError = r.status === 401 ? 'bot_token' : r.status === 403 || r.status === 404 ? 'bot_no_server' : 'discord_down'; return ''; }
    const roles = await r.json();
    if (roles.some(x => x.id === REQUIRED_ROLE_ID)) return (GUILD_ID = id);
    guildError = 'bot_role';
    // Přehled rolí a kanálů pro nastavení (jen do KV, web ho nikde neukazuje)
    if (env.ROSTER) {
        const cr = await fetch(`https://discord.com/api/guilds/${id}/channels`, { headers });
        const channels = cr.ok ? (await cr.json()).map(c => ({ id: c.id, name: c.name, type: c.type })) : [];
        await env.ROSTER.put('diag:discord', JSON.stringify({ id, at: new Date().toISOString(), roles: roles.map(x => ({ id: x.id, name: x.name, pos: x.position, managed: x.managed, perms: x.permissions })), channels }), { expirationTtl: 86400 });
    }
    return '';
}
const WORKER_URL = "https://sast-auth.ajvyk1976.workers.dev";
const SITE_URL = "https://lspd.page.gd";   // adresa webu LSPD
// Další adresy, na které se smí po přihlášení vrátit propustka (login.html pošle svou adresu ve "state").
const LOGIN_SITES = [SITE_URL, "https://lssd.site"];
// LSPD odznak pro Discord (avatar webhooku, ikony a náhled ve zprávách). Nový název souboru,
// aby Discord nepoužil starou uloženou kopii loga.
const LOGO_URL = "https://raw.githubusercontent.com/reel5421/SanAndreasStateTroopers/main/lspd-logo.png";
/* Přejmenování LSSD -> LSPD v dříve uložených datech (roster, obsah stránek, novinky, divize). Provádí se při čtení,
   uložená data se tím nemění; po dalším uložení na webu už obsahují nové názvy. */
const RENAMES = [
    [/Los Santos County Sheriff(?:'|’|&#39;)s Department/g, 'Los Santos Police Department'], [/LOS SANTOS COUNTY SHERIFF(?:'|’|&#39;)S DEPARTMENT/g, 'LOS SANTOS POLICE DEPARTMENT'],
    [/Hvězda Los Santos County Sheriff/g, 'Znak Los Santos Police Department'], [/Sheriff, Los Santos County/g, 'Chief of Police, Los Santos Police Department'],
    [/\bLSSD\b/g, 'LSPD'], [/@lssd\.gov/g, '@lspd.gov'], [/logo\.png\?v=[23]/g, 'logo.png?v=4'],
    [/\bunder ?sheriff\b/gi, 'Assistant Chief'], [/\bassistant sheriff\b/gi, 'Deputy Chief'], [/\bdeputy sheriff\b/gi, 'Police Officer'], [/\bDeputy Trainee\b/g, 'Trainee'],
    [/\bsheriff\b/gi, 'Chief of Police'],
    [/([Šš])erifsk(?:ý|ého|ému|ým|ém) úřad(u|em)?/g, (_, c, e) => (c === 'Š' ? 'P' : 'p') + ({ u: 'olicejního sboru', em: 'olicejním sborem' }[e] || 'olicejní sbor')],
    [/okres Los Santos/g, 'město Los Santos'], [/okresu Los Santos/g, 'města Los Santos'], [/okrese Los Santos/g, 'městě Los Santos'],
    [/Stanice šerifa/g, 'Policejní stanice'], [/stanice šerifa/g, 'policejní stanice'], [/stanici šerifa/g, 'policejní stanici'],
    [/\bDeputies\b/g, 'Policisté'], [/\bdeputies\b/g, 'policisté'], [/\bdeputyho\b/g, 'policisty'], [/\bdeputy\b/g, 'policista'],
    // Zrušené formuláře (booking, dopravní přestupky) v dříve uloženém SOP
    [/a vyplňte booking \(viz kapitola 7\)/g, 'a zatčení uveďte v zápisu patroly (viz kapitola 7)'],
    [/\s*<div class="code-item"><strong>(?:Booking|Traffic Incident):<\/strong>[^<]*<\/div>/g, ''],
    // Hodnosti LSSD -> hodnosti na Discordu LSPD Storm RP (jen víceslovné názvy, které nejde splést s běžným textem)
    [/Police Officer Master FTO/g, 'Police Officer III+I'], [/Police Officer Bonus II\b/g, 'Police Officer III'], [/Police Officer Bonus I\b/g, 'Police Officer II'],
    [/, Division Chief\b/g, ''], [/\bArea Commander\b/g, 'Commander'],
    [/hvězdu šerifa/g, 'policejní odznak'], [/Hvězda šerifa/g, 'Policejní odznak'],
];
const RENAMED_AT = '2026-12-24T00:00:00.000Z';   // co se uložilo později, je už LSPD a nepřepisuje se
const readStored = (st) => (!st ? null : st.meta && st.meta.at >= RENAMED_AT ? st.data : rebrand(st.data));
const rebrand = (v) => {
    if (typeof v === 'string') return RENAMES.reduce((t, [a, b]) => t.replace(a, b), v);
    if (Array.isArray(v)) return v.map(rebrand);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'claimMin' ? x : rebrand(x)]));
    return v;
};
const newLogo = (u) => /\/logo\.png(\?.*)?$/.test(u) ? LOGO_URL : u;   // staré odkazy na logo -> LSPD odznak
/* ---------- Jednotný vzhled všech zpráv na Discord ---------- */
const AGENCY = "LOS SANTOS POLICE DEPARTMENT";
const C = { GOLD: 0xB8963A, GREEN: 0x2F7D52, RED: 0xB42318, SLATE: 0x5B6B61 };
const OLD_COLORS = new Set([0x1E3A8A, 0x0A1F3C, 0xC59B27]);
// Doplní hlavičku s logem, náhled, patičku a barvu. Volá se na každou zprávu, i na ty z formulářů.
function brand(e, footerText) {
    e.author = { name: AGENCY, icon_url: LOGO_URL };
    e.thumbnail = { url: LOGO_URL };
    if (!Number.isInteger(e.color) || OLD_COLORS.has(e.color)) e.color = C.GOLD;
    const base = footerText || (e.footer && e.footer.text) || 'Pouze pro služební použití';
    e.footer = { text: String(base).slice(0, 2000), icon_url: LOGO_URL };
    if (!e.timestamp) e.timestamp = new Date().toISOString();
    return e;
}
// Sjednocení textů ze starších formulářů: "SEKCE A — ZADRŽENÁ OSOBA" -> "Zadržená osoba", delší texty jako citace
const isCaps = (t) => /[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]/.test(t) && t === t.toUpperCase();
const sentence = (t) => { t = String(t).trim(); if (!isCaps(t)) return t; const l = t.toLocaleLowerCase('cs'); return l.charAt(0).toLocaleUpperCase('cs') + l.slice(1); };
function tidy(e) {
    if (e.title) e.title = sentence(e.title).slice(0, 256);
    if (e.description) e.description = e.description.split('\n').filter(l => !/^[━─\-=_]{6,}$/.test(l.trim()) && !/^\*\*Vyhotoveno:?\*\*/.test(l.trim()))
        .map(l => l.replace(/^\*\*(Formulář|Číslo záznamu):\*\*\s*/, '**$1**  ')).join('\n').trim();
    (e.fields || []).forEach(f => {
        if (f.name !== '\u200b') f.name = sentence(f.name.replace(/^SEKCE\s+[A-Z]\s*[—–-]\s*/i, '')).slice(0, 256);
        if (!f.inline && f.value && f.value !== '—' && !f.value.includes('**') && !f.value.startsWith('>'))
            f.value = f.value.split('\n').map(l => '> ' + l).join('\n').slice(0, 1024);
    });
    return e;
}
const docNo = (code) => 'LSPD-' + code + '-' + Math.floor(100000 + Math.random() * 900000);

const TOKEN_TTL_SECONDS = 12 * 60 * 60;

const FORMS = {
    patrol:    { secret: 'WEBHOOK_PATROL',    username: 'LSPD Patrol Records',   auth: true },
    complaint: { secret: 'WEBHOOK_COMPLAINT', username: 'LSPD Internal Affairs', auth: false },
    // náborová přihláška: stačí přihlášení přes Discord (uchazeč ještě není příslušník), 1 přihláška za 24 h
    recruit:   { secret: 'WEBHOOK_RECRUIT',   username: 'LSPD Recruitment',      auth: 'login', cooldown: 24 * 3600 },
};

// Hodnosti Captain a výš smí posílat oznámení a soukromé zprávy
// Velitelské hodnosti (Captain a výš). Role musí mít přesně název hodnosti, např. "Captain" nebo "LSPD | Captain";
// role jako "Police Officer" nebo "K-9 Commander" velitelská práva nedávají.
const isCommandRole = (name) => rankLevel(name) >= RANK_ORDER.indexOf('captain');   // Captain, Commander, Deputy Chief, Assistant Chief, Chief of Police
// Role, které nejsou hodnost (nepočítají se do hodnosti na webu)
const IGNORE_RE = /^$|on duty|high command|a-team|government officials/i;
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
/** Ověří propustku a obnoví práva (příslušník / velení) podle aktuálních rolí na Discordu.
    Když někomu role seberete, přijde o přístup do minuty, ne až po vypršení propustky (12 h). */
let ENV = null;
const LIVE = new Map();   // id -> { at, a, c }
async function verifyToken(token, secret) {
    const p = await verifyTokenRaw(token, secret);
    if (!p || !ENV || !ENV.BOT_TOKEN || !/^\d{5,25}$/.test(String(p.id || ''))) return p;
    const hit = LIVE.get(p.id);
    if (hit && Date.now() - hit.at < 60_000) { p.a = hit.a; p.c = hit.c; return p; }
    try {
        if (!(await resolveGuild(ENV))) return p;
        const r = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/members/${p.id}`, { headers: { Authorization: `Bot ${ENV.BOT_TOKEN}` } });
        let a = 0, c = 0;
        if (r.ok) {
            const m = await r.json();
            const roles = Array.isArray(m.roles) ? m.roles : [];
            a = roles.includes(REQUIRED_ROLE_ID) ? 1 : 0;
            if (a) {
                const rr = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/roles`, { headers: { Authorization: `Bot ${ENV.BOT_TOKEN}` } });
                if (!rr.ok) return p;
                c = (await rr.json()).some(x => roles.includes(x.id) && isCommandRole(x.name)) ? 1 : 0;
            }
        } else if (r.status !== 404) return p;   // Discord nedostupný: platí propustka
        LIVE.set(p.id, { at: Date.now(), a, c });
        p.a = a; p.c = c;
    } catch (_) { }
    return p;
}
async function verifyTokenRaw(token, secret) {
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
    const state = url.searchParams.get('state');
    const site = LOGIN_SITES.includes(state) ? state : SITE_URL;
    const fail = (code) => Response.redirect(`${site}/login.html?error=${code}`, 302);
    const code = url.searchParams.get('code');
    if (!code) return fail('no_code');
    if (!env.CLIENT_SECRET || !env.SESSION_SECRET || !env.BOT_TOKEN) return fail('server_config');
    if (!(await resolveGuild(env))) return fail(guildError || 'server_config');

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
        rank = 'Příslušník LSPD';
        try {
            const rolesRes = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/roles`, {
                headers: { Authorization: `Bot ${env.BOT_TOKEN}` },
            });
            if (rolesRes.ok) {
                const all = await rolesRes.json();
                const mine = all
                    .filter(r => member.roles.includes(r.id) && r.id !== REQUIRED_ROLE_ID && r.name !== '@everyone' && !IGNORE_RE.test(r.name.replace(/[-=*|\u2010-\u2015\u2500-\u257F_\s]/g, '').length ? r.name.trim() : ''))
                    .sort((a, b) => b.position - a.position);
                const rr = mine.find(r => rankKey(r.name));
                if (rr) rank = roleTitle(rr.name); else if (mine.length) rank = roleTitle(mine[0].name) || rank;
                isCommand = mine.some(r => isCommandRole(r.name));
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

    return Response.redirect(`${site}/index.html?auth=ok&token=${encodeURIComponent(token)}`, 302);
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
        if (httpsUrl(e.author.icon_url)) out.author.icon_url = newLogo(e.author.icon_url);
    }
    if (e.footer && str(e.footer.text, 1800)) {
        out.footer = { text: str(e.footer.text, 1800) };
        if (httpsUrl(e.footer.icon_url)) out.footer.icon_url = newLogo(e.footer.icon_url);
    }
    if (e.thumbnail && httpsUrl(e.thumbnail.url)) out.thumbnail = { url: newLogo(e.thumbnail.url) };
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
    const allowed = `${env.ALLOWED_ORIGINS || ''},${LOGIN_SITES.join(',')}`.split(',').map(s => s.trim()).filter(Boolean);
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
        if (form.auth !== 'login' && who.a !== 1) return reply(403, origin, 'Forbidden');
    }
    if (form.cooldown && who && env.ROSTER) {
        const last = await env.ROSTER.get(`cooldown:${m[1]}:${who.id}`);
        if (last) return reply(429, origin, 'already_sent');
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

    tidy(embed);
    // Ověřený odesílatel se zapíše do zprávy. Z formuláře ho podvrhnout nejde.
    let footer = (embed.footer && embed.footer.text) || 'Pouze pro služební použití';
    if (who) {
        if (form.auth === 'login') {
            embed.fields.splice(0, 0, { name: 'Discord účet', value: `<@${String(who.id).replace(/\D/g, '')}>  ·  ${String(who.u).slice(0, 60)}`, inline: false });
            embed.fields = embed.fields.slice(0, 25);
        } else footer += `  ·  Odeslal: ${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})`;
    }
    brand(embed, footer);

    const payload = { username: form.username, allowed_mentions: { parse: [] }, embeds: [embed] };
    payload.avatar_url = LOGO_URL;

    let res;
    try {
        res = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    } catch (_) { return reply(502, origin, 'Upstream error'); }
    if (res.ok && form.cooldown && who && env.ROSTER) await env.ROSTER.put(`cooldown:${m[1]}:${who.id}`, '1', { expirationTtl: form.cooldown });
    return res.ok ? reply(204, origin) : reply(502, origin, 'Upstream error');
}

/* ---------- Oznámení a soukromé zprávy (jen Captain a výš) ---------- */
const json = (status, origin, obj) => new Response(JSON.stringify(obj), { status, headers: { ...(origin ? cors(origin) : {}), 'Content-Type': 'application/json' } });
const botHeaders = (env) => ({ Authorization: `Bot ${env.BOT_TOKEN}`, 'Content-Type': 'application/json' });

function officialEmbed(kind, text, who, env) {
    const dm = kind === 'dm';
    const no = docNo(dm ? 'PZ' : 'OZN');
    const now = Math.floor(Date.now() / 1000);
    return brand({
        title: dm ? 'Služební sdělení' : 'Oznámení',
        description: text,
        color: C.GOLD,
        fields: [
            { name: 'Od', value: `${String(who.r).slice(0, 40)} ${String(who.u).slice(0, 60)}`.trim(), inline: true },
            { name: 'Datum', value: `<t:${now}:f>`, inline: true },
            { name: 'Číslo dokumentu', value: '`' + no + '`', inline: true },
        ],
    }, dm ? 'Důvěrné  ·  Určeno pouze adresátovi' : 'Oficiální oznámení  ·  Los Santos Police Department');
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
    const allowed = `${env.ALLOWED_ORIGINS || ''},${LOGIN_SITES.join(',')}`.split(',').map(s => s.trim()).filter(Boolean);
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
            const hook = channel === ANNOUNCE_CHANNELS.ic ? env.WEBHOOK_IC : env.WEBHOOK_OOC;
            const r = await fetch(hook || `https://discord.com/api/channels/${channel}/messages`, {
                method: 'POST', headers: hook ? { 'Content-Type': 'application/json' } : botHeaders(env),
                body: JSON.stringify({ ...(hook ? { username: 'Los Santos Police Department', avatar_url: LOGO_URL } : {}), content: '@everyone', allowed_mentions: { parse: ['everyone'] }, embeds: [officialEmbed('announce', text, who, env)] }),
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
            if (!person) { results.push({ id, ok: false, error: 'not_member' }); continue; }   // jen členové LSPD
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
// Roster nového serveru. Starý roster LSSD zůstává uložený pod klíčem "roster".
const ROSTER_KEY = 'roster:lspd';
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
                role: rs(r.role, 80), phone: rs(r.phone, 30), birth: rs(r.birth, 30),
                joined: rs(r.joined, 30), promoted: rs(r.promoted, 30), strikes: rs(r.strikes, 10), info: rs(r.info, ROSTER_LIMITS.info),
            };
        });
        total += rows.length;
        return { title: rs(sec && sec.title, 60), rows };
    });
    if (total > ROSTER_LIMITS.rows) return null;
    return { certs, sections };
}

async function discordRoster(env) {
    if (!(await resolveGuild(env))) throw new Error('no_guild');
    const rr = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/roles`, { headers: botHeaders(env) });
    if (!rr.ok) throw new Error('roles');
    const rankRoles = (await rr.json()).filter(r => r.id !== REQUIRED_ROLE_ID && rankKey(r.name) && !IGNORE_RE.test(r.name))
        .sort((a, b) => b.position - a.position);
    const clean = (n) => String(n).replace(/[-=*|]/g, ' ').replace(/\s+/g, ' ').trim();
    const members = [];
    let after = '0';
    for (let i = 0; i < 5; i++) {
        const r = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/members?limit=1000&after=${after}`, { headers: botHeaders(env) });
        if (!r.ok) throw new Error('members');
        const page = await r.json();
        for (const m of page) {
            if (!m.user || m.user.bot || !Array.isArray(m.roles) || !m.roles.includes(REQUIRED_ROLE_ID)) continue;
            const rank = rankRoles.find(x => m.roles.includes(x.id));
            members.push({ id: m.user.id, username: m.user.username, nick: m.nick || m.user.global_name || m.user.username, rank: rank ? rankName(rank.name) : '' });
        }
        if (page.length < 1000) break;
        after = page[page.length - 1].user.id;
    }
    const used = new Set(members.map(m => m.rank));
    return { ranks: RANK_NAMES.slice().reverse().filter(n => used.has(n)), members };
}

async function handleRoster(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = `${env.ALLOWED_ORIGINS || ''},${LOGIN_SITES.join(',')}`.split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    if (request.method === 'OPTIONS') return originOk ? reply(204, origin) : reply(403, null);
    if (!originOk) return reply(403, null, 'Forbidden');
    if (!env.ROSTER) return json(500, origin, { error: 'no_storage' });

    const header = request.headers.get('Authorization') || '';
    const who = await verifyToken(header.replace(/^Bearer\s+/i, ''), env.SESSION_SECRET);
    if (!who) return json(401, origin, { error: 'unauthorized' });
    if (who.a !== 1) return json(403, origin, { error: 'forbidden' });

    // GET /roster?discord=1 — příslušníci a jejich hodnosti přímo z Discordu (pro synchronizaci rosteru, Captain a výš)
    if (request.method === 'GET' && new URL(request.url).searchParams.get('discord') === '1') {
        if (who.c !== 1) return json(403, origin, { error: 'forbidden' });
        try { return json(200, origin, await discordRoster(env)); }
        catch (_) { return json(502, origin, { error: 'discord_failed' }); }
    }
    // POST /roster?apply=1 — bot nastaví na Discordu role a přezdívky podle uloženého rosteru (Captain a výš, po dávkách)
    if (request.method === 'POST' && new URL(request.url).searchParams.get('apply') === '1') {
        if (who.c !== 1) return json(403, origin, { error: 'forbidden' });
        let body = {};
        try { body = JSON.parse(await request.text() || '{}'); } catch (_) { }
        try { return json(200, origin, await applyRosterToDiscord(env, Math.max(0, parseInt(body.offset, 10) || 0), who)); }
        catch (e) { return json(502, origin, { error: 'discord_failed', detail: String(e.message || e).slice(0, 80) }); }
    }
    if (request.method === 'GET') {
        const stored = await env.ROSTER.get(ROSTER_KEY, 'json');
        return json(200, origin, { roster: readStored(stored), meta: stored ? stored.meta : null, canEdit: who.c === 1 });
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

    const prev = await env.ROSTER.get(ROSTER_KEY);
    if (prev) await env.ROSTER.put(ROSTER_KEY + ':prev', prev);
    const meta = { by: `${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})`, at: new Date().toISOString() };
    await env.ROSTER.put(ROSTER_KEY, JSON.stringify({ data, meta }));
    return json(200, origin, { ok: true, meta });
}

/* ---------- Bot: role a přezdívky na Discordu podle rosteru ---------- */
// Každý v rosteru dostane roli pro web (REQUIRED_ROLE_ID) a roli své hodnosti, ostatní hodnostní role ztratí.
// Přezdívka: "John-3 / Michael Denver / 7007", při nedostatku místa (32 znaků) bez odznaku. Zpracovává se po dávkách kvůli limitům Cloudflare a Discordu.
const APPLY_BATCH = 15;
const UNKNOWN_NICK = 'Neznámý příslušník';
function rosterNick(r) {
    const cs = String(r.callsign || '').replace(/\s*-\s*/, '-').trim(), bd = String(r.badge || '').trim();
    // Jméno bez volacího znaku a odznaku (kdyby je tam někdo zapsal), aby se v přezdívce neopakovaly
    let name = String(r.name || '').replace(/^\s*(?:[CT]|Staff|Charles|Nora|William|John|Lincoln)\s*-?\s*\d+\s*[\/|]\s*/i, '').replace(/\s*[\/|]\s*\d*\s*$/, '').replace(/\s+/g, ' ').trim();
    const full = [cs, name, bd].filter(Boolean).join(' / ');
    if (full.length <= 32) return full;
    const room = 32 - (cs ? cs.length + 3 : 0);
    if (name.length > room) name = name.slice(0, room - 1).trim() + '.';
    return [cs, name].filter(Boolean).join(' / ');
}
async function applyRosterToDiscord(env, offset, who) {
    if (!(await resolveGuild(env))) throw new Error('no_guild');
    const stored = await env.ROSTER.get(ROSTER_KEY, 'json');
    const rows = [];
    for (const sec of (stored && stored.data && stored.data.sections) || []) for (const r of sec.rows || []) if (r && (r.discord || r.name)) rows.push(r);
    // Prázdný roster by všem na serveru přepsal přezdívku na "Neznámý příslušník"
    if (!rows.length) throw new Error('empty_roster');
    const rr = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/roles`, { headers: botHeaders(env) });
    if (!rr.ok) throw new Error('roles ' + rr.status);
    const roles = await rr.json();
    const rankRoles = roles.filter(r => r.id !== REQUIRED_ROLE_ID && !r.managed && rankKey(r.name) && !IGNORE_RE.test(r.name)).sort((a, b) => b.position - a.position);
    const rankIds = new Set(rankRoles.map(r => r.id));
    const byKey = {};
    for (const r of rankRoles) { byKey[rankKey(r.name)] = r.id; }
    const members = new Map();
    let after = '0';
    for (let i = 0; i < 5; i++) {
        const r = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/members?limit=1000&after=${after}`, { headers: botHeaders(env) });
        if (!r.ok) throw new Error('members ' + r.status);
        const page = await r.json();
        for (const m of page) {
            if (!m.user || m.user.bot) continue;
            members.set('id:' + m.user.id, m);
            members.set('u:' + m.user.username.toLowerCase(), m);
        }
        if (page.length < 1000) break;
        after = page[page.length - 1].user.id;
    }
    // Kdo má roli LSPD, ale v rosteru není, dostane přezdívku "Neznámý příslušník"
    const findM = (row) => { const d = String(row.discord || '').trim().replace(/^@/, '').toLowerCase(); return members.get('id:' + d) || members.get('u:' + d); };
    // Kdo z rosteru na Discordu není, toho bot z rosteru odebere (jen v prvním kroku, s zálohou roster:prev)
    const removed = [];
    if (!offset && members.size > 20 && stored && stored.data) {
        for (const sec of stored.data.sections || []) {
            const keep = [];
            for (const r of sec.rows || []) {
                if (r && (r.discord || r.name) && !findM(r)) removed.push(r.name || r.discord); else keep.push(r);
            }
            sec.rows = keep;
        }
        if (removed.length) {
            const prev = await env.ROSTER.get(ROSTER_KEY);
            if (prev) await env.ROSTER.put(ROSTER_KEY + ':prev', prev);
            const meta = { by: who ? `${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})` : 'bot', at: new Date().toISOString() };
            await env.ROSTER.put(ROSTER_KEY, JSON.stringify({ data: stored.data, meta }));
            for (let i = rows.length - 1; i >= 0; i--) if (!findM(rows[i])) rows.splice(i, 1);
        }
    }
    const inRoster = new Set(rows.map(findM).filter(Boolean).map(m => m.user.id));
    const extras = [...new Set([...members.values()])].filter(m => !inRoster.has(m.user.id) && m.roles.includes(REQUIRED_ROLE_ID)).sort((a, b) => (a.user.id < b.user.id ? -1 : 1));
    const jobs = rows.map(r => ({ row: r })).concat(extras.map(m => ({ m })));
    const out = { total: jobs.length, next: null, removed, changed: [], unchanged: 0, notFound: [], failed: [], noRole: [], unknown: 0 };
    const end = Math.min(jobs.length, offset + APPLY_BATCH);
    for (let i = offset; i < end; i++) {
        const job = jobs[i];
        if (job.m) {
            const m = job.m, label = m.nick || m.user.global_name || m.user.username;
            if (m.nick === UNKNOWN_NICK) { out.unchanged++; continue; }
            const res = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/members/${m.user.id}`, { method: 'PATCH', headers: { ...botHeaders(env), 'X-Audit-Log-Reason': 'LSPD roster' }, body: JSON.stringify({ nick: UNKNOWN_NICK }) });
            if (res.status === 429) { const j = await res.json().catch(() => ({})); out.next = i; out.retryAfter = Math.min(30, Math.ceil(Number(j.retry_after) || 5)); return out; }
            if (res.ok) { out.changed.push(label); out.unknown++; } else out.failed.push(label + ' (přezdívka)');
            continue;
        }
        const row = job.row;
        const label = row.name || row.discord;
        const m = findM(row);
        if (!m) { out.notFound.push(label); continue; }
        const key = rankKey(row.rank);
        const want = new Set(m.roles.filter(id => !rankIds.has(id)));
        want.add(REQUIRED_ROLE_ID);
        if (key) { const has = rankRoles.find(x => rankKey(x.name) === key && m.roles.includes(x.id)); if (has) want.add(has.id); else if (byKey[key]) want.add(byKey[key]); else if (!out.noRole.includes(row.rank)) out.noRole.push(row.rank); }
        const nick = rosterNick(row);
        const sameRoles = want.size === m.roles.length && m.roles.every(id => want.has(id));
        const sameNick = !nick || (m.nick || '') === nick;
        if (sameRoles && sameNick) { out.unchanged++; continue; }
        const patch = {};
        if (!sameRoles) patch.roles = [...want];
        if (!sameNick) patch.nick = nick;
        let res = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/members/${m.user.id}`, { method: 'PATCH', headers: { ...botHeaders(env), 'X-Audit-Log-Reason': 'LSPD roster' }, body: JSON.stringify(patch) });
        if (res.status === 429) {
            const j = await res.json().catch(() => ({}));
            out.next = i; out.retryAfter = Math.min(30, Math.ceil(Number(j.retry_after) || 5));
            return out;
        }
        // Majiteli serveru ani lidem s vyšší rolí než bot nejde změnit přezdívka: zkusit aspoň role
        if (res.status === 403 && patch.nick && patch.roles) {
            res = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/members/${m.user.id}`, { method: 'PATCH', headers: botHeaders(env), body: JSON.stringify({ roles: patch.roles }) });
            if (res.ok) { out.changed.push(label); out.failed.push(label + ' (přezdívka)'); continue; }
        }
        if (res.ok) out.changed.push(label); else out.failed.push(label + (res.status === 403 ? ' (bot nemá oprávnění)' : ' (' + res.status + ')'));
    }
    if (end < jobs.length) out.next = end;
    return out;
}

/* ---------- Přehled vedení a kontaktů z rosteru (Chief of Police až Captain, s ?contacts=1 i Lieutenant a Sergeant) ---------- */

async function handleLeaders(request, url, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = `${env.ALLOWED_ORIGINS || ''},${LOGIN_SITES.join(',')}`.split(',').map(s => s.trim()).filter(Boolean);
    const cors0 = allowed.includes(origin) ? cors(origin) : {};
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors0 });
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: cors0 });
    const contacts = url.searchParams.get('contacts') === '1';
    // Discord kontakty jen pro přihlášené (platná propustka z webu)
    const header = request.headers.get('Authorization') || '';
    const who = contacts ? await verifyToken(header.replace(/^Bearer\s+/i, ''), env.SESSION_SECRET) : null;
    const minLevel = RANK_ORDER.indexOf(contacts ? 'sergeant' : 'captain');
    const stored = env.ROSTER ? await env.ROSTER.get(ROSTER_KEY, 'json') : null;
    const leaders = [];
    if (stored && stored.data && Array.isArray(stored.data.sections)) {
        for (const sec of stored.data.sections) for (const r of (sec.rows || [])) {
            const rank = rankName(String(r.rank || '').trim());
            if (!r.name || rankLevel(rank) < minLevel) continue;
            const funcs = rankKey(rank) === 'captain' ? [r.shift, r.role].map(x => String(x || '').trim()).filter(Boolean) : [];
            const item = { rank, name: String(r.name).trim(), funcs };
            if (who && r.discord) item.discord = String(r.discord).trim();
            leaders.push(item);
        }
    }
    return new Response(JSON.stringify({ leaders }), { status: 200, headers: { ...cors0, 'Content-Type': 'application/json', 'Cache-Control': who ? 'private, no-store' : 'public, max-age=60' } });
}

/* ---------- Zabrání a založení divize: dotazník, schválení vedením sboru (Captain a výš), správa divize jejím velitelem ---------- */
// Hodnosti od nejnižší po nejvyšší: vnitřní klíče (z doby LSSD, jsou uložené v datech, neměnit) a zobrazované názvy LSPD
const RANK_ORDER = ['trainee', 'deputy sheriff', 'deputy sheriff bonus i', 'deputy sheriff bonus ii', 'deputy sheriff master fto',
    'sergeant', 'sergeant ii', 'lieutenant', 'captain', 'area commander', 'assistant sheriff', 'undersheriff', 'sheriff'];
const RANK_NAMES = ['Cadet', 'Police Officer I', 'Police Officer II', 'Police Officer III', 'Police Officer III+I',
    'Sergeant I', 'Sergeant II', 'Lieutenant I', 'Captain', 'Commander', 'Deputy Chief of Police', 'Assistant Chief of Police', 'Chief of Police'];
const CLAIMABLE = { AMD: 'sergeant', FW: 'deputy sheriff master fto', 'K-9': 'sergeant', ASB: 'captain' };
// Zkratky a jiné zápisy hodností LSPD (jak bývají v názvech rolí na Discordu)
const RANK_ALIASES = {
    'chief of police': 'sheriff', 'police chief': 'sheriff', 'assistant chief': 'undersheriff', 'asst. chief': 'undersheriff', 'ass. chief': 'undersheriff', 'deputy chief': 'assistant sheriff',
    'police officer': 'deputy sheriff', 'officer': 'deputy sheriff', 'police officer trainee': 'trainee', 'officer trainee': 'trainee',
    'police officer bonus': 'deputy sheriff bonus i', 'police officer bonus i': 'deputy sheriff bonus i', 'police officer bonus ii': 'deputy sheriff bonus ii',
    'police officer master fto': 'deputy sheriff master fto', 'officer master fto': 'deputy sheriff master fto',
    // Role na Discordu Los Santos Police Department I Storm RP
    'cadet': 'trainee', 'police officer i': 'deputy sheriff', 'police officer ii': 'deputy sheriff bonus i', 'police officer iii': 'deputy sheriff bonus ii', 'police officer iii i': 'deputy sheriff master fto',
    'police sergeant i': 'sergeant', 'police sergeant ii': 'sergeant ii', 'sergeant i': 'sergeant', 'police lieutenant': 'lieutenant', 'police lieutenant i': 'lieutenant', 'lieutenant i': 'lieutenant', 'commander': 'area commander', 'police captain': 'captain', 'police commander': 'area commander',
    'deputy chief of police': 'assistant sheriff', 'assistant chief of police': 'undersheriff',
    'deputy trainee': 'trainee', 'deputy sheriff trainee': 'trainee', 'deputy': 'deputy sheriff', 'deputy sheriff bonus': 'deputy sheriff bonus i',
    'master fto': 'deputy sheriff master fto', 'deputy sheriff master': 'deputy sheriff master fto', 'deputy master fto': 'deputy sheriff master fto',
    'sgt': 'sergeant', 'sgt.': 'sergeant', 'ltn': 'lieutenant', 'lt': 'lieutenant', 'lt.': 'lieutenant', 'cpt': 'captain', 'capt': 'captain', 'capt.': 'captain', 'cpt.': 'captain',
    'division chief': 'area commander', 'div. chief': 'area commander', 'div chief': 'area commander',   // hodnost LSSD, u LSPD není
    'asst. sheriff': 'assistant sheriff', 'ass. sheriff': 'assistant sheriff', 'asst sheriff': 'assistant sheriff', 'ass sheriff': 'assistant sheriff', 'under sheriff': 'undersheriff',
};
// Název role / hodnosti -> klíč z RANK_ORDER ('' když to není hodnost). Snese "LSPD | Captain", "[C-1] Captain", "Bonus 2".
const rankKey = (r) => {
    let k = String(r || '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').normalize('NFKD').toLowerCase()
        .replace(/[^a-z0-9. ]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(lssd|lspd) /, '').replace(/\.$/, '')
        .replace(/ 1$/, ' i').replace(/ 2$/, ' ii').replace(/ 3$/, ' iii');
    if (RANK_ORDER.includes(k)) return k;
    return RANK_ALIASES[k] || '';
};
// Název role bez ozdob na začátku: "❚❚│Police Captain" -> "Police Captain"
const roleTitle = (n) => String(n || '').replace(/^[^\p{L}\d]+/u, '').replace(/[│|]+\s*$/, '').trim();
const rankName = (r) => { const k = rankKey(r); return k ? RANK_NAMES[RANK_ORDER.indexOf(k)] : String(r || ''); };
const rankLevel = (r) => RANK_ORDER.indexOf(rankKey(r));

const DEFAULT_CLAIM_QS = ['Proč chceš vést právě tuto divizi?', 'Jaké máš v této oblasti zkušenosti?', 'Jaké máš plány a cíle pro divizi?', 'Kolik času týdně můžeš divizi věnovat?'];
const CREATE_QS = ['Proč chceš divizi založit a co sboru přinese?', 'Jaká bude náplň a činnost divize?', 'Kolik členů plánuješ a jak je budeš nabírat?', 'Kolik času týdně můžeš divizi věnovat?'];
async function gate(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = `${env.ALLOWED_ORIGINS || ''},${LOGIN_SITES.join(',')}`.split(',').map(s => s.trim()).filter(Boolean);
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
const minRank = (div) => (div.claimMin === 'none' ? 'none' : rankKey(div.claimMin)) || CLAIMABLE[div.code] || '';
function claimEmbed(env, rq) {
    const d = rq.div || {};
    const fields = [
        { name: 'Divize', value: `${d.icon ? d.icon + ' ' : ''}${d.name}${d.code ? ' (' + d.code + ')' : ''}`.slice(0, 1024), inline: true },
        { name: 'Žadatel', value: `${rq.user.name} (${rq.user.rank})${rq.user.id ? ' <@' + rq.user.id + '>' : ''}`.slice(0, 1024), inline: true },
    ];
    if (rq.type === 'create' && d.desc) fields.push({ name: 'Popis divize', value: d.desc.slice(0, 1024) });
    rq.answers.forEach(x => fields.push({ name: x.q.slice(0, 256), value: (x.a || '—').slice(0, 1024) }));
    if (rq.status && rq.status !== 'pending') fields.splice(23, 0, { name: rq.status === 'approved' ? 'Schváleno' : 'Zamítnuto', value: `${rq.decidedBy}${rq.note ? ' — ' + rq.note : ''}`.slice(0, 1024) });
    return brand({
        title: rq.type === 'create' ? 'Žádost o založení divize' : 'Žádost o převzetí divize',
        description: rq.status === 'pending' ? 'Stav: **čeká na schválení vedením úřadu**' : `Stav: **${rq.status === 'approved' ? 'schváleno' : 'zamítnuto'}**`,
        color: rq.status === 'approved' ? C.GREEN : rq.status === 'rejected' ? C.RED : C.GOLD, fields: fields.slice(0, 25),
        timestamp: rq.at,
    }, 'Divize  ·  Žádost ' + rq.rid);
}
const claimButtons = (rq) => [{ type: 1, components: [
    { type: 2, style: 3, label: 'Schválit', custom_id: 'claim:y:' + rq.rid },
    { type: 2, style: 4, label: 'Zamítnout', custom_id: 'claim:n:' + rq.rid },
] }];
async function notifyRequest(env, rq) {
    const ch = await hookChannel(env.WEBHOOK_CLAIMS);
    const posted = await botPost(env, ch, { embeds: [claimEmbed(env, rq)], components: claimButtons(rq) });
    if (posted) { rq.msg = { ch, id: posted.id }; return true; }
    rq.botErr = botPost.err;
    // bot do kanálu nemůže psát: pošle se přes webhook s odkazy na web
    const link = `${SITE_URL}/internaldivision.html`;
    const embed = claimEmbed(env, rq);
    embed.description += `\n[Schválit](${link}#schvalit-${rq.rid})  ·  [Zamítnout](${link}#zamitnout-${rq.rid})`;
    const payload = { username: 'LSPD Divize', allowed_mentions: { parse: [] }, embeds: [embed] };
    payload.avatar_url = LOGO_URL;
    return postHook(env.WEBHOOK_CLAIMS, payload);
}
async function notifyDecision(env, rq, editMessage) {
    const ok = rq.status === 'approved';
    const d = rq.div || {};
    const embed = brand({
        title: ok ? (rq.type === 'create' ? 'Divize založena' : 'Převzetí divize schváleno') : 'Žádost o divizi zamítnuta',
        description: `${rq.user.name} (${rq.user.rank})  ·  ${d.icon ? d.icon + ' ' : ''}${d.name}${d.code ? ' (' + d.code + ')' : ''}`.slice(0, 2000),
        color: ok ? C.GREEN : C.RED,
        fields: rq.note ? [{ name: 'Poznámka vedení', value: rq.note.slice(0, 1024) }] : [],
        timestamp: rq.decidedAt,
    }, `Divize  ·  Rozhodl: ${rq.decidedBy}`);
    const payload = { username: 'LSPD Divize', allowed_mentions: { parse: [] }, embeds: [embed] };
    payload.avatar_url = LOGO_URL;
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
        return json(200, origin, { requests: cmd ? reqs : mine, myLevel: rankLevel(who.r), ranks: RANK_ORDER, rankNames: RANK_NAMES, defaults: CLAIMABLE,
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
    if (body.custom) return json(403, origin, { error: 'create_disabled' });   // zakládání vlastních divizí je vypnuté
    if (false) {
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
const PAGE_KEYS = ['index', 'o-nas', 'historie', 'galerie', 'kontakty', 'sop', 'stanice', 'informace', 'kariera'];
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
            claimMin: x && (x.claimMin === 'none' || rankKey(x.claimMin)) ? (x.claimMin === 'none' ? 'none' : rankKey(x.claimMin)) : '',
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
    const allowed = `${env.ALLOWED_ORIGINS || ''},${LOGIN_SITES.join(',')}`.split(',').map(s => s.trim()).filter(Boolean);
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
        return json(200, origin, { data: readStored(stored), meta: stored ? stored.meta : null, canEdit: !!(who && who.a === 1 && who.c === 1) });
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
    const allowed = `${env.ALLOWED_ORIGINS || ''},${LOGIN_SITES.join(',')}`.split(',').map(s => s.trim()).filter(Boolean);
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
            embed.description = `${embed.description}\n[Přijmout](${link}#prijmout-${app.aid})  ·  [Zamítnout](${link}#odmitnout-${app.aid})`;
            const payload = { username: `LSPD Nábor — ${div.code || div.name}`.slice(0, 80), allowed_mentions: { parse: [] }, embeds: [embed] };
            payload.avatar_url = LOGO_URL;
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
    const done = app.status !== 'pending';
    const fields = app.answers.map(x => ({ name: x.q.slice(0, 256), value: (x.a || '—').slice(0, 1024) })).slice(0, 24);
    if (done) fields.push({ name: app.status === 'approved' ? 'Přijato' : 'Zamítnuto', value: `${app.decidedBy}${app.note ? ' — ' + app.note : ''}`.slice(0, 1024) });
    return brand({
        title: `Přihláška do divize  ·  ${app.div.name}`.slice(0, 256),
        description: `**Uchazeč** ${app.user.name} (${app.user.rank})${app.user.id ? '  ·  <@' + app.user.id + '>' : ''}`,
        color: done ? (app.status === 'approved' ? C.GREEN : C.RED) : C.GOLD, fields,
        timestamp: app.at,
    }, `Nábor do divize  ·  ${app.aid}`);
}
const appButtons = (app) => [{ type: 1, components: [
    { type: 2, style: 3, label: 'Přijmout', custom_id: 'app:y:' + app.aid },
    { type: 2, style: 4, label: 'Zamítnout', custom_id: 'app:n:' + app.aid },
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
    const embed = brand({
        title: (ok ? `Přihláška přijata  ·  ${name}` : `Přihláška zamítnuta  ·  ${name}`).slice(0, 256),
        description: ok ? (inv ? 'Vaše přihláška do divize byla přijata. Připojte se prosím na Discord divize přes pozvánku níže.' : 'Vaše přihláška do divize byla přijata. Další pokyny vám pošle velitel divize.')
            : 'Vaše přihláška do divize byla zamítnuta. Děkujeme za projevený zájem.',
        color: ok ? C.GREEN : C.RED, fields,
        timestamp: app.decidedAt,
    }, `Nábor do divize  ·  Rozhodl: ${app.decidedBy}`);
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
                if (isCommandRole(x.name)) { cmd = true; if (!rank) rank = roleTitle(x.name); }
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

export default {
    async fetch(request, env, ctx) {
        ENV = env;
        const url = new URL(request.url);
        if (url.pathname === '/interactions') return handleInteraction(request, env, ctx);
        if (url.pathname.startsWith('/submit/')) return handleSubmit(request, url, env);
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
