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
 *   WEBHOOK_OOC a WEBHOOK_IC (oznámení; bez nich je do kanálu píše bot),
 *   WEBHOOK_LOGS (web logs: všechny změny na webu)
 * Proměnné (nejsou tajné): ALLOWED_ORIGINS, volitelně GUILD_ID (AVATAR_URL se už nepoužívá, logo je LOGO_URL)
 *
 * 3) Oznámení a soukromé zprávy (jen Captain a výš): GET /members, POST /announce, POST /dm.
 * 5) Zapamatované zařízení (POST /session, /session/device, /session/logout) a web logs (GET /logs, POST /logs/deploy).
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
// Posílá ho sám worker (LOGO_PNG na konci souboru), aby repozitář na GitHubu mohl být privátní.
const LOGO_URL = `${WORKER_URL}/lspd-logo.png`;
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
// Web logs vidí jen Chief of Police a tyto Discord účty
const isChiefRole = (name) => rankKey(name) === 'sheriff';
const LOG_VIEWERS = ['780112312132567050', '827527656559476737'];   // druhý je sas.omega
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
const LIVE = new Map();   // id -> { at, a, c, l }
async function verifyToken(token, secret) {
    const p = await verifyTokenRaw(token, secret);
    if (!p || !ENV || !ENV.BOT_TOKEN || !/^\d{5,25}$/.test(String(p.id || ''))) return p;
    const hit = LIVE.get(p.id);
    if (hit && Date.now() - hit.at < 60_000) { p.a = hit.a; p.c = hit.c; p.l = hit.l; return p; }
    try {
        if (!(await resolveGuild(ENV))) return p;
        const r = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/members/${p.id}`, { headers: { Authorization: `Bot ${ENV.BOT_TOKEN}` } });
        let a = 0, c = 0, l = LOG_VIEWERS.includes(p.id) ? 1 : 0;
        if (r.ok) {
            const m = await r.json();
            const roles = Array.isArray(m.roles) ? m.roles : [];
            a = roles.includes(REQUIRED_ROLE_ID) ? 1 : 0;
            if (a) {
                const rr = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/roles`, { headers: { Authorization: `Bot ${ENV.BOT_TOKEN}` } });
                if (!rr.ok) return p;
                const mine = (await rr.json()).filter(x => roles.includes(x.id));
                c = mine.some(x => isCommandRole(x.name)) ? 1 : 0;
                if (mine.some(x => isChiefRole(x.name))) l = 1;
            }
        } else if (r.status !== 404) return p;   // Discord nedostupný: platí propustka
        LIVE.set(p.id, { at: Date.now(), a, c, l });
        p.a = a; p.c = c; p.l = l;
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
// Údaje do propustky podle člena Discord serveru: jméno, hodnost, práva a profilovka
async function memberProfile(member, env) {
    const isOfficer = Array.isArray(member.roles) && member.roles.includes(REQUIRED_ROLE_ID);

    // Nejvyšší hodnost podle rolí na serveru (přes bota) – jen pro příslušníky
    let rank = 'Civilista';
    let isCommand = false, isChief = false;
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
                isChief = mine.some(r => isChiefRole(r.name));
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

    return { u: name, r: rank, a: isOfficer ? 1 : 0, c: isCommand ? 1 : 0, l: isChief || LOG_VIEWERS.includes(String(uid)) ? 1 : 0, av: avatar, id: uid };
}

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

    // li = čas přihlášení přes Discord; jen s čerstvým přihlášením jde zapamatovat zařízení
    const token = await signToken({ ...(await memberProfile(member, env)), li: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS }, env.SESSION_SECRET);

    return Response.redirect(`${site}/index.html?auth=ok&token=${encodeURIComponent(token)}`, 302);
}

/* ---------- Zapamatované zařízení ----------
   Skutečné hardware ID prohlížeč webu nedá. Místo něj má každé zařízení vlastní náhodný klíč (256 bitů), který po přihlášení
   přes Discord zaregistruje. V databázi (KV) je jen jeho otisk, takže z ní klíč zjistit nejde. Jméno, hodnost a práva
   se při každém obnovení načtou znovu z Discordu. */
const DEVICE_TTL = 180 * 24 * 3600;   // prodlužuje se používáním
const LOGIN_FRESH_SECONDS = 10 * 60;
const deviceKey = async (d) => 'device:' + b64u(await crypto.subtle.digest('SHA-256', enc.encode(d)));

async function handleSession(request, url, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = `${env.ALLOWED_ORIGINS || ''},${LOGIN_SITES.join(',')}`.split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    if (request.method === 'OPTIONS') return originOk ? reply(204, origin) : reply(403, null);
    if (!originOk) return reply(403, null, 'Forbidden');
    if (request.method !== 'POST') return reply(405, origin);
    if (!env.ROSTER || !env.SESSION_SECRET || !env.BOT_TOKEN) return json(500, origin, { error: 'not_configured' });
    let body;
    try { body = JSON.parse((await request.text()).slice(0, 2000)); } catch (_) { return json(400, origin, { error: 'bad_json' }); }
    const device = String(body && body.device || '');
    if (!/^[0-9a-f]{64}$/.test(device)) return json(400, origin, { error: 'bad_device' });
    const key = await deviceKey(device);
    const now = Math.floor(Date.now() / 1000);

    // POST /session/logout: zařízení se zapomene
    if (url.pathname === '/session/logout') { await env.ROSTER.delete(key); return json(200, origin, { ok: true }); }

    // POST /session/device: registrace hned po přihlášení přes Discord
    if (url.pathname === '/session/device') {
        const who = await verifyTokenRaw((request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''), env.SESSION_SECRET);
        if (!who || !who.id || !who.li || now - who.li > LOGIN_FRESH_SECONDS) return json(401, origin, { error: 'login_required' });
        await env.ROSTER.put(key, JSON.stringify({ id: who.id, u: who.u, av: who.av, at: now, seen: now }), { expirationTtl: DEVICE_TTL });
        return json(200, origin, { ok: true });
    }

    // POST /session: nová propustka pro zapamatované zařízení
    if (env.RATE_LIMITER) {
        const { success } = await env.RATE_LIMITER.limit({ key: key + ':session' });
        if (!success) return json(429, origin, { error: 'rate_limited' });
    }
    const rec = await env.ROSTER.get(key, 'json');
    if (!rec) return json(401, origin, { error: 'unknown_device' });
    if (!(await resolveGuild(env))) return json(503, origin, { error: guildError || 'discord_down' });
    let profile;
    try {
        const r = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/members/${rec.id}`, { headers: { Authorization: `Bot ${env.BOT_TOKEN}` } });
        if (r.ok) profile = await memberProfile(await r.json(), env);
        else if (r.status === 404) profile = { u: rec.u, r: 'Civilista', a: 0, c: 0, l: LOG_VIEWERS.includes(rec.id) ? 1 : 0, av: rec.av, id: rec.id };   // už není na serveru
        else return json(503, origin, { error: 'discord_down' });
    } catch (_) { return json(503, origin, { error: 'discord_down' }); }
    if (now - rec.seen > 24 * 3600) await env.ROSTER.put(key, JSON.stringify({ ...rec, u: profile.u, av: profile.av, seen: now }), { expirationTtl: DEVICE_TTL });
    return json(200, origin, { token: await signToken({ ...profile, exp: now + TOKEN_TTL_SECONDS }, env.SESSION_SECRET) });
}

/* ---------- Web logs: každá změna se uloží do databáze (KV "log:…") a pošle na Discord (secret WEBHOOK_LOGS) ---------- */
const LOG_PAGE = 30;
const LOG_LINES = 60;
const CONTENT_NAMES = { vedeni: 'Vedení', fleet: 'Vozový park', media: 'Novinky', divisions: 'Divize', 'page-index': 'Stránka Úvod', 'page-o-nas': 'Stránka O nás',
    'page-historie': 'Stránka Historie', 'page-galerie': 'Stránka Fotogalerie', 'page-kontakty': 'Stránka Kontakty', 'page-sop': 'Stránka SOP',
    'page-stanice': 'Stránka Stanice', 'page-informace': 'Stránka Služby a informace', 'page-kariera': 'Stránka Kariéra' };
const LOG_SOURCES = { web: 'Web', discord: 'Discord', deploy: 'Kód webu (GitHub)' };

/** Zapíše změnu. Prázdný seznam řádků = nic se nezměnilo, nezapisuje se. Chyba zápisu nikdy nezruší samotnou změnu. */
async function addLog(env, who, area, action, lines) {
    try {
        lines = lines.filter(Boolean).map(l => String(l).slice(0, 300));
        if (!lines.length) return;
        const more = lines.length - LOG_LINES;
        if (more > 0) lines = lines.slice(0, LOG_LINES).concat(`… a další změny (${more})`);
        const src = LOG_SOURCES[who.src] ? who.src : 'web';
        const entry = { at: new Date().toISOString(), by: { name: String(who.u || '').slice(0, 60), rank: String(who.r || '').slice(0, 40), id: String(who.id || '') }, src, area, action, lines };
        // Klíč podle zbývajícího času: KV řadí vzestupně, takže nejnovější záznamy jsou první
        const key = `log:${String(9999999999999 - Date.now()).padStart(13, '0')}:${crypto.randomUUID().slice(0, 8)}`;
        await Promise.allSettled([env.ROSTER.put(key, JSON.stringify(entry)), who.quiet ? null : postHook(env.WEBHOOK_LOGS, { username: 'LSPD Web Logs', avatar_url: LOGO_URL, allowed_mentions: { parse: [] }, embeds: [logEmbed(entry)] })]);
    } catch (_) { }
}
// Zpráva na Discord je schválně krátká: kdo, co a pár řádků změn. Všechny podrobnosti jsou na stránce Web logs.
const LOG_DISCORD_LINES = 8;
function logEmbed(x) {
    const lines = x.lines.filter(l => x.src !== 'deploy' || !l.startsWith('Soubor: ')).map(l => l.replace(/^Změna: /, '').replace(/ \(#\d+\)$/, '').replace(/\s*\n\s*/g, ' '));
    const rows = lines.slice(0, LOG_DISCORD_LINES).map(l => '> ' + l);
    if (lines.length > rows.length) rows.push(`> … a další (${lines.length - rows.length})`);
    const what = x.src === 'deploy' ? x.action : `${x.area}: ${x.action}`;
    return { description: `**${x.by.name || '—'}**  ·  ${what}\n${rows.join('\n')}`, color: x.src === 'deploy' ? C.SLATE : C.GOLD, timestamp: x.at };
}
const logApp = (env, who, app) => addLog(env, who, 'Divize', app.status === 'approved' ? 'Přijata přihláška do divize' : 'Zamítnuta přihláška do divize',
    ['Divize: ' + app.div.name, `Uchazeč: ${app.user.name} (${app.user.rank})`, app.note ? 'Poznámka: ' + app.note : '']);

const oldData = (raw) => { try { return raw ? readStored(JSON.parse(raw)) : null; } catch (_) { return null; } };
const show = (v) => { const t = Array.isArray(v) ? v.join(', ') : String(v == null ? '' : v); return t ? (t.length > 110 ? t.slice(0, 109) + '…' : t) : 'prázdné'; };
// Dlouhé texty se ukazují až od místa, kde se začínají lišit
function change(o, n) {
    let i = 0;
    if (typeof o === 'string' && typeof n === 'string' && Math.max(o.length, n.length) > 110) while (i < o.length && o[i] === n[i]) i++;
    const cut = i > 30 ? i - 20 : 0, part = (t) => show(cut ? '…' + t.slice(cut) : t);
    return `${part(o)} → ${part(n)}`;
}
/** Porovná dva seznamy položek podle klíče. fields = { název pole: funkce(položka) } */
function listDiff(before, after, keyOf, label, fields) {
    const index = (list) => { const m = new Map(); for (const x of list || []) { let k = keyOf(x); while (m.has(k)) k += '+'; m.set(k, x); } return m; };
    const a = index(before), b = index(after), out = [];
    for (const [k, x] of a) if (!b.has(k)) out.push('Odebráno: ' + label(x));
    for (const [k, x] of b) {
        const old = a.get(k);
        if (!old) { out.push('Přidáno: ' + label(x)); continue; }
        for (const [name, get] of Object.entries(fields)) {
            const o = JSON.stringify(get(old) || ''), n = JSON.stringify(get(x) || '');
            if (o !== n) out.push(`${label(x)}, ${name}: ${change(get(old), get(x))}`);
        }
    }
    const kept = (m, other) => [...m.keys()].filter(k => other.has(k)).join('\n');
    if (kept(a, b) !== kept(b, a)) out.push('Změněno pořadí');
    return out;
}
function rosterDiff(before, after) {
    const flat = (d) => ((d && d.sections) || []).flatMap(s => (s.rows || []).filter(r => r.name || r.discord).map(r => ({ ...r, sec: s.title })));
    const get = (f) => (r) => r[f];
    return listDiff(flat(before), flat(after), r => String(r.discord || r.name).toLowerCase(),
        r => [r.name || r.discord, r.callsign, r.badge].filter(Boolean).join(' / '),
        { jméno: get('name'), hodnost: get('rank'), 'volací znak': get('callsign'), odznak: get('badge'), směna: get('shift'), funkce: get('role'), certifikace: r => (r.certs || []),
            telefon: get('phone'), narození: get('birth'), nástup: get('joined'), povýšení: get('promoted'), tresty: get('strikes'), poznámka: get('info'), sekce: get('sec') });
}
function pageLines(html) {
    const ent = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" };
    return String(html).replace(/<\/?(?:b|strong|i|em|u|s|a|span|small|mark|sup|sub|code)\b[^>]*>/gi, '').replace(/<[^>]*>/g, '\n')
        .replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (_, e) => ent[e]).split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}
function pageDiff(before, after) {
    const o = (before && before.html) || '', n = after.html || '';
    if (o === n) return [];
    if (!n) return ['Stránka vrácena do původní podoby'];
    if (!o) return ['První uložená úprava této stránky'];
    const minus = (x, y) => { const c = new Map(); y.forEach(l => c.set(l, (c.get(l) || 0) + 1)); return x.filter(l => { const k = c.get(l) || 0; if (k) c.set(l, k - 1); return !k; }); };
    const a = pageLines(o), b = pageLines(n);
    const out = minus(a, b).map(l => 'Odebráno: ' + show(l)).concat(minus(b, a).map(l => 'Přidáno: ' + show(l)));
    return out.length ? out : ['Změněno formátování, pořadí, odkazy nebo obrázky'];
}
function contentDiff(key, before, after) {
    if (key.startsWith('page-')) return pageDiff(before, after);
    const get = (f) => (x) => x[f], byId = (x) => x.id, b = before || {};
    if (key === 'vedeni') return listDiff(b.cards, after.cards, c => c.name || c.role, c => [c.role, c.name].filter(Boolean).join(' '), { funkce: get('role'), popis: get('desc'), úkoly: c => c.funcs || [] });
    if (key === 'media') return listDiff(b.posts, after.posts, byId, p => `„${p.title}“`, { titulek: get('title'), kategorie: get('cat'), datum: get('date'), místo: get('place'), text: get('text'), 'fotky (počet)': p => (p.images || []).length, fotky: p => p.images || [] });
    if (key === 'fleet') {
        const div = (d) => (v) => (((d.divisions || []).find(x => x.id === v.division)) || {}).name || '';
        const names = (d) => ({ ...d, vehicles: (d.vehicles || []).map(v => ({ ...v, divName: div(d)(v) })) });
        return listDiff(b.divisions, after.divisions, byId, x => 'Skupina ' + x.name, { název: get('name') })
            .concat(listDiff(names(b).vehicles, names(after).vehicles, byId, get('name'), { název: get('name'), určení: get('purpose'), stav: get('status'), divize: get('divName'), hodnosti: v => v.ranks || [], fotka: get('img') }));
    }
    if (key === 'divisions') return listDiff(b.list, after.list, byId, get('name'), { název: get('name'), zkratka: get('code'), ikona: get('icon'), popis: get('desc'), stav: get('status'), pozvánka: get('invite'),
        velení: d => (d.leaders || []).map(l => `${l.role} ${l.name}`.trim()), velitel: d => (d.owner ? d.owner.name : ''), nábor: d => (d.recruit && d.recruit.open ? 'otevřený' : 'zavřený'),
        'otázky náboru': d => (d.recruit && d.recruit.questions) || [], 'hodnost pro převzetí': d => (d.claimMin && d.claimMin !== 'none' ? rankName(d.claimMin) : ''), 'otázky pro převzetí': d => d.claimQs || [] });
    return ['Uloženo'];
}

// GET /logs?cursor= — záznamy od nejnovějších (jen Chief of Police a LOG_VIEWERS)
async function handleLogs(request, url, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = `${env.ALLOWED_ORIGINS || ''},${LOGIN_SITES.join(',')}`.split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    if (request.method === 'OPTIONS') return originOk ? reply(204, origin) : reply(403, null);
    if (!originOk) return reply(403, null, 'Forbidden');
    if (request.method !== 'GET') return reply(405, origin);
    if (!env.ROSTER) return json(500, origin, { error: 'no_storage' });
    const who = await verifyToken((request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''), env.SESSION_SECRET);
    if (!who) return json(401, origin, { error: 'unauthorized' });
    if (who.l !== 1) return json(403, origin, { error: 'forbidden' });
    const page = await env.ROSTER.list({ prefix: 'log:', limit: LOG_PAGE, cursor: url.searchParams.get('cursor') || undefined });
    const logs = (await Promise.all(page.keys.map(k => env.ROSTER.get(k.name, 'json')))).filter(Boolean);
    return json(200, origin, { logs, cursor: page.list_complete ? null : page.cursor, webhook: !!env.WEBHOOK_LOGS });
}

/* POST /logs/deploy — změny v kódu webu (dělá je Claude nebo někdo na GitHubu). Volá .github/workflows/deploy.yml.
   Žádné heslo není potřeba: GitHub k běhu vystaví podepsaný token (OIDC) a tady se ověří, že je z našeho repozitáře a větve main. */
const DEPLOY_REPO = 'reel5421/sanandreasstatetroopers', DEPLOY_OWNER_ID = '291521760', DEPLOY_AUD = 'lspd-web-logs';
async function verifyGithub(token) {
    try {
        const [h, p, sig] = String(token || '').split('.');
        const dec = (x) => JSON.parse(new TextDecoder().decode(b64uToBytes(x)));
        const head = dec(h), c = dec(p), now = Date.now() / 1000;
        if (head.alg !== 'RS256' || c.iss !== 'https://token.actions.githubusercontent.com' || c.aud !== DEPLOY_AUD || !(c.exp > now)) return false;
        if (String(c.repository).toLowerCase() !== DEPLOY_REPO || String(c.repository_owner_id) !== DEPLOY_OWNER_ID || c.ref !== 'refs/heads/main') return false;
        const r = await fetch('https://token.actions.githubusercontent.com/.well-known/jwks');
        const jwk = (await r.json()).keys.find(k => k.kid === head.kid);
        if (!jwk) return false;
        const alg = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
        const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e }, alg, false, ['verify']);
        return await crypto.subtle.verify(alg, key, b64uToBytes(sig), enc.encode(h + '.' + p));
    } catch (_) { return false; }
}
async function handleDeployLog(request, env) {
    if (request.method !== 'POST') return reply(405, null);
    if (!env.ROSTER) return reply(500, null);
    if (!(await verifyGithub((request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')))) return reply(401, null, 'Unauthorized');
    let b;
    try { b = JSON.parse((await request.text()).slice(0, 60_000)); } catch (_) { return reply(400, null, 'Bad JSON'); }
    const commits = Array.isArray(b.commits) ? b.commits.slice(0, 20) : [], files = Array.isArray(b.files) ? b.files : [];
    // Změny od Claude i z Filipova účtu se zapisují pod jménem reel (přání Filipa)
    const author = String((commits[0] && commits[0].author) || 'GitHub');
    const reel = author === 'reel5421' || commits.some(c => c && c.claude);
    await addLog(env, { u: reel ? 'reel' : author, src: 'deploy', quiet: b.quiet === true }, 'Web', b.ok ? 'Nahrána nová verze webu' : 'Nahrání nové verze webu selhalo',
        commits.map(c => 'Změna: ' + String((c && c.title) || '')).concat(files.map(f => 'Soubor: ' + String(f))));
    return new Response(null, { status: 204 });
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
        if (failed.length < channels.length) await addLog(env, who, 'Oznámení', 'Odesláno oznámení', [`Kanál: ${{ ooc: 'OOC', ic: 'IC', both: 'OOC i IC' }[target]}`, ...text.split('\n').filter(Boolean)]);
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
        // Text soukromé zprávy se do logu nepíše, je určený jen adresátovi
        await addLog(env, who, 'Soukromá zpráva', 'Odeslána soukromá zpráva', results.map(r => `${r.name || r.id}: ${r.ok ? 'doručeno' : 'nedoručeno'}`));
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
        try {
            const out = await applyRosterToDiscord(env, Math.max(0, parseInt(body.offset, 10) || 0), who);
            await addLog(env, who, 'Roster', 'Nastaveny role a přezdívky na Discordu', [
                ...out.removed.map(n => 'Odebrán z rosteru (není na Discordu): ' + n), ...out.changed.map(n => 'Upraven: ' + n), ...out.failed.map(n => 'Nepovedlo se: ' + n)]);
            return json(200, origin, out);
        }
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
    await addLog(env, who, 'Roster', 'Upraven roster', rosterDiff(oldData(prev), data));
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
    await addLog(env, who, 'Divize', approve ? 'Schválena žádost o divizi' : 'Zamítnuta žádost o divizi', [
        'Divize: ' + rq.div.name, `Žadatel: ${rq.user.name} (${rq.user.rank})`, rq.note ? 'Poznámka: ' + rq.note : '']);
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
    await addLog(env, who, 'Divize', 'Podána žádost o divizi', ['Divize: ' + rq.div.name]);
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
    await addLog(env, who, CONTENT_NAMES[key] || key, 'Upraven obsah', contentDiff(key, oldData(prev), data));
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
        await addLog(env, who, 'Divize', u ? 'Nastaven webhook náboru' : 'Odebrán webhook náboru', ['Divize: ' + (div ? div.name : id)]);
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
        await addLog(env, who, 'Divize', 'Upravena divize', contentDiff('divisions', { list: [div] }, { list: [nd] }));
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
        await addLog(env, who, 'Divize', 'Podána přihláška do divize', ['Divize: ' + div.name]);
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
    await logApp(env, who, app);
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
        const res = await decideClaim(env, reqs, rq, stored, approve, { u: nick, r: rank || 'Discord', id: user.id, src: 'discord' }, '');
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
    await logApp(env, { u: nick, r: rank, id: user.id, src: 'discord' }, app);
    done = finishApp(env, app, div, false);
    if (ctx && ctx.waitUntil) ctx.waitUntil(done); else await done;
    return out({ type: 7, data: { embeds: [appEmbed(env, app)], components: [] } });
}

export default {
    async fetch(request, env, ctx) {
        ENV = env;
        const url = new URL(request.url);
        if (url.pathname === '/lspd-logo.png') return handleLogo(request);
        if (url.pathname === '/interactions') return handleInteraction(request, env, ctx);
        if (url.pathname.startsWith('/submit/')) return handleSubmit(request, url, env);
        if (['/session', '/session/device', '/session/logout'].includes(url.pathname)) return handleSession(request, url, env);
        if (url.pathname === '/logs') return handleLogs(request, url, env);
        if (url.pathname === '/logs/deploy') return handleDeployLog(request, env);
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

/* ---------- Logo pro Discord (lspd-logo.png zmenšené na 256x256, base64) ---------- */
function handleLogo(request) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    const bytes = Uint8Array.from(atob(LOGO_PNG), c => c.charCodeAt(0));
    return new Response(request.method === 'HEAD' ? null : bytes, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' } });
}
const LOGO_PNG = "iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAMAAABrrFhUAAADAFBMVEXt5VKinV7l5R+PWxAMIIkLXStSZqHg4F7lGSTi2qtlaFPw8ZhXHganqJxzksqn0xrY296kmh/Vny7g3xgeT2Uilyv7/BRxmCBu6ymurhGcqub2+fUpV5KFcWP6+WNbYxf9/U4mEgh2iGeez92rq1ohJmBplqbwR1fJrJ/w7hlpdctNN0btKkfjtsp/fwC1u623xbPWsFSEeIz/rgympv9/f39xcfSZHQun2hv/AAD/fwD0uGY/PwAAAP9qarSlK1C3xkzcXB7lrqHlof8AAH8SGsUAVVU4Qsc+h3wA/wB//wCff/+q/1Wq/6r/f/8AAAANFTEBAQr8/f0CBS0DJE8BA04EGkn9/AMAAmnr6OwnKDAWIzGIaTlvWDYwN08EKmb+/gAzNS8TFRFNSDBSV23GydGWdDlxeI7R2OexuMsENGuQmKzT1dXr6AVzZDH+/jbV5fEDMlWmqLAmKkqGiJBGSFFSViuyhjvOl0NmaHDKyArX1wisqBC0trWkezq0hkMCF2b7+yrP+f3OAQe3tg+45/y4xNQqKBA1Rm2Yo7NTVVJqaBg1RSsyNw5FOzD9/S9zdXT72uaVlpRyh67+/lRUZo1xdijpqEX9/XpESmiLhxOUqMh2dhdRpylKRxMsOWo6QlN6g5KXlxNla4haYnP2tkj6+k6WdEPMxrRUVhhMlyn+/jLo5dbLljzx2dRLWYispZOv+/38/FBxZVCFi6btAwdXYyume0Lq6CwiHS78/CuNh3L9/U0YJAy12PImGRBoWkdr1ynpKTD9/S9IiSlVuCmKa0Lk2gYyWItuWBP9/Uf4xUv+/hMwVipreaZoyClx5imHiCbZNzpsOAM1dypvRgummg+lq8a1x+fGu6r5yNLDjUTYo0XV2S83ZylQNwxUd6yTlykwhitFdyoTNSx5lbRmuCjkMjuMmseXs8+pqCr6+m06RBJkTDV1hSy7AADaFyf+/i4IZzEtSYiGeRGmm4vJugr+/hU2Vnhaxir5+i83lyv6OE78/EewtirHySqj3LqzAAABAHRSTlP7/hr/////GP///xL////+//7/+f//Y/7/BP8E//9S/on///8F/////5L/////Agn///8DBAIE/wgBAgUGAQP///8GBAL/A///AQIIAwMCAP7///7+/v7+/v/+/v/+/v8C/v7+/////////////v4G/////v/+/v////7+/v/////2///+///////+/v7+/tH/////Bv/+/wX//v/+//7//v/+////MP///v+w////////UP////7/+/4y/2////////9x///////+s//Q//////7//////v////////z////+///////////+Lv///v//jv///v/+s///Uf//zf/++yKFVQAAaP5JREFUeNrVvQd8U1eWP2760mtC6qRnp+zMbP31/vv35vd09Z6sJ1uymiVZsi2ruFfiuNt4bNwwuGCDqYEBQgklsKGG0H5JINmQQOqGtP2lJ5PJ5H/Oue+pWQKnzc7qM+MYF/nd7z3le8o9Ny39j/PKXlVQcPvt6j/++6/nzoLXhsgL//Xffv236rdvv72gYFXfH+nB0n78P/FvH5wKi6dP+2bNeuJ3Tz314ZYtK+FVG3nhv7Zs+fCpp373xKxZfOm3ZxdMfTD7Xz4Avyrom4r//f/mvrsTFr7SwF95eeXl5WVlZQvV/5eXn8zL4996BoDYuWHWv8LfKigo+NW/ZAD+7vZVtO87D8LSa2nh5QvrKlav2VRkt+LLHAwGFXxZra32opY16yrqysqjMJAsrPr3f/cvEoBsrvF3vnuQb3teWcXqliKrSZalDPU1nV4ZMS9JkgWlddOadXVl+Dsrtxx89058l7/5m+x/WQD0kc7/rbb4ssWr97RaZUmSMuJeNfC/mozEF/yYpLcWAQp5JAoHN/wnxKCg718KANkFBYjBhoNbUOrL17XYTfFLl2WLxZJLr0K9Xl+IH/Al18TCIUmCsmk1glC75aknZpFFyP4XAMCDq+Ap5244iFufV7HGXihH9luGlwXWqVdXb9EX6pkkW3L18S/4sQgKeuum1WUAwsqnnpiL2P77P3EAVuHmb3gK975s3R6UenUlFovM1JdUoy4f1i9JiIC2cMZE+L5ciDJRo4oDCI9iX4OC8PlTG8CnFqz6EwYgG9R07k5a/aVBRd1GmUu5BCsDmw8fLbkW/B8uWZK2u0xM0nMIcoeChJBssUSEQRUEwfoJYrBlJ4hBX9+fJgDZqKDv3guin7euiJt62ESZ1gGiLkrdnkVuz0h3V9MYY7kg9rkAit6v2yUyUgJZPjVQH9o+pAcZQeWA/8r0ZVUS5NY14Bqe+XADGpjsPzkA+kD276TNX7imXRV8WTNwhSDcQwM6nc7o98PHA6KIS86Fr57T6WY/KcoEgJTbBd/013fYABILqYQI0oEvVRn2n14HLGHL70AMfjCf8MMAgDsydydufkWRrC1ejlg1C6y/Xuc7MPZF9wJY4xQCAKyCOIR4HBFZDS4Y8ECQdLq7RREkJ7e7Wy+AhYBXVBsk6ycgBit/N4vr258IAH2rSPXB5a1p5ZuPhAYlmey7BZYWXKSbb4X9lNj2F3DP0Q9K6oLnw46jSsCGnzLiF7baRRHswkyfr977hSDCizE9WE0OgVJUkWf4HCDI/kGk4AcAAPzeXPR6ZWsUvnpBIGMv62UyZyjq13S6ZlwI/N9yvb6QoRlkbDttOFgBUgn4sUanDyHY2ABCIVnqdbrHhpng2I62URBkMAz8/QcBgmee6oMQ808AgOyC9Dt/gsvfJHPRR82VcwX9taYOrsu54OxB8iuHTYWFAkAg35Urk1hY6n2dPlyvTURqxJjFW2ltRkg+xU1n3YiNDFLi7DDD75E94BxBtq5DCO7klvefE4Dsf5eejrq/sGU/7b6+UBDZkPeF+gG3TrdDNXYAAJo3d72vvmmkEWQadAPEQrq2dZfoQtNoR8jA6n98GLDwIALNuN5zaC1ISh7wjCAE8EV9oaWGdMy+DlzCrenfG4K072v63326FnRfoNXryd13w9r9h+GxH2uAnQXaZ5GlocM67eVxEAJM3G4EUZfdKAJPghUAAE75ZzeIFvzKVqsoTj+8dVBkC3Rb7x49d9loDIzpiSSgSUSwpbYK8AhPgEPI/ucCAGz/3HvB8q/RRwiPLDLY7M7h3NzGN9Hfwc4i75WkRncEAd0OG9g4xt5G8ye/wK0As8BXZq5AKM7hVzpF0bECAVrQBCaRoSLofJ6QmaQAfSZCUFRnMPxsKmrhPwcAYIHuBNuXt9iKD1NTuAx8Pnn2reMivbZ7RkwAANFeJuq7ohBMQRW3+HW+mdeu1RMkKBSMdRnnPwmfeXXkHB26TwGgZTKJPvkLY2UlQMCIX6ApkFhLGejBrO/DCtK+h+1/92mwfa0SxXfkrWENuW7dT8lvwQf04RT3WHLRMlpOdQ3U+yN+rku39fLAYa/Xp34BwHvb+CmYEFGPUFUKpc5d5Dhl+OVGdA7G0rBHtzWkMMbpBfxlyQTW8PMnvoc/+K4A4PbXGvLuQeWvkbiBki3k77bOUYDlWJDLAhWYzmm/RUCzJlmGHsbVzQHzePjFdsHysZ4NubkIIA8yAkmEHe9GlCp9lQJhqNeTXhFheOiyThcADYI4GgUOIbCCHtx6Z/qqPyoAYHrf/dpguKRkTAc5jL7QZqG9f+GFFw67671guiUieZJ8bcDBFUN0wGbaUaYPqIIyoDoCkXl8YRAUpq4Xf6AGwQOZcKpiIj7k1822ieqf4/SQtZQbnpn6Xd1B2ndb/tyfwPZvkjDIR7d/amZX18xG9NWndLEv5y8o0rGgaVgU5kTI7Na9KIr9uOsMwRMGVMMIog/Gn+GCg36NIFmiDLHShkI0oAuJ2otxhiyZQAie+o4QpH034w/av46MHyz/Yy83b/7KDnima3EIgFXnHOcht87Y8QtZFhwe3WNWUY8rJL+mP1WvbjcaOlSBXIErgU8BAEgA2JuqqwCK3T2CRELf+EXjEGqVzK0hCAFagr4/BgDgdoH6lLfg9usFUb4Ga/Gr6y1FBNyxCMBT1yDrIan2NTVdh48gCh+/sMgzcA4BsHR3nTu3oN7tFXKBK2xURUAAOvSijbZYD6LxAKcGDKNrkKIh+Hm/39fk2I8uASFAS/DM776LQ/zWAADzBd9foaDxg4eR4Uk7+83br9NyjRDIMcvHDy/o6rp2resweTwkeQAAUL563wrAagQ2FiwDMEH1ReoclCXLqZneN78QmKCXiQCib+QAdKv0GN9JFIUmf0TAwkQO0RjKa/IMH96ZXvBjA1BAzm81rh+oi/jQC7rHdpE67qYnwm2iSAjWJZrrVS6Eetz4cKk8NHPmzOkSSHIG+g3G1PXT79OnUk0N/EeGNQOwB8jjo41pwre2EwBMJUpgEkJez4pFnU8iAuQRB0kNCn5UAO7MTofAp6yIiB/Qfv0i3dYGdPjwXERfgMGB1VPjPhG+VCRSyk+WJUmlB6jIsmCytra22u32VnxZrSZBSxhqQjE0MiwKei7xfm4CJRmZ5kyO9BF4O+GUX/diAxoCIgXCOlKD7B8PgL70/w7Ovw6jXrmwkCv2ARRolEwz6T5EMwtWzOFG2kXfhXAYkwR8XULbppaLfyjXymDRV155Wd3qNfcMKhHFkEAXADgmO5yqeQF5AJtDNtO4i8PZDwg8iTyacwJQg1v/Nj37xwKgD6h/rWEdo6gP03yNfkxusOm5hbmAAInmVgX+a9zR+FDuqQXE6KUaHr3JSlHP8sVlhgkrj/9ned26niJFRrBUyL6g8PAx4MgYL3F7gG8M+oHSEbUVaAs3lVNw8OMA0IfeLw+tP89RkdTPVhAAiHkFcUgN44jJYvLP6AKxpTgpWPTqZ+Uxi6youHSxJx9fg4ODp/Pz16yuqCsrK9fAyMOUuqAqQ+6I00/+VLREPOJGMKSYSmaoZsYj3F2SEIA3+Lzv2xiCtG9h/uZuMZRv4uJPKUsKXJsBAJ72kd5GTwcmARRja/0D9U39sIvw0/ZXF5ZrC6tYdzHfrqg2L4ZD4lYLDVdPr15Xp8JQvrCiiGMg681dbl8HBEZ6zSCWYvCE0QB5iBdJO1AoAez9Fd/OFKZ9i/WD+VNI/NVEL/GzT3l+AxQdMzgoj+LHfmdYrqnBnK5luKeML+hk3ep8Kg9KiAq3d7CBlpk1HA5GzkFkgmJfU6H+TvnyoiCPMwq7gFYz3HHkE8CkQO1lVQKQIzM1CQtqIIMpfGLyWjBZAG5H87+Q1q/XMt1E+nz4MHdZciEi2q7SNf0XZr7F+lf51uddym8VtF2H9d5xB6Y66fPdulFUZ/ryzJ8HVdkQbA0tdRy3S1YeZADsgl7grBhQFnJxwSK3ibtQBATkRGQIVqMzKPhBAQCGBeS/Toisn1KYd5E9AgGUpk+/i5MXYG96CxkwpuQv5ttYkW+l4ij5QVypWacLWRXY0bGxEbAU3tJ+QRwOKyGdzqHCgjAIg6s/I0FY2GMneZEF8gLgE4ByC5wkc8urhVXoEC1IjCE+nKw7TJv8+itkynlGEch1a2l8Cei+KFwmYayxwGprzB/Q5p+ssHOxZ42YChOx2hOElRqdl7vJT9LLJYqjbswLePrNelqKZeZ0xEJpIWXIW92K7wKRsUA6cIDHQYLmew9QYDQUFEgV0BnkGX43yVTZZAC4k9a/DjeRydFyB+MWmTYEJfoyySLPVS3Mo73f1ICKTRzIofOZzY5+YPlGHigGkdTSp14Q5aCHv1cTCINLcTj9/VwbHrK3rMP3KltDFhHWLLjRJzLk4RBA69QUqvwmRAdOByEDf3IQEZiUDKRNyv7B+ldLFPoPfRGRATBK6lMfsO4Pbh+gVBea/eZ3SPQvtatEFwy8TezU6dzuege3YiACYwgaeUy3CT8NEy64BLPHacSwyEbKD6/8ijzSBCJJpGlYS8Fd5+8F5Ev9bGsImTHKQFseasEPA0C2tv/AQz9ucgnMoumA+JAa+Rl/8xse5cH2DxPZqSOhnb6dZ/T0Lg6VB43fKH4WILqs4O97TPipDfneZUFlkIiLS+B6PX06a2hBhSrfw42ow0/pA1HmAqQ7oobPHd1uqijkIi9uLUcZ+CEAiO4//p1KhUkcAAuyv6E3tcDM34mmv6a5jhoj7GiNGTzqbkFwOESe9NAZm2mvqQSK0ir2e0ZGm7z9+NV+d71Hd5mUKUjC4AYjYR4VlN0L0FEqOfjG5T0UUzTW65yhkJqGoBh8gLPDoTvILZMMDE5OBtJuzv/exfXj/otDRsx4SljIs8DrrlNgdT5e8ILf71+EeixlmNHw51GwQHtVqjN6PG4XLo8E3Iqrdvg9juEBL7g2xAaW44B9l0d3C8w7YCYASDH64fcbPU1OvkJ4u3wUrTorvq/sjSQcjGiBKJHcicbTTT6RZAC0YOrNvWHaZPhPBVIXeBx4sMeAxtXk4vL10qlHQ1S3LCwsNFGQ14PLf8fKo2HU35Bm7shcu9HEwduMwjKVIQj8BZJ4EWuJZOCVRjNisdvn9tNyVG2oHKYYGxwjSkEFQsCG33QbjUa/p4sgIw7mQ3hnGmc3IEngvuCZDTdFIO2m4T9fP8Rm5ygPgeFnzXTscGFDpH6ReD68EHeoiAf7+CXHZZJlL/2rSedVXLvN4C1l/guCCddPv80/pS+C3pu7w0GHp5S+MEa7XN+o5gDZOpCCpfloHJi+v79xCE2MfJee2IGukttFZ7MeA0lEADlhwfcBYFU2xD916P+ZrCX7KhuA+CAAouTRbW3HZADSHD1Kf3k+bH3NdgcmsygJhK/dZO9dXbi5Qdh3xvdciH8xWjx9lVKnjQiNwNMsTjAvJjB7D02XlNXoE60qxviSBxYNq4QIcwTdKjXGwAAY0ed9NykZpN04/Xnn08T/gYOcut5UqVa2kPrlFoLSv00ZH8pNFy2FB7sI8RhDl+4SdnsaRcY137gdE8e0LBZZa/JXZP34o2jv60GG3OH9YBdGQubwHTPh6/bPsAmHcQcLGL2NNUheUZwvkpfFTCyaaWLFn8+6MR1Iu3EAcC+tH/if5a5uQVSTURT/qE4QuT/8wKu4L2GQfpTJALg2nR+VsxR2b6RptyCS0Aos9dITkYCVwU87XOYQVyEQJyPYENK11UALFiK9RlRdPHtKVgCbTRZQhM4bkwCBS4YP078zAAXpB2uXbtLCf1iaSv0w9SlLVLnvsOH6w6CZeT2Sms4TvKpzQvrnBHIQlCO7m7jbN/i3ioOy2yVEXEMlry8pYAzzOCnA8LgSaRFZgU/BCgbaRY2pAAL7627iDNNuQgAw/i9Ugx8mUsjPwy+x5gWdr1lkgDIa/7p2Nb5l/ZzzoIMQTduHSJr1E9Q9qggs2RfVF2dRpBQhzqQaeUS1BohRBZBjJgy7jEQvSASo04CJWuchJsz3IyEq+C4AFGTPJQKoMV9LrgV2nSOwtVk0w/rb0fdD/G0wXJKRJ5FF53ZL53aoOVCWxN7hVzAPiuYfP8NPlch3EoUA34ZHPTpnv+oPrCB0dXaixhBlYNEME/REBKPRCiFgLzc8cQMzkJa68wkMIDpAPW/lxe5eDPlUTveiH90B7L8ZnqQcnqTmY1T6xiDTO/BJjG6vjJoPHn6CYJtw7dYiKyxWgcWb8IOA/2b074QXQigKY7tDRtAn+JcZS3A104NrQA2ySOi6dLNFbv6oyGqJbbuFBYArmJu6ZpSWuv53r6F8v2YAkPlQX4soDaju8FMbrj8MBqkuCNsveOtd5hHkrxjXBJqHHXqWTLFhla17YK2tPUWwdqsCP6LAB1NRD3xRKbImNQZMCDIIp0bJGHi94Y63pzMRon5DDyJg8ugCdhu1YOzCLHRc4zGo6DrDz1JHhmk3MAB5dsz/RdbP+53Q76hmANBF9b/Iqc8ISQbqqO2yezji8+LXgZsvFF0sYpKSb8d/C8SDAJWie0yISmsKCwk/prjwXUVbAP/QMKoBGgJEAMRya6XWXpbYeQ1PV3EDM5CWMgJYaVgDvxu7fPwUSyAgA2D+YP01F1XrL2NuwsiDPFTYIbIGSYRfQU23XyySmK2Nh7SqTottgyDrKAakInHmUkNA4OExAmDEmhh5gzozyoCLepD+UomzAJF2Y2veMylz5SkAQANwCR1AITU2R7uXsXTrQgIIZAjNX167RI2B4K7ISIXJDMMHOdHsm0jdrfAPUz4arYZDFAc4xhwKftLQBh9a8xU0BGQJTPFOQU+yAh/GiJF7zOQQK4B+KCh/jV7PZQqqChMBQDOwyfD536ZQgrQU/R8Ha5EB0e7nWmLMikVgudd9R8j8V1BwxvdfVnMjOqB9ZMwnbD8ty0TJj0FYrDBnDvwaVX18pdo/GwZFHhqAciiquYyFEVeqVka9VGWTW7gJVmVp4v5zBIAR3pqihyQtZQgMDKCmkGx/vESxU29i7nI6ol8e1P60/hwhcNkzCgDEuzxmslvR1FmtekETeVs3rDzgGFVXE+pG9thv074tyCayjHa0EywWA2YeDfl0OpejUaXMgEBeKyXdxEhyPP6FvlAoM6RIlacl9QBzv8YUQE385qsA6HMLseARRP2TJUkPeyo0msHnuTDuEYITnb6pJ19dBTykFUW+bYcu2WtHm01o7Fe4AQWbaG25h/Y9gRs5ODs292OrREZWniGviFKmSZevmoE2MANJlSAtuQIYylEBkqwf305gqvzD/ste0MbdbqSrQsDoSLD9qM/A2/b0WGUeNYsO2D5n53xd8tdfTvGQHVHDIXtLK+JnjRUCdIQj5A4cHldQOPdzafCkIc+KLDzV+tWwKDklTkuaA6k12DNIAZK9G60f959Uz6VzenRGSkvI1LQSD0DRHpMktX5QpGpKqVE3iZeKAPwyCpC9yBSrBSrBBLdYrzM63RAg2kEGkBSaUgKgJyWYlQyBiQD83dS+pw3r5Ok1uSneTOb0t+IhyvkKaMacKABsoutHx2ZnkpB/D3x/2Kw4JrV+cLKCFSHdVATrV/bsSaAFlDYAAOgvY0IMECjnMiDLSTEAMyAN5n2eTAnSkijATkO5nDFdX5h09XjQh7yPzMNRisKAo/MClqyPo7ygxj098ENg3YMeo9E3ufVj3cRvbAJTgXGuPR/0wGRKiCW0NCMvJuWDDCjwPCY5BQKplSAtSRLoa0MLNgCl3H/pIl8/pbTU9OSALCayfjTkktx6D9p223s+3bd9zSafCAwJcCQCFScEgot7kCaqJ2YZsG+Dy0AqJVDKnkmSHEmbWAW411AhT88oTAEA7H8PsQ/AG4S+nx7D6QLmzybSPnDjtrY2eNxDabpv/6KWYtF2SOChYgKr1qPbcQZcjVRnXUM2SRJSAVAI+1aEMcHNAMjOfrc2z6rFAEnlvyjG/zOzw6FWKydEfBDqIO1p2+G77Dqw6DsAsLV0zFM/BRmiCWMmHjazqDE0GX1mUVDJxScGiN0lOqaSYucy5M+SBMZpEyzA00gB5JQKIFm5vlGKrxGPMQSdbmTmciyDxzBPTWgEbqTr8f9NaiJ28Mw5D5vjABC81H6rd1CeCOzyaizJ30AJ2vI+T78JAAVgAYkDF6Zaf7AceQeTxyA23b1oOwWojaY4CcCHRKVFjGyhZIuan98BcrPIZXahaTCOhF2wds+coqT8wKUmzAmAeFNIYhiuB3s5nZhplkaIJm8H0xIU4M6VN7KA8P5AAPKBeTKX8bKXMp8sMfaxIvEF5gv7YuqoTFhNIOQ0Os9BHBR07cDEWtjrbcKM1q75o2DNGs45fZ5Q4u+ESrFLGLkxcCO7EBshMpnCUJ/XM5PZIDoG0RRMN7CDeWAH77wBAOgC64RU68dy50VSNaZGv/5hynmJcRtj77FjyIeeeoLpD9hEwQzyQqw/Qv1j/iEoNlH5y8Rfw/ophUj2NUUsITxiKD06n15k7XlknNEQJsMAycCavFsTMgNp8XWAuSsN92AQlGT1MgLQDg5A4PEfL3t4zJj2in0idP0Kt5EjsU5tSqfb12lSl4vxoG0wBgFw+Twixpc14FvUOWV2zG+P8MKQ0rLHxFhcmiDIS8SYiJByuBkwpTADFBQlhgRpCXlwcCbRNpgJAqCUE+0W9ExTbqx6xMd+gABuE68KRF/5NjEY1NIfSj6wu9YehdtJjJWLFKLNWorEDD9aFGMTjaVkB4rWKPFJVgBgN/2YJ4jO8BLpZ2pPgLWip9JTAtCXvmpl3ulU60cDAJY2R6L8B29YNI4Oy7HPoyi0P3t6QMnDAWOiJVONGYYIRQJruMfEBGJJ8IubGvgXkfNpKJyL9Rd4Xqqhp4hsX4whQGWsBz7g3o1dWNYyQ7nAGWEKK7C/LCE5lBZnAX5nqGMZGckpgEwMoI48DVY+vU1undMWy/9R/amny7qpTZwe7Zp3b/W5gAvZSMVNyJAFO7K8BnUZWChtQL2wm9B2UKLQ1nAItNu3NQqiv1Fs22TCt7evsUdRpyMnnQLliiXJTllCKRUlJjYUnxqJBQAsQF5RRlIOIKsKcFJRu7vxL4f9eIgjVgFal+eTjNramqPrf9tchMstyrdKDBgNiYF1sEFWUO/NTc4Qrvc9qyy816YWECGEbu3BtFmbPRztBHDa22xcwyhxFgFAcY3a1CdibDUpgZQ6MyCUgxVIDsD/k/6T2jI5+fplHAMCb17Ecy9sSE9dHQ4hLgCEhS3fg5V8sW1KZPu9mOpqw4wv7JvCrSAgdGCRcYpCdgITnLYpWxd1Dh7SPIHA7HtgkTYbZRki1NiGRSFhzxp1/SxaVUY20k2HCrkSCKniQnAE8SIQA8D/OXUl5sGSciAZ3jQLxYsxMzy2y23WNDqG/eLT7FmO/RGiqALQ1Mwzni2CZNo0CD8vCg4XMrc2Hz8e6tBRMsEGJn8rZgpHOonXQQgEa32vjeBwqMRgMVXFikgBkGqzuAyB4qm3iQ9lcCWQhZQAmMAK3JkMgOzsJ9DFZaTygHKZ4WQ7MKAxrxc8L1rl2PQHU5mqKR/3B/SZnJjTxN2XtQdC2jaK7sJuHSaOGuD7s2F9pk5SgUMqAIAHx7atAcQFA+FIYZR+HL64pkiIZI5js6VATLzeO6azFpJTKaUrBBGI9YRpMT5gi6ElaRQACiBTDIgUkIwuEA9HMLGSR1SNWZcXUWogf7bO6KPUlckkkYG3tbSpvhHQa5ize/79bbDVlDUQ2+bM333/e5xcYD7ovU2g7mg1eDwRdhp1szfh+k17WhQSgIQEgZnOoes8EJUDHdpPdjAVHTwZGxGkRV3AhloshaWygEizBLKAauNHl5CQAOLhr0AiCj92z4HtJrJNCuZFNtnE0dkb+4HkOKlZrK0BLYOJd8gw03ug7TbAJ+zTBeC3HLM3Nou2TUUmDITxR4KjB+5RFcCasP88RTTKHwobj3s4HZKTewLKkU+NWoG0aB7gQywFTQyD4V1MRAEw7yZECK7fFQ8AbomV6DoZKdXt2Ux8h2xgwBfxdiGleRjWPQj60PCeghbMBqgRB4RNF6zYJoVH6N9mtk2qsTPROx0SNY6l1Y5iMqUs6DWq+SEmVBiWmjgdkpPqQGteTF4gLcKC+57Ja02iAfguAgXBWIYTNAlwmhMzgIyKuyZ6SAH2ytYARpvKGzYq/Aj1vD2SrxSJQINdweogZk0OHbJ3dCiiVixzIgAN7/EOMhQh0UYuUGlpQaqgHjGK/dvifrCUxnovtquBHVyj5seS5wXqnimIWIG0mDh4XfL144EnqQyLYCQAeq/bQ1CLspBIghkCwFpJCYQidNf4BQHCw7bBBkfT7DlkOYH6sdYiRbDarSji8CNiwwGj1nOMrzmzvUGx7T2kRYyMhMI5oKoAiesnT9Dh9pj7vWakQxAY21MzYuweixZLVQD+3apZW9AHJhUAAMCeZ1gNu4rZFwF4eqlxtxCfBAJyl6Xwp2LCPWiomJXqvxjdNS3yNkOkI2wa5GILC2jdYxUUDgBqeRs6jYApNjwUD9l3B8BDIHwAJlLM1hZ8R2uEDscmy4WxbpAgExXMwF6tS50mh5Co/POpq7LjAChIf6K2jE00gbj/oE9AL/IE9Yw441WZhBwgY+Nn/ipLlQOQVErot1h5/pZiAYr/4OFh/8jioRWMRMXgNZ08VrTZABg7EEabyhHAjIBWoUyZ1vAKE3zafuXM3v1xSiDLKjPBj+tIBFLExWAGXzVEAoI0zQQ+pSaUJngAASxAPhlWKtI7zCpdS6wAHElLO3O3IqjxIJV0WjahdlIjuAMCXgZcCOyhagfiswF7DoQ6Q83mcEel0+n0LfI5K5vxYIVumEzjJgRUKGqxcoCFrCtpaTnxWqC10rjw+QbzKGhJXitDgY5mhjgAff+2b0uePUNKIgAmgeoAJ/fjOT4I8XlgOqEGAtsOD1Vy4oSdBJSUlVFpC4R4rGlEhlBHkJS2uAxILAbNPp0RXjEnz20ikSSb+j48BkJc5+wqAbCVRDNA/nJUB9RbygDWTpWSFNViVhZpH0yLkIAKIREAMoAIAFiANdiGMOICD+AJi8maWEAsz6Str+7tzaEnu4f2bFOLGvFiP8c9DVx0rOFSVygU2uH17uiET1wdpWHQ3o7ELJBbIYsJBlNpQQuorKFCmZL1Uu9L69PSspI0XwkC8Eyd59zMGjHPsFhKxYZkTAtoxWIOwIPZT9W2TCABBABoAKtAF8DUBkCdL9TIJmIAzzOedqb6pfVnXmonM4DbZW2hwJUr53sQ69jsrsokJRLn/E5vIBDYGFs68lFvPeXByJbccw8RzeL1Z0qqz6RVT+w3FcWhepWjSWIFz9ykogKK4Va1hTaNW4CpK/OUCT6ABAAT4QZyAbAhlZFmvWQA7K8GEajuXX8FheDQJlSCQXx2JDLk/ewhZ+oUuRv0Xn05nZ5ApY8QQAtIWLbecwhgzbxyZn0JCMAVhSUBwMQbuJwKyNuNygTw9YVaXoQA+FX6Bl7rTyDAshYGYyEA/4KZkjP9LIUSKL1pVzLHS9b3ToFHbnsPN6llE+NMBtbfsVXb3MqNPl9lRyfsty/gDHQ61ZqA0QcgBDq9TYFAJ2BdTzQZbB+Sn/dg/fbq9Wd6q8evpJ2xJ+8o5DIa4mUCTF4KppRBcSwAt6cfJBo8EQABAFBUEqi177sm+oCIGViftn48s7qkt+SEItx3X0QETBTQ0NIDnaGRjmGlOdRhw36vkNLcXAr/DZRWRqokRr/P51OJrSi0kgDAmyl7e9f3luzduz7tzPtJu44ZRZNOoy8IABRRD52QigpYl6pZAW4D/tVKLIdNdAEC+kCwqC0aCXQ2OVMCQK5/fVpvVWZOScmVve8XvWfT7CC38nisZ9hqNR0KAzkKjYQPwddCEBt0AACdSrg0FHAaNVmoRDwWIbVpwejS9l5RuHr9+ivVJ6ph/SeSd10jAB6vUurFBKly0lDGUpVJgAvVPRO1Ab/iPiAjqQWUWDm+E+X5g42yqHjx/YVUCLSXnOmtysnMKX7ppW0571H8bo9kiCtDHVYlHIbdbw45fb5AqVPnLL0/gNvt67AiSk2doVBnpc9Y2RwO8E6oBnL+m3JKentLqsfH9/amrben6Dpnor4/yLkao3KpPVVeQMIG56npfSoAt2c/ZVjOEpxgxAeCOflEQgDUQEUw61N2vaMdyOntLc7MzNm7t6R3MYZzm/LB+jejuoc6AoFSa3Nn0hKgM1RqFZsDHSZbOASfKtYOIybdbZhNY8ri9WD7YP1gYqut7AZt99rREiZZyw3LUwHAuRBNHEkjFrAFkyhycgDWIacgAqw1eaVu+qecbXXvNpCBzExAAN2BMPgeLyOVgtyD7UvtCHyBQGXIarOWNg+3NneEaHROm0hiBevfO07rLzlyg/UzTtLMDmRqdYZyJTUV0NIiaegE+8AESEl8IJoApVxLhCjeJiuhK9wIgPac8ZxtJVWZmVVZ7+/tLWnHXMAhqhCPibZSzgF8zoCrtKPjwP0dHZ1OZ4zzNzrBC4Q6QuAIOV3APCg7Aa7/xK69e2H94AOqs4QbPQI10+L5RMZTWEIqLlQBRiCbAPgbcIIVidlgdf1kTVtw3I9JCKGDYfqbAJC5/kpmZvG24swseIEwoAWw0xJDzZTg3dgZVmJKgzaTEu7YEUeBop92AnXeD+u/Mr7ryK7xl8AHjF85U30jAJhgVsDeuMIynhRIGRCoZLCAACiAQCjRCXITaGKUCcI40OzF4zvG3Rhr3BAAO2hpFiBQlZWZk5lf1ds7RxTbpuCBYSL6geYGMckL5L6z0umOtw4+F2D0i5fOrK/OHN87vqu696/gw5kz025gArBU5qS/tSCDrcZHT86FAABr+a1cAsAUbDEMJgPABCRAWGiowzQ3U4+pevQ3AoB0oLq3KisfEABXQB7xfZCBQw5+crIosvOMrzs2BSAIVgdIP7lBtzNQCt9rACEqAd0vqd4Ln5w4Ur2+N+tGJ4+i2cFzkrjJwE1bMiXIkIRvPscD5gDAndnPlJmSACAgAFl54AMozgxoBP2GB5/QZFeV5CACxVXFxSAD216a8yS1d2oFQlsDT2IxR8C31ecJjMQJxSHFHLZbFV5BaQP8XsrJrHqp5CUgV+NHxkvQqNzEBNCDYuMeZ3Cp2LC0+BlYOgBQkD7VUMEkKakJxHprEU8FCm6Nm90EACGrujjTnlVVnJOTUwXWcG91FhbBKqmSyAGgtLHgiTSINnOj4HCF47IE1uqSkr0nxqtfgv0veelEFqx/3HTjo2dMpRwj2DxRhhyeAJCTOMIeYsMgAem3Gj5I4gTJBAplhrr9QAIwF+oHJfaYbgwAEYESWDggkInrz8nPyqneO/6eKI75fB0OV0dz2N4AP9X2yeJPBlBZnSTzzmZ+TNSYjwnU8CgBoZwA8gMOtfqll6qrx48cOVFdXX2luv0mAAheZ2nITdnRNVwHUqTHiygrkgYm4GcJLECWIwIAUrSGkQQIXbsdjgAeYr0JAOC0i8H+ZdkJAvgkK2dvNZAhoR9rF0ajcSMYgjY8aPfODqOuyWZTMMZ07ufnZKfAwnuM/MD0LhB7kKDxvdXVe09k2Xftrd5bcma9/YYAiMzs6hfF4VE8y26l9HDyvIgETABP0qRl3/7/fo6hs34CAOgDwAm2824knmwL6gV2MxWwl1ypysrKzH/fDh+rcuBDzvgJpIPKHN4EtUcUL/HZKn/l62KirVJtnhFdG6dYwUbO4cUje0lJMTiSfFg3wHnkxDjawPX5ws1OX2qdCAxTmRWpSsUZGazu8wf/TXbaqvSpz5Ttz5AmhgEAAFsOWkQAMPFmLDBGBqoAgJzinKz3s/IzM/NBHyBALOKJL77UhnJY/sm8pYt7vG+H1PIvKoF10Ca22axef6VebIf9z8wvBhc4npmfdWRvSTUAUJJ109On2pPibO8KA5j35ABAOLDumYL0VWkF6U+ADYwPBLgCmOhQjkoDtX7EyQCg5FTlZ2UuQS4Ejw5QAAC9xe30+510Lr4nz5BX/ddT9q2+Gu0Iq+QVA2WQ+wSlBP1/ZslL8FaAwHhJb/UJMALtkzh+S4evR7GLYw2RwVQA9CAVAgBuBTVPBgDYQHue4RJYQuTBTU2mm3kALTuaU7Ikk9adlQ8moD0LDEEmxAWU9C7thPU91PnOmvy3F5y73HlgY5T2AM9uaAAAFNrD8fVntuVkFqM/2QsWcG/JS+OAwvoS600lgJTgshPrTEWUF0pqA6hEdisB8FTtHikpAJQOb8EpV6KtA0TXGjbfHH/4gZz1ZxZzBMgEZGXCP4p7lxTZRCEUAhis3r9+Uhxy3/HQ0B2xvC8o2uwNmC9nqgAU52eCG80CP7p3vOSlzKyckrS0EoXd1AiZXd0jOKpIkITPMNOVzA2iHzQBANlp/+4/fljbGu8FIwIgrTaUUza0n+Z18MEfN1eB/Tnre4th3cUYE2bmAAh2AKCkxSaGMF1l68QzIQ5s9Y9NBcOWHWpraMCKIrxJVu/63moQoarqvVVV4AZKqnedKFmfNsXKbm4D+QEuZMPiaooIk7NhSS7/WXpfWvrcLXmmFACwxWACsGGbV8SNLjYJJUCm1s6jIdh6sII5me/bM4tLSq4e6tC5Qc7Dv8EZMJepCdgbA4AZKJIyZcoYDpWxFp/pBQ6YlTVeXAW+dHzviV1gBa5MY5MwAWAAeMi9QMIjVdZU8ZAk1X1+OxChWSup9XGCDxCoIlZBpC3IebAyCSPIWa69CqIhOwk/+IH3gRaWLLnP5NP5bKKyyGgVWyvdIYytrZEcudHn4KdujXg++r0c4EDbQOwzMbUAbvTICYgFsyazfkHD1QlP0mYw7ElW8OJGAN1AGhDhugkCoJoABUui0eOa7kkBQGXydnSDYL9zuAUAY7ZtyX1YID9idQLZEXxqpbyZXKDvMSPwwZDqJh2i7b42693re18qqUIrkJ9fjQ6gpOSEnfcL31wC6rUR/VZKjUop4iF0AwjApaQaAO7PznMBmF0I6AJu99gk/AC6weIrJTn5+flIgQAEtAPFJb3bnqTmSiMuvZlaw0SVA+kqA5UBp3E+cKXWjVsh3sSM+vvr1yMRqkIJqN6bdeLEeE71lTNXJuEGIcpyjTm8dIRNKafyQNJeiQyw8QjArVj3lGMboiIAtGBekSTAvLtUVFyl+kkBAG5g/Tbkwu8TAlkIQO+VHHACAT4dtWGHk8aO2g5EcmEBH6a/xLZWbDIfbEM+ub63pJi8QDV8OAJepXcSToDnRDBiGXPgo3xGR2lSAGA3/A4AeAqT3vH9ABoA67C+xOvRanfkZGaAoAqAzOPSkQVCTJBVta03RzkE8UDA1wlWwOO0q6wokg2sNOL4B9t7vHBsEw61vQ9OH9ik3Z5ZUg2ahDqwt31yY0hYlAxTVS+VClj3PUUA2OMA0EcAECqoMzSGXk5qBgp1COQTAvkYDL0PLGBblcKE92yirRXXr+ukqDfGCVYiHx6xEQANRUpD2yGbMA7ONBNBhLcCMcD1s8mNYYmQYWoWKUoJgPAyAPDgh5FQSI76APKC+8sMn+1XIyE26fWjBLRrgSD5QQCgxA5vomxClmtz+TrbAIrmmLM0xgBGip5WWwP8nSmzm3ZhSyBQgeJ8kKEczK3lQCi8N9O+f3JzaPBph7sxIOSts0kD4owMYeGHU9P+/ZalcbFgDACYURHIBtpGeUvMpOQP9Le4dxsBYCcvmJW1jQAQNrVh40vzMCxfbPaDW/HjrDEvmNempiavs6mVskBbaVyeiNnFEnQkOfgO49XVL/WeWZ81iUeAnzAHRcVJU+ryyQ0kZUIAwB+2TE2btQW5UqQjVpDpIwFAVWFSfwVMlHW4W5gcDWBWNAH43PYsbgS2XaEozmq3K617UPwPNXSA0peGjJ3Npc1F94fuDpUq+VPIMgxu5RORAIAzJRAJgAaADJ1ANnhlkrEQc1we9eiMzTaaMnExlgnJghxVARkBKFj5TRQARE+vV9chqV4QZBeb8Iw4FY5N1gZk5dDWUzTTnr9tCQJgEqybrMp7yPfbTmceqAxdbfbuunr1+ecHB5/Pss87Pe00YHOo7f7KHXZqii050wvoVZVsI1cAZECZnA1Qz/PonN4ayVbG/WDMKFQ5AoC0eCUEQyv/IGg/gPdjIUJxAMDbXdamXYo39H6xacHF28gGYG4cPmzbxrfONNhqbWszQcBYPO1q29VnT2c9O+++ec+fPn0aQZi2JEswtVE8YMN3yVq/HqxfFYQUEBGDBvSOT84EaGPsdLrpCEBFDAByTP8oAPBqLAB4EFhPndxqGzqmgzYREfbqblQW13ZdQwF1YPESKo9hcSQTKJEGAK7PZjukZG4rzhpsuDpt2rPP2sP256fB6zT8ZElJVptNbTDFiKJ3fSaagMz8zJy92HvSa5+sF+SntAMSAwDqNABkSRRzux7Wi3wyKgQDF1dmp2WvfIcAoCF3jf4BITK+AHlQO7cBVNs2pq6JxFwzwmHAMCAnB4gssoGsrCXb8lXpbXsSlne6uAr04/S0af963tU3H2iyz5s3bRous2rbNPx2g43GjoEb6OVuEPhAMTqBrFQ0iLHEaAij106sq9UZFkoq0cMVOvz+IL+xCoOBHgDgidpXEQCZhoXt1vm12V/wAGsoH4ZvaKvX+Z2elDYAO1jOchS0Rj5mx4QI5QMAjMXbtr3Pb2GxtS6zibDlzz/7/PPPPvvsrqYVuhXzm+fNe/ZZkoNp94nLljXwOwraS3p7i9GOVEFMUFVCNUE2wdsJMWPqIk/j2B12+HBuK2bFyiOtMkEKk1yiEFQ7wPNrpyIA2EfA5O4338TBHk0z3/QW4kIkKi3xUMAccCkCjqxIqf9r12JP7BtvaAAI+YuLafOBCkAsuGR9sZXTyYcPN4WvwtKfnTdvnr3jgd/CTq14wAVC8CwqxPvhJv+bdPYFIoozvdu2AQPIpGiipHevMrE/VmUoiZOHaKyPaxRP9F3ix6hw8PRdHu857CK75rn+hcwQgD0xALAvIhdXXNfz0XcaANjUL6aoC/NNZ9ajF1oZe2Vzq/pvNGDF+WpGECxh8ZIlmQQAyJLu0YGRjo45uzq8Dzy6Qn094O3oOHDg/pHrj+p0L5gIgPz1wARzsnJKSJIyS86kVU9ojRRcdHo45E3QTiaqc4ekGABibsDxNzICoGjfE2lTay9iWQgAcqnnnCobGQ13igAQzTSnVP+zRy+8zkznz7+hAiDkl2BCjApEFA5v27bNjgCY0JqsePTRw4cP4+rhU/gvfAW+BK/frsCno/O4GAxtAwXKASnIynypam/JX8WXhemUDKbPlYDOl+CgNC4sYbMUB0COWaGzGyReA+AJAwGAFoLPSebGngNwUtvhFACo2w17/+XRzWefO7rWpJlBCIiyinlOBA1ZFSAASICZfVS3IuZFy37Uj1DoIv8H3c0aL+ldso3SquhOIRLIaY8fNof7DxobpPM03sTZJVTDGEYRWG1YquZ7ZG1+tVegkZvxABSi4rm1qppeEGIAAJBxEKxgnsBDUfhb8eMrx79cu3ntbZu1yh2yp+IrOdwIkAhU5RRfWTLtWRfsOy04Zv3wisFE99s3r05bsr6kqrgYywtV+RhO7F2fkAlQa4sB3rnmSDi93ljKBBcZbZAADQC8nYBWOKB6ARUArgJ6mk5pbPKhBOIwjAgAKFBWv89ldowKEzuE2dm1xwQOwFdffcltAAegvaoEdg/ZMASEmB/PAkMwrem3K1YcxhcoQWT5j/ojn6BWXJ/2X8FkcBcCNCgLIsvq3pJ4DiDS8RrMsY7wqlKcAvTXez2RfsGIBND8zUWLdLoviA5GAHiVAyDqr/tdojIAOqDSGdUGqP3eRs9wkh5x1vol7nvr2uObX/vqy7WtMVzAilEw7CE4+CxeIsmc9nzTCgTg0cSXX3shAA/Yn0Xym5lJ9VWwJVN6UQNY/Gg1eKpOYyV85OSNxRdIdfz8AWOaDaB7jD26LkG4rHtTTgYAM8/cjobA9QWLAwCTK5S6bErWJM9Ma287euzsK5vXbn7uq/NvnVUBIOAye3thD0GEq9AMQGz4/Lz2gRUr/Lj+wxoKuOpHI6tf4QcjcLh93vNcc3J4Zr1qfUJfDLbtK7jMyiAD5TSHxmI9tHasx+icjotYGgEgt6sLDIG+a2ZhBICpEQBkWdZmFKmxABIhAoDnGOmSsyRW8Lkvvzz/1ubXXtt8bPN5LgHqaU4hs6Q4C0PizCrixPmZ0+aFr8dqfpwMrFAtAwAQnjct5wRewZKDdhTUp7q3WombJmWrNDqwaSngGA5jrBqKfbTobBvY0dURCZAp2KNrO7W08J7aJyAWWKx2R+DYVFkbbiwQFabKqMiCNOmCStYTRQDVf+3a1547dmztUTSCb7SqZEiwKnZae2Y+ZQV2VU17tvmBFb/97W/B9SV8/C19oI9ACobnTSsezyIKBLYj56Wc99vbTXEKENIZw8MQNwfGzOGQL56l0/x5jAW8YXg8zgQjNwKwaDxYw6lwwcoKNRpUw6To0jZRLCCoTcIeD7oPlkQHjm6G7QcROH70FbAJa5+LKoEVomEeFsNCTuRMuzqHAIhZrvYx+gIJccybVjWej8EE/mJxSW97ggNECR/D5mMnP1fSEX+IXXCEwiHqkmFCTDCUUB0hAAoiAMharChHEzsUDXIAcNa3OUk6Bn7s9aPnQfw3v7b2y7feYK3nL5yNeoKsEuqV4M7wBMS+pY/q3PMvg9fzzPf8lj6C0Dv5x5866aNbt2Jk3vOZ45wCY6fVlPWZLH6cGg2TN5tLfT6rqBiTFCxASbroBFkcAIk5QYgGC9JWrawTtOEzKQDAiNiUggnik21eeAFU4LUvz78CMcHC429oAGBeJL9qWzGmBcEb5mRdndexwvjnj/zZYzr4+D//QRf5/M9+o/vN7x/5e/j454//uU43HwKD6uJMzKpnVq8vycy3xo3PweEMzsqRYUEoha13uEoVmz2sj5cRdWg9AlCRCoAMygfM2vJNKgloVesiN2yPQCVYvvD4jI9e+3KzwF65cNsxIeIIBKwSLuENM2jVn796v+6xv3/kkX/Aj4//lD7+UvcP/OOfPf74P6gf519FCchCGpRTvf5KDAMgp4RnaQRzh8McNtvAA8B2B4yh2DMMEeJKMw/WpZYATIk9uOVlJdJDEAMATkPhlTHhRsEA9/l7vvroo1vWFoEAXPjymKC5Qt4twtkMRYbTnr9fZ/w9AfA/Hnnkl7rf/OMjsNzf/D1+RBgeA0geB2kAALJ25YMRKN4GPrA6CgCuzDTiEkSTEA6UmkNm0TziULABN65uzYsYQRPvcJjQARafFH3ww6WK6gYTAVBO8qwwRhr9eCnCsGkiFTS9/gpN/phxy3MmNuP80ePHtHiAvr1fEexYKkYteF8DAMT+f/wTwAAf/+dvEABYNEqGkT436h6+Oi3rCG1/b0kWDSZhkYXZKpHgCCFnoDQMDMjVQSzNY4s+mcgcDrM43NStDpbJvwEAH07Fwog1OQDYXqDWBSDu8pgd3rEJWUHMBFygEGjGV6+Y3rjl+Pm3UAJMb0TjJNaOvU5o0d9//irYgIkA/KMKwJ8hAI//hU53/zxMkFVV5VSV9MZUhGmOYikFM7DokCMs2jo6rTSEItYN4lR+X5OThEKdK6NPcWrim5jK0AQABIylTyrqwCqPzkh3xEx0g6/cdtvx118v2vPBWZACAOB1oALHzrIoAIK9HRuGwBtefXLOZABYMefJ59H+L+mtsttjsiAY+XZCOFMZxsGcoWEB1h5gtlKPx8HiABB309EmnhDilaGkNkDBylD6rTiBS55oAwTiwjyPY6NRmM6kALDnLlw4en75B8den2GaATYA1n4MCUEkKMD0yJViTO8//+SymwHwZ4//HgC47/3MaviN9TlRe0ILC+GRIGNlKZ4U7xBwGkVg2NXPM0ixRJCKTp5+4kF46j8FANZ9v6PyeI+qJHFeAJ/9HoNhkDHtaiDs+E9QAb7Nr689DqHga2tfB49421qBvXHbbQSA8MorJj5osh10AA3B1bO/TQUAmkKj7jEAwLhiTkNmVcmV4szq92MLAXxq2LB5rKPZ5cRbjTD1W+nCrqO4WV6idreHe4iqww8ldwIAQFEt7w94NRUA4AdP02x3h9eZdGgA/MgrrSbrsbVfzZjx0S3H2P6150EAXrtw4XV88tfPb9ZMwf6sYjAEVYOtDxh//3gqAB5RAXj07NWqnJySksy4QgijLg2jQ7SZBdCFgGJr4qM8Ek4yMzzbhdGrd7vMbuAFsT+gdgMC8MwfmCTLyQAQyg2fMDUl4tQZA3glUgIAQITXPrd57XNvgAFYaz37FfDg1tuOnkcAgBM8F7mS25rf3p617XTbw7+5GQB/bnygddq2cbs90x4/pU0UOnGilJUmpgQCjrEAPNPIBO/MBH2/yUziStW9ntQAXFy5CgD4N59/o4VLMd0RXL/rDJfUsX02L/Y0JHJhWubCo2uPfWQyfbR2+evPzXiDCa8fJQDeOH7b0bOx5QIh88q0wfn/EAfAI4kA/P3jf/6bvyya1rt3P0u4b4HOAjkcpaVmhuG+P9AZKuU5UUFvmnAxhesyDR+337BH6J0ts9LT+tJ/ts+kjaRNkAC2jrrE+BgTJRkV4ghcOA9E6Ku33lp+ywxBOLv5y6NvkSU8ep4f8KILFdAS5E9ruf+nAMBvkgDwGLcBAMAvH14zjXZ/wn0bOKoo3GEWhvkxM8qEiFZvwBEnKlpzAALwidYllvTk2Dcf/sdsAODWWmsqANYYyttVWx491pHoBVrXHr3w5S23vLV289rXZgim1yEqXAuCsPa2428BAG+c3bxZEwShYdOy0r9ArpcKAHCDv//rZUUNsdY/NgtSGg47zEp4I+pC6UgpUEKvjwbvsInN0nhytgLHnyYHAL4MXhA7RX9XW6SlROIAEKg41sJYHL0WEidH4JURx9Yuf2v5a2AFngMA1h6/cAxgOX7b2s2tprObj194q5VFbIFw3yOPg7tLBYARqPAv+M0kwkQAgqWuDkfYHHaUuryhsRFwhHTowhs30Ck4ROO3zXjpi7WcOkVTaID15d8RAE8YlscCELM4qb2cGgXJAjUC8VDGkg2PoSS49Y0ZM2Y819P6xkdfnV8IW/7c8S83H3vuubVHb7vwXLRqClTunx7/+xsAAArypDBR/FU3WBoaAQJcCjsvNge8Cm+rqxfisiFCl9dqdaG9pulf66SUABTtw2ZpbJevSCEBKEKfqcUhm8vT5GoKJBybZXzIC5/sMMPU+vpHM2a8dh5037T5+PHNx17bvPn8hc1CNDZizDYvEQBjDA8AAP714P12luxuGpENd7g6xhylHaD7QoBSdKOVOmNiHBTS+Yy6AE6ex3PvWclNYCEEwx+sxHb57L958PNyIYUKgBE4qXA/KA4b1euTEtPCa996xYRTAmd8ZLK+DmLw2tHjb7DWt46vPfbcV19euPCWNWb9yp5X5v0T2YBHkgPwF/90354pUzKtEwbl4N46QqFSWD8IAVB94P9m7wgYhARnyVlbSOTzdMrk1AAs3vLfbu/DIzNam1QSK9hGXJDahIgNe5UJlVhgfxfOH18Lr2N7Xj/22kczNp+/xcTOvvUWsMO15y+8dTaaIQNGOOWDtnn/80YAzDu0p7pELQXH/yVR6OgMjTk6XA4T9tc1MVNT/XCiZ2LqRaZ0BQcrT5kNKaQWqfSC7DQaIJOV1A1gRFxOKYHITU+kcIkInH3rwpeIwObN/MNXM5jw3FvL195y/K21r78RjQkEe051dc+M+/7zDQD4z/ed7cnJqS6pzrRPoAGmTjxxGwo141BtHVjBUnOS9Wv9192MDRowGZCCBmW07wMnoB6bu8hSACDUGer2UxpmhG6L9XvMEwBgb2ym9b91/vgtt3z11sLzwP9mQGAIOnDWFNs0AfFQcWZ+/pO/gEX/1yQ2AL1D+L6exXjkskRlwrEABAOB0tJQZ8hhNo+Alrv6+Q1uCSfoXbtp7H6gW2KfGLTjYPKE20cwJ76BAMCDk39gPCCc4AfgPfI2kYWja/Q8id0YmPwGJozrP370/C1gAl9ffh4iIYgMvjrWGts0ouSXbMMyR07VoH0+5gERgH+MB0Cne8DaUFVSjEevt6kH5WNa0PsrA6WhQGfHWKnCSgM4ZVVMfj+bT+fC4ZPA5E8G1bIgS0AATMMHK3GUDj86y8lwMgDsJw1rtCHWrvrmxLvDyAheAM53FP6/HJkw2//6MYWZPrplhimyft47WE113pycaYPLHtX9+eMJEvAYZgIeXXbo+Zy9OVgYyxkvmRI9IYUzXNh2Z2VHU2VnabNjTqljWEi2fl7JG/UG1UCgQhMAnChgSUwI8qOzeHg6bzAWgDg/UMeZADUcBCdmBtEEHDt2bPPmY6/TNVmYGzr2QSsA8AaLzQ3uz6nOyaICQU7V6UP/xy+B8MRLAGYDf/nwoauZ1BeFlcHikmol+ga2wZ7Oy4EdGwOlYx2uTtp+ZkrdJYwA9Ggz1RizvOltjDtInyGZvnlKPT2eDVRozUQAVNFdY8jbP4ENswQqaDJxvo+fvjEDDOArH4EAPHm1gWmZofZiFGxaXVXm4Nkw8MHHVAC0YOjxx+9+/XTmOB63xS75qm1XSn4R+f2GMkPtxq63nRtDzaWdJP5JrySLzniQsFG6HEeBFgp0L/NGJXoPG07Ztr+8IQJAAVIhOea8CDZUqAjYI2yYLgUDUzRmZmLyDjFYPvCAj15be8stMw6xJxfnlbVp3/lFNWl2FSKQU/XBpnmPcDYQAcD4+0fmtX0Ai6YjIkuKc8AQvjSH/7KE6wcAfn7HC2+7Qjs6S4Xk6xcFFH7WjS0u2ghErAhSE0WnEDUDhdQh1qcOUID/fH5SiSZFqGNUZGZKAUtKmaFsv9onI4y5zA5PyDYhL6S+Wl+75aOPZrwGQQEiUFVbayhrwPMGwmDm+F6q9FHZu7hkyh6R2AAvifzjI8gN/+I+8VDReDVYSjwmAj99Yu/ebYs3CXSHb4XBYNjn/fkdd5zr9naGWdL166lm5nZ0uUdpispq7dAgE8/pNjbHxQRyhly3heboEADZt9bauSNUASCTR7VQCQ8ftqvxAJ2Bp6GnSdsE95y/DfzA5q9mzFhevvDYjHdmz06jysrpijzD0sw57+MBAjxJWlxcZBLFeYt0YApx7//x8d+Dg53HrxYCqpCD3YX5mXMyl+BNpi0Af8PJtDRD2syfz0/rnDlTTtGwqddm3gewhokXAfAuaHAAAz47Xtce6wSs+56KDFHJTp9a28PDAeqVZvzK441P4tWiTMijtFAUgEolaZWYnT1/4UvgQZtfe21hXtqi2ctnzLkjzXDyk9V4W7LBsCRzDu8drsqhyYuHNk35rfv3FBf8/vE/W/To/ZtsfBbh+0iDUADuLqZfNJStW12xdPbszzbNvGO2oXZKMOUYI+26T5o0j1MVkQUV6kU2sx4vB7Tk5sbURffUPqENUcE5MivVeEhQ5zTrZ0LEfYQAYHU8KxKZJEVXQU0MCVuPXzgOUfHmGR8tNxjSHpt98ZCwJ89gyOOryPus6u4TOVXFS7ZV2bnhPL1mTum/fvwvCIB/mrPsntNPch/L7FXAhUuqx+8uPmnQXmWzP51mnvmb2fBGg6naZbX5w3TrAWkAPw8psrfdHfEXsVEkFDdM7Sm6rErQF/J5kbvpnSr5Vbk8KYBOYIz/Ac/E1CAzHYO49+hbaze/NmPGQtjv4uqf3j9jxmJtD1sGre+f2AtUKNPOhyKK4tVpn2y6b95fEP+/772WT/LVAUAgBO1ZVSUle49YrYMtFSoIeWmBBXf81T74jI7zJ+/X1Dv4bFnPkMiUPEMZ7xAV5XqdsRP3D4QAi8CFdFbiYMwsMXSEWEBihV9giaVbnUqHtwpiWoWfHsSrfUJ4sKNSERLjFOD+sP7ja7FN4LWv3ipbsmTx4p/OXnjLjMUnDScrTvPsrj0rM79ddZZ4MmbatNNtDfN+6n/xFw0Ng89Oqx4JqiVdpJfvZ9n5b7WvrihHBGYb3c7PlgKYeIwrVb8wrxyMhIZo2/LV5q9Gmkg0Rq5DIleYkWHftyEOAEoNS0z+YqR0rD5yzQ1d7E6dIlatYdLhDChJ6KDwCjChVtPZY19tXnvLR8LzJ/OWdJ7Je2fZssWXGuL7qJmqTcKuac+e7unZU3SkqKjn4ul5z27kQ7Xj/Srd495wCXTqBZ1uNqjTEpprl6phWxSb3R4FFQD8Rpke2//4DZmkuTQJ91QjCAEWxlfFAAB+4Kl9dHWOvil6o4FjzBsmAECa1kXYoDZTNAEAToTOrt289ihwQID/s8xLZ37ZtXn5DJb4ovWb63U/zXr2+ZaW08+fbml5/tnnP0XltSZBAL50GtZ/x+wzSwAAtFU3OiomOOimY4mfG6cGUEdkSZ2/EM51FQp4l/rLT8UOVASH+ERtC8PJ4d3qDz+Gzs7bZKOzZ+vU84NRMiiaoj07LOoIj51fexyLAeC2ly659Fe/nG1YeEtEWiLMWFSnU1eO8x7x55+9Os6P0BojLpbF1uVbZuvcv9y39DMAAA84JbWAQmOjOkiLxIbmp6g+ULcjMr7L6QuBP8yQWkEDYgHIzp61pYJujhZIAYweusy5C6MfoALWch4R8cIbPtTYiFmcSAdb1x4/fuG2swRAHrxq4YG//Ch6xzTTsrYKPzFq3JH17LPTnp33/JTIqMWEEI9umTLvgB/dpxpDazITKAuiLeQbARKIwx75ZTBY70IfeM2/wyY8HLnrpV0UAICLW/rUq4ijY3X3tdPgXJxk0mEdLkVN9+DlwjhBAqfKRvhw90i40+hKxoZe+RI8wWZk7qsXc+t98vRztz03oclbjAzQ2XgAtH/8xZjBmnEz+/GEg9OHvmcRvV153Z6kTlC99cbrxXuPBQDgM0OemXwAWEA88y2dUi3bATADNRn7X34qPXGwMu8aZ+KwX3c3PMMA0J2gX/fik/B+TBrM4yUiNedm5GPSk1SJbjv6uioNa/IMeScvXWXC8aNnExIbsbdPGXdMq34sdn5WzBuz2Bsa00D+V6OdYqmm55CI6ykOylIDYXiWN3UvkhrJ3YjjY4oo1fCiYEH8YOVVU7d8g/ZF1Hs/bSDKYwwAaD4AQE9d94ZI57yJNCq+Js8BOLbwwisR49VS8clVaiS/7bgQV+ONWiVubeIHiBkjs5po/43aeLVF76y+h8KCFOel3ZoN4XOQDe2qC7iu2/okXQWMxgBnFtRMp5pYwmhtHK5eu4kOTuSa8dgS4yfFHmvA8SlMirQLwVNZOR3yChMAeJ2KoizBjh+/LSoCTOPrqW9XM6qhLoswTz6G7TLeo5OKBLJuv1bA58N/LqouAAPhXSLDa9NFvRvvy7ZMl6wv74xcMJAWuWBjFbWMQkxRWIjPGSSledFGAJBZs0u8XYhnHb0TS+XqwaHEIPk5qgwkTDeILizp5Wqq/MfhND31sUViadoNC3gZSF47TkUB2iPnbveOCMxiAXPAuprM4BUwEo7exp4WvWXqw31Eh5l6uACPT6D9EPQmXimvUM8PjYTGnDT/IP6SMSGaAYt1eoy9cT5qBbDzPLr2hPWreGgXmIoJF9X9nMYMT3jRQHmBZp15dntcIMM0UDZDBgWQF1RaReGuXBmvTZfkjxsZWMAM/TcfRi8ci7lh4onaNRgTY2Cppzn6I15zpB6I7TKDxIfxcH6Y5l2wiTKQ9Lb5zVgrZHHD3uj60cT91wTCxS+V9SZ8eyTloTVOgQKAnAC2XylTM0FMnEmzuTAEwEuzIRqUMBAsqt0w8YYJRGBLmRBpl9Jr58XVHBgfrRm5489sijRjJj8+Gvu157BvRiux9hsj6/elUAMnUUVP4pcdKRo15Ua6650N0YFA7T4wcgFIgndpCFgoEAIA3nk6vS/FNTv5MZ0SdChrwOMlcgZh8WBknkYEGceo7abHickPnDdFeF0gOjXFGPOfWHmgW4wbE0eQ+5NO88XsyKgfZMas5zsmKfxG7EIggcve9HiMugDmNQgCGUCAOChvQ9JrdtKz/83KaHoc347f805lNkZ28KQ9SlDNDlO/0TkpAJ5beDQCgBJhpT4+ZdPoTATAGKCUb7874c7BpGfXZY5pt3cAjTIW/dFcZ1AqUH8K2PF2sOQK+ED1EukMEICVBcmv2spO/12tmh7XI7XS7nnX+ewkWldPGuoijeAQzbjxALwi3nyy0+YYAEyOEU90wcYklsAZVgO74fgBvAE24WJf0sAwzwEMID78OqRL2nhMC94LFhzQPYb1DLxIupB643amP5jisrVZKz+LHJ5QowIgp8AG2inCbFErpZwRc2PmSXrbTCoAWIJxT+YG67nd5QMW470jZb0TS2ED2hgmUZ38U46DwQoxr821dQir2k+KuC4EoAJ8YOrr9mrtvJgoayTMeUQJD1B6kElCneGkVdIYcdgYS1sSzvPGq8DRKBG4yTW0+OLviELmrfTEMURBThxlhUNUjZqeoumvMxiKSAFkfrA2t7GbEHI2MwYikZGBzZEpr9tLn7ryHS4CgtptuANbowSv+2665gng/UwjxCr3bp7QpMYmJAtMZ9+IafcULutufAN3c5QJ4tnQmBvZkc31B4WE0IrCBT8dEkQFqKCLIlCLhhqvDRyOhF0Noowu4IOVs2J8wMQrN2tPq7UENqLiiq8umiZLA8tXq65w2BPwUvox4dCuYO43TZCB2FDA1NzRkXK8tm9+Z+QcMD/+ibVeNBX8DrZgfX0wFl6ZG0GjV+fGmfr2PEOZnME58PaBOCsaUESZauIH429dTYu/dXfWSl4o5tUkvE+R5ur34/gfkbqueHZMZGbYkY4mx0QFGHN7J55nj/081hUkviptYlx3OOV4XI5hh3e3nsgOkoQELxAc8DSL5m4zV4AsHgRFTTjCOuIwo2uvwVRYlAUnuXaXQiKgg4UynTyzwkIsKA6CF/ODvEhQtl+KXnKIVbLEKr4xcdZEvFnE7/lTAeCd0PcaKUiq9nM05vv8oJ+5UeYMiChQBpUCxCHtT/jrvY4g3VCcixYgJgxKevFyHzgCmqeAEvCYTaQJPCQOEEhikfl0nto3ppVhBUFMaFJqouvkbjD9GgNqZ32yi7iNE88mRiDgLNLJYq/4Yqq55NnTfKBAD4ECAC76ej6e2uNq1FOlGHgAkcCv5/Zl3+Tq7dp8tIMia/RvhL+lF4gTeXQbeZEAuy74oF2eIVQP18c2q4P78Ak3QACvbA8rpRPW7+kfc5iTFZ1E9W/haOfd0TvO8Ln6Rxvp3mM9ozRYXjADxZdCf91jYQVlBPdIBiaIAmA37Ey4d3ni7fPpW76x8XkCTRuRQZE/GTbiJEBGjQoVvIU8qtHhUiVm3/ip7uSnTGOSAjwo1NxBwKvlgiJRY6ylw/CM8Xuc8UJBmayfTA6g3oy7hMMPg+UaBWRi7oA3YFx0hGsGLj7XUpiLJHBLggIkASB7Q+1qDAqZ2F2PBSW9msNTWS/Do4h461A0wB9zB2KqhWrAn2QGd3RRNPYVl+yo166NDmi3S0feZUKfKKm1IwIAGlM31QEx8MckgCGfDAB8R84lDlwqUkuAxZKL/8vIOF27Ifsmt8/TxYv7FIaXa+vf9B3h9qcpap95/2meNdax1+N4UO2J1eMVHpZMmVnc6X+fwrNjxmGc++IxR36An+GNQUCvESh0hoIWq+LkTAdeWixwB3CRZsNieEgXr8006nY8CSJQA4snBZBPfph493wyALJ5pRT+xNDhv8RKBZ9R2gluUE91d6y7lsee5Grm+TFRy5lRKcoVbxsZDWCIFZTh3c3q1U1eDnMEMQqGXXHnYLRMGkZEek2G3LTHgl7NAlYQBYbtH/CH4DlFNlOHCEjTl+n1ubwzdFX2zQGgmAjZEDiC7f6tnY4u7rQhrJa/MPMhfZvy6DiZhgBmeZ3aPbxcMnkyKU7mxVHnWFRQNOMe9PGzWDHuT6RkWIxQ8Xo9MU8vowQn/qKX56ZpGIr8Kqw/iPsPe99Fh4nhx9h2t+6nc65da5S5C9y3c4IFSApAwdQtLzMpI0KHOZNEE7A9cITMCrqCukiGUsTR+Tqjyxpx2U7tlqRYnQb36E3AhN+PhwZEZlHxN5ttpkoIMgQz3WfDST3tN4S92uXsNA8FMye4fiQA5dwB0L47PfODLBdCwekvoCwKDIMA6Q9bZhX0TQIA8BNkB1HgxW5jdOwzbsJWO5cBCAwrFCkSG9NsUKNLLRvyZC5ohSKohtNkDgpBpw5MtrkxcRTMhCNPI24ntTo6KdSk9fe79KNanyp6UR4BO4O8CiJdNBjKgnhnuEy2725BvmsZWD+JoeGEUFbKBQqwpvbdRBeYAgDsm8OoUMZ0YyONVK6kEahmP/VaEQKrqU4ZQYBvut9LZzhEq5+qXHqnuuWisBtYCWLkN3pj8xqyahpjqY24PRIrYYzPCHiPeVSdYCCauj2c5Ltx/TgjPAcIQBi2GEIg0VKv60TmUJNrWQauoOYF3bhIAqDkHUyiAMkByF41deXLgjpbR9Rv50dTxCFKUu2gyc+EQF2MDGjXRdSTGJCTd5jcGIKQgju0RbkdCaWvoKsxgUoy9TIeYyjI5yFdhpVT8wuwINM5jULWa/t/CdZvhv0HAoQ9IkdEqasDud+C+jEmXXMBmwcKwP6w8tcTLWAKAMAOqkqgjyHjPIIx7rDyJKkQi4CoJUjwJ7CjvJOyuGC4yTiySFyL5w3iR6GMcicQPyCoPmpEKDsaohJBPRMdkUwh1WVkCH3B/p0Mo/zDdglv6h4TRYsfUBClBbqNYWaxQBAACtACCtCXPlkAsFZaO4hBkdoxhYJAD7WxWTHjTbiqDGAbloaALbLLzlIBswVGM7p5v7YOAie2w4mprMkZx5kwGRf26yKxONa8gIThkcHdjRGj7O5GnGSQe/D/5WaU/0LGGfARURigIuh0P5YFJfQAkrIvuQKkBGDV3C1lijZ7RGZaQXBjA/ldtXsXLGFZkRQpmorDkexFwIxbxQmeercMbKGfl66iqYPuUQf8nNHlGHXFRPmoTu5QgCeHXUbyqAiu+7Jbqx8EKA8B4h+E9ZeZaf9lUV5A37WTEbaL7AXdVgAgNxfvlnv6zlXZ3wKAmOSQLBQu06sq7muPsViAAISGBjuLJMlEW783ktm9jL3vfHQY3kygGHW7FW/sMW9Q9t3RQMgUA4zZDYTP5HkhqDp/F2cWkegeO0GxCJyRESzT7D/2w97F0z/GyvneBX5SwB3cAEgXV25IT77+VACAJ/hJ7Sc0ZU0QCsdCPs0XMn1EfkH6B/P4bZyRFFawNOR1x6b3HOrkfME1QhfAOMTYs8Da/RLOGNMIRGB0iGcAZGrYqddHL+Qxelz9jlGcdwTqjwkg5D88BSZ9fK27lJd059vE3CEJuxu4ASiq3ZnMA94QgGyMCeyIADAq3jeztRk1Sps5SyMHMS4wrBakyMw5s5mxcJNPK/fAyvlIo36N+OnjUyOOZMM6NbNjXsSzoYJ6X4DRQ2521LhoCKx8hpSfh30gmvx3LTBTAZiXdEX2c91jwIPRAJhe/jA9O/tbAgC/MfVpPoJIPYaDtXcMvKiZXKYENciA8hkIodq3gOe23ZXU5BJuLnWFPEbkaoSAf/fEq/rkSKkc4cG3pexL5F5D3pUYMIEBMO7e3m+me+mFUUDDBfudgRUQiP9w/zEAeBuiFUyE0i99ahOH8IFJAYSyp+eu6kv/tgCkF0Bg/I46aQ+LbFN4foy66ZnQ2ChwM4QdVOVFXA3IZvtGwtrpVXMAvSDvXWjqj0AQ02sFEhAwqmZSa5Tkv9s/wEUefOrogEtPlWhzGJevAw8gSWG8qciewUsADDOYB0SWIbF+Pk7VdR1Yk2oAat/NLkj/9gBQdugSmQHYH7cuC4NrmQ/nBFbkna9wIsJaQBIvCSoCCvorp8flMCvUuoky29/EJ3u5zELiJXPeRf3g6D3W2C8yIdi/mxfMjANDgtlxbrTb5Qp5PW6aD+XB3r2Mi/BH67j5xwNBXdxFSTWMneLZwEVHMA0oAwXel9oA3BgAosSbyAwAP31gB+aHZD54GJZ+nTQNTaFkR1tsZ/xycuYyqpcqeiqbmjxuT6jDpdlFo7/JEbm401FaGnbgZThABl1hR6kjHOT4mKNm1FgfCDiNxpg7GY0uPaieGcX/VZnvPwDAU8CfUv0KhQFeJ2C/0ABaE/Pg3wIA8Bz3Ut8MykCjewfvZqaqAY8LVFJIamAAn0G3M6sH9+KzndHCJ6iOyeHy0gWETs+IGYyBebebFuD3eF39waEuf+qiCR0GkouwYWwPV3+I9WX2sV9rAauRRK0oTjGwsu/e9NvTvzMA2Q9uWYo3UqOXPUd98nIjhhwqL8CyK81rYmiQy9tVIRCHR9xJbpYOgF40jo14AyqdNTZ5Isi4I5+6AZVGvTns8kyoH7m7aCYAkh9DHXg/2JlciwUBsFznYo+nApjYqMNGN1q/ULbl19l93xmA9FXZfPa6zNuNXvzrv/bQfUuUdADKizeDm/B2bsmKT7VO0SBQHF6n06MqMqzJ29GMLFh2aR7d3dlhHnVHxANC6dKQxvMhoKIEksO1u8njcUJ0HPAGPIFRSnALPbj9FzOI/eJkuNy7AIAFlRvxfWY3oJB+jBSY4fpZ3ZZZ2avSvzsA6VPTN6hNAwxlABm6Tetew7hQZlqmkLUAJShfg/SIq7nerA+a+x0OR1i7VlIZ1SpCbgyYKHyqd5jpq03UFBO5fLrJoXkSIRgMgg/o726k08DNZQZu/XgBFP5yDUhA4/WHm0f96jNNf/hNMxAA3grwLizh+wCA2REaN0cIePn4TvQJ8JDtMYYb/aGClqA8XxOCRu9IMOY6TUfI44up04nDAYxyyDcK6Ch9AWADyu5o/4gn5DBrp+CGmvzuu3A8Hy5/aZFq/eCJpmNZQGIf31FpFcn0jNssp74AYCgLvnrlhhsawMkAAG8wq7aC6oWw8K6AVbNyRjVjHAwqggaBHTv7K4oEggDCWB+sIagEzeGxUEyd24PxocuPAX9kADByfiMeBuuvjFF9t3fE5XJ1hPBrP5/OrK/i8ZNXg9z64fbPPOwPYcZBWmDchaqPetk0DGKB8i99UHvz9d8cAHAFO2vXMbXriJJ3xIx3UP+pq8m5yOnF2AxblCldChJqJQSG3MnsOHUZU/PNZUFrQRPVsZ3GUUwQJCue3/G/SuJq7BZeaM7QnD+zvE0rRh75sR+CZwoGdTv2q/KfDxFAdvr3ByCKAM4elpZ1k6j50Nx0a0IdCGsIKOvwKsE6vBaRBV2eRI9W70KyhOzYXcpJDzJL4g8juPDdGC2WXo77NeMdd8ys2X+abH++zLcfn+Qu7aeafiHK9U02UUL/92m7KFEOtKV25833f1IAEAJcCwD2IZ6SQgW4S7st2q01SqAiCOtICoqI3enPeSKXCYNau0yaBfVQT5usVflJCAhORIj17/YQNTC677jj5/97hmTbhMpfhq4fQz/4eUGuuRbDjmb68GjDOaICZP+lnsmtf3IAICleh5YQFc/h52USVcQrrTZB6a737RKplIoQWNegLTh5qY32ODi03YUvB+8tDFMIjFcqi4mzf3hrJK8eCMGh/u0zp0+fnsHE03XlBCkpvz4X892W604HQysTMRkQAstvG+cjX4/s/50/EAAcgXe0zglcOGbHu7R6AZp8QIAm0FKaUlLW4Y7l1a1pS7ximi7vpXQfk2NDYz0dhyQ/aAxGAyMmDq6py4sIfwbZfpFtf0GH5ercw7PtQTVJCjZp+gI8NU/+n/Y/O/2HAgCj6Z21dYLKivVuIwKAGreV50iAzy/S+YbVhgFSBHsFHfCoGIxxlozXs4zJbi8mgk35AY+eAm2aYkeyZMi7aK7hnh9Lf6J8DYfQY9Jrga5dTYRhZJK7DMIisn8XJ73+SQJAdgCv5cug2LCxa8zGAfiUcgS4KxiP2pis+QOEYHkZPzLJzw0wvqphb/0oH38V1/GMMoCGYPsdP6+BYD8DFamCft9Qt8csZdD6C6ntf6Zbt9HR2FU/B+ufLzaI7NTbvLFfkiXsg8pg61ZOTv+/DQCAwKyVOH2U8gPyF7yHBgVAb6HwqB8DEH1TKa+icwxYFj/zZ6i7mG9V6EtcDihqixyNZ5L2IlYjivvN+R+Q4Bvyyt+h1SPxobjfMhNp/zjmJk7pMfU9W+Qq4YO4RNJj/Cf8YRL859sDgIzo6X1tWgWaj2p32tQTqYI4VN9JJfwX+WAXDJxxSSb7Oo6BobziE7uCF9mLkRXHr14FqGGTuvNg9nuGZdp7at/Gzo+ZL5C8340QyhYIAqgEAFLY3a3HJ4H1m8q2vDv59X8LAAgBPFyXofbNgDqDCWR8Ii/TN+r54V1jUym/x0VW16bkr6vTQCirq/hk06B1f+K6QWMUa1bOO3UV2o+WVVy0k93LqKHN11sk6WPYaOKUL+IpmBqLhYEVwGeQcffpSKxkffnpWd9i/d8GAHjbX99b+4lAalDIB1zb0fdpVzipvfAbOwNY8ZW0m1txddb8irI87SR0Xl552aXVPflF6mtP/pp1n5WXR75vKK+7WCRzyY9OAIH9fwGFn9oVpoAnzNXn0sT8yuZlFhwajuovFS398NffZv3fCoD0vvT/7WBthcAv6WWYgv0pTxTy7mKRNRFFEDw6GnQsm0xIcjR5V1r3LFdtQupX+eKeolb8lQy8HCdyPRB5RItbN3semn46/QX+3qKnMxFbmzFNQ+Zvde3B/5Tel/5jAUDucOXLVtzWwkKiQjv4yRlGrQnYGlIp8m6eXVw2BKZ5BRUFe1H+6jrY7ry4dectLV9YcTHfbg/i2mnvpcg4fMv2Lu9A15DIfu4/APL+sU7tgMjFCvh2ZP+w/ch+wPztTL89O/3HAwDVYO7T+/JVXoztmJ/STFPqzaCp/lTR205Cqt7fpaXCYzWemaxF+T3qK3+P3aqP/a4cq1YQ665Qawzyx6f0agVwI7i/3FxZyn2zvhRPA6D6t37zrczfdwMAEbi3tkKBbdLD0oeu+ys7Rru6HBjTURvX3eJwl03w+kqpiCAUNmqHrelem8m8ItNu4L+WIQgm/G5Ouhuw7C+r9wWhI7Do5WWNQcYbQFjPvnt//a3X/+0BQIa1c+U37fSkmCLwVNbr/BTCEDfudLnBNIJPQLUQmNzdNBJWeDsnsD20CoKcYt184YUYUPA5H5auw4hph3moy8gTnTWw66IefeFGRdSuhZDB+UkKin/2t17/dwAADcG7T2P/QAY20zH9Xd76pi+YOsDiQEiHpwvA8Mu8aR/Ewuj07qbxBTK/0Y/xRsf4V8yEE3XulSRZ7tAyD0g7MdOPLY8iL9VtLFWvBNBjguiefU+/m57dl/7HAABxfvBg7R/sCAHauOBQEANUTGf5bFZSf1m95FEdeulrcvtD+yO0ORIcFMb8i0UGGeVuD4rA6UEEhgZ4G6XI3qbKj5ybq7cwPNWN8Z+JYWIMnZ/y6r6DsybL/r8/AFwIvqbJMxk8lmfysi41Mz+AZwu0DRX4GdwDVi8vLkvysu2NxCRJKWT1YAfvEuODjJhEndk1ucuQc0Osh41ZuX7dVuC6NRY9Wn6ytk4HnfFEf1m0dOW7qcufPwYAGBrMPZj2jZ3rAZYGTrnV4HDmNYHf5MQBCKpnjrr4TBK27LrR5xm4ft3jmT8K3OZU12h/Y/dAfQB7i8Cq5TJM7MD7MMtdQHUp4grZhnj4C94GfT+z1Osqw2QpaPvf2XfwzthzUH8UABDwDVtqP4AQJ6PGAoZLP4qVjDm8sV9u1Av8DlP0iHSHKuarIGITZV5SaLrO70bpXqEz+v0InntEwGom8R3dxvtEaXpuLq9zGb3+SKocPJ6sv6uJ9ImMn5C/dMuG9Jsk/38MANAS/KuDK/dhDljivduNHp2vA+/K2z7QqYh8IhWt4G5RZUefqv/d2mzTwzeAR8rY1bG1lJqfPrUBvWN8JiieeJ2OLc/UcaeeLXyxVEHraTk1xGj5sP7Wl1ce/L+/m/Z/XwDIIa66l+tBhsSHS1x3O+djuHK3qAIgq4U6+LeTxhEQAHQK7W1qp+3iyQxqBD2C0bA0oCYduThgwqfU1niHNgdFT6SLGmQklP57V30X5/fDAEB/ecPTta+2a6GsmNtVj1s2+0ky+AAAJQ7tVFR18hNh27mthJU6sNbXqGYYZ9KX0ZjUU6IPTB8DIyC/qR7/fZvngCsVYlTElZUPUPrTC/rS/7kAIEuQ/pOv971qwuhFpruqToHj36WGSLztEzYa3GWumwPQTcpPQ+nQpXVzT4+tbboi+DnLHZW8zQtCXiz3X1Ob06TGw5gw1dPFySRyPS9/vTM9/f/K/n4r+J4AkBT0Hfz65VcVUgQ6rjfaz8iPa63bsL4MvvMIAK1oxEhSYJGwt1m30aoMUCMsq2Ef+yttJA4UZ0mM6BUW4kVLdz/yLj3tvpDzzdcH+76P8v9QAGAJGVziyn0fWDGQq6HCoKTFMlTwwbl8PFLyNfBo1qgqvCwRqzN6Yf1+7G+tgX/7xj5eYFRJhaS2PXUWMj6vAEegSFJwD9i+uemrVn3/p/8BAAAhyE6ftfPpfYuxSySDxnColOZjD6/aw+sL1bZTPqN02A0ek+qJtNmVXW+CPWA1NRKwIJ3v8Jsz61UE2F28Oa6QQkqZp0sv7nt656zvq/w/IADp6X1gDft2gi3Ys5/ieczgAjeQuymFt8PKzFS8xqYaAsAqnkMSgCqAC/Ttoqp6zXRZtFz3fTp6Ts8thm7KfnbN7XT101HwGpJ9yf7Byyt3rvqBlv9DAQDLB2Wcu/Pp2pd73qB0Dp/DUNi4vesFnbHSe1iN6Lk3xHDxWqPIrs1k4ik+t08EOoXEZ7d/Dpd1KnwuGiv84gueareQ2zft+QPs/tz07xT3/KgAqI+04d6v097JF3haRya3oG98eOAFv9F/HWcNgM6jereTVejGOMcCooENHdMtueD1hsg4wm/lDhh9Xm+3mSeFSKokZn81Le3eDSrcf3IAqBj07dxS+81ys6wlvnHTl3V3n8JhBkDl7yKl6ARGNwSefQr3/+DopekWbHcDC7lxmPpeXA4KiyXsiSTRN3/wh31bdvb9oKv/oQEAj4Ck7N2DT6e93NMqqKlNdQ4dhoCS/hovFtcPvGCk6Eh/mM9QA34HAvAx6IvnCz0WuOiWBZ4fBKpt7fnm5acPvov0c9UP+8Q/MAAAAbalz9pw8Ou0tClFwZgKiCTnQoS47NR2R/fMBXc8cNgP4Y8onjrsfqDeXz9TQOYoL5vZ3d+IrW9A9iKVA9n+wX9J+/rgE6uwjT/7h37eHxwA9IooBnM3HHy6dt87Pcv0Wp6XKjz8wLGU+/EXXzTixMdTd+XKcu6pU5QAtFBaAMhEBvclsPjhnneW1j59cMNc3PyC7B/+aX8EANBIUW66ADBAQehppZyvmu2OrYrJFr36CQ27rZHUn+M735r/6pS0r5/+yQYKdm7v+1Ee9ccBAOXgdkpRrFJBmHJ/szm2PhCx7dHPYl7B8JwpU3DxB/niV2Vn/1jP+aMBgK9f/Yp0tu8nP7kXUUAY5jSHzUGeIFd3OkM1lZjhNA83z4Glp30Da7/34E9ozx/8D7/6MZ/xRwWABKGAR+sbNuw8yGGA138BJObMaR62Wq2tw8PD4eZdc6akqS9c+s4NG/4X/KWpfQW/+pEf8McGADFY1dfXxxuW586atWHnT37ysy1Pr1y5dOm+pS/z176lS79e+bOf/exWWPmsWTy7d3tBX8GDP/7D/TEAUFEoKIh2bf+HVfDPVRsiL/hHbEcrSM2q7D/Sg/3/+/77M4GwAaoAAAAASUVORK5CYII=";
