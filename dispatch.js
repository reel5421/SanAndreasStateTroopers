/* SAST — Dispatch: panic button, hlášení, jednotky a mapa. Data drží Cloudflare Worker (/dispatch), Discord upozorní worker. */
(function () {
    "use strict";
    var API = (window.SASP_API || "") + "/dispatch";
    var POLL_MS = 5000;

    /* ---------- Mapa (GTA V, dlaždice 256 px, zoom 0–5, souřadnice ze hry) ---------- */
    var TA = 0.02072, TB = 117.3, TC = -0.0205, TD = 172.8;      // herní X/Y → pixely mapy při zoomu 0
    var TILE_URL = "map/atlas/{z}/{x}-{y}.webp";
    var NATIVE_Z = 5, MAP_PX = 8192, SEA = "#0fa8d2";
    var CRS = L.extend({}, L.CRS.Simple, {
        projection: L.Projection.LonLat,
        scale: function (z) { return Math.pow(2, z); },
        zoom: function (s) { return Math.log(s) / Math.LN2; },
        transformation: new L.Transformation(TA, TB, TC, TD),
        infinite: true
    });
    var map = L.map("dpMap", { crs: CRS, minZoom: 2, maxZoom: 6, attributionControl: true });
    var bounds = L.latLngBounds(map.unproject([0, MAP_PX], NATIVE_Z), map.unproject([MAP_PX, 0], NATIVE_Z));
    L.tileLayer(TILE_URL, { tileSize: 256, minZoom: 0, maxZoom: 6, maxNativeZoom: NATIVE_Z, noWrap: true, bounds: bounds, attribution: "Mapa © Rockstar Games" }).addTo(map);
    map.attributionControl.setPrefix(false);
    map.setMaxBounds(bounds.pad(0.15));
    map.setView([-400, 100], 3);
    var ll = function (x, y) { return L.latLng(y, x); };

    // Výřez mapy s vyznačeným místem (JPEG) — přikládá se ke zprávě v Discordu
    function snapshot(x, y, label) {
        return new Promise(function (resolve) {
            var W = 640, H = 400, z = NATIVE_Z, s = Math.pow(2, z);
            var px = (TA * x + TB) * s, py = (TC * y + TD) * s;
            var ox = Math.round(px - W / 2), oy = Math.round(py - H / 2);
            var cv = document.createElement("canvas"); cv.width = W; cv.height = H;
            var g = cv.getContext("2d");
            g.fillStyle = SEA; g.fillRect(0, 0, W, H);
            var jobs = [], n = s;
            for (var tx = Math.floor(ox / 256); tx <= Math.floor((ox + W) / 256); tx++) {
                for (var ty = Math.floor(oy / 256); ty <= Math.floor((oy + H) / 256); ty++) {
                    if (tx < 0 || ty < 0 || tx >= n || ty >= n) continue;
                    jobs.push(new Promise(function (tx, ty, ok) {
                        var im = new Image();
                        im.onload = function () { g.drawImage(im, tx * 256 - ox, ty * 256 - oy); ok(); };
                        im.onerror = function () { ok(); };
                        im.src = TILE_URL.replace("{z}", z).replace("{x}", tx).replace("{y}", ty);
                    }.bind(null, tx, ty)));
                }
            }
            var done = false;
            function finish() {
                if (done) return; done = true;
                var cx = px - ox, cy = py - oy;
                g.strokeStyle = "rgba(180,35,24,.9)"; g.lineWidth = 2;
                g.beginPath(); g.arc(cx, cy, 22, 0, Math.PI * 2); g.stroke();
                g.beginPath(); g.arc(cx, cy, 9, 0, Math.PI * 2);
                g.fillStyle = "#b42318"; g.fill(); g.lineWidth = 3; g.strokeStyle = "#fff"; g.stroke();
                g.fillStyle = "rgba(10,31,60,.88)"; g.fillRect(0, H - 30, W, 30);
                g.fillStyle = "#fff"; g.font = "600 13px 'Public Sans', Arial, sans-serif"; g.textBaseline = "middle";
                var t = "SAST DISPATCH" + (label ? "  ·  " + label : "") + "  ·  " + Math.round(x) + ", " + Math.round(y);
                g.fillText(t.length > 90 ? t.slice(0, 89) + "…" : t, 12, H - 15);
                try { resolve(cv.toDataURL("image/jpeg", 0.85)); } catch (e) { resolve(null); }
            }
            Promise.all(jobs).then(finish);
            setTimeout(finish, 5000);
        });
    }

    /* ---------- Stav ---------- */
    var S = { calls: [], rev: -1, me: "", command: false, sel: null, mode: null, pick: null, seen: null, busy: false };
    var markers = L.layerGroup().addTo(map);
    var pickMarker = null;
    var $ = function (id) { return document.getElementById(id); };

    function el(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }
    function hm(iso) { return iso ? new Date(iso).toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit" }) : ""; }
    function dm(iso) { return iso ? new Date(iso).toLocaleString("cs-CZ", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" }) : ""; }
    function find(id) { for (var i = 0; i < S.calls.length; i++) if (S.calls[i].id === id) return S.calls[i]; return null; }
    function activeUnits(c) { return c.units.filter(function (u) { return !u.left; }); }
    function myUnit(c) { for (var i = 0; i < c.units.length; i++) if (c.units[i].id === S.me && !c.units[i].left) return c.units[i]; return null; }
    function canManage(c) { return c.status === "active" && (!!myUnit(c) || c.by.id === S.me || S.command); }
    function tag(c) {
        if (c.status !== "active") return el("span", "dp-tag closed", "Ukončeno");
        if (c.type === "panic") return el("span", "dp-tag panic", "Panic");
        return el("span", "dp-tag p" + (c.prio || 2), "P" + (c.prio || 2));
    }
    function locText(c) { return c.loc && c.loc.text ? c.loc.text : (c.loc && c.loc.x != null ? "Bod na mapě" : "Lokalita neupřesněna"); }

    /* ---------- Komunikace s workerem ---------- */
    function api(body) {
        return fetch(API, { method: body ? "POST" : "GET", headers: SASP.authHeaders(), body: body ? JSON.stringify(body) : undefined })
            .then(function (r) {
                SASP.check401(r);
                return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) { var e = new Error(j.error || ("HTTP " + r.status)); e.code = j.error; throw e; } return j; });
            });
    }
    var ERR = { too_many_active: "Příliš mnoho aktivních hlášení, nejdřív některá ukončete.", closed: "Hlášení už bylo ukončeno.", forbidden: "K této akci nemáte oprávnění.", rate_limited: "Příliš mnoho požadavků, zkuste to za chvíli.", missing_title: "Vyplňte, o co se jedná.", not_found: "Hlášení nebylo nalezeno." };
    var errText = function (e) { return ERR[e.code] || "Nepodařilo se spojit se serverem."; };
    function live(ok) { var l = $("dpLive"); l.className = "dp-live " + (ok ? "ok" : "err"); l.textContent = ok ? "Aktualizováno " + hm(new Date().toISOString()) : "Bez spojení"; }

    function merge(call, rev) {
        var i = S.calls.findIndex(function (c) { return c.id === call.id; });
        if (i >= 0) S.calls[i] = call; else S.calls.unshift(call);
        if (rev != null) S.rev = rev;
        render();
    }

    function poll() {
        if (document.hidden || S.busy) return;
        api().then(function (j) {
            live(true);
            S.me = j.me; S.command = !!j.command;
            if (j.rev === S.rev && S.seen) return;
            S.rev = j.rev; S.calls = j.calls || [];
            checkNewPanic();
            render();
        }).catch(function () { live(false); });
    }

    function checkNewPanic() {
        var first = !S.seen;
        if (first) S.seen = {};
        var fresh = null;
        S.calls.forEach(function (c) {
            if (!S.seen[c.id]) { S.seen[c.id] = 1; if (!first && c.status === "active" && c.type === "panic" && c.by.id !== S.me) fresh = c; }
        });
        if (fresh) showAlert(fresh);
    }
    function showAlert(c) {
        var a = $("dpAlert"); a.innerHTML = "";
        a.appendChild(el("span", "", "Panic button: " + c.by.u + (c.by.r ? " (" + c.by.r + ")" : "") + " · " + locText(c) + " · " + hm(c.at)));
        var b = el("button", "", "Zobrazit"); b.type = "button";
        b.addEventListener("click", function () { a.hidden = true; select(c.id, true); });
        a.appendChild(b); a.hidden = false;
    }

    /* ---------- Vykreslení ---------- */
    function render() {
        var act = S.calls.filter(function (c) { return c.status === "active"; });
        var cl = S.calls.filter(function (c) { return c.status !== "active"; });
        act.sort(function (a, b) { return (a.type === "panic" ? 0 : a.prio) - (b.type === "panic" ? 0 : b.prio) || b.at.localeCompare(a.at); });
        $("cntActive").textContent = act.length; $("cntClosed").textContent = cl.length;
        list($("listActive"), act, "Žádné aktivní hlášení.");
        list($("listClosed"), cl, "Zatím nic.");
        drawMarkers(act);
        renderDetail();
    }
    function list(ul, calls, empty) {
        ul.innerHTML = "";
        if (!calls.length) { ul.appendChild(el("li", "dp-empty", empty)); return; }
        calls.forEach(function (c) {
            var li = el("li");
            var b = el("button", "dp-item" + (c.type === "panic" && c.status === "active" ? " panic" : "") + (c.id === S.sel ? " sel" : ""));
            b.type = "button";
            var top = el("span", "dp-item-top");
            var t = el("b"); t.appendChild(tag(c)); t.appendChild(document.createTextNode(" " + (c.type === "panic" ? c.by.u : c.title)));
            top.appendChild(t); top.appendChild(el("time", "", c.status === "active" ? hm(c.at) : dm(c.at)));
            b.appendChild(top);
            var n = activeUnits(c).length;
            b.appendChild(el("span", "meta", (c.type === "panic" ? c.title + " · " : "") + locText(c) + (c.status === "active" ? " · jednotek: " + n : "")));
            b.addEventListener("click", function () { select(c.id, true); });
            li.appendChild(b); ul.appendChild(li);
        });
    }
    function drawMarkers(act) {
        markers.clearLayers();
        var sel = find(S.sel);
        var arr = act.slice();
        if (sel && sel.status !== "active") arr.push(sel);
        arr.forEach(function (c) {
            if (!c.loc || c.loc.x == null) return;
            var col = c.status !== "active" ? "#6b7280" : c.type === "panic" ? "#b42318" : c.prio === 1 ? "#d97706" : "#0a1f3c";
            var m = L.circleMarker(ll(c.loc.x, c.loc.y), { radius: c.id === S.sel ? 10 : 7, color: "#fff", weight: 2.5, fillColor: col, fillOpacity: 1 });
            m.bindTooltip((c.type === "panic" ? "PANIC — " + c.by.u : c.title) + (c.loc.text ? " · " + c.loc.text : ""), { className: "dp-tip", direction: "top", offset: [0, -8] });
            m.on("click", function (e) { if (S.mode) map.fire("click", { latlng: e.latlng }); else select(c.id, false); });
            markers.addLayer(m);
        });
    }

    function select(id, pan) {
        S.sel = id;
        if (S.mode === "locate") stopPick();
        var c = find(id);
        if (c && pan && c.loc && c.loc.x != null) map.setView(ll(c.loc.x, c.loc.y), Math.max(map.getZoom(), 4));
        history.replaceState({}, "", location.pathname + (id ? "?call=" + id : ""));
        render();
        if (c) $("detail").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }

    function unitList(units, past) {
        var ul = el("ul", "dp-units");
        if (!units.length) { ul.appendChild(el("li", "", past ? "—" : "Zatím nikdo")); return ul; }
        units.forEach(function (u) {
            var li = el("li");
            if (!past) li.appendChild(el("span", "st" + (u.state === "onscene" ? " on" : ""), u.state === "onscene" ? "Na místě" : "Na cestě"));
            li.appendChild(document.createTextNode(u.u + " "));
            if (u.r) li.appendChild(el("span", "rk", u.r + " "));
            li.appendChild(el("span", "tm", past ? hm(u.at) + "–" + hm(u.left) : "od " + hm(u.at)));
            ul.appendChild(li);
        });
        return ul;
    }
    function cell(title, content, cls) {
        var d = el("div", cls || ""); d.appendChild(el("h4", "", title));
        if (typeof content === "string") d.appendChild(el("p", "", content)); else d.appendChild(content);
        return d;
    }
    function btn(text, cls, fn, dis) {
        var b = el("button", "btn " + (cls || ""), text); b.type = "button"; b.disabled = !!dis;
        b.addEventListener("click", fn); return b;
    }

    function renderDetail() {
        var box = $("detail");
        var c = find(S.sel);
        if (!c) { box.hidden = true; return; }
        // nepřekreslovat, pokud uživatel právě píše poznámku nebo lokalitu
        var ae = document.activeElement;
        if (ae && box.contains(ae) && (ae.tagName === "INPUT") && ae.value) return;
        box.hidden = false; box.innerHTML = "";
        box.className = "dp-box dp-detail" + (c.type === "panic" && c.status === "active" ? " panic" : "");

        var h = el("div", "dp-box-h");
        var hl = el("div");
        var tl = el("div", "dp-dt-no"); tl.appendChild(tag(c)); tl.appendChild(document.createTextNode("  " + c.no));
        hl.appendChild(tl);
        hl.appendChild(el("div", "dp-dt-title", c.type === "panic" ? "Panic button — " + c.by.u : c.title));
        h.appendChild(hl);
        var x = el("button", "dp-x", "Zavřít"); x.type = "button"; x.addEventListener("click", function () { select(null); });
        h.appendChild(x);
        box.appendChild(h);

        var body = el("div", "dp-dt-body");
        var what = c.title + (c.detail ? "\n" + c.detail : "");
        body.appendChild(cell("O co se jedná", what, "wide pre"));
        var lp = el("p", "", locText(c));
        if (c.loc && c.loc.x != null) { lp.appendChild(el("br")); lp.appendChild(el("span", "tm", "Souřadnice " + c.loc.x + ", " + c.loc.y)); }
        body.appendChild(cell("Lokalita", lp));
        body.appendChild(cell(c.type === "panic" ? "Stiskl" : "Vyhlásil", c.by.u + (c.by.r ? " (" + c.by.r + ")" : "") + ", " + dm(c.at)));
        body.appendChild(cell("Stav", c.status === "active" ? (c.type === "panic" ? "Aktivní, příslušník v nouzi" : "Aktivní · priorita " + (c.prio || 2)) : "Ukončeno " + dm(c.closedAt) + (c.closedBy ? " (" + c.closedBy + ")" : "")));
        var now = activeUnits(c), past = c.units.filter(function (u) { return u.left; });
        body.appendChild(cell("Reagují nyní (" + now.length + ")", unitList(now, false), "wide"));
        if (past.length) body.appendChild(cell("Reagovali (" + past.length + ")", unitList(past, true), "wide"));
        box.appendChild(body);

        if (c.status === "active") {
            var me = myUnit(c);
            var acts = el("div", "dp-actions");
            if (!me) acts.appendChild(btn("Reaguji, jsem na cestě", "", function () { act(c, "respond"); }));
            if (!me || me.state !== "onscene") acts.appendChild(btn("Jsem na místě", me ? "" : "btn-outline", function () { act(c, "onscene"); }));
            if (me) acts.appendChild(btn("Odpojit se", "btn-outline", function () { act(c, "leave"); }));
            if (canManage(c)) {
                acts.appendChild(btn(S.mode === "locate" ? "Zrušit upřesnění" : "Upřesnit polohu", "btn-outline", function () { S.mode === "locate" ? stopPick() : startLocate(c); renderDetail(); }));
                acts.appendChild(btn("Ukončit hlášení", "dp-close", function () { act(c, "close"); }));
            }
            box.appendChild(acts);
            if (S.mode === "locate") box.appendChild(locateForm(c));
        }

        var log = el("ul", "dp-log");
        c.log.slice().reverse().forEach(function (r) {
            var li = el("li"); li.appendChild(el("time", "", hm(r.at))); li.appendChild(el("b", "", r.u)); li.appendChild(el("span", "", r.text)); log.appendChild(li);
        });
        box.appendChild(log);
        if (c.status === "active") {
            var nf = el("form", "dp-note"); nf.autocomplete = "off";
            var inp = el("input"); inp.type = "text"; inp.maxLength = 300; inp.placeholder = "Doplňující informace do průběhu (vozidlo, směr, stav…)";
            nf.appendChild(inp); nf.appendChild(el("button", "btn btn-outline", "Přidat"));
            nf.addEventListener("submit", function (e) { e.preventDefault(); var t = inp.value.trim(); if (!t) return; inp.value = ""; act(c, "note", { text: t }); });
            box.appendChild(nf);
        }
    }

    function locateForm(c) {
        var f = el("div", "dp-locate");
        var l = el("label", "dp-f"); l.appendChild(el("span", "", "Lokalita"));
        var inp = el("input"); inp.type = "text"; inp.maxLength = 120; inp.id = "locText"; inp.placeholder = "Ulice, křižovatka, postal";
        inp.value = S.locDraft != null ? S.locDraft : (c.loc.text || "");
        inp.addEventListener("input", function () { S.locDraft = inp.value; });
        l.appendChild(inp); f.appendChild(l);
        var co = el("div", "dp-f"); co.appendChild(el("span", "", "Bod na mapě"));
        co.appendChild(el("div", "dp-coords" + (S.pick ? " set" : ""), S.pick ? S.pick.x + ", " + S.pick.y : "Klikněte do mapy"));
        f.appendChild(co);
        f.appendChild(btn("Uložit polohu", "", function () {
            var loc = { text: inp.value.trim() };
            var p = S.pick || (c.loc.x != null ? { x: c.loc.x, y: c.loc.y } : null);
            if (p) { loc.x = p.x; loc.y = p.y; }
            var go = function (img) { act(c, "locate", { loc: loc, map: img || undefined }, true); };
            if (S.pick) snapshot(p.x, p.y, loc.text).then(go); else go(null);
        }));
        return f;
    }

    function act(c, action, extra, endPick) {
        if (S.busy) return;
        S.busy = true;
        var body = Object.assign({ action: action, id: c.id }, extra || {});
        api(body).then(function (j) {
            S.busy = false;
            if (endPick) stopPick();
            merge(j.call, j.rev);
        }).catch(function (e) { S.busy = false; alertMsg(errText(e)); poll(); });
    }
    function alertMsg(t) {
        var d = el("div", "sasp-deny", t);
        d.style.cssText = "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:9999;max-width:92vw;padding:12px 18px;font-weight:600;font-size:.95rem";
        document.body.appendChild(d); setTimeout(function () { d.remove(); }, 6000);
    }

    /* ---------- Výběr bodu na mapě ---------- */
    function setPick(latlng) {
        S.pick = { x: Math.round(latlng.lng * 10) / 10, y: Math.round(latlng.lat * 10) / 10 };
        if (pickMarker) pickMarker.setLatLng(latlng);
        else pickMarker = L.circleMarker(latlng, { radius: 9, color: "#b42318", weight: 3, dashArray: "4 3", fillColor: "#fff", fillOpacity: 0.9, interactive: false }).addTo(map);
    }
    function startPick(hint) {
        $("dpMap").classList.add("picking");
        var h = $("mapHint"); h.textContent = hint; h.hidden = false;
    }
    function stopPick() {
        S.mode = null; S.pick = null; S.locDraft = null;
        $("dpMap").classList.remove("picking"); $("mapHint").hidden = true;
        if (pickMarker) { map.removeLayer(pickMarker); pickMarker = null; }
    }
    function startLocate(c) {
        stopPick(); closeForm(true);
        S.mode = "locate";
        startPick("Klikněte do mapy na místo, kde se hlášení nachází");
    }
    map.on("click", function (e) {
        if (!S.mode) return;
        setPick(e.latlng);
        if (S.mode === "new") { var co = $("fCoords"); co.textContent = S.pick.x + ", " + S.pick.y; co.className = "dp-coords set"; }
        else renderDetail();
    });

    /* ---------- Nové hlášení ---------- */
    function openForm() {
        stopPick();
        S.mode = "new";
        $("newForm").hidden = false; $("fMsg").textContent = ""; $("fMsg").className = "dp-msg";
        $("fCoords").textContent = "Klikněte do mapy"; $("fCoords").className = "dp-coords";
        startPick("Klikněte do mapy na místo události");
        $("fTitle").focus({ preventScroll: true });
    }
    function closeForm(keepPick) {
        $("newForm").hidden = true;
        if (!keepPick && S.mode === "new") stopPick();
    }
    $("btnNew").addEventListener("click", openForm);
    $("formClose").addEventListener("click", function () { closeForm(); });
    $("newForm").addEventListener("submit", function (e) {
        e.preventDefault();
        var title = $("fTitle").value.trim();
        if (!title) { $("fMsg").textContent = "Vyplňte, o co se jedná."; $("fMsg").className = "dp-msg err"; return; }
        var b = $("fSubmit"); b.disabled = true; $("fMsg").textContent = "Odesílám…"; $("fMsg").className = "dp-msg";
        var loc = { text: $("fLoc").value.trim() };
        if (S.pick) { loc.x = S.pick.x; loc.y = S.pick.y; }
        var body = { action: "create", title: title, detail: $("fDetail").value.trim(), prio: +$("fPrio").value, loc: loc };
        (S.pick ? snapshot(S.pick.x, S.pick.y, loc.text) : Promise.resolve(null)).then(function (img) {
            if (img) body.map = img;
            return api(body);
        }).then(function (j) {
            b.disabled = false;
            $("newForm").reset(); closeForm();
            S.seen && (S.seen[j.call.id] = 1);
            merge(j.call, j.rev); select(j.call.id, true);
        }).catch(function (err) {
            b.disabled = false; $("fMsg").textContent = errText(err); $("fMsg").className = "dp-msg err";
        });
    });

    /* ---------- Panic button: odešle se hned, polohu lze upřesnit potom ---------- */
    $("btnPanic").addEventListener("click", function () {
        var b = this; b.disabled = true; b.textContent = "Odesílám…";
        api({ action: "panic", loc: { text: "" } }).then(function (j) {
            b.disabled = false; b.textContent = "Panic button";
            S.seen && (S.seen[j.call.id] = 1);
            merge(j.call, j.rev); select(j.call.id, false);
            closeForm(); startLocate(j.call); renderDetail();
            alertMsg("Panic button odeslán. Klikněte do mapy, kde se nacházíte, a uložte polohu.");
        }).catch(function (e) {
            b.disabled = false; b.textContent = "Panic button";
            alertMsg(errText(e));
        });
    });

    /* ---------- Start ---------- */
    var q = new URLSearchParams(location.search).get("call");
    if (q) S.sel = q;
    api().then(function (j) {
        live(true);
        S.me = j.me; S.command = !!j.command; S.rev = j.rev; S.calls = j.calls || [];
        checkNewPanic(); render();
        var c = find(S.sel); if (c && c.loc && c.loc.x != null) map.setView(ll(c.loc.x, c.loc.y), 4);
    }).catch(function () { live(false); });
    setInterval(poll, POLL_MS);
    document.addEventListener("visibilitychange", function () { if (!document.hidden) poll(); });
})();
