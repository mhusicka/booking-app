require("dotenv").config();
// Termíny jsou v českém čase; na serveru v UTC by jinak PINy platily o hodinu či dvě jinak.
process.env.TZ = "Europe/Prague";
const express = require("express");
const mongoose = require("mongoose");
const axios = require("axios");
const crypto = require("crypto");
const { URLSearchParams } = require("url");
const path = require("path");
const PDFDocument = require('pdfkit');
const fs = require('fs');

axios.defaults.timeout = 15000;

const IS_PRODUCTION = process.env.NODE_ENV === "production" || !!process.env.RENDER;
// Stránky pro majitele vozíků: na ostrém webu jen s PARTNER_PAGES=1
const PARTNER_PAGES = process.env.PARTNER_PAGES ? process.env.PARTNER_PAGES === "1" : !IS_PRODUCTION;

const app = express();
app.disable("x-powered-by");
app.use((req, res, next) => {
    res.set({
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "SAMEORIGIN",
        "Referrer-Policy": "strict-origin-when-cross-origin"
    });
    next();
});
// Přihláška partnera nese fotky, ostatní požadavky jsou malé
app.use("/api/partner-application", express.json({ limit: "10mb" }));
app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: false, limit: "100kb" }));

const PARTNER_PATHS = ["/pro-majitele.html", "/smlouva-partner-fo.html", "/smlouva-partner-osvc.html", "/api/partner-application"];
app.use((req, res, next) => {
    const p = req.path.toLowerCase();
    if (!PARTNER_PAGES && PARTNER_PATHS.includes(p)) return res.sendStatus(404);
    if (IS_PRODUCTION && p === "/preview-ux.html") return res.sendStatus(404);
    next();
});

// Statické soubory
app.use(express.static(path.join(__dirname, 'public')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/healthz', (req, res) => {
    const ok = mongoose.connection.readyState === 1;
    res.status(ok ? 200 : 503).json({ ok });
});

const MONGO_URI = process.env.MONGO_URI;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const DEBUG_PASSWORD = process.env.DEBUG_PASSWORD; // Heslo pro web
const BREVO_API_KEY = process.env.BREVO_API_KEY;
const SENDER_EMAIL = process.env.SENDER_EMAIL || "info@vozik247.cz";
const BASE_URL = process.env.BASE_URL || "https://www.vozik247.cz";
const ADMIN_NOTIFICATION_EMAIL = "martinhusicka@centrum.cz";
const ADMIN_PHONE = "+420 702 024 786";

const TTLOCK_CLIENT_ID = process.env.TTLOCK_CLIENT_ID;
const TTLOCK_CLIENT_SECRET = process.env.TTLOCK_CLIENT_SECRET;
const TTLOCK_USERNAME = process.env.TTLOCK_USERNAME;
const TTLOCK_PASSWORD = process.env.TTLOCK_PASSWORD;
const MY_LOCK_ID = parseInt(process.env.MY_LOCK_ID);

const GOPAY_GOID = process.env.GOPAY_GOID;
const GOPAY_CLIENT_ID = process.env.GOPAY_CLIENT_ID;
const GOPAY_CLIENT_SECRET = process.env.GOPAY_CLIENT_SECRET;
const GOPAY_API_URL = "https://gate.gopay.cz";

// --- DB PŘIPOJENÍ ---
mongoose.connect(MONGO_URI)
    .then(() => console.log("✅ DB připojena"))
    .catch(err => console.error("❌ Chyba DB:", err));

// --- SCHÉMATA DB ---

// 1. Schéma pro trvalé nastavení webu (zámek, ceny)
const SettingsSchema = new mongoose.Schema({
    type: { type: String, default: 'global' },
    dailyPrice: { type: Number, default: 235 },
    taxRate: { type: Number, default: 15 },
    webLocked: { type: Boolean, default: true }
});
const Settings = mongoose.model("Settings", SettingsSchema);

const PartnerApplicationSchema = new mongoose.Schema({
    name: String,
    email: String,
    phone: String,
    isOsvc: Boolean,
    contractType: { type: String, default: "FO" },
    ico: String,
    companyName: String,
    address: String,
    city: String,
    zip: String,
    wifiSource: String,
    wifiNote: String,
    hasCamera: String,
    hasLockPoint: String,
    trailerDesc: String,
    message: String,
    photoCount: { type: Number, default: 0 },
    created: { type: Date, default: Date.now },
    status: { type: String, default: "NEW" }
});
const PartnerApplication = mongoose.model("PartnerApplication", PartnerApplicationSchema);

// 2. Schéma pro rezervace
const ReservationSchema = new mongoose.Schema({
    reservationCode: String,
    startDate: String,
    endDate: String,
    originalEndDate: String, 
    time: String,
    endTime: String,
    name: String,
    email: String,
    phone: String,
    passcode: { type: String, default: "---" },
    keyboardPwdId: Number,
    price: { type: Number, default: 0 },
    paymentStatus: { type: String, default: 'PENDING' }, 
    gopayId: String,
    created: { type: Date, default: Date.now },
    holdUntil: Date,            // do kdy nezaplacená rezervace drží termín
    pinPending: Boolean,        // PIN ještě není v zámku
    pinAlertSent: Boolean,
    emailPending: Boolean,      // potvrzení ještě neodešlo
    emailKind: String,          // 'new' | 'update'
    emailAttempts: Number,
    reminderSent: Boolean,
    refundHandled: Boolean,
    archived: Boolean,
    originalEndTime: String,
    pendingExtension: {
        active: { type: Boolean, default: false },
        refundNeeded: Boolean,
        newStartDate: String,
        newEndDate: String,
        newTime: String,
        newEndTime: String,
        newTotalPrice: Number,
        surcharge: Number,
        gopayId: String,
        paymentUrl: String 
    }
});
const Reservation = mongoose.model("Reservation", ReservationSchema);


// --- FUNKCE PRO ZÍSKÁNÍ TRVALÉHO NASTAVENÍ Z DB ---
async function getGlobalSettings() {
    let settings = await Settings.findOne({ type: 'global' });
    if (!settings) {
        settings = new Settings();
        await settings.save();
    }
    return settings;
}

// --- POMOCNÉ FCE ---
const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

// Za Renderem posílá IP návštěvníka Cloudflare, na vlastním serveru nginx (TRUST_PROXY=1)
function clientIp(req) {
    if (process.env.RENDER) return req.headers["cf-connecting-ip"] || req.ip;
    if (process.env.TRUST_PROXY === "1") return req.headers["x-real-ip"] || req.ip;
    return req.ip;
}

function createLimiter(max, windowMs) {
    const hits = new Map();
    setInterval(() => {
        const now = Date.now();
        for (const [ip, h] of hits) if (h.until <= now) hits.delete(ip);
    }, windowMs).unref();
    return {
        blocked: (req) => {
            const h = hits.get(clientIp(req));
            return !!h && h.until > Date.now() && h.count >= max;
        },
        hit: (req) => {
            const ip = clientIp(req);
            const h = hits.get(ip);
            if (h && h.until > Date.now()) h.count++;
            else hits.set(ip, { count: 1, until: Date.now() + windowMs });
        }
    };
}
const loginLimiter = createLimiter(10, 15 * 60 * 1000);
const codeLimiter = createLimiter(20, 15 * 60 * 1000);
const paymentLimiter = createLimiter(15, 15 * 60 * 1000);
const partnerLimiter = createLimiter(5, 60 * 60 * 1000);
const TOO_MANY = { error: "Příliš mnoho pokusů. Zkuste to prosím za chvíli." };

// Přihlášení do adminu drží podepsaná HttpOnly cookie; změna hesla odhlásí všechna zařízení.
const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;
const signSession = (exp) => crypto.createHmac("sha256", sha256(`admin-session:${ADMIN_PASSWORD}`)).update(String(exp)).digest("hex");

function sessionCookie(req, value, maxAgeSec) {
    const secure = IS_PRODUCTION || req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    return `vozik_admin=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}

const checkAdmin = (req, res, next) => {
    const match = /(?:^|;\s*)vozik_admin=(\d+)\.([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || "");
    if (!ADMIN_PASSWORD || !match || Number(match[1]) < Date.now() || !safeEqual(match[2], signSession(match[1]))) {
        return res.status(403).json({ error: "Přihlaste se prosím znovu." });
    }
    next();
};

app.post("/admin/login", (req, res) => {
    if (loginLimiter.blocked(req)) return res.status(429).json(TOO_MANY);
    const { password } = req.body || {};
    if (!ADMIN_PASSWORD || typeof password !== "string" || !safeEqual(password, ADMIN_PASSWORD)) {
        loginLimiter.hit(req);
        return res.status(403).json({ error: "Špatné heslo" });
    }
    const exp = Date.now() + ADMIN_SESSION_MS;
    res.set("Set-Cookie", sessionCookie(req, `${exp}.${signSession(exp)}`, ADMIN_SESSION_MS / 1000));
    res.json({ success: true });
});

app.post("/admin/logout", (req, res) => {
    res.set("Set-Cookie", sessionCookie(req, "", 0));
    res.json({ success: true });
});

function formatDateCz(dateStr) {
    const d = new Date(dateStr);
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    return `${day}.${month}.${d.getFullYear()}`;
}

function getCzechNoun(count, one, few, many) {
    if (count === 1) return one;
    if (count >= 2 && count <= 4) return few;
    return many;
}

async function generateResCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    for (;;) {
        const code = Array.from({ length: 6 }, () => chars[crypto.randomInt(chars.length)]).join("");
        if (!await Reservation.exists({ reservationCode: code })) return code;
    }
}

function generatePin() {
    return Array.from({ length: 6 }, () => crypto.randomInt(10)).join("");
}

function hashPassword(password) {
    return crypto.createHash("md5").update(password).digest("hex");
}

function sanitizeSubject(subj) {
    if (!subj) return 'Vozík 24/7';
    const cleaned = subj.replace(/\bTEST\b/gi, '').replace(/\s{2,}/g, ' ').trim();
    return cleaned.replace(/[\r\n]+/g, ' ') || 'Vozík 24/7';
}

const WEB_HOLD_MS = 15 * 60 * 1000;           // čas na zaplacení na webu
const LINK_HOLD_MS = 24 * 60 * 60 * 1000;     // čas na zaplacení výzvy z e-mailu
const RETURN_GRACE_MS = 30 * 60 * 1000;       // rezerva na vrácení: PIN platí déle a web drží mezeru

const reservationStartMs = (r) => new Date(`${r.startDate}T${r.time}:00`).getTime();
const reservationEndMs = (r) => new Date(`${r.endDate}T${r.endTime || r.time}:00`).getTime();
const holdUntilMs = (r) => r.holdUntil ? r.holdUntil.getTime() : new Date(r.created).getTime() + WEB_HOLD_MS;
const localDate = (ms) => new Date(ms).toLocaleDateString("en-CA");
const localTime = (ms) => new Date(ms).toTimeString().slice(0, 5);

// Rezervace, které teď opravdu blokují termín
async function getBlockingReservations(excludeId = null) {
    const list = await Reservation.find({
        paymentStatus: { $in: ['PAID', 'PENDING', 'PROCESSING'] },
        _id: { $ne: excludeId }
    });
    return list.filter(r =>
        (r.paymentStatus !== 'PENDING' || Date.now() <= holdUntilMs(r)) && reservationEndMs(r) > reservationStartMs(r)
    );
}

async function findOverlaps(startStr, endStr, excludeId = null, bufferMs = 0) {
    const newStart = new Date(startStr).getTime();
    const newEnd = new Date(endStr).getTime();
    const existing = await getBlockingReservations(excludeId);
    return existing.filter(r => newStart < reservationEndMs(r) + bufferMs && newEnd + bufferMs > reservationStartMs(r));
}

async function checkOverlap(startStr, endStr, excludeId = null, bufferMs = 0) {
    return (await findOverlaps(startStr, endStr, excludeId, bufferMs)).length > 0;
}

const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && localDate(new Date(`${s}T12:00:00`)) === s;
const isTime = (s) => typeof s === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

// Vrací text chyby, nebo null
function validateTerm({ startDate, endDate, time, endTime }) {
    if (!isDate(startDate) || !isDate(endDate) || !isTime(time) || !isTime(endTime || time)) return "Neplatný termín.";
    const days = calculateRentalDays(startDate, endDate, time, endTime);
    if (days < 1) return "Čas vrácení musí být po začátku rezervace.";
    if (days > 365) return "Termín je příliš dlouhý.";
    return null;
}

function validateContact({ name, email, phone }) {
    if (typeof name !== "string" || name.trim().length < 2 || name.length > 100 || /[<>\r\n]/.test(name)) return "Vyplňte prosím platné jméno.";
    if (typeof email !== "string" || email.length > 150 || !/^[^\s@<>"'&;,]+@[^\s@<>"'&;,]+\.[^\s@<>"'&;,]+$/.test(email.trim())) return "Vyplňte prosím platný e-mail.";
    if (typeof phone !== "string" || !/^\+?[\d\s]{9,20}$/.test(phone.trim()) || phone.replace(/\D/g, "").length < 9) return "Vyplňte prosím platné telefonní číslo.";
    return null;
}

function isReservationStartInPast(startDate, time) {
    const startMs = new Date(`${startDate}T${time}:00`).getTime();
    const now = new Date();
    // Stejná tolerance jako frontend: celé minuty + 1 min na vyplnění formuláře
    const nowFloor = new Date(
        now.getFullYear(), now.getMonth(), now.getDate(),
        now.getHours(), now.getMinutes(), 0, 0
    ).getTime();
    return startMs < nowFloor - 60 * 1000;
}

function calculateRentalDays(startDate, endDate, time, endTime) {
    const finalEndTime = endTime || time;
    const diffMs = new Date(`${endDate}T${finalEndTime}:00`).getTime() - new Date(`${startDate}T${time}:00`).getTime();
    if (diffMs <= 0) return 0;
    let days = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
    if (days < 1) days = 1;
    return days;
}

function calculateRentalPrice(startDate, endDate, time, endTime, dailyPrice) {
    return calculateRentalDays(startDate, endDate, time, endTime) * dailyPrice;
}

// --- API PRO ZÁMEK WEBU (Nyní bere z DB) ---
app.get("/api/lock-status", async (req, res) => {
    try {
        const settings = await getGlobalSettings();
        res.json({ isLocked: settings.webLocked });
    } catch (e) {
        res.json({ isLocked: true }); // Bezpečnostní pojistka v případě chyby DB
    }
});

app.post("/api/verify-password", (req, res) => {
    if (loginLimiter.blocked(req)) return res.status(429).json(TOO_MANY);
    const { password } = req.body || {};
    if (DEBUG_PASSWORD && typeof password === "string" && safeEqual(password, DEBUG_PASSWORD)) {
        res.json({ success: true });
    } else {
        loginLimiter.hit(req);
        res.status(401).json({ success: false });
    }
});

function escapeHtml(str) {
    return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

app.post("/api/partner-application", async (req, res) => {
    if (partnerLimiter.blocked(req)) return res.status(429).json(TOO_MANY);
    partnerLimiter.hit(req);
    try {
        const b = req.body || {};
        const name = (b.name || "").trim();
        const email = (b.email || "").trim();
        const phone = (b.phone || "").trim();
        const address = (b.address || "").trim();
        const city = (b.city || "").trim();
        const zip = (b.zip || "").trim();
        const wifiSource = (b.wifiSource || "").trim();
        const isOsvc = b.isOsvc === true || b.isOsvc === "true" || b.isOsvc === "ano";

        if (!name || !email || !phone || !address || !city || !wifiSource) {
            return res.status(400).json({ error: "Vyplňte povinná pole (jméno, e-mail, telefon, adresa, město, Wi‑Fi)." });
        }
        if (isOsvc && !(b.ico || "").trim()) {
            return res.status(400).json({ error: "U OSVČ vyplňte IČO." });
        }

        const photos = Array.isArray(b.photos) ? b.photos.slice(0, 6) : [];
        const safePhotos = photos.filter(p =>
            p && typeof p.data === "string" && p.data.startsWith("data:image/") && p.data.length < 2_500_000
        );

        const contractType = isOsvc ? "OSVC" : "FO";
        const contractPath = isOsvc ? "/smlouva-partner-osvc.html" : "/smlouva-partner-fo.html";
        const contractLabel = isOsvc ? "OSVČ / firma" : "fyzická osoba (bez OSVČ)";

        const doc = await PartnerApplication.create({
            name,
            email,
            phone,
            isOsvc,
            contractType,
            ico: (b.ico || "").trim(),
            companyName: (b.companyName || "").trim(),
            address,
            city,
            zip,
            wifiSource,
            wifiNote: (b.wifiNote || "").trim(),
            hasCamera: (b.hasCamera || "").trim(),
            hasLockPoint: (b.hasLockPoint || "").trim(),
            trailerDesc: (b.trailerDesc || "").trim(),
            message: (b.message || "").trim(),
            photoCount: safePhotos.length
        });

        const rows = [
            ["Jméno", name],
            ["E-mail", email],
            ["Telefon", phone],
            ["Typ smlouvy", contractLabel],
            ["Odkaz na návrh", `${BASE_URL}${contractPath}`],
            ["OSVČ", isOsvc ? "Ano" : "Ne"],
            ["IČO", (b.ico || "").trim() || "—"],
            ["Název firmy / OSVČ", (b.companyName || "").trim() || "—"],
            ["Adresa místa", `${address}, ${zip} ${city}`.trim()],
            ["Wi‑Fi", wifiSource],
            ["Wi‑Fi poznámka", (b.wifiNote || "").trim() || "—"],
            ["Kamera", (b.hasCamera || "").trim() || "—"],
            ["Bod k uzamčení", (b.hasLockPoint || "").trim() || "—"],
            ["Vozík", (b.trailerDesc || "").trim() || "—"],
            ["Zpráva", (b.message || "").trim() || "—"],
            ["Fotky", String(safePhotos.length)],
            ["ID", String(doc._id)]
        ];

        const htmlContent = `
            <h2>Nová žádost o partnerství</h2>
            <p><strong>Nabídnout smlouvu:</strong> <a href="${BASE_URL}${contractPath}">${escapeHtml(contractLabel)}</a></p>
            <table cellpadding="6" style="border-collapse:collapse;font-family:sans-serif;font-size:14px;">
                ${rows.map(([k, v]) => `<tr><td style="color:#888;vertical-align:top;"><strong>${escapeHtml(k)}</strong></td><td>${escapeHtml(v)}</td></tr>`).join("")}
            </table>
        `;

        if (BREVO_API_KEY) {
            const emailData = {
                sender: { name: "Vozík 24/7 Partner", email: SENDER_EMAIL },
                to: [{ email: ADMIN_NOTIFICATION_EMAIL, name: "Martin Husicka" }],
                replyTo: { email, name },
                subject: sanitizeSubject(`PARTNERSTVÍ [${contractType}]: ${name} (${city})`),
                htmlContent,
                attachment: safePhotos.map((p, i) => {
                    const m = /^data:([^;]+);base64,(.+)$/.exec(p.data);
                    if (!m) return null;
                    const ext = (m[1].split("/")[1] || "jpg").replace("jpeg", "jpg");
                    const label = (p.label || `foto-${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, "_");
                    return { name: `${label}.${ext}`, content: m[2] };
                }).filter(Boolean)
            };
            try {
                await axios.post("https://api.brevo.com/v3/smtp/email", emailData, {
                    headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json" }
                });
            } catch (e) {
                console.error("Partner application email error:", e.response ? e.response.data : e.message);
            }
        } else {
            console.log("⚠️ Partner application uložena bez e-mailu (chybí BREVO_API_KEY):", doc._id);
        }

        res.json({ success: true, id: doc._id });
    } catch (e) {
        console.error("Partner application error:", e);
        res.status(500).json({ error: "Odeslání se nepovedlo. Zkuste to prosím znovu." });
    }
});

app.post("/admin/toggle-lock", checkAdmin, async (req, res) => {
    try {
        const { locked } = req.body;
        const settings = await getGlobalSettings();
        settings.webLocked = !!locked;
        
        await settings.save(); // Uložení do databáze!
        console.log(`✅ Zámek webu byl trvale uložen v DB jako: ${locked ? "ZAPNUT" : "VYPNUT"}.`);
        
        res.json({ success: true, isLocked: settings.webLocked });
    } catch (err) {
        console.error("❌ Kritická chyba při ukládání zámku do DB:", err);
        res.status(500).json({ error: "Nepodařilo se zapsat do databáze." });
    }
});

// --- PDF GENERATOR ---
function createInvoicePdf(data) {
    return new Promise((resolve, reject) => {
        try {
            const doc = new PDFDocument({ margin: 50, size: 'A4' });
            let buffers = [];
            
            const fontPath = path.join(__dirname, 'Roboto-Regular.ttf');
            if (fs.existsSync(fontPath)) {
                doc.font(fontPath);
            }

            doc.on('data', buffers.push.bind(buffers));
            doc.on('end', () => resolve(Buffer.concat(buffers)));

            const endTimeDisplay = data.endTime || data.time;

            doc.strokeColor('#bfa37c').lineWidth(4).moveTo(50, 40).lineTo(545, 40).stroke();
            doc.fillColor('#333333').fontSize(24).text('FAKTURA', 50, 60);
            doc.fontSize(10).fillColor('#666666').text('DAŇOVÝ DOKLAD', 50, 85);
            
            doc.fontSize(10).fillColor('#333333').text('ID rezervace / Číslo dokladu:', 350, 65, { width: 195, align: 'right' });
            doc.fontSize(12).text(data.reservationCode, 350, 80, { width: 195, align: 'right' });
            doc.moveDown(2);

            doc.fontSize(10).fillColor('#888888').text('DODAVATEL', 50, 130);
            doc.moveDown(0.5);
            doc.fontSize(11).fillColor('#333333').text('Vozík 24/7', {width: 200});
            doc.text('Dubová 1490/2, 789 85 Mohelnice');
            doc.text('IČO: 76534898');
            doc.text('Email: info@vozik247.cz');

            doc.fontSize(10).fillColor('#888888').text('ODBĚRATEL', 300, 130);
            doc.moveDown(0.5);
            doc.fontSize(11).fillColor('#333333').text(data.name, 300);
            doc.fontSize(10).text(data.email, 300);
            doc.text(data.phone, 300);

            doc.moveDown(3);

            const topDates = 240;
            const now = new Date();
            const dateStr = `${String(now.getDate()).padStart(2, '0')}.${String(now.getMonth() + 1).padStart(2, '0')}.${now.getFullYear()}`;
            
            doc.fillColor('#888888').text('Datum vystavení:', 50, topDates);
            doc.fillColor('#333333').text(dateStr, 150, topDates);
            
            doc.fillColor('#888888').text('Způsob úhrady:', 50, topDates + 15);
            doc.fillColor('#333333').text('GoPay', 150, topDates + 15);

            const tableTop = 290;
            doc.fillColor('#f4f4f4').rect(50, tableTop, 495, 25).fill();
            doc.fillColor('#333333').fontSize(10).text('Položka', 60, tableTop + 7);
            doc.text('Cena', 450, tableTop + 7, { align: 'right', width: 80 });

            const itemY = tableTop + 35;
            doc.text(`Pronájem vozíku (${formatDateCz(data.startDate)} ${data.time} - ${formatDateCz(data.endDate)} ${endTimeDisplay})`, 60, itemY);
            doc.text(`${data.price} Kč`, 450, itemY, { align: 'right', width: 80 });

            doc.strokeColor('#eeeeee').lineWidth(1).moveTo(50, itemY + 20).lineTo(545, itemY + 20).stroke();

            const totalY = itemY + 40;
            doc.fontSize(12).fillColor('#333333').text('Celkem k úhradě:', 300, totalY, { align: 'right', width: 130 });
            doc.fontSize(14).fillColor('#bfa37c').text(`${data.price} Kč`, 450, totalY - 2, { align: 'right', width: 80, bold: true });

            doc.fontSize(9).fillColor('#888888').text('Děkujeme za využití našich služeb.', 50, 700, { align: 'center', width: 500 });

            doc.end();
        } catch (e) {
            reject(e);
        }
    });
}

// --- EMAILY ---
async function sendReservationEmail(data, pdfBuffer, isUpdate = false, paymentLink = null) {
    if (!BREVO_API_KEY) {
        console.log("⚠️ Chybí BREVO_API_KEY, email se neodeslal.");
        return false;
    }
    
    let displayStartDate = data.startDate;
    let displayEndDate = data.endDate;
    let displayTime = data.time;
    let displayEndTime = data.endTime || data.time;

    if (paymentLink && data.pendingExtension && data.pendingExtension.active) {
        displayStartDate = data.pendingExtension.newStartDate;
        displayEndDate = data.pendingExtension.newEndDate;
        displayTime = data.pendingExtension.newTime;
        displayEndTime = data.pendingExtension.newEndTime || data.pendingExtension.newTime;
    }

    const startF = formatDateCz(displayStartDate);
    const endF = formatDateCz(displayEndDate);
    
    const d1 = new Date(`${displayStartDate}T${displayTime}:00`);
    const d2 = new Date(`${displayEndDate}T${displayEndTime}:00`);
    let diffMs = d2 - d1;
    if (diffMs < 0) diffMs = 0;
    
    const totalHours = Math.ceil(diffMs / (1000 * 60 * 60));
    let days = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
    if (totalHours > 0 && days < 1) days = 1;
    
    const dayStr = getCzechNoun(days, "den", "dny", "dní");
    const hourStr = getCzechNoun(totalHours, "hodina", "hodiny", "hodin");
    const durationText = `${days} ${dayStr} (${totalHours} ${hourStr})`;
    
    let subject, statusText, statusColor, pinBlock, actionContent;

    if (paymentLink) {
        const isExtension = (data.pendingExtension && data.pendingExtension.active);
        const amount = isExtension ? data.pendingExtension.surcharge : data.price;
        subject = `PLATBA REZERVACE - ${data.reservationCode}`;
        statusText = "VÝZVA K PLATBĚ";
        statusColor = "#0d47a1"; 
        
        pinBlock = `<div style="margin: 20px 0; color: #555;">Kód k zámku Vám zašleme ihned po zaplacení.</div>`;
        actionContent = `
            <a href="${paymentLink}" style="background-color: #0d47a1; color: white; padding: 15px; border-radius: 8px; text-decoration: none; font-weight: bold; display: block; text-align: center; margin-bottom: 10px;">ZAPLATIT ONLINE (${amount} Kč)</a>
        `;
    } else if (isUpdate) {
        subject = `ZMĚNA REZERVACE - ${data.reservationCode}`;
        statusText = "REZERVACE UPRAVENA";
        statusColor = "#17a2b8"; 
        
        pinBlock = `
            <div style="background: #fffdfa; border: 2px dashed #bfa37c; padding: 20px; border-radius: 10px; margin: 20px 0;">
                <span style="font-size: 12px; color: #888; text-transform: uppercase; letter-spacing: 2px; display: block; margin-bottom: 5px;">NOVÝ PIN K ZÁMKU</span>
                <span style="font-size: 48px; font-weight: 800; color: #333; letter-spacing: 8px; line-height: 1;">${data.passcode}</span>
            </div>`;
    } else {
        subject = `Potvrzení rezervace - ${data.reservationCode}`;
        statusText = "REZERVACE ÚSPĚŠNÁ";
        statusColor = "#28a745"; 
        
        pinBlock = `
            <div style="background: #fffdfa; border: 2px dashed #bfa37c; padding: 20px; border-radius: 10px; margin: 20px 0;">
                <span style="font-size: 12px; color: #888; text-transform: uppercase; letter-spacing: 2px; display: block; margin-bottom: 5px;">PIN K ZÁMKU</span>
                <span style="font-size: 48px; font-weight: 800; color: #333; letter-spacing: 8px; line-height: 1;">${data.passcode}</span>
            </div>`;
    }
    const pinReady = !data.pinPending && !!data.keyboardPwdId;
    if (!paymentLink && !pinReady) {
        subject = `Platba přijata - ${data.reservationCode}`;
        statusText = "PLATBA PŘIJATA";
        pinBlock = `<div style="background: #fff3cd; padding: 20px; border-radius: 10px; margin: 20px 0; color: #664d03;">
            <strong>${isUpdate ? "Nový PIN" : "PIN"} k zámku právě připravujeme.</strong><br>Pošleme ho dalším e-mailem, jakmile ho zámek potvrdí.
            ${isUpdate && data.keyboardPwdId ? "Do té doby platí váš původní PIN." : ""}
            Jste už u vozíku? Zavolejte nám.</div>`;
    }
    subject = sanitizeSubject(subject);

    if (!paymentLink) {
        actionContent = `
            <table width="100%" cellpadding="0" cellspacing="0" style="margin-top: 20px;">
                <tr>
                    <td width="48%" style="text-align: center;">
                        <a href="https://www.google.com/maps/search/?api=1&query=Dubová+1490/2,+Mohelnice" style="background: #f0f0f0; color: #333; padding: 12px; border-radius: 8px; text-decoration: none; font-weight: bold; display: block; font-size: 13px;">📍 Navigovat</a>
                    </td>
                    <td width="4%"></td>
                    <td width="48%" style="text-align: center;">
                        <a href="tel:+420702024786" style="background: #ffebeb; color: #d63031; padding: 12px; border-radius: 8px; text-decoration: none; font-weight: bold; display: block; font-size: 13px;">📞 Pomoc</a>
                    </td>
                </tr>
            </table>
            <a href="${BASE_URL}/check.html?id=${data.reservationCode}" style="background-color: #bfa37c; color: white; padding: 12px; border-radius: 8px; text-decoration: none; font-weight: bold; display: block; text-align: center; margin-top: 10px; font-size: 13px;">Zobrazit webový detail</a>
            
            ${pinReady ? `
            <div style="margin-top: 25px; background: #f8f9fa; padding: 15px; border-radius: 8px; text-align: left; font-size: 13px; color: #555;">
                <strong style="display:block; margin-bottom:10px; color:#333;">ℹ️ Jak odemknout?</strong>
                <p style="margin: 0 0 8px 0;">👉 1. Probuďte zámek dotykem na klávesnici.</p>
                <p style="margin: 0 0 8px 0;">⌨️ 2. Zadejte PIN a stiskněte 🔑 (klíček).</p>
                <p style="margin: 0;">🔓 3. Zámek se odemkne do 2 vteřin.</p>
            </div>` : ''}
        `;
    }

    const htmlContent = `
    <!DOCTYPE html>
    <html lang="cs">
    <head>
    <link rel="icon" type="image/png" href="/favicon.png">
        <meta charset="UTF-8">
        <title>${statusText}</title>
    </head>
    <body style="background-color: #f4f4f4; font-family: Arial, sans-serif; margin: 0; padding: 40px 20px;">
        <div style="max-width: 500px; margin: 0 auto; background: white; border-radius: 12px; overflow: hidden; border: 1px solid #e0e0e0; box-shadow: 0 10px 30px rgba(0,0,0,0.1);">
            
            <div style="padding: 15px; text-align: center; font-weight: bold; color: white; text-transform: uppercase; font-size: 14px; letter-spacing: 1px; background-color: ${statusColor};">
                ${statusText}
            </div>
            
            <div style="padding: 30px 20px; text-align: center;">
                <p style="margin: 0; color: #aaa; font-size: 12px; text-transform: uppercase;">ID Rezervace</p>
                <h1 style="margin: 5px 0 20px 0; color: #333; letter-spacing: 2px; font-size: 26px;">${data.reservationCode}</h1>

                ${pinBlock}

                <table width="100%" cellpadding="0" cellspacing="0" style="margin: 20px 0; font-size: 14px;">
                    <tr>
                        <td style="padding: 15px 0; border-bottom: 1px solid #f0f0f0; color: #888; text-align: left;">Vyzvednutí:</td>
                        <td style="padding: 15px 0; border-bottom: 1px solid #f0f0f0; color: #333; font-weight: 600; text-align: right;">${startF} ${displayTime}</td>
                    </tr>
                    <tr>
                        <td style="padding: 15px 0; border-bottom: 1px solid #f0f0f0; color: #888; text-align: left;">Vrácení:</td>
                        <td style="padding: 15px 0; border-bottom: 1px solid #f0f0f0; color: #333; font-weight: 600; text-align: right;">${endF} ${displayEndTime}</td>
                    </tr>
                    <tr>
                        <td style="padding: 15px 0; border-bottom: 1px solid #f0f0f0; color: #888; text-align: left;">Doba pronájmu:</td>
                        <td style="padding: 15px 0; border-bottom: 1px solid #f0f0f0; color: #333; font-weight: 600; text-align: right;">${durationText}</td>
                    </tr>
                    <tr>
                        <td style="padding: 15px 0; color: #888; text-align: left;">Vozík:</td>
                        <td style="padding: 15px 0; color: #333; font-weight: 600; text-align: right;">Vozík č. 1 (Agados)</td>
                    </tr>
                </table>

                ${actionContent}

            </div>
        </div>
        
        <div style="text-align: center; margin-top: 20px; font-size: 12px; color: #aaa;">
            © 2026 Vozík 24/7 Mohelnice<br>
            Toto je automatická zpráva${pdfBuffer ? ", v příloze naleznete fakturu" : ""}.
        </div>
    </body>
    </html>`;

    const emailData = {
        sender: { name: "Vozík 24/7", email: SENDER_EMAIL },
        to: [{ email: data.email, name: data.name }],
        replyTo: { email: SENDER_EMAIL },
        subject: subject,
        htmlContent: htmlContent
    };

    if (pdfBuffer) {
        emailData.attachment = [{ content: pdfBuffer.toString('base64'), name: `faktura_${data.reservationCode}.pdf` }];
    }

    try {
        await axios.post("https://api.brevo.com/v3/smtp/email", emailData, {
            headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json" }
        });
        console.log("Email s potvrzením odeslán.");
        return true;
    } catch (e) {
        console.error("❌ Email error:", e.response ? e.response.data : e.message);
        return false;
    }
}

async function sendAdminReservationEmail(data, isUpdate = false) {
    if (!BREVO_API_KEY) return;
    
    const startF = formatDateCz(data.startDate);
    const endF = formatDateCz(data.endDate);
    
    const htmlContent = `
    <h2>${isUpdate ? "Změna rezervace vozíku" : "Nová rezervace vozíku!"}</h2>
    <p><strong>Zákazník:</strong> ${escapeHtml(data.name)}</p>
    <p><strong>Telefon:</strong> ${escapeHtml(data.phone)}</p>
    <p><strong>Email:</strong> ${escapeHtml(data.email)}</p>
    <hr>
    <p><strong>Termín:</strong> ${startF} ${data.time} - ${endF} ${data.endTime || data.time}</p>
    <p><strong>Cena:</strong> ${data.price} Kč</p>
    <p><strong>PIN:</strong> ${escapeHtml(data.passcode)}</p>
    <p><strong>ID:</strong> ${escapeHtml(data.reservationCode)}</p>
    `;

    const emailData = {
        sender: { name: "Vozík 24/7 System", email: SENDER_EMAIL },
        to: [{ email: ADMIN_NOTIFICATION_EMAIL, name: "Martin Husicka" }],
        replyTo: { email: data.email },
        subject: sanitizeSubject(`${isUpdate ? "ZMĚNA REZERVACE" : "NOVÁ REZERVACE"}: ${data.name} (${data.price} Kč)`),
        htmlContent: htmlContent
    };

    try {
        await axios.post("https://api.brevo.com/v3/smtp/email", emailData, { headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json" } });
    } catch(e) { console.error("Admin notification error", e); }
}

async function sendTerminationEmail(data, reason) {
    if (!BREVO_API_KEY) return;
    const htmlContent = `
    <h2>Ukončení platnosti PINu</h2>
    <p>Dobrý den, <strong>${escapeHtml(data.name)}</strong>,</p>
    <p>Váš přístupový kód (PIN) k vozíku pro rezervaci <strong>${escapeHtml(data.reservationCode)}</strong> byl právě ukončen.</p>
    <p style="background:#ffebee; padding:15px; border-left: 5px solid #c62828; color: #c62828;"><strong>Důvod ukončení:</strong><br>${escapeHtml(reason)}</p>
    <p>Pokud máte otázky, kontaktujte nás na čísle: <strong>${ADMIN_PHONE}</strong></p>
    <p>Vozík 24/7</p>
    `;

    const emailData = {
        sender: { name: "Vozík 24/7", email: SENDER_EMAIL },
        to: [{ email: data.email, name: data.name }],
        replyTo: { email: SENDER_EMAIL },
        subject: sanitizeSubject(`Ukončení PIN kódu - ${data.reservationCode}`),
        htmlContent: htmlContent
    };
    try { await axios.post("https://api.brevo.com/v3/smtp/email", emailData, { headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json" } }); }
    catch(e) { console.error("Termination email error", e); }
}

// --- TTLOCK API ---
async function getTTLockToken() {
    const params = new URLSearchParams({
        client_id: TTLOCK_CLIENT_ID,
        client_secret: TTLOCK_CLIENT_SECRET,
        username: TTLOCK_USERNAME,
        password: hashPassword(TTLOCK_PASSWORD),
        grant_type: "password",
        redirect_uri: BASE_URL
    });

    const res = await axios.post("https://euapi.ttlock.com/oauth2/token", params.toString());
    return res.data.access_token;
}

async function addPinToLock(r, existingPin = null) {
    const pin = existingPin || generatePin(); 
    try {
        const token = await getTTLockToken();
        const startMs = new Date(`${r.startDate}T${r.time}:00`).getTime();
        // PIN platí o něco déle, aby šel vozík zamknout i při drobném zpoždění,
        // nejdéle však do začátku další rezervace.
        const end = reservationEndMs(r);
        const nextStarts = (await getBlockingReservations(r._id)).map(reservationStartMs).filter(ms => ms >= end);
        const endMs = Math.max(end + 60000, Math.min(end + RETURN_GRACE_MS, ...nextStarts));
        
        const params = {
            clientId: TTLOCK_CLIENT_ID,
            accessToken: token,
            lockId: MY_LOCK_ID,
            keyboardPwd: pin,
            startDate: startMs,
            endDate: endMs,
            date: Date.now(),
            addType: 2
        };

        const sign = crypto.createHash("md5").update(Object.keys(params).sort().map(k => `${k}=${params[k]}`).join("&") + TTLOCK_CLIENT_SECRET).digest("hex").toUpperCase();
        
        const res = await axios.post("https://euapi.ttlock.com/v3/keyboardPwd/add", new URLSearchParams({ ...params, sign }).toString());
        
        if (res.data && res.data.keyboardPwdId) {
            return { pin, keyboardPwdId: res.data.keyboardPwdId };
        } else {
            console.error("TTLock API Error: keyboardPwdId missing in response.", res.data);
            return { pin, keyboardPwdId: null };
        }

    } catch (err) {
        console.error("TTLock API Error in addPinToLock:", err.response ? JSON.stringify(err.response.data) : err.message);
        return { pin, keyboardPwdId: null }; 
    }
}

async function deletePinFromLock(keyboardPwdId) {
    try {
        const token = await getTTLockToken();
        // deleteType 2 = smazat přes bránu; bez něj API počítá s mazáním přes Bluetooth
        const params = { clientId: TTLOCK_CLIENT_ID, accessToken: token, lockId: MY_LOCK_ID, keyboardPwdId, deleteType: 2, date: Date.now() };
        const sign = crypto.createHash("md5").update(Object.keys(params).sort().map(k => `${k}=${params[k]}`).join("&") + TTLOCK_CLIENT_SECRET).digest("hex").toUpperCase();
        const res = await axios.post("https://euapi.ttlock.com/v3/keyboardPwd/delete", new URLSearchParams({ ...params, sign }).toString());
        if (res.data && res.data.errcode) {
            console.error("TTLock: PIN se nepodařilo smazat.", res.data);
            return false;
        }
        return true;
    } catch (err) {
        console.error("TTLock API Error in deletePinFromLock:", err.message);
        return false;
    }
}

// --- ZÁMKY PROTI SOUBĚHU (v rámci jednoho procesu) ---
const lockChains = new Map();
function withLock(key, fn) {
    const prev = lockChains.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    lockChains.set(key, tail);
    tail.then(() => { if (lockChains.get(key) === tail) lockChains.delete(key); });
    return run;
}

// Počká na výsledek jen omezenou dobu; práce mezitím pokračuje na pozadí.
function waitAtMost(promise, ms) {
    let timer;
    const guarded = promise.catch(e => console.error("Chyba práce na pozadí:", e.message));
    return Promise.race([guarded, new Promise(r => { timer = setTimeout(r, ms); })])
        .finally(() => clearTimeout(timer));
}

async function sendAdminAlert(subject, text, r) {
    console.error(`❗ ${subject}${r ? ` (${r.reservationCode})` : ""}`);
    if (!BREVO_API_KEY) return;
    const details = r ? `
        <p><strong>Rezervace:</strong> ${escapeHtml(r.reservationCode)}<br>
        <strong>Zákazník:</strong> ${escapeHtml(r.name)}, ${escapeHtml(r.phone)}, ${escapeHtml(r.email)}<br>
        <strong>Termín:</strong> ${formatDateCz(r.startDate)} ${escapeHtml(r.time)} – ${formatDateCz(r.endDate)} ${escapeHtml(r.endTime || r.time)}<br>
        <strong>Cena:</strong> ${r.price} Kč</p>` : "";
    try {
        await axios.post("https://api.brevo.com/v3/smtp/email", {
            sender: { name: "Vozík 24/7 System", email: SENDER_EMAIL },
            to: [{ email: ADMIN_NOTIFICATION_EMAIL, name: "Martin Husicka" }],
            subject: sanitizeSubject(`❗ ${subject}`),
            htmlContent: `<h2>${escapeHtml(subject)}</h2><p>${escapeHtml(text)}</p>${details}<p><a href="${BASE_URL}/admin">Otevřít admin</a></p>`
        }, { headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json" } });
    } catch (e) { console.error("Admin alert error:", e.response ? e.response.data : e.message); }
}

async function sendSimpleCustomerEmail(r, subject, bodyHtml) {
    if (!BREVO_API_KEY) return false;
    try {
        await axios.post("https://api.brevo.com/v3/smtp/email", {
            sender: { name: "Vozík 24/7", email: SENDER_EMAIL },
            to: [{ email: r.email, name: r.name }],
            replyTo: { email: SENDER_EMAIL },
            subject: sanitizeSubject(subject),
            htmlContent: `<p>Dobrý den,</p>${bodyHtml}<p>Potřebujete pomoc? Volejte <strong>${ADMIN_PHONE}</strong>.</p><p>Vozík 24/7</p>`
        }, { headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json" } });
        return true;
    } catch (e) {
        console.error("Customer email error:", e.response ? e.response.data : e.message);
        return false;
    }
}

// --- DORUČENÍ PINU A E-MAILU ---
// Stav práce je uložený v DB (pinPending / emailPending), takže ji po výpadku
// zámku, e-mailu nebo restartu serveru dokončí úklid na pozadí.
const PIN_ATTEMPTS = 2;
const PIN_RETRY_DELAY = 3000;
const MAX_EMAIL_ATTEMPTS = 10;

function deliverReservation(id) {
    return withLock(`deliver:${id}`, async () => {
        let r = await Reservation.findById(id);
        if (!r || r.paymentStatus !== 'PAID') return r;

        if (r.pinPending) {
            if (reservationEndMs(r) <= Date.now()) {
                await Reservation.updateOne({ _id: id }, { $set: { pinPending: false, emailPending: false } });
                await sendAdminAlert("PIN se nepodařilo nastavit do konce rezervace", "Zákazník zaplatil, ale zámek jeho PIN nepřijal. Domluvte se s ním na vrácení peněz.", r);
                return await Reservation.findById(id);
            }

            let lockData = { keyboardPwdId: null };
            for (let i = 0; i < PIN_ATTEMPTS && !lockData.keyboardPwdId; i++) {
                if (i > 0) await new Promise(resolve => setTimeout(resolve, PIN_RETRY_DELAY));
                lockData = await addPinToLock(r);
            }

            if (!lockData.keyboardPwdId) {
                if (!r.pinAlertSent) {
                    await Reservation.updateOne({ _id: id }, { $set: { pinAlertSent: true } });
                    await sendAdminAlert("Zámek nepřijal PIN", "Zákazník má zaplaceno, ale PIN se nepodařilo nastavit. Systém to zkouší dál každou minutu. Zkontrolujte bránu zámku a případně zákazníkovi zavolejte.", r);
                    if (r.emailPending) await sendReservationEmail(r, null, r.emailKind === 'update');
                }
                return r;
            }

            // Nový PIN funguje: uložit a teprve potom smazat starý.
            const oldPwdId = r.keyboardPwdId;
            const saved = await Reservation.updateOne(
                { _id: id, paymentStatus: 'PAID', pinPending: true },
                { $set: { passcode: lockData.pin, keyboardPwdId: lockData.keyboardPwdId, pinPending: false, pinAlertSent: false } }
            );
            if (saved.matchedCount === 0) {
                await deletePinFromLock(lockData.keyboardPwdId);
                return await Reservation.findById(id);
            }
            if (oldPwdId) await deletePinFromLock(oldPwdId);
            r = await Reservation.findById(id);
        }

        if (r.emailPending && (r.emailAttempts || 0) < MAX_EMAIL_ATTEMPTS) {
            const pdf = await createInvoicePdf(r);
            const sent = await sendReservationEmail(r, pdf, r.emailKind === 'update');
            if (sent) {
                await Reservation.updateOne({ _id: id }, { $set: { emailPending: false, emailAttempts: 0 } });
                await sendAdminReservationEmail(r, r.emailKind === 'update');
            } else {
                const attempts = (r.emailAttempts || 0) + 1;
                await Reservation.updateOne({ _id: id }, { $set: { emailAttempts: attempts } });
                if (attempts === 3) await sendAdminAlert("Zákazníkovi nejde doručit e-mail s PINem", "Pošlete mu PIN jinak, najdete ho v adminu.", r);
            }
            r = await Reservation.findById(id);
        }
        return r;
    });
}

// Volat jen po ověření u GoPay, že platba je opravdu PAID.
// Vrací rezervaci; PIN a e-mail doručí deliverReservation().
async function processSuccessfulPayment(paymentId) {
    const pid = String(paymentId);
    return withLock('calendar', async () => {
        const r = await Reservation.findOne({ gopayId: pid });
        if (r) {
            // CANCELED: zákazník zaplatil až po uvolnění termínu
            if (!['PENDING', 'CANCELED'].includes(r.paymentStatus) || r.refundHandled) return r;

            const ended = reservationEndMs(r) <= Date.now();
            const taken = ended || await checkOverlap(`${r.startDate}T${r.time}:00`, `${r.endDate}T${r.endTime || r.time}:00`, r._id);
            const claimed = await Reservation.findOneAndUpdate(
                { _id: r._id, paymentStatus: { $in: ['PENDING', 'CANCELED'] } },
                { $set: taken
                    ? { paymentStatus: 'REFUND_NEEDED' }
                    : { paymentStatus: 'PAID', pinPending: true, emailPending: true, emailKind: 'new' } },
                { new: true }
            );
            if (!claimed) return await Reservation.findById(r._id);
            if (taken) notifyRefundNeeded(claimed, claimed.price);
            return claimed;
        }

        const rExt = await Reservation.findOne({ 'pendingExtension.gopayId': pid });
        if (!rExt || !rExt.pendingExtension.active) return rExt;

        const ext = rExt.pendingExtension;
        const taken = await checkOverlap(`${ext.newStartDate}T${ext.newTime}:00`, `${ext.newEndDate}T${ext.newEndTime}:00`, rExt._id);
        const updated = await Reservation.findOneAndUpdate(
            { _id: rExt._id, 'pendingExtension.active': true, 'pendingExtension.gopayId': pid },
            { $set: taken
                ? { 'pendingExtension.active': false, 'pendingExtension.refundNeeded': true }
                : {
                    'pendingExtension.active': false,
                    startDate: ext.newStartDate, endDate: ext.newEndDate,
                    time: ext.newTime, endTime: ext.newEndTime,
                    price: ext.newTotalPrice, reminderSent: false,
                    pinPending: true, emailPending: true, emailKind: 'update'
                } },
            { new: true }
        );
        if (updated && taken) notifyRefundNeeded(updated, ext.surcharge, true);
        return updated || await Reservation.findById(rExt._id);
    });
}

function notifyRefundNeeded(r, amount, isExtension = false) {
    const what = isExtension ? "prodloužení" : "rezervaci";
    sendAdminAlert(`Vrátit platbu ${amount} Kč`, `Platba za ${what} dorazila až ve chvíli, kdy termín nebyl volný. Vraťte ji v GoPay a zákazníkovi se ozvěte.`, r);
    sendSimpleCustomerEmail(r, `Platba k rezervaci ${r.reservationCode}`,
        `<p>vaši platbu ${amount} Kč za ${what} <strong>${escapeHtml(r.reservationCode)}</strong> jsme přijali, termín ale mezitím přestal být volný.</p>
         <p>Peníze vám vrátíme na kartu. ${isExtension ? "Původní rezervace platí beze změny." : "Rezervace tím neplatí a PIN jsme nevystavili."} Omlouváme se.</p>`);
}

async function getGoPayState(paymentId) {
    const token = await getGoPayToken();
    const res = await axios.get(`${GOPAY_API_URL}/api/payments/payment/${encodeURIComponent(paymentId)}`, {
        headers: { 'Authorization': `Bearer ${token}` }
    });
    return res.data.state;
}

async function cancelPending(id) {
    await Reservation.updateOne({ _id: id, paymentStatus: 'PENDING' }, { $set: { paymentStatus: 'CANCELED' } });
}

// Ověří čekající platbu u GoPay a podle výsledku rezervaci posune dál.
async function settlePending(r) {
    if (!r.gopayId) {
        await cancelPending(r._id);
        return 'CANCELED';
    }
    const state = await getGoPayState(r.gopayId);
    if (state === 'PAID') {
        const updated = await processSuccessfulPayment(r.gopayId);
        if (updated) await deliverReservation(updated._id);
    } else if (state === 'CANCELED' || state === 'TIMEOUTED') {
        await cancelPending(r._id);
    } else if (Date.now() > holdUntilMs(r) + 60 * 60 * 1000) {
        await cancelPending(r._id);
    }
    return state;
}

// --- ÚKLID NA POZADÍ ---
// Na localhostu je vypnutý, aby nesahal na ostré platby a zámek.
const JOBS_ENABLED = process.env.BACKGROUND_JOBS ? process.env.BACKGROUND_JOBS === '1' : IS_PRODUCTION;
let jobTick = 0;
let jobRunning = false;

async function runBackgroundJobs() {
    if (jobRunning || mongoose.connection.readyState !== 1) return;
    jobRunning = true;
    const each = async (list, fn) => {
        for (const r of list) {
            try { await fn(r); } catch (e) { console.error(`Úklid ${r.reservationCode}:`, e.message); }
        }
    };
    try {
        // 1) čekající platby po uplynutí rezervovaného času
        const pending = await Reservation.find({ paymentStatus: 'PENDING' });
        await each(pending.filter(r => Date.now() > holdUntilMs(r)), settlePending);

        // 2) nedávno zrušené rezervace, které mohl zákazník přece jen doplatit
        if (jobTick++ % 10 === 0) {
            const canceled = await Reservation.find({
                paymentStatus: 'CANCELED', gopayId: { $exists: true }, refundHandled: { $ne: true },
                created: { $gt: new Date(Date.now() - 48 * 60 * 60 * 1000) }
            });
            await each(canceled, async r => {
                if (await getGoPayState(r.gopayId) !== 'PAID') return;
                const updated = await processSuccessfulPayment(r.gopayId);
                if (updated) await deliverReservation(updated._id);
            });
        }

        // 3) rezervace uvízlé ve starém stavu PROCESSING
        const stuck = await Reservation.find({ paymentStatus: 'PROCESSING', created: { $lt: new Date(Date.now() - 5 * 60 * 1000) } });
        await each(stuck, async r => {
            const live = reservationEndMs(r) > Date.now();
            await Reservation.updateOne({ _id: r._id, paymentStatus: 'PROCESSING' }, {
                $set: { paymentStatus: 'PAID', pinPending: live, emailPending: live, emailKind: 'new' }
            });
        });

        // 4) nedoručené PINy a e-maily
        const undelivered = await Reservation.find({
            paymentStatus: 'PAID',
            $or: [{ pinPending: true }, { emailPending: true, emailAttempts: { $not: { $gte: MAX_EMAIL_ATTEMPTS } } }]
        });
        await each(undelivered, r => deliverReservation(r._id));

        // 5) připomínka hodinu před koncem
        const now = Date.now();
        const active = await Reservation.find({
            paymentStatus: 'PAID', keyboardPwdId: { $ne: null }, reminderSent: { $ne: true },
            endDate: { $in: [localDate(now), localDate(now + 60 * 60 * 1000)] }
        });
        await each(active, async r => {
            const end = reservationEndMs(r);
            const length = end - reservationStartMs(r);
            if (end <= now || end - now > 60 * 60 * 1000 || length < 3 * 60 * 60 * 1000) return;
            const claimed = await Reservation.updateOne({ _id: r._id, reminderSent: { $ne: true } }, { $set: { reminderSent: true } });
            if (!claimed.modifiedCount) return;
            await sendSimpleCustomerEmail(r, `Blíží se vrácení vozíku - ${r.reservationCode}`,
                `<p>váš pronájem končí <strong>${formatDateCz(r.endDate)} v ${escapeHtml(r.endTime || r.time)}</strong>.</p>
                 <p>Vozík prosím vraťte na původní místo a zamkněte ho stejným PINem: <strong>${escapeHtml(r.passcode)}</strong>.</p>
                 <p>Nestíháte? Zavolejte nám co nejdřív, aby na vozík nečekal další zákazník.</p>`);
        });
    } catch (e) {
        console.error("Chyba úklidu na pozadí:", e.message);
    } finally {
        jobRunning = false;
    }
}

// --- GOPAY ---
async function getGoPayToken() {
    const params = new URLSearchParams({ grant_type: 'client_credentials', scope: 'payment-create' });
    const response = await axios.post(`${GOPAY_API_URL}/api/oauth2/token`, params, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': 'Basic ' + Buffer.from(`${GOPAY_CLIENT_ID}:${GOPAY_CLIENT_SECRET}`).toString('base64') }
    });
    return response.data.access_token;
}

// --- PUBLIC ROUTY ---

app.get("/availability", async (req, res) => {
    try {
        // Obsazené úseky včetně rezervy na vrácení, aby kalendář nabízel jen to, co server přijme.
        const data = await getBlockingReservations();
        res.json(data.map(r => {
            const start = reservationStartMs(r) - RETURN_GRACE_MS;
            const end = reservationEndMs(r) + RETURN_GRACE_MS;
            return { startDate: localDate(start), time: localTime(start), endDate: localDate(end), endTime: localTime(end) };
        }));
    } catch (e) {
        console.error("Availability error:", e);
        res.status(500).json({ error: "Chyba" });
    }
});

app.get('/api/check/:code', async (req, res) => {
    if (codeLimiter.blocked(req)) return res.status(429).json(TOO_MANY);
    try {
        const rawCode = req.params.code || "";
        const searchCode = rawCode.trim().toUpperCase();
        const r = await Reservation.findOne({ reservationCode: searchCode });

        if (!r) {
            codeLimiter.hit(req);
            return res.status(404).json({ error: "Rezervace nenalezena" });
        }

        const pinReady = r.paymentStatus === 'PAID' && !!r.keyboardPwdId && Date.now() <= reservationEndMs(r) + RETURN_GRACE_MS;
        res.set("Cache-Control", "no-store");
        res.json({
            reservationCode: r.reservationCode,
            startDate: r.startDate,
            endDate: r.endDate,
            time: r.time,
            endTime: r.endTime || r.time,
            price: r.price,
            paymentStatus: r.paymentStatus,
            passcode: pinReady ? r.passcode : null,
            pinPending: !!r.pinPending,
            archived: !!r.archived
        });
    } catch (e) {
        res.status(500).json({ error: "Chyba serveru" });
    }
});

app.get("/api/settings", async (req, res) => {
    try {
        const settings = await getGlobalSettings();
        res.json({
            dailyPrice: settings.dailyPrice,
            taxRate: settings.taxRate,
            webLocked: settings.webLocked,
            partnerPages: PARTNER_PAGES
        });
    } catch (e) {
        res.status(500).json({ error: "Chyba načítání nastavení" });
    }
});

// Založí platbu v GoPay a uloží její ID. Když se to nepovede, termín hned uvolní.
async function createGoPayPayment(reservation, { amount, orderNumber }) {
    const token = await getGoPayToken();
    const gpRes = await axios.post(`${GOPAY_API_URL}/api/payments/payment`, {
        payer: { contact: { first_name: reservation.name, email: reservation.email, phone_number: reservation.phone } },
        amount,
        currency: "CZK",
        order_number: orderNumber,
        target: { type: "ACCOUNT", goid: GOPAY_GOID },
        callback: {
            return_url: `${BASE_URL}/payment-return`,
            notification_url: `${BASE_URL}/api/payment-notify`
        },
        lang: "CS"
    }, { headers: { 'Authorization': `Bearer ${token}` } });
    return gpRes.data;
}

const goPayErrorText = (e) => e.response && e.response.data ? JSON.stringify(e.response.data) : e.message;

async function startReservationPayment(reservation) {
    try {
        const payment = await createGoPayPayment(reservation, {
            amount: Math.round(reservation.price * 100),
            orderNumber: `${reservation.reservationCode}-${Date.now().toString().slice(-4)}`
        });
        reservation.gopayId = payment.id;
        await reservation.save();
        return payment.gw_url;
    } catch (e) {
        await cancelPending(reservation._id);
        throw e;
    }
}

app.post("/create-payment", async (req, res) => {
    if (paymentLimiter.blocked(req)) return res.status(429).json(TOO_MANY);
    const { startDate, endDate, time } = req.body || {};
    const endTime = (req.body && req.body.endTime) || time;

    const invalid = validateTerm({ startDate, endDate, time, endTime });
    if (invalid) return res.status(400).json({ error: invalid });
    if (isReservationStartInPast(startDate, time)) {
        return res.status(400).json({ error: "Začátek rezervace nemůže být v minulosti." });
    }
    const invalidContact = validateContact(req.body);
    if (invalidContact) return res.status(400).json({ error: invalidContact });
    paymentLimiter.hit(req);

    const name = req.body.name.trim(), email = req.body.email.trim(), phone = req.body.phone.trim();
    const startStr = `${startDate}T${time}:00`, endStr = `${endDate}T${endTime}:00`;

    try {
        // Zákazník se vrátil z brány a zkouší to znovu: jeho vlastní nezaplacený pokus ho nesmí blokovat.
        const blocking = await findOverlaps(startStr, endStr, null, RETURN_GRACE_MS);
        for (const own of blocking.filter(r => r.paymentStatus === 'PENDING' && r.gopayId && r.email === email && r.phone === phone)) {
            const state = await settlePending(own);
            if (state === 'PAID') {
                return res.status(409).json({ error: "Tuto rezervaci už máte zaplacenou. PIN najdete v e-mailu." });
            }
            await cancelPending(own._id);
        }

        const settings = await getGlobalSettings();
        const reservation = await withLock('calendar', async () => {
            if (await checkOverlap(startStr, endStr, null, RETURN_GRACE_MS)) return null;
            return await Reservation.create({
                reservationCode: await generateResCode(), startDate, endDate, time, endTime, name, email, phone,
                price: calculateRentalPrice(startDate, endDate, time, endTime, settings.dailyPrice),
                paymentStatus: 'PENDING', holdUntil: new Date(Date.now() + WEB_HOLD_MS)
            });
        });
        if (!reservation) return res.status(409).json({ error: "Termín je již obsazen (kolize)." });

        res.json({ success: true, redirectUrl: await startReservationPayment(reservation) });
    } catch (e) {
        console.error("GOPAY ERROR (create-payment):", goPayErrorText(e));
        res.status(500).json({ error: "Platbu se teď nepodařilo založit. Zkuste to prosím za chvíli." });
    }
});

app.get("/payment-return", async (req, res) => {
    const id = String(req.query.id || "");
    if (!/^\d+$/.test(id)) return res.redirect("/?error=not_found");

    try {
        const rByMain = await Reservation.findOne({ gopayId: id });
        const r = rByMain || await Reservation.findOne({ "pendingExtension.gopayId": id });
        if (!r) return res.redirect("/?error=not_found");
        const isExtension = !rByMain;

        const state = await getGoPayState(id);
        if (state === 'PAID') {
            const updated = await processSuccessfulPayment(id);
            await waitAtMost(deliverReservation(updated._id), 10000);
            res.redirect(`/check.html?id=${updated.reservationCode}`);
        } else if (state === 'CANCELED' || state === 'TIMEOUTED') {
            if (!isExtension) await cancelPending(r._id);
            res.redirect(isExtension ? "/?error=extension_failed" : "/?error=payment_failed");
        } else {
            res.redirect(`/check.html?id=${r.reservationCode}`);
        }
    } catch (e) {
        console.error("Payment return error:", e.message);
        res.redirect("/?error=server");
    }
});

async function handlePaymentNotify(req, res) {
    try {
        const payload = req.body || {};
        const paymentId = String(payload.id || (payload.payment && payload.payment.id) || req.query.id || "");
        if (!/^\d+$/.test(paymentId)) return res.status(200).send("OK");

        const r = await Reservation.findOne({ $or: [{ gopayId: paymentId }, { "pendingExtension.gopayId": paymentId }] });
        if (!r) {
            console.warn("Payment notify: reservation not found for paymentId", paymentId);
            return res.status(200).send("OK");
        }

        const state = await getGoPayState(paymentId);
        if (state === 'PAID') {
            const updated = await processSuccessfulPayment(paymentId);
            // Zaplaceno je uložené; PIN a e-mail se doručí na pozadí
            deliverReservation(updated._id).catch(e => console.error("Deliver error:", e.message));
        } else if ((state === 'CANCELED' || state === 'TIMEOUTED') && r.gopayId === paymentId) {
            await cancelPending(r._id);
        }
        res.status(200).send("OK");
    } catch (e) {
        console.error("Payment notify error:", e.message);
        res.status(500).send("ERROR");
    }
}

app.post("/api/payment-notify", handlePaymentNotify);
app.get("/api/payment-notify", handlePaymentNotify);


// --- ADMIN ROUTES ---

app.get("/admin/reservations", checkAdmin, async (req, res) => {
    try {
        const data = await Reservation.find().sort({ created: -1 });
        res.json(data);
    } catch (e) {
        console.error("Admin check error:", e);
        res.status(500).json({ error: "Chyba" });
    }
});

app.post("/admin/settings", checkAdmin, async (req, res) => {
    try {
        const { dailyPrice, taxRate } = req.body;
        const price = Number(dailyPrice), tax = Number(taxRate);
        if (!(price >= 1 && price <= 100000) || !(tax >= 0 && tax <= 100)) {
            return res.status(400).json({ error: "Neplatná cena nebo daň." });
        }
        const settings = await getGlobalSettings();
        settings.dailyPrice = Math.round(price);
        settings.taxRate = tax;
        
        await settings.save(); // Uložení do databáze
        res.json({ success: true });
    } catch (err) {
        console.error("Error saving admin settings:", err);
        res.status(500).json({ error: "Nelze uložit nastavení" });
    }
});

app.post("/admin/reservations/:id/resend-email", checkAdmin, async (req, res) => {
    try {
        const r = await Reservation.findById(req.params.id);
        if (!r || r.paymentStatus !== 'PAID' || r.archived) return res.status(400).json({ error: "Potvrzení jde poslat jen k platné zaplacené rezervaci." });
        const pdf = await createInvoicePdf(r);
        if (!await sendReservationEmail(r, pdf)) return res.status(502).json({ error: "E-mail se nepodařilo odeslat." });
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: "Fail" }); }
});

app.post("/admin/reservations/:id/resend-extension-email", checkAdmin, async (req, res) => {
    try {
        const r = await Reservation.findById(req.params.id);
        if (r && r.pendingExtension && r.pendingExtension.active && r.pendingExtension.paymentUrl) {
            await sendReservationEmail(r, null, false, r.pendingExtension.paymentUrl);
            res.json({ success: true });
        } else {
            res.status(404).json({ error: "Není aktivní doplatek." });
        }
    } catch (e) { res.status(500).json({ error: "Fail" }); }
});

const PIN_DELETE_FAILED = { error: "PIN se nepodařilo smazat ze zámku, takže stále platí. Zkuste to znovu." };

app.delete("/admin/reservations/:id", checkAdmin, async (req, res) => {
    try {
        const r = await Reservation.findById(req.params.id);
        if (r && r.keyboardPwdId) {
            const deleted = await deletePinFromLock(r.keyboardPwdId);
            if (!deleted && reservationEndMs(r) + RETURN_GRACE_MS > Date.now()) return res.status(502).json(PIN_DELETE_FAILED);
        }
        await Reservation.findByIdAndDelete(req.params.id);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: "Smazání se nepovedlo." }); }
});

app.post("/admin/reservations/:id/archive", checkAdmin, async (req, res) => {
    try {
        const r = await Reservation.findById(req.params.id);
        if (!r) return res.status(404).json({ error: "Nenalezeno" });
        if (r.keyboardPwdId && !await deletePinFromLock(r.keyboardPwdId)) return res.status(502).json(PIN_DELETE_FAILED);

        // Termín se uvolní od této chvíle; ještě nezačatá rezervace se uvolní celá.
        const end = Math.min(reservationEndMs(r), Math.max(Date.now(), reservationStartMs(r)));
        r.originalEndDate = r.endDate;
        r.originalEndTime = r.endTime || r.time;
        r.endDate = localDate(end);
        r.endTime = localTime(end);
        r.keyboardPwdId = null;
        r.pinPending = false;
        r.emailPending = false;
        r.archived = true;
        await r.save();

        const { reason } = req.body || {};
        if (reason) await sendTerminationEmail(r, String(reason).slice(0, 500));
        res.json({ success: true });
    } catch (e) {
        console.error("Archive error:", e.message);
        res.status(500).json({ error: "Ukončení se nepovedlo." });
    }
});

app.post("/admin/reservations/:id/refunded", checkAdmin, async (req, res) => {
    try {
        const r = await Reservation.findById(req.params.id);
        if (!r) return res.status(404).json({ error: "Nenalezeno" });
        if (r.paymentStatus === 'REFUND_NEEDED') {
            r.paymentStatus = 'CANCELED';
            r.refundHandled = true;
        }
        if (r.pendingExtension) r.pendingExtension.refundNeeded = false;
        await r.save();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: "Chyba" }); }
});

app.post("/reserve-range", checkAdmin, async (req, res) => {
    const { startDate, endDate, time, requestPayment } = req.body || {};
    const endTime = (req.body && req.body.endTime) || time;
    const invalid = validateTerm({ startDate, endDate, time, endTime }) || validateContact(req.body || {});
    if (invalid) return res.status(400).json({ error: invalid });

    try {
        const settings = await getGlobalSettings();
        const needsPayment = requestPayment === true;
        const r = await withLock('calendar', async () => {
            if (await checkOverlap(`${startDate}T${time}:00`, `${endDate}T${endTime}:00`)) return null;
            return await Reservation.create({
                reservationCode: await generateResCode(), startDate, endDate, time, endTime,
                name: req.body.name.trim(), email: req.body.email.trim(), phone: req.body.phone.trim(),
                price: calculateRentalPrice(startDate, endDate, time, endTime, settings.dailyPrice),
                ...(needsPayment
                    ? { paymentStatus: 'PENDING', holdUntil: new Date(Date.now() + LINK_HOLD_MS) }
                    : { paymentStatus: 'PAID', pinPending: true, emailPending: true, emailKind: 'new' })
            });
        });
        if (!r) return res.status(409).json({ error: "Termín je již obsazen." });

        if (needsPayment) {
            const paymentUrl = await startReservationPayment(r);
            const emailSent = await sendReservationEmail(r, null, false, paymentUrl);
            return res.json({ success: true, mode: 'payment_link', paymentUrl, emailSent });
        }
        const done = await deliverReservation(r._id);
        res.json({ success: true, mode: 'paid', pin: done.passcode, pinPending: !!done.pinPending });
    } catch (e) {
        console.error("Reserve-range error:", goPayErrorText(e));
        res.status(500).json({ error: "Rezervaci se nepodařilo dokončit: " + goPayErrorText(e) });
    }
});

app.post("/admin/reservations/:id/create-extension", checkAdmin, async (req, res) => {
    try {
        const { startDate, endDate, time } = req.body || {};
        const endTime = (req.body && req.body.endTime) || time;
        const r = await Reservation.findById(req.params.id);
        if (!r) return res.status(404).json({ error: "Nenalezeno" });
        if (r.paymentStatus !== 'PAID') return res.status(400).json({ error: "Prodloužit jde jen zaplacenou rezervaci." });

        const invalid = validateTerm({ startDate, endDate, time, endTime });
        if (invalid) return res.status(400).json({ error: invalid });

        const settings = await getGlobalSettings();
        const newTotalPrice = calculateRentalPrice(startDate, endDate, time, endTime, settings.dailyPrice);
        const surcharge = newTotalPrice - r.price;
        if (surcharge <= 0) return res.status(400).json({ error: "Nová cena musí být vyšší než stávající rezervace." });
        if (await checkOverlap(`${startDate}T${time}:00`, `${endDate}T${endTime}:00`, r._id)) {
            return res.status(409).json({ error: "Termín obsazen." });
        }

        const payment = await createGoPayPayment(r, {
            amount: Math.round(surcharge * 100),
            orderNumber: `EXT-${r.reservationCode}-${Date.now().toString().slice(-4)}`
        });
        r.pendingExtension = {
            active: true, newStartDate: startDate, newEndDate: endDate, newTime: time, newEndTime: endTime,
            newTotalPrice, surcharge, gopayId: payment.id, paymentUrl: payment.gw_url
        };
        await r.save();
        await sendReservationEmail(r, null, false, payment.gw_url);
        res.json({ success: true, paymentUrl: payment.gw_url });
    } catch (e) {
        console.error("GOPAY ERROR (extension):", goPayErrorText(e));
        res.status(500).json({ error: "Chyba GoPay: " + goPayErrorText(e) });
    }
});

app.put("/admin/reservations/:id", checkAdmin, async (req, res) => {
    try {
        const body = req.body || {};
        const isRestore = body.restore === true;
        const r = await Reservation.findById(req.params.id);
        if (!r) return res.status(404).json({ error: "Nenalezeno" });

        const contact = {
            name: body.name || r.name || "", email: body.email || r.email || "", phone: body.phone || r.phone || ""
        };
        if (!isRestore) {
            const invalidContact = validateContact(contact);
            if (invalidContact) return res.status(400).json({ error: invalidContact });
            Object.assign(r, { name: contact.name.trim(), email: contact.email.trim(), phone: contact.phone.trim() });
        }
        if (body.contactsOnly === true) {
            await r.save();
            return res.json({ success: true });
        }

        const term = isRestore
            ? { startDate: r.startDate, time: r.time, endDate: r.originalEndDate || r.endDate, endTime: r.originalEndTime || r.endTime || r.time }
            : { startDate: body.startDate, time: body.time, endDate: body.endDate, endTime: body.endTime || body.time };
        const invalid = validateTerm(term);
        if (invalid) return res.status(400).json({ error: invalid });
        if (isRestore && new Date(`${term.endDate}T${term.endTime}:00`) <= new Date()) {
            return res.status(400).json({ error: "Původní termín už skončil. Upravte rezervaci na nový termín." });
        }

        const settings = await getGlobalSettings();
        const ok = await withLock('calendar', async () => {
            if (await checkOverlap(`${term.startDate}T${term.time}:00`, `${term.endDate}T${term.endTime}:00`, r._id)) return false;
            Object.assign(r, term, {
                price: calculateRentalPrice(term.startDate, term.endDate, term.time, term.endTime, settings.dailyPrice),
                paymentStatus: 'PAID', archived: false, originalEndDate: undefined, originalEndTime: undefined,
                pendingExtension: { active: false }, reminderSent: false,
                pinPending: true, pinAlertSent: false, emailPending: !isRestore, emailKind: 'update', emailAttempts: 0
            });
            await r.save();
            return true;
        });
        if (!ok) return res.status(409).json({ error: "Termín je již obsazen." });

        const done = await deliverReservation(r._id);
        res.json({ success: true, newPin: done.passcode, pinPending: !!done.pinPending });
    } catch (e) {
        console.error("Edit error:", e.message);
        res.status(500).json({ error: "Chyba" });
    }
});

app.post("/admin/reservations/:id/retry-pin", checkAdmin, async (req, res) => {
    try {
        const r = await Reservation.findById(req.params.id);
        if (!r) return res.status(404).json({ error: "Rezervace nenalezena." });
        if (r.paymentStatus !== 'PAID' || reservationEndMs(r) <= Date.now()) {
            return res.status(400).json({ error: "PIN jde nastavit jen zaplacené rezervaci, která ještě neskončila." });
        }
        // Vygeneruje nový PIN a pošle ho zákazníkovi
        await Reservation.updateOne({ _id: r._id }, { $set: { pinPending: true, emailPending: true, emailKind: r.emailKind || 'new', emailAttempts: 0 } });
        const done = await deliverReservation(r._id);
        if (done.pinPending) return res.status(502).json({ error: "Zámek PIN znovu nepřijal. Zkontrolujte bránu." });
        res.json({ success: true, message: "PIN byl úspěšně nastaven v zámku." });
    } catch (e) {
        console.error("Error retrying PIN:", e);
        res.status(500).json({ error: "Chyba serveru při opakování nastavení PINu." });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, process.env.HOST, () => console.log(`🚀 Server běží na portu ${PORT}`));

if (JOBS_ENABLED) {
    setInterval(runBackgroundJobs, 60 * 1000);
    mongoose.connection.once("connected", () => setTimeout(runBackgroundJobs, 5000));
} else {
    console.log("ℹ️ Úklid na pozadí je vypnutý (zapíná ho produkce nebo BACKGROUND_JOBS=1).");
}

module.exports = { runBackgroundJobs };
