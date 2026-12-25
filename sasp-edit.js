/* LSPD — univerzální úprava obsahu stránky (Captain a výš).
   Upravuje hlavní obsah stránky (.container / .main-container) přímo v prohlížeči.
   Uloženo ve Workeru (/content/page-<stránka>), čtení veřejné, zápis jen Captain a výš.
   Uložený obsah se před vložením do stránky VŽDY čistí (povolené značky a atributy) — žádné skripty. */
(function () {
    var PAGES = ["index", "o-nas", "historie", "galerie", "kontakty", "sop", "stanice", "informace", "kariera"];
    var name = (location.pathname.split("/").pop() || "index.html").replace(/\.html$/, "") || "index";
    if (PAGES.indexOf(name) < 0 || !window.SASP_API || !window.SASP) return;
    var KEY = "page-" + name;
    // Přestavěné stránky: uložená úprava starší než tento čas se ignoruje a platí nový text ze souboru
    var LSPD_SINCE = "2026-12-23T11:00:00.000Z";
    var REBUILT = { "index": LSPD_SINCE, "o-nas": LSPD_SINCE, "historie": LSPD_SINCE, "stanice": LSPD_SINCE, "sop": "2026-12-25T21:30:00.000Z" };
    function rebrand(h) {
        return String(h).replace(/San Andreas State Troopers/g, "Los Santos Police Department")
            .replace(/SAN ANDREAS STATE TROOPERS/g, "LOS SANTOS POLICE DEPARTMENT")
            .replace(/State Troopers/g, "Police Department").replace(/\bSAST\b/g, "LSPD")
            .replace(/@sast\.gov/g, "@lspd.gov").replace(/logo\.png\?v=[23]/g, "logo.png?v=4");
    }
    var API = window.SASP_API + "/content/" + KEY;

    /* ---------- čištění HTML (allowlist) ---------- */
    var DROP = /^(script|style|iframe|frame|object|embed|form|input|button|textarea|select|option|svg|math|template|link|meta|base|noscript|audio|video|source|canvas)$/;
    var KEEP = /^(div|span|p|h1|h2|h3|h4|h5|h6|ul|ol|li|strong|b|em|i|u|s|small|br|hr|a|img|table|thead|tbody|tfoot|tr|td|th|caption|blockquote|section|article|header|aside|figure|figcaption|dl|dt|dd|code|pre|sup|sub|mark)$/;
    var ATTRS = { "class": 1, id: 1, href: 1, src: 1, alt: 1, title: 1, target: 1, colspan: 1, rowspan: 1, style: 1 };
    var SAFE_HREF = /^(https?:\/\/|mailto:|tel:|#|[a-z0-9][a-z0-9._\/-]*\.html(?:[?#][^\s"'<>]*)?$)/i;
    var SAFE_SRC = /^(https:\/\/|[a-z0-9][a-z0-9._\/-]*\.(?:png|jpe?g|webp|gif)(?:\?[a-z0-9=&.]*)?$)/i;

    function cleanNode(src, doc) {
        if (src.nodeType === 3) return doc.createTextNode(src.nodeValue);
        if (src.nodeType !== 1) return null;
        var tag = src.tagName.toLowerCase();
        if (DROP.test(tag)) return null;
        var out = KEEP.test(tag) ? doc.createElement(tag) : doc.createDocumentFragment();
        if (out.nodeType === 1) {
            for (var i = 0; i < src.attributes.length; i++) {
                var a = src.attributes[i], n = a.name.toLowerCase(), v = a.value;
                if (!ATTRS[n]) continue;
                if (n === "href" && !SAFE_HREF.test(v.trim())) continue;
                if (n === "src" && !SAFE_SRC.test(v.trim())) continue;
                if (n === "target" && v !== "_blank") continue;
                if (n === "style" && /url\s*\(|expression|@import|behavior|javascript/i.test(v)) continue;
                if (n === "class") v = v.split(/\s+/).filter(function (c) { return c && c.indexOf("sx-") !== 0; }).join(" ");
                if (v !== "") out.setAttribute(n, v);
            }
            if (tag === "a" && out.getAttribute("target") === "_blank") out.setAttribute("rel", "noopener noreferrer");
        }
        for (var c = src.firstChild; c; c = c.nextSibling) { var k = cleanNode(c, doc); if (k) out.appendChild(k); }
        return out;
    }
    function sanitize(html) {
        var parsed = new DOMParser().parseFromString("<body>" + String(html || "") + "</body>", "text/html");
        var frag = document.createDocumentFragment();
        for (var c = parsed.body.firstChild; c; c = c.nextSibling) { var k = cleanNode(c, document); if (k) frag.appendChild(k); }
        return frag;
    }
    function fragHTML(frag) { var d = document.createElement("div"); d.appendChild(frag); return d.innerHTML; }

    /* ---------- vzhled nástrojů ---------- */
    var css =
        ".sx-bar{position:fixed;right:18px;bottom:18px;z-index:9000;display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:flex-end;max-width:min(760px,94vw);background:#0d1117;border:1px solid #c59b27;border-radius:10px;padding:8px 10px;box-shadow:0 10px 30px rgba(0,0,0,.45);font:600 .85rem system-ui,sans-serif}" +
        ".sx-bar button{font:inherit;cursor:pointer;border-radius:6px;padding:6px 11px;border:1px solid #334155;background:#1e293b;color:#e2e8f0}" +
        ".sx-bar button:hover{border-color:#c59b27}.sx-bar .sx-main{background:#16386b;border-color:#3b82f6;color:#fff}" +
        ".sx-bar .sx-save{background:#15803d;border-color:#22c55e;color:#fff}.sx-bar .sx-del{color:#fca5a5;border-color:#7f1d1d}" +
        ".sx-bar .sx-meta{color:#94a3b8;font-weight:500;font-size:.75rem;margin-right:4px}.sx-bar .sx-sep{width:1px;height:22px;background:#334155}" +
        ".sx-editing{outline:2px dashed #c59b27;outline-offset:8px}.sx-editing:focus{outline-color:#3b82f6}" +
        ".sx-block{outline:2px solid #3b82f6 !important;outline-offset:2px}" +
        ".sx-toast{position:fixed;left:50%;top:18px;transform:translateX(-50%);z-index:9100;padding:10px 18px;border-radius:8px;font:600 .9rem system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.4)}" +
        ".sx-toast.ok{background:#052e16;color:#bbf7d0;border:1px solid #16a34a}.sx-toast.err{background:#450a0a;color:#fecaca;border:1px solid #dc2626}";

    function toast(msg, ok) {
        var t = document.createElement("div"); t.className = "sx-toast " + (ok ? "ok" : "err"); t.textContent = msg;
        document.body.appendChild(t); setTimeout(function () { t.remove(); }, 3500);
    }
    function btn(label, cls, fn, title) {
        var b = document.createElement("button"); b.type = "button"; b.textContent = label; if (cls) b.className = cls; if (title) b.title = title;
        b.addEventListener("mousedown", function (e) { e.preventDefault(); });   // nezrušit výběr textu
        b.addEventListener("click", fn); return b;
    }

    /* ---------- hlavní logika ---------- */
    var BLOCK_SEL = ".leader-card,.card,.timeline-item,.sop-card,.sec,.section-group,.soon-box,.tile,.station,.statement,.creed,.notice,.values > div,.steps > div,.facts-row > div,.home-strip .wrap > div,li,tr,blockquote,figure,.lsec,.home-block";

    function start() {
        var full = document.querySelector("main[data-editable]"), legacy = document.querySelector(".container, .main-container");
        if (!full && !legacy) return;
        fetch(API, { headers: SASP.authHeaders() })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (d) { if (d) setup(d); })
            .catch(function () { /* bez Workeru zůstává původní obsah */ });

        function setup(d) {
        var saved = d.data && d.data.html ? d.data.html : null, meta = d.meta || null;
        // Přechod SAST -> LSSD -> LSPD: staré uložené verze přestavěných stránek se ignorují, u ostatních se přejmenuje sbor
        if (saved && REBUILT[name] && !(meta && meta.at && meta.at >= REBUILT[name])) saved = null;
        if (saved) saved = rebrand(saved);
        // Starší uložené verze (jen vnitřek kontejneru, bez samotného .container/.main-container) patří do kontejneru
        var region = full || legacy, original = region.innerHTML;
        if (saved && full && legacy && full !== legacy && !/class="[^"]*\b(main-)?container\b/.test(saved)) {
            legacy.innerHTML = ""; legacy.appendChild(sanitize(saved));
            saved = fragHTML(sanitize(full.innerHTML));     // další uložení už obsahuje celou stránku
        }
        var editing = false, block = null, bar = null;

        function apply(html) { if (html) { region.innerHTML = ""; region.appendChild(sanitize(html)); } else region.innerHTML = original; }

        function pickBlock(node) {
            if (block) block.classList.remove("sx-block");
            block = null;
            var el = node && (node.nodeType === 1 ? node : node.parentElement);
            if (!el || !region.contains(el) || el === region) return;
            var b = el.closest(BLOCK_SEL);
            if (!b || !region.contains(b)) { b = el; while (b.parentElement && b.parentElement !== region) b = b.parentElement; }
            block = b; block.classList.add("sx-block");
        }
        function onClick(e) { if (editing) pickBlock(e.target); }

        function setEditing(on) {
            editing = on;
            region.contentEditable = on ? "true" : "false";
            region.classList.toggle("sx-editing", on);
            if (!on) { pickBlock(null); region.removeAttribute("contenteditable"); }
            render();
        }
        function currentHTML() {
            if (block) block.classList.remove("sx-block");
            var html = fragHTML(sanitize(region.innerHTML));
            if (block) block.classList.add("sx-block");
            return html;
        }

        function save() {
            var html = currentHTML();
            var payload = html === fragHTML(sanitize(original)) ? "" : html;   // beze změn proti původní stránce = výchozí obsah
            fetch(API, { method: "POST", headers: SASP.authHeaders(), body: JSON.stringify({ data: { html: payload } }) })
                .then(function (r) {
                    SASP.check401(r);
                    if (r.status === 403) throw new Error("Úpravy mohou ukládat jen hodnosti Captain a výše.");
                    if (r.status === 429) throw new Error("Moc rychle za sebou — zkus to za minutu.");
                    if (r.status === 413) throw new Error("Obsah je příliš velký.");
                    if (!r.ok) throw new Error("Uložení se nepovedlo (" + r.status + ").");
                    return r.json();
                })
                .then(function (d) { saved = payload; meta = d.meta || null; setEditing(false); apply(saved); toast("✔ Stránka uložena.", true); })
                .catch(function (e) { toast("⛔ " + e.message, false); });
        }
        function cancel() { setEditing(false); apply(saved); }
        function resetDefault() {
            if (!confirm("Vrátit stránku do původní podoby? Změny se projeví po uložení.")) return;
            pickBlock(null); region.innerHTML = original;
        }
        function dup() {
            if (!block) return toast("Nejdřív klikni na blok (např. kartu kontaktu), který chceš zkopírovat.", false);
            block.classList.remove("sx-block");
            var c = block.cloneNode(true); c.removeAttribute("id");
            block.parentNode.insertBefore(c, block.nextSibling); pickBlock(c);
        }
        function del() {
            if (!block) return toast("Nejdřív klikni na blok, který chceš smazat.", false);
            if (!confirm("Smazat označený blok?")) return;
            var b = block; pickBlock(null); b.remove();
        }
        function move(dir) {
            if (!block) return;
            var sib = dir < 0 ? block.previousElementSibling : block.nextElementSibling;
            if (sib) block.parentNode.insertBefore(block, dir < 0 ? sib : sib.nextSibling);
        }
        function link() {
            var u = prompt("Adresa odkazu (https://…, mailto:…, nebo stránka.html):", "https://");
            if (!u) return;
            if (!SAFE_HREF.test(u.trim())) return toast("Neplatná adresa odkazu.", false);
            document.execCommand("createLink", false, u.trim());
        }
        function image() {
            var inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/png,image/jpeg,image/webp";
            var sel = window.getSelection(), range = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
            inp.onchange = function () {
                var f = inp.files && inp.files[0]; if (!f) return;
                var img = new Image(), rd = new FileReader();
                rd.onload = function () { img.src = rd.result; };
                img.onload = function () {
                    var s = Math.min(1, 1400 / Math.max(img.width, img.height)), cv = document.createElement("canvas");
                    cv.width = Math.round(img.width * s); cv.height = Math.round(img.height * s);
                    cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
                    var data = cv.toDataURL("image/jpeg", 0.85);
                    toast("Nahrávám obrázek…", true);
                    fetch(window.SASP_API + "/img", { method: "POST", headers: SASP.authHeaders(), body: JSON.stringify({ data: data }) })
                        .then(function (r) { SASP.check401(r); if (!r.ok) throw new Error(r.status); return r.json(); })
                        .then(function (d) {
                            var el = document.createElement("img"); el.src = d.url; el.alt = ""; el.style.cssText = "max-width:100%;height:auto;border-radius:6px";
                            if (range && region.contains(range.startContainer)) { range.collapse(false); range.insertNode(el); }
                            else (block || region).appendChild(el);
                        })
                        .catch(function () { toast("⛔ Obrázek se nepodařilo nahrát.", false); });
                };
                rd.readAsDataURL(f);
            };
            inp.click();
        }

        function render() {
            if (!bar) { bar = document.createElement("div"); bar.className = "sx-bar"; document.body.appendChild(bar); }
            bar.innerHTML = "";
            if (!editing) {
                if (meta && meta.by) { var m = document.createElement("span"); m.className = "sx-meta"; m.textContent = "Naposledy upravil " + meta.by + " · " + new Date(meta.at).toLocaleString("cs-CZ"); bar.appendChild(m); }
                bar.appendChild(btn("✏️ Upravit stránku", "sx-main", function () { setEditing(true); }));
                return;
            }
            var sep = function () { var s = document.createElement("span"); s.className = "sx-sep"; return s; };
            [btn("B", "", function () { document.execCommand("bold"); }, "Tučně"),
             btn("I", "", function () { document.execCommand("italic"); }, "Kurzíva"),
             btn("🔗 Odkaz", "", link), btn("🖼 Obrázek", "", image), sep(),
             btn("⧉ Duplikovat blok", "", dup, "Zkopíruje označený blok — např. pro nový kontakt"),
             btn("↑", "", function () { move(-1); }, "Posunout blok výš"), btn("↓", "", function () { move(1); }, "Posunout blok níž"),
             btn("🗑 Smazat blok", "sx-del", del), sep(),
             btn("↺ Původní", "", resetDefault, "Vrátit stránku do původní podoby"),
             btn("Zrušit", "", cancel), btn("💾 Uložit", "sx-save", save)
            ].forEach(function (b) { bar.appendChild(b); });
        }

        region.addEventListener("click", onClick);
        region.addEventListener("keyup", function () { if (editing) { var s = window.getSelection(); if (s.rangeCount) pickBlock(s.anchorNode); } });
        region.addEventListener("click", function (e) { if (editing && e.target.closest("a")) e.preventDefault(); }, true);
        window.addEventListener("beforeunload", function (e) { if (editing) { e.preventDefault(); e.returnValue = ""; } });

        if (saved) apply(saved);
        if (d.canEdit) { var st = document.createElement("style"); st.textContent = css; document.head.appendChild(st); render(); }
        }
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
