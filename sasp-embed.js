/* LSPD — společné pomocné funkce pro oficiální Discord zprávy z formulářů */
(function () {
    var LOGO = "https://sast-auth.ajvyk1976.workers.dev/lspd-logo.png";
    var p2 = function (n) { return String(n).padStart(2, '0'); };

    // keepalive: požadavek doběhne, i když se mezitím odejde na jinou stránku
    function api(path, body, token) {
        var h = { "Content-Type": "application/json" };
        if (token) h.Authorization = "Bearer " + token;
        return fetch((window.SASP_API || "https://sast-auth.ajvyk1976.workers.dev") + path, { method: "POST", headers: h, body: JSON.stringify(body), keepalive: true });
    }

    window.SASP = {
        // ---- Relace (podepsaný token z Workeru; platnost 12 h) ----
        // Zařízení si pamatuje vlastní náhodný klíč (sasp_device). Tím si samo vyžádá nový token, bez přihlašování přes Discord.
        token: function () { try { return localStorage.getItem("sasp_token") || ""; } catch (e) { return ""; } },
        setToken: function (t) { try { if (t) localStorage.setItem("sasp_token", t); else localStorage.removeItem("sasp_token"); } catch (e) {} },
        device: function () { try { return localStorage.getItem("sasp_device") || ""; } catch (e) { return ""; } },
        // Hned po přihlášení přes Discord: zaregistruje toto zařízení
        rememberDevice: function () {
            var d = Array.from(crypto.getRandomValues(new Uint8Array(32)), function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
            var old = SASP.device();
            try { localStorage.setItem("sasp_device", d); } catch (e) { return; }
            if (old) api("/session/logout", { device: old });
            api("/session/device", { device: d }, SASP.token());
        },
        // Nový token pro zapamatované zařízení. Vrací Promise: "ok", "unknown" (musí se přihlásit) nebo "error" (zkusit později)
        renew: function () {
            var d = SASP.device();
            if (!d) return Promise.resolve("unknown");
            return api("/session", { device: d }).then(function (r) {
                if (r.status === 401) { try { if (SASP.device() === d) localStorage.removeItem("sasp_device"); } catch (e) {} return "unknown"; }
                if (!r.ok) return "error";
                return r.json().then(function (j) { if (SASP.device() !== d) return "unknown"; SASP.setToken(j.token); return "ok"; });
            }).catch(function () { return "error"; });
        },
        // Přihlašovací stránka; zapamatované zařízení se tam přihlásí samo a vrátí se zpět
        toLogin: function () {
            SASP.setToken("");
            try { sessionStorage.setItem("sasp_back", (location.pathname.split("/").pop() || "index.html") + location.hash); } catch (e) {}
            location.replace("login.html");
        },
        session: function () {
            var t = SASP.token(); if (!t) return null;
            try {
                var p = t.split(".")[0].replace(/-/g, "+").replace(/_/g, "/");
                while (p.length % 4) p += "=";
                var d = JSON.parse(decodeURIComponent(escape(atob(p))));
                if (!d.exp || d.exp * 1000 < Date.now()) return null;
                return d;
            } catch (e) { return null; }
        },
        // Odhlášení tlačítkem: zařízení se zapomene i v databázi
        logout: function () {
            var d = SASP.device();
            SASP.setToken("");
            try { localStorage.removeItem("sasp_device"); sessionStorage.clear(); } catch (e) {}
            if (d) api("/session/logout", { device: d });
            location.href = "login.html";
        },
        requireLogin: function () { var s = SASP.session(); if (!s) SASP.toLogin(); return s; },
        requireOfficer: function () {
            var s = SASP.requireLogin();
            if (s && s.a === 0) { location.replace("index.html?denied=1"); return null; }
            return s;
        },
        requireCommand: function () {
            var s = SASP.requireLogin();
            if (s && s.c !== 1) { location.replace("interni.html?denied=command"); return null; }
            return s;
        },
        // Web logs: Chief of Police a vybrané účty (rozhoduje worker)
        requireLogs: function () {
            var s = SASP.requireLogin();
            if (s && s.l !== 1) { location.replace("index.html"); return null; }
            return s;
        },
        authHeaders: function () {
            return { "Content-Type": "application/json", "Authorization": "Bearer " + SASP.token() };
        },
        check401: function (res) { if (res && res.status === 401) SASP.toLogin(); },

        logo: LOGO,
        NAVY: 0xB8963A,   // dřívější modrá, dnes zlatá LSPD
        GOLD: 0xB8963A,
        GREEN: 0x2F7D52,
        RED: 0xB42318,

        // Číslo záznamu, např. LSPD-BK-20261203-4821
        docNo: function (code) {
            var d = new Date();
            var rnd = Math.floor(Math.random() * 9000) + 1000;
            return "LSPD-" + code + "-" + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + "-" + rnd;
        },

        // Ořez textu na limit Discordu (pole max. 1024 znaků) a náhrada prázdných hodnot
        cut: function (v, max) {
            max = max || 1000;
            v = (v === undefined || v === null) ? "" : String(v).trim();
            if (!v) return "—";
            return v.length > max ? v.slice(0, max - 1) + "…" : v;
        },

        stamp: function () {
            var d = new Date();
            return d.toLocaleDateString('cs-CZ', { day: '2-digit', month: '2-digit', year: 'numeric' }) +
                   " " + p2(d.getHours()) + ":" + p2(d.getMinutes());
        },

        // Sestaví oficiální embed (worker ho ještě sjednotí: hlavička s logem, barva, patička)
        embed: function (o) {
            var e = {
                author: { name: "LOS SANTOS POLICE DEPARTMENT", icon_url: LOGO },
                title: o.title,
                description: "**Formulář**  " + o.form + "\n**Číslo záznamu**  `" + o.no + "`",
                color: o.color || SASP.GOLD,
                thumbnail: { url: LOGO },
                fields: o.fields,
                footer: { text: "Pouze pro služební použití  ·  " + o.no, icon_url: LOGO },
                timestamp: new Date().toISOString()
            };
            if (o.image) e.image = { url: o.image };
            return e;
        }
    };

    // Token se obnovuje dopředu, aby rozepsaný formulář neskončil na přihlašovací stránce
    function refresh() {
        var s = SASP.session();
        if (s && SASP.device() && s.exp * 1000 - Date.now() < 6 * 3600 * 1000) SASP.renew();
    }
    refresh();
    setInterval(refresh, 30 * 60 * 1000);
})();
