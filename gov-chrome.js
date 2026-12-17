/* SAST — oficiální "státní" rámec webu: horní státní lišta, drobečková navigace, patička.
   Jen vzhled, nemění obsah stránek. Načítá se na všech stránkách. */
(function () {
    function el(tag, cls, html) { var e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; }
    var page = (location.pathname.split("/").pop() || "index.html").replace(/\?.*$/, "");
    if (!/\.html$/.test(page)) page = page ? page + ".html" : "index.html";

    var NAMES = {
        "index.html": "Úvod", "o-nas.html": "O nás", "historie.html": "Historie sboru", "galerie.html": "Fotogalerie",
        "media.html": "Media Relations", "divize.html": "Divize", "vedeni.html": "Vedení", "kontakty.html": "Kontakty",
        "formalcomplaint.html": "Podání stížnosti", "login.html": "Přihlášení", "interni.html": "Interní systém",
        "sop.html": "Standardní operační postupy", "personelroster.html": "Personální roster", "vozidla.html": "Vozový park",
        "patrol.html": "Hlášení z hlídky", "booking.html": "Booking report", "trafficincident.html": "Dopravní nehoda",
        "internaldivision.html": "Interní divize", "oznameni.html": "Oznámení", "soukroma-zprava.html": "Soukromá zpráva"
    };
    var INTERNAL = /^(interni|sop|personelroster|vozidla|patrol|booking|trafficincident|internaldivision|oznameni|soukroma-zprava)\.html$/;

    function build() {
        if (document.querySelector(".gov-banner")) return;
        document.documentElement.classList.add("gov");
        if (page === "index.html") document.body.classList.add("gov-home");

        /* 1) Státní lišta nahoře */
        var banner = el("div", "gov-banner",
            '<div class="gov-wrap"><span class="gov-flag" aria-hidden="true">★</span>' +
            '<span>Oficiální webový portál státu San Andreas</span>' +
            '<button type="button" class="gov-how" aria-expanded="false">Jak to poznáte <span aria-hidden="true">▾</span></button></div>' +
            '<div class="gov-how-panel" hidden><div class="gov-wrap">' +
            '<div class="gov-how-item"><b>🏛️ Oficiální portál</b><span>Stránky San Andreas State Troopers spravuje Department of Public Safety státu San Andreas.</span></div>' +
            '<div class="gov-how-item"><b>🔒 Zabezpečené přihlášení</b><span>Do interních systémů se přihlašujete výhradně přes ověřený Discord účet. Heslo po vás nikdy nebudeme chtít.</span></div>' +
            '</div></div>');
        document.body.insertBefore(banner, document.body.firstChild);
        var btn = banner.querySelector(".gov-how"), panel = banner.querySelector(".gov-how-panel");
        btn.addEventListener("click", function () {
            var open = panel.hasAttribute("hidden");
            if (open) panel.removeAttribute("hidden"); else panel.setAttribute("hidden", "");
            btn.setAttribute("aria-expanded", open ? "true" : "false");
        });

        /* 2) Hlavička: nadpis "State of San Andreas" nad názvem sboru */
        var h1 = document.querySelector("header h1");
        if (h1 && !document.querySelector(".gov-state")) {
            h1.parentNode.insertBefore(el("div", "gov-state", "State of San Andreas · Department of Public Safety"), h1);
        }
        var logo = document.querySelector("header img");
        if (logo && !logo.closest("a")) {
            var a = el("a", "gov-home-link"); a.href = "index.html"; a.setAttribute("aria-label", "Úvodní stránka");
            logo.parentNode.insertBefore(a, logo); a.appendChild(logo);
        }

        /* 3) Navigace: zvýraznit aktuální stránku */
        var nav = document.querySelector("nav");
        if (nav) {
            nav.querySelectorAll("a").forEach(function (l) {
                var h = (l.getAttribute("href") || "").split("?")[0].split("#")[0];
                if (h === page) { l.classList.add("active"); l.setAttribute("aria-current", "page"); }
            });
            /* 4) Drobečková navigace */
            if (page !== "index.html" && page !== "login.html") {
                var bc = el("div", "gov-crumbs");
                var trail = '<div class="gov-wrap"><a href="index.html">Úvod</a>';
                if (INTERNAL.test(page) && page !== "interni.html") trail += '<span>›</span><a href="interni.html">Interní systém</a>';
                trail += '<span>›</span><b>' + (NAMES[page] || document.title.split("—").pop().trim()) + '</b></div>';
                bc.innerHTML = trail;
                nav.parentNode.insertBefore(bc, nav.nextSibling);
            }
        }

        /* 5) Patička */
        var f = document.querySelector("footer");
        if (f && !f.classList.contains("gov-footer")) {
            f.classList.add("gov-footer");
            var y = new Date().getFullYear();
            f.innerHTML =
                '<div class="gov-wrap gov-foot-grid">' +
                '<div class="gov-foot-brand"><img src="logo.png?v=2" alt="">' +
                '<div><small>State of San Andreas</small><strong>San Andreas State Troopers</strong><em>Oběť — Čest — Služba</em></div></div>' +
                '<div><h4>O sboru</h4><a href="o-nas.html">O nás</a><a href="historie.html">Historie</a><a href="vedeni.html">Vedení</a><a href="divize.html">Divize</a></div>' +
                '<div><h4>Pro veřejnost</h4><a href="kontakty.html">Kontakty</a><a href="formalcomplaint.html">Podání stížnosti</a><a href="media.html">Media Relations</a><a href="galerie.html">Fotogalerie</a></div>' +
                '<div><h4>Tísňová linka</h4><p class="gov-911">911</p><p>Nonstop operační středisko<br>24 hodin denně, 7 dní v týdnu</p></div>' +
                '</div>' +
                '<div class="gov-foot-bottom"><div class="gov-wrap">' +
                '<span>&copy; ' + y + ' State of San Andreas · San Andreas State Troopers. Všechna práva vyhrazena.</span>' +
                '<span class="gov-rp">Fiktivní sbor herního (RP) serveru, není spojen s žádným skutečným úřadem.</span>' +
                '</div></div>';
        }
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build); else build();
})();
