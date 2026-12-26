// src/services/productSeo.js
//
// Builds the search title and description of a product page from the product's own data: part number,
// vehicle fitment, OEM number, grade, size and pack. Pure functions, no database access.
//
// Rules:
//   - Only state what the catalog says. No invented specs, prices, ratings or stock claims.
//   - No price amount: listings expire and change, and Google can show an old snippet for weeks.
//   - Spelling and capitals are tidied for search results only. The catalog itself is not changed.

const TITLE_MAX = 60;
const DESC_MAX = 160;

/* ───────────── wording ───────────── */

// Written in capitals whatever the catalog has ("Cfl", "Ldpe", "aw68").
const ACRONYMS = new Set((
    "CFL VCI LDPE BOPP PU NC DTM MTO SAE API JASO OEM ABS AMW JCB BMW ITL VECV HCV LCV BS UC UCP UCF " +
    "AP EP MP TTCS AW HLP TP GSM TTU QD OMI STP PTO XUV TUV KUV LPT LPK LPO SFC CRDE CNG NMR RE EX HD FM RSB MSL VE HX GL"
).split(" "));

// Short ordinary words that must not stay in capitals.
const SHORT_WORDS = new Set((
    "ACE ALL AND ANY APE BAG BIG BOX BUS CAR CITY CUT DRY ECO EON FAN FLAP FOR FORD FROM GEL HUB KIA KIT LONG MAN NEW " +
    "OIL OLD OMNI ONLY OUT PIN PRO RED ROD SET STAR SUPER TO TON TOP TYPE UP VAN WITH ZEN ZEST"
).split(" "));

const LOWER = new Set(["and", "for", "with", "to", "of", "from", "by"]);
const UNITS = new Set(["kg", "g", "m", "mm", "ml", "km", "inch", "pcs", "x"]); // already normalised by tidyUnits

const SPELLING = [
    [/\bMITSHUBISHI\b/gi, "Mitsubishi"], [/\bSUZUKU\b/gi, "Suzuki"], [/\bLAYLAND\b/gi, "Leyland"],
    [/\bBHARAT\s*BENZ\b/gi, "BharatBenz"], [/\bBELERO\b/gi, "Bolero"], [/\bINOVA\b/gi, "Innova"],
    [/\bSWRAJ\b/gi, "Swaraj"], [/\bPLUSE\b/gi, "Pulse"], [/\bWAGON\/R\b/gi, "Wagon R"], [/\bMAXXIMO\b/gi, "Maximo"], [/\bSENTRO\b/gi, "Santro"],
    [/\bTAURAS\b/gi, "Taurus"], [/\bVARITO\b/gi, "Verito"], [/\bTOU\s?RISTER\b/gi, "Tourister"],
    [/\bRUBER\b/gi, "Rubber"], [/\bCLUCH\b/gi, "Clutch"], [/\bTAPPER\b/gi, "Taper"],
    [/\bCUTING\b/gi, "Cutting"], [/\bATUO\b/gi, "Auto"], [/\bALUMINIU\b/gi, "Aluminium"],
    [/\bMETALIC\b/gi, "Metallic"], [/\bSTRECH\b/gi, "Stretch"], [/\bTRANSPERENT\b/gi, "Transparent"],
    [/\bOLDMODEL\b/gi, "Old Model"], [/\bM\s?&\s?M\b/gi, "Mahindra"], [/\bASSY\b\.?/gi, "Assembly"],
    [/\bNON PRI\.?(?=\s|$)/gi, "Non-Printed"],
];

const squash = (s) => s.replace(/\s+/g, " ").replace(/\s+([,.)])/g, "$1").replace(/\(\s+/g, "(").trim();

function caseWord(w) {
    if (UNITS.has(w)) return w;
    const up = w.toUpperCase();
    if (ACRONYMS.has(up)) return up;
    if (LOWER.has(w.toLowerCase())) return w.toLowerCase();
    if (/[a-z]/.test(w)) return /^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w;
    if (w.length >= 4 || SHORT_WORDS.has(up)) return w[0] + w.slice(1).toLowerCase();
    return w;
}

// Words touching a digit are codes (NU-317, 22212CW33C3, 2RS): keep them as they are.
function tidyCase(s) {
    return s.split(/(\s+|\/)/).map((tok) => {
        if (/^\d+(?:st|nd|rd|th)$/i.test(tok)) return tok.toLowerCase();
        if (/^\d+[dw]$/i.test(tok)) return tok.toUpperCase();
        if (/\d/.test(tok)) return tok.replace(/^(aw|ap|ep|mp)(?=-?\d)/i, (m) => m.toUpperCase());
        return tok.replace(/[A-Za-z]+/g, caseWord);
    }).join("");
}

function tidyUnits(s) {
    return s
        .replace(/''/g, "\"")
        .replace(/(\d)\s*MTRX(?=\d)/gi, "$1 m x ")
        .replace(/(\d)\s*-?\s*(?:LTRS?|LITRES?|LITERS?)\b/gi, "$1 L")
        .replace(/(\d)L\b(?!\s*DIESEL)/g, "$1 L")
        .replace(/(\d)\s*-?\s*KGS?\b/gi, "$1 kg")
        .replace(/(\d)\s*ML\b/gi, "$1 ml")
        .replace(/(\d)\s*GM\b/gi, "$1 g")
        .replace(/(\d)\s*MTRS?\b/gi, "$1 m")
        .replace(/(\d)\s*MM\b/gi, "$1 mm")
        .replace(/(\d)\s*INCH\b/gi, "$1 inch")
        .replace(/(\d)\s*PCS\b/gi, "$1 pcs")
        .replace(/(\d(?:"| ?mm| ?m| ?inch)?)\s*x\s*(?=\d)/gi, (m, a) => (/["a-z]$/i.test(a) ? `${a} x ` : `${a}x`));
}

const spell = (s) => SPELLING.reduce((a, [re, to]) => a.replace(re, to), s);
const tidy = (s) => squash(tidyCase(tidyUnits(spell(s))));

export function brandLabel(brand) {
    const b = String(brand || "").trim();
    return b ? tidyCase(b === b.toUpperCase() && !ACRONYMS.has(b) ? b[0] + b.slice(1).toLowerCase() : b) : "";
}

// The product's full name for headings: "CFL Ball Bearing 6000 2RS".
export function productLabel(product) {
    const name = tidy(String(product.name || ""));
    const brand = brandLabel(product.brand_name);
    const key = (v) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
    return brand && !key(name).includes(key(brand)) ? `${brand} ${name}` : name;
}

/* ───────────── vehicle bearings: "Cfl <type> <part no> - <vehicle> OEM NO.: <n>" ───────────── */

const REF_START = /[\s,(-]*\b(?:OEM|OE|OENO|REF|TXNO|TX|DX|TC|LIPE|FAG|SACH|P)\b\.?\s*(?:PART|P\.?|REF\.?|ID)?\s*(?:NO|:)/i;
const OEM_NO = /\bOEM?\b\.?\s*(?:PART|P\.?|REF\.?)?\s*NO\s*\.?\s*:?\s*([0-9A-Z][0-9A-Z\- ]{4,}?)(?=\s*(?:\b(?:TX|DX|TC|LIPE|FAG|MOD|ID|BS\d?)\b|[/,()]|$))/i;
const MAKES = /\b(Tata|Ashok Leyland|Eicher|Mahindra|Maruti|Suzuki|Hyundai|Honda|Toyota|Ford|Force|Tempo|BharatBenz|AMW|Volvo|Swaraj|Sonalika|Farmtrac|Escorts?|Massey|Chevrolet|Renault|Bajaj|Piaggio|JCB|Mazda|Isuzu|Kia|Hino|Iveco|John Deere|New Holland|Canter|Swift|Fiat|Skoda|Nissan|Tourister|HMT|Daimler|Navistar)\b/i;

function parseFitment(tail) {
    let s = spell(tail);
    const cut = s.search(REF_START);
    if (cut >= 0) s = s.slice(0, cut);

    s = s
        .replace(/\([^)]*\)?/g, " ")                                       // bracketed codes
        .replace(/\b(?:NON\s+)?SPICER\s*TYPE\b/gi, " ")
        .replace(/\bWITH BEARING\b.*$/i, " ")
        .replace(/\b(?:CLUTCH|CENTER) BEARING\b/gi, " ")
        .replace(/\bWHEEL BEARING\b/gi, "WHEEL")
        .replace(/\bW\/H\b/gi, "with Hub")
        .replace(/\bF\/L\b/gi, " ")
        .replace(/\b(?:BELT TENSIONER|CLUTCH RELEASE BEARING|PROPELLER SHAFT BEARING|IDLER PULLEY|BEARING IDLER|IDLER)\b/gi, " ")
        .replace(/\b(?:TATA|FORCE) MOTORS\b/gi, (m) => m.split(" ")[0])
        .replace(/\b[\d.]+X[\d.]+X[\d.]+\b.*$/i, " ")
        .replace(/\bTENSIONER (?:PULLEY|LEVER)\b.*$/i, " ")
        .replace(/\bCOMM\.+\s*VEHICLE\b/gi, "Commercial Vehicle")
        .replace(/\bN\/M\b|\bNM\b/gi, "New Model")
        .replace(/[–]/g, " ");
    s = squash(s).replace(/^(?:for\s+)+/i, "");

    // "HYUNDAI HONDA AMAZE": the first make is only a catalog group.
    s = s.replace(/^HYUNDAI\s+(?=HONDA|BAJAJ|TOYOTA|FORD|CHEVROLET|KIA|RENAULT)/i, "");

    // "Mahindra Front Wheel Maximo" -> "Mahindra Maximo", position "front wheel"
    let position = "";
    s = s.replace(/\b(FRONT|REAR)(?:\s*[&/]\s*(FRONT|REAR))?\s+WHEELS?\b/i, (m, a, b) => {
        position = `${a.toLowerCase()}${b ? ` and ${b.toLowerCase()}` : ""} wheel`;
        return " ";
    });

    s = tidyCase(squash(s))
        .replace(/\s*[/,]\s*/g, "/")
        .replace(/\s+-+\s*|\s*-+\s+/g, " ");
    s = squash(s);

    // "Ashok Leyland Ashok Leyland Taurus" -> "Ashok Leyland Taurus"
    s = s.replace(/^((?:\S+\s){0,1}\S+)\s+\1\b/i, "$1");
    s = s.replace(/\b([A-Za-z]{4,})\s+\1\b/gi, "$1");                       // "Sonalika Sonalika Tractor"
    s = s.replace(/^(Tata|Eicher|Mahindra|Swaraj)-(?=\d)/, "$1 ");
    s = s.split("/").filter((x) => !/^[A-Z]$/.test(x.trim())).join("/").replace(/\sM(?=\/|$)/, "");
    s = s.replace(/^[\s/.,-]+|[\s/.,&-]+$/g, "").replace(/\s+(?:for|and|with)$/i, "");

    // Start at the vehicle make: what comes before it is a stray word ("Pulley for Mahindra...").
    const make = MAKES.exec(s);
    if (!make) return { text: "", position: "" };
    s = s.slice(make.index).replace(/^((?:\S+\s)?\S+)(?:\s+for\s+\1)+\b/i, "$1");
    return { text: s, position };
}

function parseOem(name) {
    // The catalog cuts names at 150 characters, so a number at the very end may be incomplete.
    const m = OEM_NO.exec(name);
    if (!m) return "";
    if (name.length >= 145 && m.index + m[0].length >= name.length - 1) return "";
    const v = squash(m[1]).replace(/[\s-]+$/, "");
    return (v.match(/\d/g) || []).length >= 4 ? v : "";
}

// Standard bearing suffixes, spelled out because buyers search for both forms.
function bearingFeatures(code) {
    const out = [];
    if (/\bZZ\b|\dZZ/.test(code)) out.push("metal shields on both sides (ZZ)");
    else if (/2RS/.test(code)) out.push("rubber seals on both sides (2RS)");
    if (/CKW33/.test(code)) out.push("tapered bore (K)");
    if (/W33/.test(code)) out.push("W33 lubrication groove");
    if (/C3\b/.test(code)) out.push("C3 clearance");
    return out;
}

const HOUSED = { UCP: "Pillow Block Bearing", UCF: "Square Flanged Bearing", UC: "Insert Bearing" };

function parseBearing(rawName, brand) {
    const i = rawName.search(/\s-\s*(?=[A-Z])/);
    let head = i > 0 ? rawName.slice(0, i) : rawName;
    const tail = i > 0 ? rawName.slice(i).replace(/^\s-\s*/, "") : "";

    head = head.replace(new RegExp(`^${brand}\\s+`, "i"), "");

    // "UCP Bearing UCP 205 MM" -> "UCP 205 Pillow Block Bearing, mm size"
    const housed = /^(UCP|UCF|UC) Bearing (?:UCP|UCF|UC)\s*(.+?)\s+(MM|INCH)$/i.exec(head);
    if (housed) {
        const k = housed[1].toUpperCase();
        head = `${k} ${housed[2]} ${HOUSED[k]} (${housed[3].toLowerCase()})`;
    } else {
        head = head
            .replace(/\bOEM Quality\s+/i, "")
            .replace(/\bC\.?\s?B\.?\s?ASSY\.?(?:\s*WITH BRACKET)?/gi, " ");
        head = tidyCase(squash(spell(head)));
    }
    return { head: `${brand} ${head}`, ...(({ text, position }) => ({ fit: text, position }))(parseFitment(tail)), oem: parseOem(rawName) };
}

/* ───────────── everything else: "<name> - <size> - <colour> ..." ───────────── */

function parseGeneral(rawName, brand) {
    let s = tidy(rawName
        .replace(/(\d)-(?=\d+\s*L\b)/g, "$1 - ")
        .replace(/\bEP\s*-\s*(\d)/i, "EP-$1")
        .replace(/\bAP\s*-\s*(\d)/i, "AP-$1")
        .replace(/\bVCI ANTI-CORROSION\s+PACKAGING\b/i, "VCI Anti-Corrosion")
        .replace(/\bDTM\s*\(/i, "DTM (")
        .replace(/\s+-(?=\d)/g, " - ")
        .replace(/(\d)\s*KM\.\s*SAE/i, "$1 km SAE"));
    const parts = s.split(/\s+-\s*|\s*,\s*/).map((p) => p.trim()).filter(Boolean);

    // "12" VCI Film..." reads better with the product first.
    let head = parts.shift();
    const key = (v) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (brand && !key(rawName).includes(key(brand))) head = `${brand} ${head}`;

    // The first detail is normally the size, so it belongs to the name.
    if (parts.length && /^\d/.test(parts[0])) head += `${/\d ?(?:m|mm)$/.test(head) ? "," : ""} ${parts.shift()}`;
    return { head, details: parts.map((p) => p.replace(/^With /i, "with ")) };
}

/* ───────────── assembling ───────────── */

const TITLE_ENDS = [" – Wholesale Price | BBM", " – Price | BBM", " | BBM"];

function withEnding(core) {
    const end = TITLE_ENDS.find((e) => core.length + e.length <= TITLE_MAX);
    return end ? core + end : null;
}

// Longest version that still ends on a whole word or model number.
function fitTo(s, max) {
    if (max <= 0) return "";
    if (s.length <= max) return s;
    const cut = s.slice(0, max + 1);
    const at = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf("/"), cut.lastIndexOf(","));
    let out = at > 0 ? s.slice(0, at) : "";
    out = out.replace(/\([^)]*$/, "").replace(/[\s/,.&(–-]+$/, "").replace(/\s+(?:for|and|with|to|of|x)$/i, "");
    return out;
}

// Words a shortened title must not end on.
const WEAK_END = /\s(?:New|Old|Grand|SAE|API|Flap|Type|Models?|Clutch|Gear|Dual|[A-Z]|\d+\.\d*|"?\d+"|\d+ ?DIA)$/i;

// Removed one at a time, least useful first, only when the name is too long for a title.
const DROP_WHEN_LONG = [
    /\sJASO \S+/, /\sAPI (?:(?!\d+(?:\.\d+)? (?:L|kg|ml)).)+(?=\s|$)/, /\sBS6 Compliant/, /\s4-Stroke/, /\sHeavy Duty/,
    /\sSynthetic Technology/, /\sMotorcycle/, /\sSAE(?=\s\d)/, /\sNon-Printed/, /\sFlap Type/,
];

function trimEnd(s) {
    let out = s;
    while (WEAK_END.test(out)) out = out.replace(WEAK_END, "");
    return out;
}

function buildTitle(p) {
    const room = TITLE_MAX - TITLE_ENDS[2].length;

    if (p.fit) {
        // Bracketed cross-references give way to the vehicle; the description still has them.
        const heads = [p.head, squash(p.head.replace(/\s*\([^)]*\)\/?/g, " "))];
        for (const h of heads) {
            const cut = fitTo(p.fit, room - h.length - 5);
            const fit = cut === p.fit ? cut : trimEnd(cut);
            if (fit && MAKES.test(fit)) return withEnding(`${h} for ${fit}`);
        }
    }

    let core = p.head;
    for (const re of DROP_WHEN_LONG) {
        if (core.length <= room) break;
        core = core.replace(re, "");
    }
    for (const d of p.details || []) {
        if (core.length + d.length + 2 > room) break;
        core += `, ${d}`;
    }
    const whole = withEnding(core);
    if (whole) return whole;

    // Still too long: keep the size at the end, it separates two packs of the same product.
    const size = /\s\(?(\d+(?:\.\d+)? (?:L|kg|ml))\)?$/.exec(core)?.[1];
    return size
        ? withEnding(`${trimEnd(fitTo(core.slice(0, core.lastIndexOf(size)).replace(/[\s(]+$/, ""), room - size.length - 1))} ${size}`)
        : withEnding(trimEnd(fitTo(core, room)));
}

const num = (n) => Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });

function packText(p, name) {
    const size = Number(p.pack_size);
    if (!(size > 0) || !p.unit) return "";
    const unit = String(p.unit).toLowerCase();
    if (unit === "pieces") return size === 1 ? "Sold per piece" : name.includes(`${num(size)} pcs`) ? "" : `Pack of ${num(size)} pieces`;
    const short = { litres: "L", kg: "kg", grams: "g", millilitres: "ml" }[unit] || unit;
    const label = `${num(size)} ${short}`;
    return name.includes(label) ? "" : `Pack size ${label}`;
}

function buildDescription(p, product, place) {
    const first = [
        p.head,
        p.fit ? ` for ${p.fit.replace(/\//g, ", ")}` : "",
        p.position ? ` (${p.position})` : "",
        p.details?.length ? `, ${p.details.join(", ")}` : "",
    ].join("");

    const cta = "Check wholesale price, MOQ and delivery on BBM.";
    const ctaShort = "See price and MOQ on BBM.";
    const lead = `${fitTo(first, DESC_MAX - ctaShort.length - 2)}.`.replace(/\.\.$/, ".");

    const features = p.features?.length ? `${p.features.join(", ")}.` : "";
    const pack = packText(product, first);
    const extras = [
        p.oem ? `OEM no. ${p.oem}.` : "",
        features ? features[0].toUpperCase() + features.slice(1) : "",
        pack ? `${pack}.` : "",
        place ? `Dispatched from ${place}.` : "",
    ].filter(Boolean);

    // Add whole sentences while they fit, so nothing is ever cut in the middle.
    let end = lead.length + cta.length + 1 <= DESC_MAX ? cta : ctaShort;
    let out = lead;
    for (const e of extras) {
        if (out.length + e.length + end.length + 2 <= DESC_MAX) out += ` ${e}`;
        else if (e === extras[0] && p.oem && out.length + e.length + ctaShort.length + 2 <= DESC_MAX) { out += ` ${e}`; end = ctaShort; }
    }
    return `${out} ${end}`;
}

/**
 * @param product { name, brand_name, pack_size, unit }
 * @param place   "Rajkot, Gujarat" when every public listing ships from there, else null
 */
export function buildProductSeo(product, place = null) {
    const name = squash(String(product.name || ""));
    const brand = brandLabel(product.brand_name);
    const isBearing = /\b(bearing|tensioner)\b/i.test(name) && brand !== "";

    const p = isBearing ? parseBearing(name, brand) : parseGeneral(name, brand);
    if (isBearing && !p.fit) p.features = bearingFeatures(p.head);

    return { title: buildTitle(p), description: buildDescription(p, product, place) };
}
