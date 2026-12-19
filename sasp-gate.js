/* Brána webu: vyžaduje přihlášení přes Discord a vykreslí odznak (jméno, hodnost, vstup do interního systému).
   Neobsahuje žádné tajné údaje. Token vydává Cloudflare Worker (viz worker/README.md). */
(function () {
    var q = new URLSearchParams(location.search);
    if (q.get("token")) {
        try { sessionStorage.setItem("sasp_token", q.get("token")); } catch (e) {}
        history.replaceState({}, document.title, location.pathname);
    }
    var s = SASP.session();
    if (!s) { try { sessionStorage.clear(); } catch (e) {} location.replace("login.html"); return; }

    var officer = s.a !== 0;              // starší tokeny (bez příznaku) vydával worker jen příslušníkům
    var st = document.createElement("style");
    st.textContent =
        ".sasp-deny{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:9999;max-width:92vw;padding:12px 18px;font-weight:600;font-size:.95rem}";
    document.head.appendChild(st);

    function deny(msg) {
        var d = document.createElement("div");
        d.className = "sasp-deny";
        d.textContent = msg || "Interní systém je určen pouze pro členy Los Santos County Sheriff's Department.";
        document.body.appendChild(d);
        setTimeout(function () { d.remove(); }, 6000);
    }

    document.addEventListener("DOMContentLoaded", function () {
        var nav = document.querySelector("nav a[href='login.html']");
        if (nav) nav.remove();

        var box = document.querySelector("header > div:last-child");
        if (box) {
            var u = document.createElement("div");
            u.className = "sasp-user";
            var nm = document.createElement("span"); nm.className = "nm"; nm.textContent = s.u;
            var av = null;
            if (s.av && /^https:\/\/cdn\.discordapp\.com\//.test(s.av)) {
                av = document.createElement("img"); av.className = "av"; av.src = s.av; av.alt = ""; av.referrerPolicy = "no-referrer";
            } else {
                av = document.createElement("span"); av.className = "av"; av.textContent = (s.u || "?").trim().charAt(0).toUpperCase();
                
            }
            var rk = document.createElement("span"); rk.className = "rk" + (officer ? "" : " civ"); rk.textContent = officer ? s.r : "Civilista";
            var go = document.createElement("a"); go.className = "go"; go.textContent = "Interní systém"; go.href = "interni.html";
            var onInterni = /interni\.html$/.test(location.pathname);
            if (!officer) go.addEventListener("click", function (e) { e.preventDefault(); deny(); });
            var out = document.createElement("button"); out.className = "out"; out.textContent = "Odhlásit";
            out.addEventListener("click", function () { SASP.logout(); });
            [av, nm, rk, onInterni ? null : go, out].forEach(function (x) { if (x) u.appendChild(x); });
            box.innerHTML = "";                 // původní 911 / NONSTOP blok nahrazen profilem
            box.style.justifyContent = "flex-end";
            box.appendChild(u);
        }
        if (q.get("denied")) { deny(q.get("denied") === "command" ? "Tuto funkci mohou používat pouze hodnosti Captain a výše." : null); history.replaceState({}, document.title, location.pathname); }
    });
})();
