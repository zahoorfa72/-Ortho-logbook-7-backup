// Ortho AI online info (1.6.94) — ONLY when user asks medicine /
// operation / implant / dosage info. App help, summary, draft and
// missing check stay offline local. ZERO Supabase space ever: no
// table/row/storage/function/key/history. Only the medicine /
// operation / implant term is sent online — never patient name/MR.
// Weight/age numbers are used LOCALLY for calculation, not sent.
// Sources: openFDA label API (api.fda.gov), RxNav (rxnav.nlm.nih.gov)
// for name spelling, Wikipedia REST (en.wikipedia.org) for
// operation/implant summaries. No API key embedded. Doctor final.
export type OnlineKind = "medicine" | "dose" | "operation" | "implant";
export type OnlineIntent = {
  kind: OnlineKind; term: string;
  weightKg?: number; ageYears?: number;
  concentrationMgPerMl?: number; strengthMg?: number;
};
export type OnlineAnswer = { text: string; sourceName: string; sourceUrl: string; fetchedAt: string };
type FetchFn = (url: string, init?: any) => Promise<any>;

const clean = (v: any) => String(v || "").replace(/\s+/g, " ").trim();
const clip = (v: any, n: number) => { const s = clean(v); return s.length > n ? s.slice(0, n).trim() + "…" : s; };

// Common ortho medicines — bare name query goes online.
const MEDICINES: Record<string, string> = {
  paracetamol: "acetaminophen", acetaminophen: "acetaminophen", panadol: "acetaminophen",
  diclofenac: "diclofenac", ibuprofen: "ibuprofen", naproxen: "naproxen",
  tramadol: "tramadol", morphine: "morphine", codeine: "codeine",
  cefazolin: "cefazolin", cefuroxime: "cefuroxime", ceftriaxone: "ceftriaxone",
  cefotaxime: "cefotaxime", amoxicillin: "amoxicillin", augmentin: "amoxicillin clavulanate",
  "co-amoxiclav": "amoxicillin clavulanate", metronidazole: "metronidazole",
  gentamicin: "gentamicin", vancomycin: "vancomycin", ciprofloxacin: "ciprofloxacin",
  levofloxacin: "levofloxacin", enoxaparin: "enoxaparin", heparin: "heparin",
  "tranexamic acid": "tranexamic acid", omeprazole: "omeprazole",
  ondansetron: "ondansetron", dexamethasone: "dexamethasone",
  prednisolone: "prednisolone", gabapentin: "gabapentin", pregabalin: "pregabalin",
  ketorolac: "ketorolac", meloxicam: "meloxicam", celecoxib: "celecoxib",
  aspirin: "aspirin", clopidogrel: "clopidogrel", insulin: "insulin",
  metformin: "metformin", amlodipine: "amlodipine", losartan: "losartan",
};
const IMPLANTS = ["dhs", "dynamic hip screw", "pfna", "pfn", "im nail", "intramedullary nail",
  "locking plate", "dcp", "dynamic compression plate", "k wire", "kirschner wire",
  "external fixator", "ilizarov", "total hip replacement implant", "knee prosthesis",
  "cannulated screw", "tension band wiring", "tbw", "buttress plate", "lcp"];
const OPERATIONS = ["total knee replacement", "total hip replacement", "hemiarthroplasty",
  "arthroscopy", "acl reconstruction", "orif", "open reduction internal fixation",
  "closed reduction", "fasciotomy", "amputation", "arthrodesis", "osteotomy",
  "laminectomy", "discectomy", "carpal tunnel release", "tendon repair", "skin graft"];

function numbers(q: string) {
  const w = q.match(/(\d+(?:\.\d+)?)\s*(?:kg|kilo)/);
  const a = q.match(/(\d+(?:\.\d+)?)\s*(?:years?|yrs?|yo|year old)/);
  const conc = q.match(/(\d+(?:\.\d+)?)\s*mg\s*(?:\/|per)\s*(\d+(?:\.\d+)?)?\s*ml/);
  const str = q.match(/(?:tablet|tab|capsule|cap|strength)\s*(?:of\s*)?(\d+(?:\.\d+)?)\s*mg/)
    || q.match(/(\d+(?:\.\d+)?)\s*mg\s*(?:tablet|tab|capsule|cap)/);
  return {
    weightKg: w ? parseFloat(w[1]) : undefined,
    ageYears: a ? parseFloat(a[1]) : undefined,
    concentrationMgPerMl: conc ? parseFloat(conc[1]) / parseFloat(conc[2] || "1") : undefined,
    strengthMg: str ? parseFloat(str[1]) : undefined,
  };
}
function stripAsk(q: string): string {
  return q.replace(/\b(what is|whats|tell me|info|information|about|medicine|drug|dose|dosage|calculate|calc|for|the|a|an|please|implant|operation|surgery|procedure|use|uses|used|how much|give|child|adult|patient|kg|kilo|years?|yrs?|old|mg|ml|tablet|tab|capsule|syrup|injection|iv|oral)\b/g, " ")
    .replace(/[0-9.]+/g, " ").replace(/\s+/g, " ").trim();
}

export function parseOnlineIntent(raw: string): OnlineIntent | null {
  const q = " " + clean(raw).toLowerCase() + " ";
  if (/operation note|pending|popup|google|backup|notification|purpose of this app/.test(q)) return null;
  const nums = numbers(q);
  const wantsDose = /\b(dose|dosage|mg\/kg|calculate|calc|how much)\b/.test(q);
  // Known medicine named anywhere.
  for (const [name, generic] of Object.entries(MEDICINES)) {
    if (q.includes(" " + name + " ") || q.includes(" " + name + "?")) {
      return { kind: wantsDose || nums.weightKg ? "dose" : "medicine", term: generic, ...nums };
    }
  }
  if (/\b(medicine|drug|tablet|injection|syrup)\b/.test(q) || wantsDose) {
    const term = stripAsk(q);
    if (term.length >= 3) return { kind: wantsDose || nums.weightKg ? "dose" : "medicine", term, ...nums };
    return null;
  }
  for (const name of IMPLANTS) if (q.includes(name))
    return { kind: "implant", term: name === "dhs" ? "dynamic hip screw" : name, ...nums };
  for (const name of OPERATIONS) if (q.includes(name))
    return { kind: "operation", term: name, ...nums };
  if (/\bimplant\b/.test(q)) { const t = stripAsk(q); if (t.length >= 2) return { kind: "implant", term: t, ...nums }; }
  if (/\b(operation|surgery|procedure)\b/.test(q) && /\b(what|info|about|tell)\b/.test(q)) {
    const t = stripAsk(q); if (t.length >= 3) return { kind: "operation", term: t, ...nums };
  }
  return null;
}

// ---- Dosage parsing/calculation (pure, guard-tested) ----
export type DoseRule = { lowMgKg: number; highMgKg: number; dosesPerDay?: number; maxDailyMgKg?: number; maxDailyMg?: number; quote: string };
export function parseDoseRule(dosageText: string): DoseRule | null {
  const t = clean(dosageText).toLowerCase();
  const ranges: { low: number; high: number; quote: string }[] = [];
  const spans: [number, number][] = [];
  const re = /(\d+(?:\.\d+)?)\s*(?:to|-|–)\s*(\d+(?:\.\d+)?)\s*mg\s*\/\s*kg(?:\s*\/\s*(?:dose|day))?/g;
  let m: any;
  while ((m = re.exec(t))) {
    spans.push([m.index, m.index + m[0].length]);
    if (/maximum|max|not exceed|up to/.test(t.slice(Math.max(0, m.index - 40), m.index))) continue;
    ranges.push({ low: parseFloat(m[1]), high: parseFloat(m[2]), quote: m[0] });
  }
  const single = /(?<!\d)(\d+(?:\.\d+)?)\s*mg\s*\/\s*kg\s*(?:\/\s*dose|per dose|every|once|twice)/g;
  while ((m = single.exec(t))) {
    if (spans.some(([a, b]) => m.index >= a && m.index < b)) continue;
    if (/maximum|max|not exceed|up to/.test(t.slice(Math.max(0, m.index - 40), m.index))) continue;
    ranges.push({ low: parseFloat(m[1]), high: parseFloat(m[1]), quote: m[0] });
  }
  const uniq = [...new Map(ranges.map((r) => [r.low + "-" + r.high, r])).values()];
  if (uniq.length !== 1) return null; // none or conflicting -> refuse
  const rule: DoseRule = { lowMgKg: uniq[0].low, highMgKg: uniq[0].high, quote: uniq[0].quote };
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
  const low = rule.lowMgKg * weightKg, high = rule.highMgKg * weightKg;
  const cap = Math.min(rule.maxDailyMgKg ? rule.maxDailyMgKg * weightKg : Infinity, rule.maxDailyMg || Infinity);
  const lines = [
    `Formula: ${rule.lowMgKg === rule.highMgKg ? rule.lowMgKg : rule.lowMgKg + "–" + rule.highMgKg} mg/kg × ${weightKg} kg`,
    `Per dose: ${r1(low)}${low !== high ? "–" + r1(high) : ""} mg`,
  ];
  if (rule.dosesPerDay) {
    const dLow = low * rule.dosesPerDay, dHigh = high * rule.dosesPerDay;
    lines.push(`If ${rule.dosesPerDay} dose(s)/day: ${r1(dLow)}${dLow !== dHigh ? "–" + r1(dHigh) : ""} mg/day`);
    if (isFinite(cap)) lines.push(dHigh > cap
      ? `⚠ Above max ${r1(cap)} mg/day — reduce dose/frequency. Doctor decide.`
      : `Max: ${r1(cap)} mg/day — within max.`);
  } else if (isFinite(cap)) lines.push(`Max: ${r1(cap)} mg/day.`);
  if (opts.concentrationMgPerMl) {
    const c = opts.concentrationMgPerMl;
    lines.push(`Syrup ${r1(c)} mg/ml: give ${r1(low / c)}${low !== high ? "–" + r1(high / c) : ""} ml per dose.`);
  }
  if (opts.strengthMg) {
    const s = opts.strengthMg;
    lines.push(`Tablet ${s} mg: ${r1(low / s)}${low !== high ? "–" + r1(high / s) : ""} tablet(s) per dose. Check splitting is allowed.`);
  }
  lines.push("Check allergy, kidney, liver, pregnancy, age. Doctor final — not saved.");
  return lines.join("\n");
}

// ---- Online fetch (only on ask; timeout; term only) ----
async function fetchJson(fetchFn: FetchFn, url: string, timeoutMs = 9000): Promise<any> {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchFn(url, ctrl ? { signal: ctrl.signal } : undefined);
    if (!res || res.ok === false) throw new Error("http " + (res?.status || "?"));
    return await res.json();
  } finally { if (timer) clearTimeout(timer); }
}
const firstText = (v: any) => Array.isArray(v) ? clean(v.join(" ")) : clean(v);
function snippetAround(text: string, words: string[], n = 260): string {
  const t = clean(text); const low = t.toLowerCase();
  for (const w of words) { const i = low.indexOf(w); if (i >= 0) return clip(t.slice(Math.max(0, i - 40)), n); }
  return clip(t, n);
}

export async function fetchMedicine(intent: OnlineIntent, fetchFn: FetchFn = fetch as any): Promise<OnlineAnswer> {
  let term = intent.term;
  // RxNav spelling/normalize (term only). Failure is non-fatal.
  try {
    const rx = await fetchJson(fetchFn,
      "https://rxnav.nlm.nih.gov/REST/spellingsuggestions.json?name=" + encodeURIComponent(term), 6000);
    const sug = rx?.suggestionGroup?.suggestionList?.suggestion?.[0];
    if (sug && clean(sug).toLowerCase() !== term) term = clean(sug).toLowerCase();
  } catch {}
  const search = encodeURIComponent(`(openfda.generic_name:"${term}" OR openfda.brand_name:"${term}")`);
  const data = await fetchJson(fetchFn, `https://api.fda.gov/drug/label.json?search=${search}&limit=5`);
  const results: any[] = data?.results || [];
  if (!results.length) throw new Error("not found");
  const label = results.find((r) => /mg\s*\/\s*kg/i.test(firstText(r.dosage_and_administration))) || results[0];
  const generic = firstText(label.openfda?.generic_name) || term;
  const brand = firstText(label.openfda?.brand_name);
  const dosage = firstText(label.dosage_and_administration);
  const lines = [`${generic}${brand && brand.toLowerCase() !== generic.toLowerCase() ? " (" + brand + ")" : ""}`];
  const use = snippetAround(firstText(label.indications_and_usage), ["indicated", "for"], 300);
  if (use) lines.push("Use: " + use);
  if (intent.kind === "dose") {
    const rule = parseDoseRule(dosage);
    if (rule && intent.weightKg) {
      lines.push(`Label dose: ${rule.quote} mg/kg (source text below).`);
      lines.push(calculateDose(rule, intent.weightKg, intent));
    } else if (rule && !intent.weightKg) {
      lines.push(`Label dose: ${rule.lowMgKg}–${rule.highMgKg} mg/kg. Tell weight in kg, e.g. “${term} dose 20 kg”, and I calculate.`);
    } else {
      lines.push("⚠ Label dose is not clear mg/kg here, so I will not calculate. Read dose text / source:");
      lines.push(clip(dosage, 700));
    }
  } else if (dosage) lines.push("Dose (label): " + snippetAround(dosage, ["recommended", "dosage", "adults", "children"], 500));
  const warn = firstText(label.boxed_warning) || firstText(label.contraindications)
    || snippetAround(firstText(label.warnings_and_cautions || label.warnings), ["warning", "renal", "hepatic", "pregnan"], 300);
  if (warn) lines.push("Warning: " + clip(warn, 350));
  const pop = snippetAround(firstText(label.use_in_specific_populations),
    ["pregnan", "renal", "hepatic", "pediatric", "geriatric"], 260);
  if (pop) lines.push("Special: " + pop);
  lines.push("Doctor final decision. Not saved.");
  const setId = clean(label.set_id);
  return {
    text: lines.join("\n"), sourceName: "openFDA label",
    sourceUrl: setId ? "https://dailymed.nlm.nih.gov/dailymed/lookup.cfm?setid=" + setId
      : "https://open.fda.gov/apis/drug/label/",
    fetchedAt: new Date().toISOString().slice(0, 10),
  };
}

export async function fetchTopic(intent: OnlineIntent, fetchFn: FetchFn = fetch as any): Promise<OnlineAnswer> {
  const term = intent.term;
  const search = await fetchJson(fetchFn,
    "https://en.wikipedia.org/w/api.php?action=opensearch&limit=1&namespace=0&format=json&origin=*&search="
    + encodeURIComponent(term));
  const title = search?.[1]?.[0];
  if (!title) throw new Error("not found");
  const sum = await fetchJson(fetchFn,
    "https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(String(title).replace(/ /g, "_")));
  const extract = clip(sum?.extract, 900);
  if (!extract) throw new Error("not found");
  const lines = [`${clean(sum?.title) || title}${sum?.description ? " — " + clean(sum.description) : ""}`, extract];
  if (intent.kind === "implant")
    lines.push("Check parts/size and fixation plan in full source + implant company guide. Doctor final.");
  else lines.push("Check steps, indication and risks in full source. Doctor final.");
  return {
    text: lines.join("\n"), sourceName: "Wikipedia",
    sourceUrl: clean(sum?.content_urls?.desktop?.page) || "https://en.wikipedia.org/wiki/" + encodeURIComponent(String(title).replace(/ /g, "_")),
    fetchedAt: new Date().toISOString().slice(0, 10),
  };
}

export async function answerOnline(intent: OnlineIntent, fetchFn: FetchFn = fetch as any): Promise<OnlineAnswer> {
  return intent.kind === "medicine" || intent.kind === "dose"
    ? fetchMedicine(intent, fetchFn) : fetchTopic(intent, fetchFn);
}
export const ONLINE_CACHE_KEY = "ai_online_cache_v1"; // _cache_ = never backed up/synced
