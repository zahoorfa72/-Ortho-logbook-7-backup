// Ortho AI online medical search (1.6.96) — medicine (brand+generic),
// dosage, condition/fracture, operation, implant, anatomy, pictures.
// Online ONLY when asked; only the medical term is sent — never patient
// name/MR; weight/age used locally. ZERO Supabase space, pictures are
// remote Wikimedia URLs displayed only — never stored in Supabase/Drive,
// local cache holds text+URL only (clearable). Doctor final, no auto-save.
// Sources: openFDA label, RxNav spelling, Wikipedia, Wikimedia Commons.
export type OnlineKind = "medicine" | "dose" | "operation" | "implant" | "medical" | "picture";
export type OnlineIntent = {
  kind: OnlineKind; term: string; brand?: string; wantsPicture?: boolean;
  strong?: boolean; weightKg?: number; ageYears?: number;
  concentrationMgPerMl?: number; strengthMg?: number;
};
export type OnlineAnswer = {
  text: string; sourceName: string; sourceUrl: string; fetchedAt: string;
  imageUrl?: string; imageCaption?: string; imageSourceUrl?: string;
};
export class OnlineError extends Error {
  code: "offline" | "notfound" | "source";
  constructor(code: "offline" | "notfound" | "source", msg: string) { super(msg); this.code = code; }
}
type FetchFn = (url: string, init?: any) => Promise<any>;
const clean = (v: any) => String(v || "").replace(/\s+/g, " ").trim();
const clip = (v: any, n: number) => { const s = clean(v); return s.length > n ? s.slice(0, n).trim() + "…" : s; };
const titleCase = (s: string) => clean(s).toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
const BRANDS: Record<string, [string, string]> = {
  panadol: ["acetaminophen", "panadol"], calpol: ["acetaminophen", "calpol"],
  augmentin: ["amoxicillin and clavulanate potassium", "augmentin"],
  "co-amoxiclav": ["amoxicillin and clavulanate potassium", "augmentin"],
  augmentine: ["amoxicillin and clavulanate potassium", "augmentin"],
  amoxil: ["amoxicillin", "amoxil"], velosef: ["cephradine", "velosef"],
  ceclor: ["cefaclor", "ceclor"], zinnat: ["cefuroxime", "zinnat"],
  rocephin: ["ceftriaxone", "rocephin"], flagyl: ["metronidazole", "flagyl"],
  ciproxin: ["ciprofloxacin", "ciproxin"], tavanic: ["levofloxacin", "tavanic"],
  brufen: ["ibuprofen", "brufen"], voltaren: ["diclofenac", "voltaren"],
  dicloran: ["diclofenac", "dicloran"], voren: ["diclofenac", "voren"],
  ponstan: ["mefenamic acid", "ponstan"], arcoxia: ["etoricoxib", "arcoxia"],
  mobic: ["meloxicam", "mobic"], celebrex: ["celecoxib", "celebrex"],
  tramal: ["tramadol", "tramal"], risek: ["omeprazole", "risek"],
  nexum: ["esomeprazole", "nexum"], gravinate: ["dimenhydrinate", "gravinate"],
  maxolon: ["metoclopramide", "maxolon"], deltacortril: ["prednisolone", "deltacortril"],
  decadron: ["dexamethasone", "decadron"], lasix: ["furosemide", "lasix"],
  aldactone: ["spironolactone", "aldactone"], concor: ["bisoprolol", "concor"],
  norvasc: ["amlodipine", "norvasc"], diovan: ["valsartan", "diovan"],
  glucophage: ["metformin", "glucophage"], daonil: ["glyburide", "daonil"],
  clexane: ["enoxaparin", "clexane"], transamin: ["tranexamic acid", "transamin"],
  disprin: ["aspirin", "disprin"], nuberol: ["acetaminophen and orphenadrine", "nuberol"],
};
const GENERICS = ["paracetamol","acetaminophen","diclofenac","ibuprofen","naproxen","tramadol","morphine","codeine","cefazolin","cefuroxime","ceftriaxone","cefotaxime","amoxicillin","metronidazole","gentamicin","vancomycin","ciprofloxacin","levofloxacin","enoxaparin","heparin","tranexamic acid","omeprazole","ondansetron","dexamethasone","prednisolone","gabapentin","pregabalin","ketorolac","meloxicam","celecoxib","aspirin","clopidogrel","insulin","metformin","amlodipine","losartan","furosemide","cefaclor","cephradine","etoricoxib","mefenamic acid","esomeprazole","pantoprazole","famotidine","cetirizine","loratadine","montelukast","salbutamol","hydrocortisone","methylprednisolone","amikacin","meropenem","linezolid","clindamycin","doxycycline","azithromycin","clarithromycin","warfarin","atorvastatin","bisoprolol","atenolol","enalapril","tamsulosin"];
const IMPLANTS = ["dhs","dynamic hip screw","pfna","pfn","im nail","intramedullary nail","locking plate","dcp","dynamic compression plate","k wire","kirschner wire","external fixator","ilizarov","cannulated screw","tension band wiring","tbw","buttress plate","lcp","hip prosthesis","knee prosthesis","bone cement","pedicle screw"];
const OPERATIONS = ["total knee replacement","total hip replacement","hemiarthroplasty","arthroscopy","acl reconstruction","orif","open reduction internal fixation","closed reduction","fasciotomy","amputation","arthrodesis","osteotomy","laminectomy","discectomy","carpal tunnel release","tendon repair","skin graft","total knee arthroplasty","total hip arthroplasty","meniscectomy"];
const MEDICAL_WORDS = /\b(fracture|dislocation|sprain|strain|arthritis|osteoporosis|osteomyelitis|infection|pain|injury|trauma|tendon|ligament|meniscus|cartilage|nerve|muscle|bone|joint|femur|tibia|fibula|humerus|radius|ulna|pelvis|spine|vertebra|knee|hip|shoulder|elbow|wrist|ankle|anatomy|syndrome|disease|tumor|tumour|cancer|diabetes|hypertension|asthma|pneumonia|sepsis|thrombosis|embolism|compartment|gangrene|ulcer|wound|burn|deformity|scoliosis|stenosis|hernia|abscess|cellulitis|bursitis|tendinitis|gout|rickets|necrosis|nonunion|malunion|contracture|paralysis|weakness|numbness|swelling|fever|cough|jaundice|anemia|anaemia|bleeding|shock|seizure|stroke|heart|liver|kidney|lung|brain|blood|vitamin|calcium|physiotherapy|cast|splint|traction|prosthesis|xray|x-ray|mri|ultrasound)\b/;
function numbers(q: string) {
  const w = q.match(/(\d+(?:\.\d+)?)\s*(?:kg|kilo)/);
  const a = q.match(/(\d+(?:\.\d+)?)\s*(?:years?|yrs?|yo|year old)/);
  const conc = q.match(/(\d+(?:\.\d+)?)\s*mg\s*(?:\/|per)\s*(\d+(?:\.\d+)?)?\s*ml/);
  const str = q.match(/(?:tablet|tab|capsule|cap|strength)\s*(?:of\s*)?(\d+(?:\.\d+)?)\s*mg/) || q.match(/(\d+(?:\.\d+)?)\s*mg\s*(?:tablet|tab|capsule|cap)/);
  return { weightKg: w ? parseFloat(w[1]) : undefined, ageYears: a ? parseFloat(a[1]) : undefined,
    concentrationMgPerMl: conc ? parseFloat(conc[1]) / parseFloat(conc[2] || "1") : undefined,
    strengthMg: str ? parseFloat(str[1]) : undefined };
}
function stripAsk(q: string): string {
  return q.replace(/\b(what is|whats|tell me|info|information|about|medicine|drug|dose|dosage|calculate|calc|for|the|a|an|please|implant|operation|surgery|procedure|use|uses|used|usage|how much|how i|how to|give|child|adult|patient|weight|kg|kilo|years?|yrs?|old|mg|ml|tablet|tab|capsule|syrup|injection|iv|oral|picture|pictures|image|images|photo|photos|diagram|show|send|me|i|my|in|of|is|are|can|you)\b/g, " ")
    .replace(/[0-9.]+/g, " ").replace(/\s+/g, " ").trim();
}
const APP_ONLY = /\b(operation note|pending|popup|google|backup|notification|purpose of this app|who am i|who iam|my role|designation|qr code|discharge card|low stock|how many pending)\b/;
export function parseOnlineIntent(raw: string): OnlineIntent | null {
  const q = " " + clean(raw).toLowerCase().replace(/[?.,!]/g, " ").replace(/\s+/g, " ") + " ";
  if (APP_ONLY.test(q)) return null;
  const nums = numbers(q);
  const wantsPicture = /\b(picture|pictures|image|images|photo|photos|diagram|xray|x-ray|radiograph)\b/.test(q);
  const wantsDose = /\b(dose|dosage|mg\/kg|calculate|calc|how much)\b/.test(q) || !!nums.weightKg;
  for (const [name, [generic, brand]] of Object.entries(BRANDS)) {
    if (q.includes(" " + name + " "))
      return { kind: wantsDose ? "dose" : "medicine", term: generic, brand, wantsPicture, strong: true, ...nums };
  }
  for (const name of GENERICS) {
    if (q.includes(" " + name + " "))
      return { kind: wantsDose ? "dose" : "medicine", term: name === "paracetamol" ? "acetaminophen" : name, wantsPicture, strong: true, ...nums };
  }
  if (/\b(medicine|drug|tablet|injection|syrup|capsule)\b/.test(q) || (wantsDose && /\b(dose|dosage)\b/.test(q))) {
    const term = stripAsk(q);
    if (term.length >= 3) return { kind: wantsDose ? "dose" : "medicine", term, wantsPicture, strong: true, ...nums };
    return null;
  }
  for (const name of IMPLANTS) if (q.includes(name))
    return { kind: "implant", term: name === "dhs" ? "dynamic hip screw" : name, wantsPicture, strong: true, ...nums };
  for (const name of OPERATIONS) if (q.includes(name))
    return { kind: "operation", term: name, wantsPicture, strong: true, ...nums };
  if (/\bimplant\b/.test(q)) { const t = stripAsk(q); if (t.length >= 2) return { kind: "implant", term: t, wantsPicture, strong: true, ...nums }; }
  if (/\b(operation|surgery|procedure)\b/.test(q)) { const t = stripAsk(q); if (t.length >= 3) return { kind: "operation", term: t, wantsPicture, strong: true, ...nums }; }
  const term = stripAsk(q);
  if (term.length < 3) return null;
  if (wantsPicture) return { kind: "picture", term, wantsPicture: true, strong: true, ...nums };
  if (MEDICAL_WORDS.test(q)) return { kind: "medical", term, wantsPicture, strong: true, ...nums };
  if (/^\s*(what is|whats|tell me about|info about|about)\b/.test(q))
    return { kind: "medical", term, wantsPicture, strong: true, ...nums };
  // Bare phrase medical fallback; component checks local patient names first.
  return { kind: "medical", term, wantsPicture, strong: false, ...nums };
}
export type DoseRule = { lowMgKg: number; highMgKg: number; dosesPerDay?: number; maxDailyMgKg?: number; maxDailyMg?: number; quote: string; perDay?: boolean };
export function parseDoseRule(dosageText: string): DoseRule | null {
  const t = clean(dosageText).toLowerCase();
  const ranges: { low: number; high: number; quote: string; perDay: boolean }[] = [];
  const spans: [number, number][] = [];
  const re = /(\d+(?:\.\d+)?)\s*(?:to|-|–)\s*(\d+(?:\.\d+)?)\s*mg\s*\/\s*kg(?:\s*\/\s*(dose|day))?/g;
  let m: any;
  while ((m = re.exec(t))) {
    spans.push([m.index, m.index + m[0].length]);
    if (/maximum|max|not exceed|up to/.test(t.slice(Math.max(0, m.index - 40), m.index))) continue;
    ranges.push({ low: parseFloat(m[1]), high: parseFloat(m[2]), quote: m[0], perDay: m[3] === "day" });
  }
  const single = /(?<!\d)(\d+(?:\.\d+)?)\s*mg\s*\/\s*kg\s*(?:\/\s*(dose|day)|per dose|every|once|twice)/g;
  while ((m = single.exec(t))) {
    if (spans.some(([a, b]) => m.index >= a && m.index < b)) continue;
    if (/maximum|max|not exceed|up to/.test(t.slice(Math.max(0, m.index - 40), m.index))) continue;
    ranges.push({ low: parseFloat(m[1]), high: parseFloat(m[1]), quote: m[0], perDay: m[2] === "day" });
  }
  const uniq = [...new Map(ranges.map((r) => [r.low + "-" + r.high + "-" + r.perDay, r])).values()];
  if (uniq.length !== 1) return null;
  const rule: DoseRule = { lowMgKg: uniq[0].low, highMgKg: uniq[0].high, quote: uniq[0].quote, perDay: uniq[0].perDay };
  const every = t.match(/every\s+(\d+(?:\.\d+)?)(?:\s*(?:to|-|–)\s*(\d+(?:\.\d+)?))?\s*hours?/);
  if (every) rule.dosesPerDay = Math.floor(24 / parseFloat(every[2] || every[1]));
  else if (/twice (?:a )?daily|two times/.test(t)) rule.dosesPerDay = 2;
  else if (/three times|thrice/.test(t)) rule.dosesPerDay = 3;
  else if (/four times/.test(t)) rule.dosesPerDay = 4;
  else if (/once (?:a )?daily/.test(t)) rule.dosesPerDay = 1;
  const maxKg = t.match(/(?:maximum|max|not exceed|up to)[^.]{0,40}?(\d+(?:\.\d+)?)\s*mg\s*\/\s*kg\s*\/\s*day/);
  if (maxKg) rule.maxDailyMgKg = parseFloat(maxKg[1]);
  const maxG = t.match(/(?:maximum|max|not exceed)[^.]{0,40}?(\d+(?:\.\d+)?)\s*g\s*(?:\/|per|in)?\s*(?:day|24)/);
  if (maxG) rule.maxDailyMg = parseFloat(maxG[1]) * 1000;
  const maxMg = t.match(/(?:maximum|max|not exceed)[^.]{0,40}?(\d+(?:\.\d+)?)\s*mg\s*(?:\/|per|in)\s*(?:day|24)/);
  if (maxMg && !rule.maxDailyMg) rule.maxDailyMg = parseFloat(maxMg[1]);
  return rule;
}
const r1 = (n: number) => Math.round(n * 10) / 10;
export function calculateDose(rule: DoseRule, weightKg: number, opts: { concentrationMgPerMl?: number; strengthMg?: number } = {}): string {
  if (!(weightKg > 0) || weightKg > 300) return "Weight not valid. Enter weight in kg.";
  const per = rule.perDay && rule.dosesPerDay ? rule.dosesPerDay : 1;
  const low = (rule.lowMgKg * weightKg) / per, high = (rule.highMgKg * weightKg) / per;
  const cap = Math.min(rule.maxDailyMgKg ? rule.maxDailyMgKg * weightKg : Infinity, rule.maxDailyMg || Infinity);
  const lines = [
    `Formula: ${rule.lowMgKg === rule.highMgKg ? rule.lowMgKg : rule.lowMgKg + "–" + rule.highMgKg} mg/kg${rule.perDay ? "/day" : ""} × ${weightKg} kg${per > 1 ? " ÷ " + per + " doses" : ""}`,
    `Per dose: ${r1(low)}${low !== high ? "–" + r1(high) : ""} mg`,
  ];
  if (rule.dosesPerDay) {
    const dLow = low * rule.dosesPerDay, dHigh = high * rule.dosesPerDay;
    lines.push(`If ${rule.dosesPerDay} dose(s)/day: ${r1(dLow)}${dLow !== dHigh ? "–" + r1(dHigh) : ""} mg/day`);
    if (isFinite(cap)) lines.push(dHigh > cap ? `⚠ Above max ${r1(cap)} mg/day — reduce dose/frequency. Doctor decide.` : `Max: ${r1(cap)} mg/day — within max.`);
  } else if (isFinite(cap)) lines.push(`Max: ${r1(cap)} mg/day.`);
  if (opts.concentrationMgPerMl) { const c = opts.concentrationMgPerMl; lines.push(`Syrup ${r1(c)} mg/ml: give ${r1(low / c)}${low !== high ? "–" + r1(high / c) : ""} ml per dose.`); }
  if (opts.strengthMg) { const s = opts.strengthMg; lines.push(`Tablet ${s} mg: ${r1(low / s)}${low !== high ? "–" + r1(high / s) : ""} tablet(s) per dose. Check splitting is allowed.`); }
  lines.push("Check allergy, kidney, liver, pregnancy, age. Doctor final — not saved.");
  return lines.join("\n");
}
async function fetchJson(fetchFn: FetchFn, url: string, timeoutMs = 9000): Promise<any> {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchFn(url, ctrl ? { signal: ctrl.signal } : undefined);
    if (!res || res.ok === false) {
      if (res?.status === 404) throw new OnlineError("notfound", "not found");
      throw new OnlineError("source", "http " + (res?.status || "?"));
    }
    return await res.json();
  } catch (e: any) {
    if (e instanceof OnlineError) throw e;
    if (e?.name === "AbortError") throw new OnlineError("source", "timeout");
    throw new OnlineError("offline", String(e?.message || e));
  } finally { if (timer) clearTimeout(timer); }
}
// 1.6.97: one retry on transient source/offline failure (slow LTE).
async function fetchJsonRetry(fetchFn: FetchFn, url: string, timeoutMs = 7000): Promise<any> {
  try { return await fetchJson(fetchFn, url, timeoutMs); }
  catch (e: any) {
    if (e?.code === "notfound") throw e;
    await new Promise((r) => setTimeout(r, 600));
    return fetchJson(fetchFn, url, timeoutMs);
  }
}
const firstText = (v: any) => Array.isArray(v) ? clean(v.join(" ")) : clean(v);
function sentences(text: string): string[] {
  return clean(text).split(/(?<=[.!?])\s+(?=[A-Z0-9(])/).map(clean).filter((s) => s.length > 12);
}
function shortSection(text: string, prefer: RegExp, n = 230): string {
  const ss = sentences(text);
  const hit = ss.find((s) => prefer.test(s)) || ss[0] || clean(text);
  return clip(hit.replace(/^(indicated for|uses?|warnings?|dosage and administration|recommended dosage:?)\s*:?\s*/i, ""), n);
}
function adultDose(dosage: string): string {
  const ss = sentences(dosage);
  const hit = ss.find((s) => /\badults?\b/i.test(s) && /\d+\s*mg|tablet|every\s+\d+/i.test(s))
    || ss.find((s) => /\d+\s*mg[^.]*every\s+\d+\s*hours/i.test(s));
  return hit ? clip(hit, 260) : "";
}
export async function fetchMedicine(intent: OnlineIntent, fetchFn: FetchFn = fetch as any): Promise<OnlineAnswer> {
  let term = intent.term;
  if (!intent.brand) {
    try {
      const rx = await fetchJson(fetchFn, "https://rxnav.nlm.nih.gov/REST/spellingsuggestions.json?name=" + encodeURIComponent(term), 5000);
      const sug = rx?.suggestionGroup?.suggestionList?.suggestion?.[0];
      if (sug && clean(sug).toLowerCase() !== term) term = clean(sug).toLowerCase();
    } catch (e: any) { if (e?.code === "offline") throw e; }
  }
  const tries: string[] = [];
  if (intent.brand) tries.push(`openfda.brand_name:"${intent.brand}"`);
  tries.push(`(openfda.generic_name:"${term}" OR openfda.brand_name:"${term}")`);
  tries.push(`openfda.substance_name:"${term.split(" ")[0]}"`);
  let results: any[] = [];
  for (const search of tries) {
    try {
      const data = await fetchJson(fetchFn, `https://api.fda.gov/drug/label.json?search=${encodeURIComponent(search)}&limit=5`);
      results = data?.results || [];
      if (results.length) break;
    } catch (e: any) {
      if (e?.code === "offline") throw e;
      if (e?.code !== "notfound") throw e;
    }
  }
  if (!results.length) throw new OnlineError("notfound", "medicine not found");
  const label = results.find((r) => /mg\s*\/\s*kg/i.test(firstText(r.dosage_and_administration))) || results[0];
  const generic = titleCase(firstText(label.openfda?.generic_name) || term);
  const brand = titleCase(firstText(label.openfda?.brand_name));
  const dosage = firstText(label.dosage_and_administration);
  const lines = [`${generic}${brand && brand.toLowerCase() !== generic.toLowerCase() ? " (" + brand + ")" : ""}`];
  const use = shortSection(firstText(label.indications_and_usage), /indicated|infection|pain|fever|treat/i, 230);
  if (use) lines.push("Use: " + use);
  if (intent.kind === "dose") {
    const rule = parseDoseRule(dosage);
    const adult = adultDose(dosage);
    if (intent.weightKg && intent.weightKg >= 40 && adult) {
      lines.push(`Dose (adult label, ${intent.weightKg} kg): ${adult}`);
      lines.push("Adult dose is fixed in label, not mg/kg. Check kidney/liver/allergy. Doctor final — not saved.");
    } else if (rule && intent.weightKg) {
      lines.push(calculateDose(rule, intent.weightKg, intent));
    } else if (rule && !intent.weightKg) {
      lines.push(`Label dose: ${rule.lowMgKg}–${rule.highMgKg} mg/kg${rule.perDay ? "/day" : ""}. Tell weight, e.g. “${intent.brand || term} dose 20 kg”.`);
    } else if (adult) {
      lines.push("Dose (label): " + adult);
      lines.push("Weight calculation not clear in label, so no guess. Doctor final — not saved.");
    } else {
      lines.push("⚠ Dose not clear in label, so I will not calculate. Open source below. Doctor final.");
    }
  } else {
    const d = adultDose(dosage) || shortSection(dosage, /recommended|adults|children|every/i, 260);
    if (d) lines.push("Dose: " + d);
  }
  const warnRaw = firstText(label.boxed_warning) || firstText(label.contraindications) || firstText(label.warnings_and_cautions || label.warnings);
  if (warnRaw) lines.push("Warning: " + shortSection(warnRaw, /hypersensitiv|allerg|renal|hepatic|liver|pregnan|bleed/i, 210));
  if (!/Doctor final/.test(lines.join(" "))) lines.push("Doctor final decision. Not saved.");
  const setId = clean(label.set_id);
  const ans: OnlineAnswer = {
    text: lines.join("\n"), sourceName: "openFDA label",
    sourceUrl: setId ? "https://dailymed.nlm.nih.gov/dailymed/lookup.cfm?setid=" + setId : "https://open.fda.gov/apis/drug/label/",
    fetchedAt: new Date().toISOString().slice(0, 10),
  };
  if (intent.wantsPicture) {
    const img = await fetchCommonsImage(term, fetchFn).catch(() => null);
    if (img) Object.assign(ans, img);
  }
  return ans;
}
export async function fetchCommonsImage(term: string, fetchFn: FetchFn = fetch as any):
  Promise<{ imageUrl: string; imageCaption: string; imageSourceUrl: string } | null> {
  const q = /fracture|bone|joint/.test(term) ? term + " x-ray" : term;
  const url = "https://commons.wikimedia.org/w/api.php?action=query&format=json&formatversion=2&origin=*"
    + "&generator=search&gsrnamespace=6&gsrlimit=10&gsrsearch=" + encodeURIComponent(q)
    + "&prop=imageinfo&iiprop=url%7Cmime%7Cextmetadata&iiurlwidth=640";
  const data = await fetchJsonRetry(fetchFn, url, 7000);
  const pages: any[] = data?.query?.pages || [];
  const words = term.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
  const scored = pages.map((p) => {
    const info = p?.imageinfo?.[0] || {};
    const title = clean(p?.title).replace(/^File:/i, "");
    let score = 0;
    for (const w of words) if (title.toLowerCase().includes(w)) score += 3;
    if (/x-?ray|radiograph|diagram|anatomy|illustration/i.test(title)) score += 2;
    if (/logo|map|flag|icon|portrait|person|patient/i.test(title)) score -= 6;
    if (!/^image\/(jpeg|png)$/.test(info.mime || "")) score -= 10;
    return { p, info, title, score };
  }).filter((x) => x.info.thumburl || x.info.url).sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best || best.score < 0) return null;
  const imageUrl = clean(best.info.thumburl || best.info.url);
  if (!/^https:\/\/upload\.wikimedia\.org\//.test(imageUrl)) return null;
  return {
    imageUrl,
    imageCaption: clip(best.title.replace(/\.(jpe?g|png)$/i, "").replace(/_/g, " "), 110),
    imageSourceUrl: clean(best.info.descriptionurl) || "https://commons.wikimedia.org/wiki/" + encodeURIComponent("File:" + best.title.replace(/ /g, "_")),
  };
}
export async function fetchTopic(intent: OnlineIntent, fetchFn: FetchFn = fetch as any): Promise<OnlineAnswer> {
  const term = intent.term;
  // 1.6.97: picture + text in PARALLEL (was sequential: slow LTE timed
  // out on text first, picture fallback never tried -> "source busy").
  const imgP = fetchCommonsImage(term, fetchFn).catch(() => null);
  const summaryUrl = (t: string) =>
    "https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(t.replace(/ /g, "_"));
  const guesses = [titleCase(term)];
  if (/femur fracture/.test(term)) guesses.push("Femoral fracture");
  if (/tibia fracture/.test(term)) guesses.push("Tibial fracture");
  const direct = guesses.map((g) => fetchJsonRetry(fetchFn, summaryUrl(g), 7000));
  const viaSearch = (async () => {
    const search = await fetchJsonRetry(fetchFn,
      "https://en.wikipedia.org/w/api.php?action=opensearch&limit=3&namespace=0&format=json&origin=*&search=" + encodeURIComponent(term), 7000);
    const titles: string[] = search?.[1] || [];
    if (!titles.length) throw new OnlineError("notfound", "topic not found");
    const words = term.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
    const title = titles.slice().sort((a, b) =>
      words.filter((w) => b.toLowerCase().includes(w)).length - words.filter((w) => a.toLowerCase().includes(w)).length)[0];
    return fetchJsonRetry(fetchFn, summaryUrl(String(title)), 7000);
  })();
  let sum: any;
  try {
    sum = await Promise.any([...direct, viaSearch]);
  } catch (e: any) {
    // Picture-only fallback: user asked picture, text source slow.
    const img = await imgP;
    if (img && intent.wantsPicture) {
      return {
        text: titleCase(term) + " picture below.\nDoctor final — check source before treatment.",
        sourceName: "Wikimedia Commons", sourceUrl: img.imageSourceUrl,
        fetchedAt: new Date().toISOString().slice(0, 10), ...img,
      };
    }
    const errs = e?.errors || [e];
    throw errs.find((x: any) => x?.code === "offline") || errs.find((x: any) => x?.code === "source") || errs[0];
  }
  const img = await imgP;
  const title = clean(sum?.title) || titleCase(term);
  const extract = clean(sum?.extract);
  if (!extract) throw new OnlineError("notfound", "topic not found");
  const ss = sentences(extract);
  const lines = [`${title}${sum?.description ? " — " + clean(sum.description) : ""}`,
    "What: " + clip(ss.slice(0, 2).join(" ") || extract, 420)];
  if (ss.length > 2) lines.push("More: " + clip(ss.slice(2, 4).join(" "), 340));
  if (intent.kind === "implant") lines.push("Check parts/size + fixation plan in source + company guide. Doctor final.");
  else if (intent.kind === "operation") lines.push("Check indication, steps, risks in full source. Doctor final.");
  else lines.push("Doctor final — check full source before treatment.");
  const ans: OnlineAnswer = {
    text: lines.join("\n"), sourceName: "Wikipedia",
    sourceUrl: clean(sum?.content_urls?.desktop?.page) || "https://en.wikipedia.org/wiki/" + encodeURIComponent(title.replace(/ /g, "_")),
    fetchedAt: new Date().toISOString().slice(0, 10),
  };
  const thumb = clean(sum?.thumbnail?.source);
  if (img) Object.assign(ans, img);
  else if (/^https:\/\/upload\.wikimedia\.org\//.test(thumb)) {
    ans.imageUrl = thumb; ans.imageCaption = title; ans.imageSourceUrl = ans.sourceUrl;
  }
  if (intent.kind === "picture" && !ans.imageUrl)
    ans.text += "\nPicture not found in Wikimedia for this. Text above is from source.";
  return ans;
}
export async function answerOnline(intent: OnlineIntent, fetchFn: FetchFn = fetch as any): Promise<OnlineAnswer> {
  return intent.kind === "medicine" || intent.kind === "dose" ? fetchMedicine(intent, fetchFn) : fetchTopic(intent, fetchFn);
}
export const ONLINE_CACHE_KEY = "ai_online_cache_v1";
