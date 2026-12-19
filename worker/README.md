# Worker `sast-auth` (přihlášení + proxy formulářů)

Jeden Cloudflare Worker dělá dvě věci:

1. **Přihlášení přes Discord** (`GET /?code=…`) – vydá **podepsaný token** (HMAC‑SHA256, platnost 12 h). Člen serveru s rolí SASP = příslušník (`a:1`, hodnost z rolí); kdokoli jiný = `Civilista` (`a:0`), vidí web, ale ne interní systém ani interní formuláře (403).
2. **Proxy formulářů** (`POST /submit/<patrol|booking|traffic|complaint>`) – webhook URL jsou jen v Cloudflare, ne v kódu webu.
   - patrol, booking, traffic vyžadují `Authorization: Bearer <token>`; stížnosti jsou veřejné.
   - povolené Originy (`ALLOWED_ORIGINS`), limit velikosti, whitelist polí embedu, bez `content`/pingů, jméno odesílatele se doplní z tokenu.

## Nasazení
1. Cloudflare → Workers → `sast-auth` → Edit code → vlož `worker/index.js` → Deploy.
2. Settings → Variables and Secrets → přidej jako **Secret**:
   `CLIENT_SECRET`, `BOT_TOKEN`, `SESSION_SECRET` (náhodný řetězec, `openssl rand -hex 32`),
   `WEBHOOK_PATROL`, `WEBHOOK_BOOKING`, `WEBHOOK_TRAFFIC`, `WEBHOOK_COMPLAINT`.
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

## Dispatch (všichni příslušníci)
Stránka `dispatch.html` (Interní systém → Dispatch): panic button, nová hlášení, kdo reaguje (na cestě / na místě), kdo reagoval, průběh a mapa San Andreas.
Stav je v KV `ROSTER` pod klíčem `dispatch` (aktivní hlášení + posledních 25 ukončených). Mapa je přímo v repozitáři (`map/`), nic se nenačítá odjinud.

- **WEBHOOK_DISPATCH** (Secret): webhook kanálu pro dispatch. Při panic buttonu přijde **tichý ping** (zmínka role bez zvuku/notifikace)
  a zpráva se pak sama upravuje: kdo reaguje, kdo reagoval, lokalita, výřez mapy s místem, ukončení.
- **DISPATCH_PING_ROLE** (volitelné): ID role pro ping. Bez něj se pinguje hlavní role SAST.
- **DISPATCH_KEY** (volitelné, Secret, aspoň 16 znaků): klíč pro hlášení přímo z herního serveru.

### Panic button ze hry (volitelné)
`POST https://sast-auth.ajvyk1976.workers.dev/dispatch/game`, hlavička `X-Dispatch-Key: <DISPATCH_KEY>`, tělo JSON:
```json
{ "action": "panic", "name": "John Miller", "rank": "Sergeant", "discord": "123456789012345678",
  "street": "Vespucci Blvd / Alta St", "x": 541.3, "y": -552.7 }
```
`action: "call"` vytvoří běžné hlášení (navíc `title`, `detail`, `prio` 1–3). `x`, `y` jsou herní souřadnice (GetEntityCoords).
Příklad pro FiveM (server-side Lua):
```lua
PerformHttpRequest("https://sast-auth.ajvyk1976.workers.dev/dispatch/game", function() end, "POST",
  json.encode({ action = "panic", name = name, street = street, x = coords.x, y = coords.y }),
  { ["Content-Type"] = "application/json", ["X-Dispatch-Key"] = GetConvar("sast_dispatch_key", "") })
```
