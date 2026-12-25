// Microsoft Clarity se načte jen po souhlasu návštěvníka.
(function () {
    const KEY = 'vozik_analytics';

    function loadClarity() {
        if (window.clarity) return;
        window.clarity = function () { (window.clarity.q = window.clarity.q || []).push(arguments); };
        const s = document.createElement('script');
        s.async = true;
        s.src = 'https://www.clarity.ms/tag/y8ia3exxfq';
        document.head.appendChild(s);
    }

    function removeClarityCookies() {
        const domain = location.hostname.replace(/^www\./, '');
        ['_clck', '_clsk'].forEach(name => {
            document.cookie = `${name}=; Max-Age=0; path=/`;
            document.cookie = `${name}=; Max-Age=0; path=/; domain=.${domain}`;
        });
    }

    function ask() {
        if (document.getElementById('consent-bar')) return;
        const bar = document.createElement('div');
        bar.id = 'consent-bar';
        bar.setAttribute('role', 'region');
        bar.setAttribute('aria-label', 'Souhlas s měřením');
        bar.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;max-width:560px;margin:0 auto;z-index:9000;background:#fff;color:#333;border:1px solid #ddd;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.18);padding:14px 16px;font:14px/1.5 Montserrat,sans-serif;';
        bar.innerHTML = '<div style="margin-bottom:10px">Můžeme měřit, jak se web používá? Pomáhá nám to ho zlepšovat. <a href="/privacy.html" style="color:#8a6d3b">Podrobnosti</a></div>';
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:10px;';
        [['Povolit', 'yes'], ['Odmítnout', 'no']].forEach(([label, value]) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = label;
            b.style.cssText = 'flex:1;min-height:44px;border:1px solid #333;background:#fff;color:#333;border-radius:6px;font:600 14px Montserrat,sans-serif;cursor:pointer;';
            b.onclick = () => {
                localStorage.setItem(KEY, value);
                bar.remove();
                if (value === 'yes') loadClarity();
                else if (window.clarity) { removeClarityCookies(); location.reload(); }
                else removeClarityCookies();
            };
            row.appendChild(b);
        });
        bar.appendChild(row);
        document.body.appendChild(bar);
    }

    window.openConsent = ask;
    const saved = localStorage.getItem(KEY);
    if (saved === 'yes') loadClarity();
    else if (saved !== 'no') ask();
})();
