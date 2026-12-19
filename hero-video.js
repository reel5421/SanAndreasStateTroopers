/* Úvodní stránka: video na pozadí hlavního banneru (oficiální přehrávač YouTube, bez zvuku, ve smyčce, bez titulků).
   Vkládá se skriptem, aby ho editor stránky neodstranil a aby uložený obsah zůstal čistý. */
(function () {
    var ID = "lus7m5aRwMk";
    var SRC = "https://www.youtube-nocookie.com/embed/" + ID + "?autoplay=1&mute=1&loop=1&playlist=" + ID +
        "&controls=0&disablekb=1&fs=0&iv_load_policy=3&modestbranding=1&playsinline=1&rel=0&cc_load_policy=0";

    function ensure() {
        var hero = document.querySelector(".home-hero");
        if (!hero || hero.querySelector(".hero-video iframe")) return;
        // editor při ukládání/načítání vyhodí iframe, ale prázdný obal by zůstal -> odstranit a vložit znovu
        Array.prototype.forEach.call(hero.querySelectorAll(".hero-video"), function (x) { x.remove(); });
        var box = document.createElement("div");
        box.className = "hero-video"; box.setAttribute("aria-hidden", "true");
        var f = document.createElement("iframe");
        f.src = SRC; f.title = "Video na pozadí"; f.tabIndex = -1;
        f.allow = "autoplay; encrypted-media"; f.referrerPolicy = "strict-origin-when-cross-origin";
        box.appendChild(f);
        hero.insertBefore(box, hero.firstChild);
        hero.classList.add("has-video");
    }
    function start() {
        ensure();
        var main = document.querySelector("main[data-editable]") || document.body;
        new MutationObserver(ensure).observe(main, { childList: true, subtree: true });
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
