/* Divize SAST — seznam divizí z workeru (upravuje Captain a výš), nábor s přihláškou na webhook divize.
   Použití: <div id="divApp" data-mode="internal|public"> obsahující výchozí .division-card karty. */
(function () {
    var app = document.getElementById("divApp");
    if (!app) return;
    var INTERNAL = app.getAttribute("data-mode") === "internal";
    var API = window.SASP_API || "";
    var list = [], canEdit = false, editing = false, saved = null, hooks = {}, claims = {}, rules = {}, myLevel = -1;
    var ORDER = ["trooper trainee", "junior trooper", "trooper i", "trooper ii", "trooper iii", "state trooper", "senior state trooper", "sergeant", "lieutenant", "captain"];

    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
    function token() { try { return (window.SASP && SASP.token()) || ""; } catch (e) { return ""; } }
    function headers(json) { var h = {}; if (json) h["Content-Type"] = "application/json"; if (token()) h.Authorization = "Bearer " + token(); return h; }
    function uid() { return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4); }
    function call(method, path, body) {
        return fetch(API + path, { method: method, headers: headers(!!body), body: body ? JSON.stringify(body) : undefined })
            .then(function (r) { if (r.status === 401 && window.SASP) SASP.check401(r); return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, status: r.status, d: d }; }); });
    }

    // Lišta se zprávami a nástroji
    var bar = el("div", "dv-bar");
    var msgBox = el("div", "dv-msg");
    var tools = el("div", "dv-tools"); tools.style.display = "none";
    var bEdit = el("button", "dv-btn", "✏️ Upravit divize");
    var bAdd = el("button", "dv-btn ghost", "+ Nová divize");
    var bCancel = el("button", "dv-btn ghost", "Zrušit");
    var bSave = el("button", "dv-btn ok", "💾 Uložit divize");
    [bEdit, bAdd, bCancel, bSave].forEach(function (b) { b.type = "button"; tools.appendChild(b); });
    bar.appendChild(msgBox); bar.appendChild(tools);
    app.parentNode.insertBefore(bar, app);

    function msg(ok, t) { msgBox.className = "dv-msg " + (ok ? "ok" : "err"); msgBox.textContent = t; if (ok) setTimeout(function () { msgBox.className = "dv-msg"; }, 4500); }

    // Výchozí data z HTML karet
    function fromDom() {
        return [].slice.call(app.querySelectorAll(".division-card")).map(function (c) {
            var h = (c.querySelector("h3") || {}).textContent || "";
            h = h.trim();
            var icon = "", name = h;
            var m = h.match(/^(\S+)\s+(.*)$/);
            if (m && !/[A-Za-z0-9]/.test(m[1])) { icon = m[1]; name = m[2]; }
            var cm = name.match(/\(([^)]+)\)\s*$/);
            var code = cm ? cm[1] : "";
            var desc = ((c.querySelector("p") || {}).textContent || "").trim();
            var leaders = [].slice.call(c.querySelectorAll("p span")).map(function (s) {
                var t = s.textContent.split(":"); return { role: t[0].trim(), name: (t.slice(1).join(":") || "").trim() };
            }).filter(function (l) { return l.name; });
            return { id: (code || name).replace(/[^A-Za-z0-9-]/g, "").slice(0, 24) || uid(), code: code, icon: icon, name: name, desc: desc, leaders: leaders, recruit: { open: false, questions: [] } };
        });
    }

    function input(val, on, area, ph) { var i = el(area ? "textarea" : "input"); if (!area) i.type = "text"; i.value = val || ""; if (ph) i.placeholder = ph; i.addEventListener("input", function () { on(i.value); }); return i; }
    function label(t) { return el("label", "dv-label", t); }

    function render() {
        app.innerHTML = "";
        list.forEach(function (d, i) { app.appendChild(editing ? editCard(d, i) : viewCard(d)); });
        if (!list.length) app.appendChild(el("p", "dv-empty", "Zatím žádné divize."));
    }

    function viewCard(d) {
        var c = el("div", "division-card");
        c.appendChild(el("h3", "", (d.icon ? d.icon + " " : "") + d.name));
        if (d.desc) c.appendChild(el("p", "", d.desc));
        if ((d.leaders || []).length) {
            var p = el("p", "dv-leaders");
            d.leaders.forEach(function (l) { p.appendChild(el("span", "dv-leader", (l.role ? l.role + ": " : "") + l.name)); });
            c.appendChild(p);
        }
        if (INTERNAL) {
            var act = el("div", "division-actions");
            var open = d.recruit && d.recruit.open;
            var nb = el("button", "dv-btn" + (open ? "" : " off"), open ? "📝 Nábor — podat přihlášku" : "Nábor uzavřen");
            nb.type = "button"; nb.disabled = !open;
            if (open) nb.onclick = function () { openApply(d); };
            act.appendChild(nb);
            if (rules[d.code]) {
                if (claims[d.code]) act.appendChild(el("span", "dv-claim taken", "Zabral: " + claims[d.code].name + (claims[d.code].rank ? " (" + claims[d.code].rank + ")" : "")));
                else {
                    var need = ORDER.indexOf(rules[d.code]);
                    var cb = el("button", "dv-btn claim", "Zabrat divizi"); cb.type = "button";
                    var can = need >= 0 && myLevel >= need;
                    cb.disabled = !can;
                    cb.title = can ? "Zabrat divizi " + d.code : "Na zabrání potřebuješ hodnost " + rules[d.code] + " nebo vyšší";
                    cb.onclick = function () {
                        if (!confirm("Opravdu chceš zabrat divizi " + d.code + "?")) return;
                        cb.disabled = true;
                        call("POST", "/claims", { division: d.code }).then(function (res) {
                            if (res.ok || (res.status === 409 && res.d.claim)) { claims[d.code] = res.d.claim; render(); }
                            else { cb.disabled = false; msg(false, res.d.error === "rank_too_low" ? "Na tuto divizi nemáš dostatečnou hodnost." : "Zabrání se nepodařilo."); }
                        });
                    };
                    act.appendChild(cb);
                    act.appendChild(el("span", "dv-claim", "Zabrat může " + rules[d.code] + " a výš."));
                }
            }
            if (canEdit && !hooks[d.id] && open) act.appendChild(el("span", "dv-claim warn", "⚠️ Chybí webhook — přihlášky nebudou odcházet."));
            c.appendChild(act);
        }
        return c;
    }

    function editCard(d, i) {
        var c = el("div", "division-card dv-edit");
        var row = el("div", "dv-row3");
        var a = el("div"); a.appendChild(label("Ikona")); a.appendChild(input(d.icon, function (v) { d.icon = v; }, false, "🚔"));
        var b = el("div"); b.appendChild(label("Název divize")); b.appendChild(input(d.name, function (v) { d.name = v; }, false, "Traffic Enforcement Unit (TEU)"));
        var e = el("div"); e.appendChild(label("Zkratka")); e.appendChild(input(d.code, function (v) { d.code = v; }, false, "TEU"));
        row.appendChild(a); row.appendChild(b); row.appendChild(e); c.appendChild(row);
        c.appendChild(label("Popis")); c.appendChild(input(d.desc, function (v) { d.desc = v; }, true));
        c.appendChild(label("Velení (každé na řádek, např. Velitel: Jan Novák)"));
        c.appendChild(input((d.leaders || []).map(function (l) { return (l.role ? l.role + ": " : "") + l.name; }).join("\n"), function (v) {
            d.leaders = v.split("\n").map(function (x) { var t = x.split(":"); return t.length > 1 ? { role: t[0].trim(), name: t.slice(1).join(":").trim() } : { role: "", name: x.trim() }; }).filter(function (l) { return l.name; });
        }, true));

        var rec = el("div", "dv-recruit");
        rec.appendChild(el("strong", "", "📝 Nábor"));
        var ol = el("label", "dv-check"); var ob = el("input"); ob.type = "checkbox"; ob.checked = !!(d.recruit && d.recruit.open);
        ob.onchange = function () { d.recruit = d.recruit || { questions: [] }; d.recruit.open = ob.checked; };
        ol.appendChild(ob); ol.appendChild(document.createTextNode(" Nábor otevřen")); rec.appendChild(ol);
        rec.appendChild(label("Otázky v přihlášce (každá na nový řádek, max. 15)"));
        rec.appendChild(input(((d.recruit && d.recruit.questions) || []).join("\n"), function (v) {
            d.recruit = d.recruit || { open: false }; d.recruit.questions = v.split("\n").map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 15);
        }, true, "Proč se chceš přidat do divize?\nJaké máš zkušenosti?\nKdy jsi aktivní?"));
        rec.appendChild(label("Discord webhook pro přihlášky " + (hooks[d.id] ? "— ✔ nastaven" : "— zatím nenastaven")));
        var wrow = el("div", "dv-wrow");
        var wi = el("input"); wi.type = "password"; wi.placeholder = hooks[d.id] ? "Pro změnu vlož nový webhook" : "https://discord.com/api/webhooks/…"; wi.autocomplete = "off";
        var ws = el("button", "dv-btn sm", "Uložit webhook"); ws.type = "button";
        ws.onclick = function () {
            ws.disabled = true;
            call("POST", "/divhooks", { id: d.id, url: wi.value.trim() }).then(function (res) {
                ws.disabled = false;
                if (res.ok) { hooks[d.id] = res.d.set; wi.value = ""; render(); msg(true, res.d.set ? "Webhook divize uložen." : "Webhook divize odebrán."); }
                else msg(false, res.d.error === "bad_webhook" ? "To není platný Discord webhook." : "Webhook se nepodařilo uložit.");
            });
        };
        wrow.appendChild(wi); wrow.appendChild(ws);
        if (hooks[d.id]) { var wr = el("button", "dv-btn danger sm", "Odebrat"); wr.type = "button"; wr.onclick = function () { wi.value = ""; ws.onclick(); }; wrow.appendChild(wr); }
        rec.appendChild(wrow);
        c.appendChild(rec);

        var tl = el("div", "dv-row");
        var up = el("button", "dv-btn ghost sm", "↑ Výš"); up.type = "button"; up.onclick = function () { if (i > 0) { list.splice(i - 1, 0, list.splice(i, 1)[0]); render(); } };
        var dn = el("button", "dv-btn ghost sm", "↓ Níž"); dn.type = "button"; dn.onclick = function () { if (i < list.length - 1) { list.splice(i + 1, 0, list.splice(i, 1)[0]); render(); } };
        var del = el("button", "dv-btn danger sm", "✕ Smazat divizi"); del.type = "button"; del.onclick = function () { if (confirm("Smazat divizi " + d.name + "?")) { list.splice(i, 1); render(); } };
        [up, dn, del].forEach(function (x) { tl.appendChild(x); });
        c.appendChild(tl);
        return c;
    }

    // Formulář přihlášky
    var modal = el("div", "dv-modal"); modal.style.display = "none";
    document.body.appendChild(modal);
    function openApply(d) {
        modal.innerHTML = "";
        var box = el("div", "dv-modal-box");
        box.appendChild(el("h3", "", "Přihláška — " + d.name));
        var s = window.SASP && SASP.session && SASP.session();
        if (s) box.appendChild(el("p", "dv-claim", "Uchazeč: " + s.u + " (" + s.r + ")"));
        var qs = (d.recruit && d.recruit.questions && d.recruit.questions.length) ? d.recruit.questions : ["Proč se chceš přidat do divize?"];
        var fields = qs.map(function (q) { box.appendChild(label(q)); var t = el("textarea"); t.maxLength = 1000; box.appendChild(t); return t; });
        var row = el("div", "dv-row");
        var send = el("button", "dv-btn ok", "📨 Odeslat přihlášku"); send.type = "button";
        var close = el("button", "dv-btn ghost", "Zavřít"); close.type = "button"; close.onclick = function () { modal.style.display = "none"; };
        send.onclick = function () {
            if (fields.every(function (f) { return !f.value.trim(); })) { alert("Vyplň aspoň jednu odpověď."); return; }
            send.disabled = true; send.textContent = "Odesílám…";
            call("POST", "/apply", { id: d.id, answers: fields.map(function (f) { return f.value; }) }).then(function (res) {
                send.disabled = false; send.textContent = "📨 Odeslat přihlášku";
                if (res.ok) { modal.style.display = "none"; msg(true, "Přihláška do divize " + d.name + " byla odeslána."); }
                else alert(res.d.error === "closed" ? "Nábor do této divize je uzavřen." : res.d.error === "no_webhook" ? "Divize zatím nemá nastavené přijímání přihlášek." : res.status === 429 ? "Moc pokusů, zkus to za chvíli." : "Přihlášku se nepodařilo odeslat.");
            });
        };
        row.appendChild(send); row.appendChild(close); box.appendChild(row);
        modal.appendChild(box); modal.style.display = "flex";
    }
    modal.addEventListener("click", function (e) { if (e.target === modal) modal.style.display = "none"; });

    function setEditing(on) {
        editing = on; bEdit.style.display = on ? "none" : "";
        [bAdd, bCancel, bSave].forEach(function (b) { b.style.display = on ? "" : "none"; });
        render();
    }
    bEdit.onclick = function () { saved = JSON.parse(JSON.stringify(list)); setEditing(true); };
    bCancel.onclick = function () { list = saved; setEditing(false); };
    bAdd.onclick = function () { list.push({ id: uid(), code: "", icon: "🚔", name: "Nová divize", desc: "", leaders: [], recruit: { open: false, questions: [] } }); render(); };
    bSave.onclick = function () {
        bSave.disabled = true;
        list.forEach(function (d) { if (!d.id) d.id = uid(); });
        call("POST", "/content/divisions", { data: { list: list } }).then(function (res) {
            bSave.disabled = false;
            if (res.ok) { setEditing(false); msg(true, "Divize byly uloženy."); }
            else msg(false, res.status === 403 ? "Upravovat divize může jen Captain a výš." : "Uložení se nezdařilo.");
        });
    };

    list = fromDom();
    call("GET", "/content/divisions").then(function (res) {
        if (res.ok) {
            if (res.d.data && Array.isArray(res.d.data.list) && res.d.data.list.length) list = res.d.data.list;
            canEdit = INTERNAL && !!res.d.canEdit;
        }
        var extra = [];
        if (INTERNAL && token()) extra.push(call("GET", "/claims").then(function (r) { if (r.ok) { claims = r.d.claims || {}; rules = r.d.rules || {}; myLevel = r.d.myLevel; } }));
        if (canEdit) extra.push(call("GET", "/divhooks").then(function (r) { if (r.ok) hooks = r.d.hooks || {}; }));
        return Promise.all(extra);
    }).catch(function () {}).then(function () {
        if (canEdit) { tools.style.display = ""; setEditing(false); } else render();
    });
})();
