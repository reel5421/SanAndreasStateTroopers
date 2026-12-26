# Worker `sast-auth` (přihlášení + proxy formulářů)

Jeden Cloudflare Worker dělá dvě věci:

1. **Přihlášení přes Discord** (`GET /?code=…`) – vydá **podepsaný token** (HMAC‑SHA256, platnost 12 h, zapamatované zařízení si ho obnovuje samo). Člen serveru s rolí SASP = příslušník (`a:1`, hodnost z rolí); kdokoli jiný = `Civilista` (`a:0`), vidí web, ale ne interní systém ani interní formuláře (403).
2. **Proxy formulářů** (`POST /submit/<patrol|complaint|recruit>`) – webhook URL jsou jen v Cloudflare, ne v kódu webu.
   - patrol vyžaduje `Authorization: Bearer <token>`; stížnosti jsou veřejné.
   - povolené Originy (`ALLOWED_ORIGINS`), limit velikosti, whitelist polí embedu, bez `content`/pingů, jméno odesílatele se doplní z tokenu.

## Nasazení
1. Cloudflare → Workers → `sast-auth` → Edit code → vlož `worker/index.js` → Deploy.
2. Settings → Variables and Secrets → přidej jako **Secret**:
   `CLIENT_SECRET`, `BOT_TOKEN`, `SESSION_SECRET` (náhodný řetězec, `openssl rand -hex 32`),
   `WEBHOOK_PATROL`, `WEBHOOK_COMPLAINT`, `WEBHOOK_RECRUIT` (náborové přihlášky), `WEBHOOK_OOC` a `WEBHOOK_IC` (oznámení; bez nich je píše bot).
3. Proměnné z `wrangler.toml` (`ALLOWED_ORIGINS`, `AVATAR_URL`) přidej jako obyčejné Variables (nebo nasaď přes `npx wrangler deploy`).
4. **Po úniku v chatu/kódu resetuj**: Client Secret (Developer Portal → OAuth2 → Reset Secret), Bot Token (Bot → Reset Token) a staré webhooky smaž a vytvoř nové.

## Limity
Statické stránky (SOP, roster…) jsou na webu sasp.fun veřejné; chráněno je odesílání formulářů a vstup do intranetu na straně klienta.

## Úprava stránek (Captain a výš)
Stránky Úvod, O nás, Historie, Galerie, Kontakty a SOP mají tlačítko **✏️ Upravit stránku** (`sasp-edit.js`).
Obsah se ukládá do KV `ROSTER` pod klíčem `content:page-<stránka>` (předchozí verze v `…:prev`).
Čtení je veřejné, zápis jen Captain a výš. Worker i prohlížeč obsah čistí (žádné skripty, `on…` atributy ani `javascript:` odkazy).
Tlačítko **↺ Původní** + Uložit vrátí stránku do podoby z GitHubu.

## Oznámení a soukromé zprávy (Captain a výš)
Stránky `oznameni.html` a `soukroma-zprava.html` volají worker (`/announce`, `/members`, `/dm`) a ten píše přes bota.
- Proměnná **GUILD_ID (volitelné)** (Text): ID kanálu pro oznámení (Discord → Vývojářský režim → pravý klik na kanál → Kopírovat ID kanálu).
- Bot musí být v kanálu a mít práva **Zobrazit kanál, Odesílat zprávy, Vkládat odkazy, Zmiňovat @everyone**.
- Developer Portal → Bot → **Server Members Intent** zapnout (kvůli seznamu příslušníků).
- Soukromé zprávy: nejvýše 20 příjemců najednou (limit Cloudflare 50 podpožadavků); doručí se jen těm, kdo mají povolené DM.

## Dispatch
Dispatch byl z webu odebrán (přechod na LSSD, 2026-12). Secrets WEBHOOK_DISPATCH, DISPATCH_KEY a DISPATCH_PING_ROLE už worker nepoužívá a v Cloudflare je lze smazat.

## Zapamatované zařízení
Po přihlášení přes Discord si prohlížeč vytvoří náhodný klíč zařízení a zaregistruje ho (`POST /session/device`, nejpozději 10 minut po přihlášení).
Když propustka (12 h) vyprší, zařízení si samo vyžádá novou (`POST /session`). Hodnost a práva se přitom vždy načtou znovu z Discordu.
V KV je pod `device:<otisk>` jen otisk klíče. Zařízení se zapomene tlačítkem **Odhlásit**, nebo po 180 dnech bez použití.

## Web logs
Každá změna se uloží do KV (`log:…`) a pošle na webhook v secretu **WEBHOOK_LOGS**. Stránku `logy.html` (`GET /logs`) vidí jen Chief of Police a účty v `LOG_VIEWERS`.
- Úpravy na webu a rozhodnutí tlačítky na Discordu zapisuje worker (`addLog`). Nová funkce, která něco ukládá, ho musí zavolat také.
- Změny v kódu zapisuje `.github/workflows/deploy.yml` po nahrání webu (`POST /logs/deploy`, ověřeno podepsaným tokenem GitHubu).
- Commit s textem `[bez zprávy na Discord]` v popisu se zapíše jen na stránku Web logs.
- Text soukromých zpráv a adresy webhooků se do logu nepíší.
