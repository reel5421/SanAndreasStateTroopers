/* Divize SAST — seznam divizí z workeru, zabrání a založení divize přes dotazník se schválením vedením sboru,
   správa divize jejím velitelem (stav, popis, velení, nábor) a přihlášky do divizí na webhook.
   Použití: <div id="divApp" data-mode="internal|public"> obsahující výchozí .division-card karty. */
(function () {
    var app = document.getElementById("divApp");
    if (!app) return;
    var INTERNAL = app.getAttribute("data-mode") === "internal";
    var API = window.SASP_API || "";
    var list = [], canEdit = false, editing = false, saved = null, hooks = {}, mine = [], info = null, requests = [], apps = [];
    var INVITE_RE = /^https:\/\/(?:discord\.gg|(?:www\.)?discord(?:app)?\.com\/invite)\/[A-Za-z0-9-]{2,40}$/;
    var STATUSES = ["Aktivní", "Nábor otevřen", "Nábor uzavřen", "V přípravě", "Pozastaveno"];
    var RANK_NAMES = ["Trooper Trainee", "Junior Trooper", "Trooper I", "Trooper II", "Trooper III", "State Trooper", "Senior State Trooper",
        "Sergeant", "Lieutenant", "Captain", "Area Commander", "Commander", "Staff Commissioner", "Asst. Commissioner"];

    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
    function btn(cls, text, on) { var b = el("button", "dv-btn " + (cls || ""), text); b.type = "button"; if (on) b.onclick = on; return b; }
    function token() { try { return (window.SASP && SASP.token()) || ""; } catch (e) { return ""; } }
    function session() { try { return (window.SASP && SASP.session && SASP.session()) || null; } catch (e) { return null; } }
    function headers(json) { var h = {}; if (json) h["Content-Type"] = "application/json"; if (token()) h.Authorization = "Bearer " + token(); return h; }
    function uid() { return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4); }
    function clone(x) { return JSON.parse(JSON.stringify(x)); }
    function call(method, path, body) {
        return fetch(API + path, { method: method, headers: headers(!!body), body: body ? JSON.stringify(body) : undefined })
            .then(function (r) { if (r.status === 401 && window.SASP) SASP.check401(r); return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, status: r.status, d: d }; }); })
            .catch(function () { return { ok: false, status: 0, d: {} }; });
    }
    function divTitle(d) { return (d.icon ? d.icon + " " : "") + d.name; }
    function fmtDate(s) { try { return new Date(s).toLocaleString("cs-CZ", { day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" }); } catch (e) { return s || ""; } }
    function rankLabel(k) { var i = info && info.ranks ? info.ranks.indexOf(k) : -1; return i >= 0 && RANK_NAMES[i] ? RANK_NAMES[i] : k; }
    function minRank(d) { return d.claimMin || (info && info.defaults && info.defaults[d.code]) || ""; }
    function errText(res, fallback) {
        var e = res.d && res.d.error;
        return ({ rank_too_low: "Na tuto divizi nemáš dostatečnou hodnost.", taken: "Divizi už někdo převzal.", already_pending: "Už máš podanou žádost / přihlášku, která čeká na vyřízení.",
            too_many_pending: "Máš moc nevyřízených žádostí, počkej na rozhodnutí vedení.", not_ready: "Divize zatím nejsou připravené — stačí, aby stránku jednou otevřel Captain nebo výš.",
            exists: "Divize s tímto názvem nebo zkratkou už existuje.", empty: "Vyplň aspoň jednu odpověď.", no_name: "Zadej název divize.", closed: "Nábor do této divize je uzavřen.",
            no_webhook: "Divize zatím nemá nastavené přijímání přihlášek.", bad_webhook: "To není platný Discord webhook.", forbidden: "Na tuto akci nemáš oprávnění.",
            decided: "O tomhle už bylo rozhodnuto.", rate_limited: "Moc pokusů, zkus to za chvíli." })[e] || (res.status === 429 ? "Moc pokusů, zkus to za chvíli." : fallback);
    }

    // Lišta se zprávami a nástroji
    var bar = el("div", "dv-bar");
    var msgBox = el("div", "dv-msg");
    var tools = el("div", "dv-tools");
    var bNew = btn("ghost", "➕ Založit vlastní divizi", function () { openCreate(); }); bNew.style.display = "none";
    var bEdit = btn("", "✏️ Upravit divize", function () { saved = clone(list); setEditing(true); });
    var bAdd = btn("ghost", "+ Nová divize", function () { list.push({ id: uid(), code: "", icon: "🚔", name: "Nová divize", desc: "", leaders: [], status: "", claimMin: "none", claimQs: [], recruit: { open: false, questions: [] } }); render(); });
    var bCancel = btn("ghost", "Zrušit", function () { list = saved; setEditing(false); });
    var bSave = btn("ok", "💾 Uložit divize", function () { saveAll(); });
    [bNew, bEdit, bAdd, bCancel, bSave].forEach(function (b) { tools.appendChild(b); });
    [bEdit, bAdd, bCancel, bSave].forEach(function (b) { b.style.display = "none"; });
    var reqBox = el("div", "dv-reqs"); reqBox.style.display = "none";
    var appBox = el("div", "dv-reqs"); appBox.style.display = "none";
    bar.appendChild(msgBox); bar.appendChild(tools);
    app.parentNode.insertBefore(bar, app);
    app.parentNode.insertBefore(reqBox, app);
    app.parentNode.insertBefore(appBox, app);

    function msg(ok, t) { msgBox.className = "dv-msg " + (ok ? "ok" : "err"); msgBox.textContent = t; msgBox.scrollIntoView({ block: "nearest" }); if (ok) setTimeout(function () { msgBox.className = "dv-msg"; }, 6000); }

    // Výchozí data z HTML karet
    function fromDom() {
        return [].slice.call(app.querySelectorAll(".division-card")).map(function (c) {
            var h = ((c.querySelector("h3") || {}).textContent || "").trim();
            var icon = "", name = h;
            var m = h.match(/^(\S+)\s+(.*)$/);
            if (m && !/[A-Za-z0-9]/.test(m[1])) { icon = m[1]; name = m[2]; }
            var cm = name.match(/\(([^)]+)\)\s*$/);
            var code = cm ? cm[1] : "";
            var desc = ((c.querySelector("p") || {}).textContent || "").trim();
            var leaders = [].slice.call(c.querySelectorAll("p span")).map(function (s) {
                var t = s.textContent.split(":"); return { role: t[0].trim(), name: (t.slice(1).join(":") || "").trim() };
            }).filter(function (l) { return l.name; });
            if (leaders.length) desc = desc.replace(leaders.map(function (l) { return l.role + ": " + l.name; }).join(""), "").trim();
            return { id: (code || name).replace(/[^A-Za-z0-9-]/g, "").slice(0, 24) || uid(), code: code, icon: icon, name: name, desc: desc, leaders: leaders, status: "", claimMin: "", claimQs: [], recruit: { open: false, questions: [] } };
        });
    }

    function input(val, on, area, ph) { var i = el(area ? "textarea" : "input"); if (!area) i.type = "text"; i.value = val || ""; if (ph) i.placeholder = ph; i.addEventListener("input", function () { on(i.value); }); return i; }
    function select(opts, val, on) { var s = el("select"); opts.forEach(function (o) { var op = el("option", "", o[1]); op.value = o[0]; s.appendChild(op); }); s.value = val || ""; s.onchange = function () { on(s.value); }; return s; }
    function label(t) { return el("label", "dv-label", t); }
    function field(parent, t, node) { var w = el("div"); w.appendChild(label(t)); w.appendChild(node); parent.appendChild(w); return w; }
    function lines(v) { return v.split("\n").map(function (x) { return x.trim(); }).filter(Boolean); }
    function leadersText(ls) { return (ls || []).map(function (l) { return (l.role ? l.role + ": " : "") + l.name; }).join("\n"); }
    function parseLeaders(v) { return v.split("\n").map(function (x) { var t = x.split(":"); return t.length > 1 ? { role: t[0].trim(), name: t.slice(1).join(":").trim() } : { role: "", name: x.trim() }; }).filter(function (l) { return l.name; }); }
    function statusClass(s) { s = (s || "").toLowerCase(); return /otev|aktiv/.test(s) ? "go" : /pozast|uzav/.test(s) ? "stop" : "wait"; }

    function render() {
        app.innerHTML = "";
        list.forEach(function (d, i) { app.appendChild(editing ? editCard(d, i) : viewCard(d)); });
        if (!list.length) app.appendChild(el("p", "dv-empty", "Zatím žádné divize."));
        renderRequests();
        renderApps();
    }

    function pendingMine(d) {
        return requests.filter(function (r) { var s = session(); return r.status === "pending" && r.type === "claim" && r.divId === d.id && s && r.user && String(r.user.id) === String(s.id); })[0];
    }

    function myPendingApp(d) {
        var s = session();
        return apps.filter(function (a) { return a.status === "pending" && a.divId === d.id && s && a.user && String(a.user.id) === String(s.id); })[0];
    }

    function viewCard(d) {
        var c = el("div", "division-card");
        var h = el("h3", "", divTitle(d));
        if (d.status) h.appendChild(el("span", "dv-status " + statusClass(d.status), d.status));
        c.appendChild(h);
        if (d.desc) c.appendChild(el("p", "", d.desc));
        if ((d.leaders || []).length) {
            var p = el("p", "dv-leaders");
            d.leaders.forEach(function (l) { p.appendChild(el("span", "dv-leader", (l.role ? l.role + ": " : "") + l.name)); });
            c.appendChild(p);
        }
        if (!INTERNAL || !token()) return c;
        var act = el("div", "division-actions");
        var open = d.recruit && d.recruit.open;
        var nb = btn(open ? "" : "off", open ? "📝 Nábor — podat přihlášku" : "Nábor uzavřen", open ? function () { openApply(d); } : null);
        var myApp = myPendingApp(d);
        if (myApp) { nb.disabled = true; nb.textContent = "⏳ Přihláška čeká na vyřízení"; nb.onclick = null; }
        else nb.disabled = !open;
        act.appendChild(nb);
        var manage = canEdit || mine.indexOf(d.id) >= 0;
        if (manage) act.appendChild(btn("gold", "⚙️ Spravovat divizi", function () { openManage(d); }));
        var min = minRank(d);
        if (!d.owner && min && min !== "none" && info) {
            var pend = pendingMine(d);
            if (pend) act.appendChild(el("span", "dv-claim wait", "⏳ Žádost odeslána — čekej na schválení vedení sboru."));
            else {
                var need = info.ranks.indexOf(min), can = need >= 0 && info.myLevel >= need;
                var cb = btn("claim", "🏁 Zabrat divizi", can ? function () { openClaim(d); } : null);
                cb.disabled = !can; cb.title = can ? "Vyplnit dotazník a požádat vedení o převzetí divize" : "Na zabrání potřebuješ hodnost " + rankLabel(min) + " nebo vyšší";
                act.appendChild(cb);
                act.appendChild(el("span", "dv-claim", "Zabrat může " + rankLabel(min) + " a výš, schvaluje vedení sboru."));
            }
        }
        if (manage && open && !hooks[d.id]) act.appendChild(el("span", "dv-claim warn", "⚠️ Chybí webhook — přihlášky nebudou odcházet."));
        c.appendChild(act);
        return c;
    }

    function editCard(d, i) {
        var c = el("div", "division-card dv-edit");
        var row = el("div", "dv-row3");
        field(row, "Ikona", input(d.icon, function (v) { d.icon = v; }, false, "🚔"));
        field(row, "Název divize", input(d.name, function (v) { d.name = v; }, false, "Traffic Enforcement Unit (TEU)"));
        field(row, "Zkratka", input(d.code, function (v) { d.code = v; }, false, "TEU"));
        c.appendChild(row);
        field(c, "Stav divize", select([[""].concat("— bez stavu —")].concat(STATUSES.map(function (s) { return [s, s]; })), d.status, function (v) { d.status = v; }));
        field(c, "Popis", input(d.desc, function (v) { d.desc = v; }, true));
        field(c, "Velení (každé na řádek, např. Velitel: Jan Novák)", input(leadersText(d.leaders), function (v) { d.leaders = parseLeaders(v); }, true));

        var own = el("div", "dv-recruit");
        own.appendChild(el("strong", "", "🏁 Převzetí divize"));
        if (d.owner) {
            var orow = el("div", "dv-row");
            orow.appendChild(el("span", "dv-claim taken", "Velitel divize: " + d.owner.name + (d.owner.rank ? " (" + d.owner.rank + ")" : "")));
            orow.appendChild(btn("danger sm", "Odebrat velitele", function () { if (confirm("Odebrat " + d.owner.name + " z vedení divize? Divize půjde znovu zabrat.")) { var n = d.owner.name; d.owner = null; d.leaders = (d.leaders || []).filter(function (l) { return l.name !== n; }); render(); } }));
            own.appendChild(orow);
        } else own.appendChild(el("p", "dv-claim", "Divize nemá velitele z webu."));
        var ranks = (info && info.ranks) || [];
        var opts = [["", "Výchozí" + (info && info.defaults && info.defaults[d.code] ? " (" + rankLabel(info.defaults[d.code]) + ")" : " (nelze zabrat)")], ["none", "Nelze zabrat"]]
            .concat(ranks.slice(0, 14).filter(function (r, k, a) { return a.indexOf(r) === k && r !== "assistant commissioner"; }).map(function (r) { return [r, "Od " + rankLabel(r)]; }));
        field(own, "Kdo může divizi zabrat", select(opts, d.claimMin, function (v) { d.claimMin = v; }));
        field(own, "Dotazník k zabrání (každá otázka na řádek; prázdné = výchozí otázky)", input((d.claimQs || []).join("\n"), function (v) { d.claimQs = lines(v).slice(0, 10); }, true, ((info && info.claimQs) || []).join("\n")));
        c.appendChild(own);
        c.appendChild(recruitBox(d));

        var tl = el("div", "dv-row");
        tl.appendChild(btn("ghost sm", "↑ Výš", function () { if (i > 0) { list.splice(i - 1, 0, list.splice(i, 1)[0]); render(); } }));
        tl.appendChild(btn("ghost sm", "↓ Níž", function () { if (i < list.length - 1) { list.splice(i + 1, 0, list.splice(i, 1)[0]); render(); } }));
        tl.appendChild(btn("danger sm", "✕ Smazat divizi", function () { if (confirm("Smazat divizi " + d.name + "?")) { list.splice(i, 1); render(); } }));
        c.appendChild(tl);
        return c;
    }

    // Nábor: otevřeno, otázky, webhook (používá editor vedení i správa velitele)
    function recruitBox(d, onHook) {
        var rec = el("div", "dv-recruit");
        rec.appendChild(el("strong", "", "📝 Nábor"));
        var ol = el("label", "dv-check"); var ob = el("input"); ob.type = "checkbox"; ob.checked = !!(d.recruit && d.recruit.open);
        ob.onchange = function () { d.recruit = d.recruit || { questions: [] }; d.recruit.open = ob.checked; };
        ol.appendChild(ob); ol.appendChild(document.createTextNode(" Nábor otevřen")); rec.appendChild(ol);
        field(rec, "Otázky v přihlášce (každá na nový řádek, max. 15)", input(((d.recruit && d.recruit.questions) || []).join("\n"), function (v) {
            d.recruit = d.recruit || { open: false }; d.recruit.questions = lines(v).slice(0, 15);
        }, true, "Proč se chceš přidat do divize?\nJaké máš zkušenosti?\nKdy jsi aktivní?"));
        var inv = input(d.invite, function (v) { d.invite = v.trim(); invHint.style.display = !d.invite || INVITE_RE.test(d.invite) ? "none" : ""; }, false, "https://discord.gg/…");
        field(rec, "Pozvánka na Discord divize (bot ji pošle přijatým uchazečům)", inv);
        var invHint = el("p", "dv-claim warn", "Zadej pozvánku ve tvaru https://discord.gg/xxxx — jinak se neuloží."); invHint.style.display = !d.invite || INVITE_RE.test(d.invite) ? "none" : "";
        rec.appendChild(invHint);
        var lab = label("Discord webhook pro přihlášky — kanál, kam bot pošle přihlášky s tlačítky " + (hooks[d.id] ? "— ✔ nastaven" : "— zatím nenastaven"));
        rec.appendChild(lab);
        var wrow = el("div", "dv-wrow");
        var wi = el("input"); wi.type = "password"; wi.autocomplete = "off";
        wi.placeholder = hooks[d.id] ? "Pro změnu vlož nový webhook" : "https://discord.com/api/webhooks/…";
        function saveHook(url) {
            ws.disabled = true;
            call("POST", "/divhooks", { id: d.id, url: url }).then(function (res) {
                ws.disabled = false;
                if (res.ok) { hooks[d.id] = res.d.set; wi.value = ""; lab.textContent = "Discord webhook pro přihlášky — kanál, kam bot pošle přihlášky s tlačítky " + (res.d.set ? "— ✔ nastaven" : "— zatím nenastaven"); msg(true, res.d.set ? "Webhook náboru uložen." : "Webhook náboru odebrán."); if (onHook) onHook(); }
                else msg(false, errText(res, "Webhook se nepodařilo uložit."));
            });
        }
        var ws = btn("sm", "Uložit webhook", function () { if (wi.value.trim()) saveHook(wi.value.trim()); });
        wrow.appendChild(wi); wrow.appendChild(ws);
        wrow.appendChild(btn("danger sm", "Odebrat", function () { if (confirm("Odebrat webhook náboru?")) saveHook(""); }));
        rec.appendChild(wrow);
        return rec;
    }

    // Modální okna
    var modal = el("div", "dv-modal"); modal.style.display = "none";
    document.body.appendChild(modal);
    modal.addEventListener("click", function (e) { if (e.target === modal) closeModal(); });
    function closeModal() { modal.style.display = "none"; modal.innerHTML = ""; }
    function openModal(title, sub) {
        modal.innerHTML = "";
        var box = el("div", "dv-modal-box");
        box.appendChild(el("h3", "", title));
        if (sub) box.appendChild(el("p", "dv-claim", sub));
        modal.appendChild(box); modal.style.display = "flex";
        return box;
    }
    function questions(box, qs) { return qs.map(function (q) { box.appendChild(label(q)); var t = el("textarea"); t.maxLength = 1000; box.appendChild(t); return t; }); }
    function footer(box, sendText, onSend) {
        var row = el("div", "dv-row");
        var send = btn("ok", sendText); send.onclick = function () { onSend(send); };
        row.appendChild(send); row.appendChild(btn("ghost", "Zavřít", closeModal)); box.appendChild(row);
    }
    function applicant() { var s = session(); return s ? "Žadatel: " + s.u + " (" + s.r + ")" : ""; }

    function openApply(d) {
        var box = openModal("Přihláška — " + d.name, applicant());
        var fields = questions(box, (d.recruit && d.recruit.questions && d.recruit.questions.length) ? d.recruit.questions : ["Proč se chceš přidat do divize?"]);
        footer(box, "📨 Odeslat přihlášku", function (send) {
            if (fields.every(function (f) { return !f.value.trim(); })) { alert("Vyplň aspoň jednu odpověď."); return; }
            send.disabled = true;
            call("POST", "/apply", { id: d.id, answers: fields.map(function (f) { return f.value; }) }).then(function (res) {
                send.disabled = false;
                if (res.ok) { if (res.d.app) apps.unshift(res.d.app); closeModal(); render(); msg(true, "Přihláška do divize " + d.name + " byla odeslána. O výsledku ti přijde zpráva od bota na Discordu."); }
                else alert(errText(res, "Přihlášku se nepodařilo odeslat."));
            });
        });
    }

    function openClaim(d) {
        var box = openModal("Zabrání divize — " + divTitle(d), applicant());
        box.appendChild(el("p", "dv-note", "Vyplň dotazník. Žádost posoudí vedení sboru, o výsledku dostaneš zprávu na Discordu."));
        var qs = (d.claimQs && d.claimQs.length) ? d.claimQs : (info.claimQs || []);
        var fields = questions(box, qs);
        footer(box, "📨 Odeslat žádost", function (send) {
            if (fields.every(function (f) { return !f.value.trim(); })) { alert("Vyplň aspoň jednu odpověď."); return; }
            send.disabled = true;
            call("POST", "/claims", { id: d.id, answers: fields.map(function (f) { return f.value; }) }).then(function (res) {
                send.disabled = false;
                if (res.ok) { requests.unshift(res.d.request); closeModal(); render(); msg(true, "Žádost o divizi " + d.name + " byla odeslána. Čekej na schválení vedení sboru."); }
                else alert(errText(res, "Žádost se nepodařilo odeslat."));
            });
        });
    }

    function openCreate() {
        var box = openModal("Založení vlastní divize", applicant());
        box.appendChild(el("p", "dv-note", "Navrhni novou divizi a vyplň dotazník. Po schválení vedením sboru se divize objeví na webu a ty budeš její velitel."));
        var nd = { icon: "🚔", name: "", code: "", desc: "" };
        var row = el("div", "dv-row3");
        field(row, "Ikona", input(nd.icon, function (v) { nd.icon = v; }));
        field(row, "Název divize", input("", function (v) { nd.name = v; }, false, "Highway Patrol Unit (HPU)"));
        field(row, "Zkratka", input("", function (v) { nd.code = v; }, false, "HPU"));
        box.appendChild(row);
        field(box, "Popis divize", input("", function (v) { nd.desc = v; }, true));
        var fields = questions(box, info.createQs || []);
        footer(box, "📨 Odeslat žádost", function (send) {
            if (!nd.name.trim()) { alert("Zadej název divize."); return; }
            if (fields.every(function (f) { return !f.value.trim(); })) { alert("Vyplň aspoň jednu odpověď."); return; }
            send.disabled = true;
            call("POST", "/claims", { custom: nd, answers: fields.map(function (f) { return f.value; }) }).then(function (res) {
                send.disabled = false;
                if (res.ok) { requests.unshift(res.d.request); closeModal(); render(); msg(true, "Žádost o založení divize " + nd.name + " byla odeslána. Čekej na schválení vedení sboru."); }
                else alert(errText(res, "Žádost se nepodařilo odeslat."));
            });
        });
    }

    function openManage(orig) {
        var d = clone(orig);
        var box = openModal("⚙️ Správa divize — " + divTitle(orig), d.owner ? "Velitel: " + d.owner.name : "");
        var row = el("div", "dv-row3");
        field(row, "Ikona", input(d.icon, function (v) { d.icon = v; }));
        field(row, "Název divize", input(d.name, function (v) { d.name = v; }));
        field(row, "Stav divize", select([["", "— bez stavu —"]].concat(STATUSES.map(function (s) { return [s, s]; })), d.status, function (v) { d.status = v; }));
        box.appendChild(row);
        field(box, "Popis", input(d.desc, function (v) { d.desc = v; }, true));
        field(box, "Velení divize (každé na řádek, např. Zástupce: Jan Novák)", input(leadersText(d.leaders), function (v) { d.leaders = parseLeaders(v); }, true));
        box.appendChild(recruitBox(d));
        footer(box, "💾 Uložit divizi", function (send) {
            send.disabled = true;
            call("POST", "/division/manage", { id: d.id, data: { icon: d.icon, name: d.name, desc: d.desc, status: d.status, leaders: d.leaders, recruit: d.recruit, invite: d.invite || "" } }).then(function (res) {
                send.disabled = false;
                if (res.ok) { list[list.indexOf(orig)] = res.d.division; closeModal(); render(); msg(true, "Divize " + res.d.division.name + " byla uložena."); }
                else alert(errText(res, "Uložení se nezdařilo."));
            });
        });
    }

    // Žádosti o divize: vedení schvaluje, ostatní vidí stav svých žádostí
    var STATE = { pending: ["⏳ Čeká na schválení", "wait"], approved: ["✅ Schváleno", "go"], rejected: ["❌ Zamítnuto", "stop"] };
    function renderRequests() {
        if (!INTERNAL || !info || editing) { reqBox.style.display = "none"; return; }
        var cmd = info.command;
        var shown = requests.filter(function (r) { return cmd ? (r.status === "pending" || Date.now() - Date.parse(r.decidedAt || r.at) < 7 * 864e5) : true; });
        if (!shown.length) { reqBox.style.display = "none"; return; }
        reqBox.style.display = "";
        reqBox.innerHTML = "";
        var pend = requests.filter(function (r) { return r.status === "pending"; }).length;
        reqBox.appendChild(el("h3", "", cmd ? "📋 Žádosti o divize" + (pend ? " (" + pend + " čeká)" : "") : "📋 Moje žádosti o divize"));
        shown.forEach(function (r) {
            var c = el("div", "dv-req" + (r.status === "pending" ? " pending" : ""));
            c.id = "zadost-" + r.rid;
            var head = el("div", "dv-req-head");
            head.appendChild(el("strong", "", (r.type === "create" ? "Založení: " : "Zabrání: ") + (r.div.icon ? r.div.icon + " " : "") + r.div.name));
            head.appendChild(el("span", "dv-status " + STATE[r.status][1], STATE[r.status][0]));
            c.appendChild(head);
            c.appendChild(el("p", "dv-claim", (r.user.name + " (" + r.user.rank + ") · " + fmtDate(r.at))));
            if (cmd || r.status !== "pending") {
                var det = el("details"); if (r.status === "pending" && cmd) det.open = true;
                det.appendChild(el("summary", "", "Dotazník"));
                if (r.type === "create" && r.div.desc) { det.appendChild(el("b", "", "Popis divize")); det.appendChild(el("p", "", r.div.desc)); }
                r.answers.forEach(function (a) { det.appendChild(el("b", "", a.q)); det.appendChild(el("p", "", a.a || "—")); });
                c.appendChild(det);
            }
            if (cmd && r.status === "pending" && r.botErr) c.appendChild(el("p", "dv-claim warn", "⚠️ Bot nemohl poslat žádost do kanálu na Discordu (" + r.botErr + "), přišla jen přes webhook s odkazy."));
            if (r.status !== "pending") c.appendChild(el("p", "dv-claim", "Rozhodl: " + (r.decidedBy || "") + " · " + fmtDate(r.decidedAt) + (r.note ? " · " + r.note : "")));
            else if (!cmd) c.appendChild(el("p", "dv-claim wait", "Čekej na schválení vedení sboru."));
            if (cmd && r.status === "pending") {
                var row = el("div", "dv-row");
                row.appendChild(btn("ok", "✅ Schválit", function () { decide(r, true); }));
                row.appendChild(btn("danger", "❌ Zamítnout", function () { decide(r, false); }));
                c.appendChild(row);
            }
            reqBox.appendChild(c);
        });
    }
    function decide(r, approve) {
        var note = "";
        if (approve) { if (!confirm("Schválit žádost: " + r.user.name + " — " + r.div.name + "?")) return; }
        else { note = prompt("Zamítnout žádost: " + r.user.name + " — " + r.div.name + "\nDůvod (nepovinný):", ""); if (note === null) return; }
        call("POST", "/claims/decide", { rid: r.rid, approve: approve, note: note }).then(function (res) {
            if (res.ok || (res.status === 409 && res.d.request)) {
                var nr = res.d.request; requests = requests.map(function (x) { return x.rid === nr.rid ? nr : x; });
                if (res.ok && approve) {
                    requests.forEach(function (x) { if (x.status === "pending" && x.type === "claim" && x.divId === nr.divId && x.rid !== nr.rid) { x.status = "rejected"; x.decidedAt = nr.decidedAt; x.decidedBy = nr.decidedBy; } });
                    if (res.d.division) { var i = list.map(function (x) { return x.id; }).indexOf(res.d.division.id); if (i >= 0) list[i] = res.d.division; else list.push(res.d.division); }
                }
                render();
                msg(res.ok, res.ok ? (approve ? "Žádost schválena, " + nr.user.name + " je velitelem divize " + nr.div.name + "." : "Žádost zamítnuta.") : "O žádosti už bylo rozhodnuto.");
            } else msg(false, errText(res, "Rozhodnutí se nepodařilo uložit."));
        });
    }
    // Přihlášky do divizí: velitel divize (a Captain a výš) přijímá / zamítá, uchazeč vidí stav
    var ASTATE = { pending: ["⏳ Čeká na vyřízení", "wait"], approved: ["✅ Přijato", "go"], rejected: ["❌ Zamítnuto", "stop"] };
    function renderApps() {
        if (!INTERNAL || editing || !apps.length) { appBox.style.display = "none"; return; }
        var shown = apps.filter(function (a) { return a.status === "pending" || Date.now() - Date.parse(a.decidedAt || a.at) < 7 * 864e5; });
        if (!shown.length) { appBox.style.display = "none"; return; }
        appBox.style.display = ""; appBox.innerHTML = "";
        var manages = apps.some(function (a) { return a.manage; });
        var pend = apps.filter(function (a) { return a.manage && a.status === "pending"; }).length;
        appBox.appendChild(el("h3", "", manages ? "📨 Přihlášky do divizí" + (pend ? " (" + pend + " čeká)" : "") : "📨 Moje přihlášky do divizí"));
        shown.forEach(function (a) {
            var c = el("div", "dv-req" + (a.status === "pending" ? " pending" : ""));
            c.id = "prihlaska-" + a.aid;
            var head = el("div", "dv-req-head");
            head.appendChild(el("strong", "", (a.div.icon ? a.div.icon + " " : "") + a.div.name + " — " + a.user.name + " (" + a.user.rank + ")"));
            head.appendChild(el("span", "dv-status " + ASTATE[a.status][1], ASTATE[a.status][0]));
            c.appendChild(head);
            c.appendChild(el("p", "dv-claim", "Podáno " + fmtDate(a.at)));
            if (a.manage) {
                var det = el("details"); if (a.status === "pending") det.open = true;
                det.appendChild(el("summary", "", "Odpovědi"));
                a.answers.forEach(function (x) { det.appendChild(el("b", "", x.q)); det.appendChild(el("p", "", x.a || "—")); });
                c.appendChild(det);
            }
            if (a.manage && a.status === "pending" && a.botErr) c.appendChild(el("p", "dv-claim warn", "⚠️ Bot nemohl poslat přihlášku do kanálu na Discordu (" + a.botErr + "), přišla jen přes webhook s odkazy."));
            if (a.status !== "pending") c.appendChild(el("p", "dv-claim", "Rozhodl: " + (a.decidedBy || "") + " · " + fmtDate(a.decidedAt) + (a.note ? " · " + a.note : "")));
            if (a.manage && a.status === "pending") {
                var row = el("div", "dv-row");
                row.appendChild(btn("ok", "✅ Přijmout", function () { decideApp(a, true); }));
                row.appendChild(btn("danger", "❌ Zamítnout", function () { decideApp(a, false); }));
                c.appendChild(row);
            }
            appBox.appendChild(c);
        });
    }
    function decideApp(a, approve) {
        var note = "";
        if (approve) { if (!confirm("Přijmout " + a.user.name + " do divize " + a.div.name + "?")) return; }
        else { note = prompt("Zamítnout přihlášku: " + a.user.name + " — " + a.div.name + "\nDůvod (nepovinný, pošle se uchazeči):", ""); if (note === null) return; }
        call("POST", "/apps/decide", { aid: a.aid, approve: approve, note: note }).then(function (res) {
            if (res.ok || (res.status === 409 && res.d.app)) {
                var na = res.d.app; na.manage = true;
                apps = apps.map(function (x) { return x.aid === na.aid ? na : x; });
                render();
                if (res.ok) msg(true, (approve ? a.user.name + " přijat do divize " + a.div.name + "." : "Přihláška zamítnuta.") +
                    (!res.d.dm ? " Soukromou zprávu od bota se nepodařilo doručit (uchazeč má nejspíš zavřené DM)." : approve ? (res.d.invite ? " Bot mu poslal pozvánku na Discord divize." : " Bot mu poslal výsledek, divize ale nemá nastavenou pozvánku na Discord.") : " Bot mu poslal výsledek."));
                else msg(false, "O přihlášce už bylo rozhodnuto.");
            } else msg(false, errText(res, "Rozhodnutí se nepodařilo uložit."));
        });
    }

    function handleHash() {
        var ma = location.hash.match(/^#(prijmout|odmitnout)-([a-z0-9]+)$/);
        if (ma) {
            var a = apps.filter(function (x) { return x.aid === ma[2]; })[0];
            history.replaceState(null, "", location.pathname + location.search);
            if (!a || !a.manage) { msg(false, "Přihláška nebyla nalezena nebo ji nemůžeš vyřídit."); return; }
            var node = document.getElementById("prihlaska-" + a.aid);
            if (node) { node.scrollIntoView({ block: "center" }); node.classList.add("hl"); }
            if (a.status !== "pending") { msg(false, "O této přihlášce už bylo rozhodnuto (" + ASTATE[a.status][0] + ")."); return; }
            setTimeout(function () { decideApp(a, ma[1] === "prijmout"); }, 300);
            return;
        }
        var m = location.hash.match(/^#(schvalit|zamitnout)-([a-z0-9]+)$/);
        if (!m || !info || !info.command) return;
        var r = requests.filter(function (x) { return x.rid === m[2]; })[0];
        history.replaceState(null, "", location.pathname + location.search);
        if (!r) { msg(false, "Žádost nebyla nalezena."); return; }
        var node = document.getElementById("zadost-" + r.rid);
        if (node) { node.scrollIntoView({ block: "center" }); node.classList.add("hl"); }
        if (r.status !== "pending") { msg(false, "O této žádosti už bylo rozhodnuto (" + STATE[r.status][0] + ")."); return; }
        setTimeout(function () { decide(r, m[1] === "schvalit"); }, 300);
    }

    function setEditing(on) {
        editing = on;
        bEdit.style.display = on || !canEdit ? "none" : "";
        bNew.style.display = on || !info ? "none" : "";
        [bAdd, bCancel, bSave].forEach(function (b) { b.style.display = on ? "" : "none"; });
        render();
    }
    function saveAll(silent) {
        bSave.disabled = true;
        list.forEach(function (d) { if (!d.id) d.id = uid(); });
        return call("POST", "/content/divisions", { data: { list: list } }).then(function (res) {
            bSave.disabled = false;
            if (res.ok) { if (!silent) { setEditing(false); msg(true, "Divize byly uloženy."); } }
            else if (!silent) msg(false, res.status === 403 ? "Upravovat divize může jen Captain a výš." : "Uložení se nezdařilo.");
            return res.ok;
        });
    }

    list = fromDom();
    var stored = false;
    call("GET", "/content/divisions").then(function (res) {
        if (res.ok) {
            if (res.d.data && Array.isArray(res.d.data.list) && res.d.data.list.length) { list = res.d.data.list; stored = true; }
            canEdit = INTERNAL && !!res.d.canEdit;
        }
        if (!INTERNAL || !token()) return;
        return Promise.all([
            call("GET", "/claims").then(function (r) { if (r.ok) { info = r.d; requests = r.d.requests || []; } }),
            call("GET", "/divhooks").then(function (r) { if (r.ok) { hooks = r.d.hooks || {}; mine = r.d.mine || []; } }),
            call("GET", "/apps").then(function (r) { if (r.ok) apps = r.d.apps || []; }),
        ]);
    }).then(function () {
        // Divize se poprvé uloží do workeru, jakmile stránku otevře Captain nebo výš (aby šly zabírat a spravovat)
        if (canEdit && !stored) return saveAll(true);
    }).then(function () {
        setEditing(false);
        handleHash();
    });
    window.addEventListener("hashchange", handleHash);
})();
