// Ortho AI online medical search (1.6.96) — medicine (brand+generic),
// dosage, condition/fracture, operation, implant, anatomy, pictures.
// Online ONLY when asked; only the medical term is sent — never patient
// name/MR; weight/age used locally. ZERO Supabase space, pictures are
// remote Wikimedia URLs displayed only — never stored in Supabase/Drive,
// local cache holds text+URL only (clearable). Doctor confirm, no auto-save.
// Sources: openFDA label, RxNav spelling, Wikipedia, Wikimedia Commons.
export type OnlineKind = "medicine" | "dose" | "operation" | "implant" | "medical" | "picture";
export type OnlineIntent = {
  kind: OnlineKind; term: string; brand?: string; wantsPicture?: boolean;
  strong?: boolean; weightKg?: number; ageYears?: number;
  pictureKind?: "xray" | "clinical";
  concentrationMgPerMl?: number; strengthMg?: number;
};
export type PictureType = "X-ray" | "Diagram" | "Implant photo" | "Clinical photo" | "Medical picture";
export type MedicalPicture = {
  imageUrl: string; imageCaption: string; imageSourceUrl: string;
  imageType?: PictureType; imageDetail?: string; // what it shows, parts labelled
};
export type MedicalDiagram = { title: string; labels: string[]; note: string };
export type OnlineAnswer = {
  text: string; sourceName: string; sourceUrl: string; fetchedAt: string;
  imageUrl?: string; imageCaption?: string; imageSourceUrl?: string;
  images?: MedicalPicture[]; sources?: { name: string; url: string }[];
  pictureFailed?: boolean; diagram?: MedicalDiagram;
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
const IMPLANTS = ["dhs","dynamic hip screw","pfna","pfn","im nail","intramedullary nail","dynamic condylar screw","locking plate","dcp","dynamic compression plate","k wire","kirschner wire","external fixator","ilizarov","cannulated screw","tension band wiring","tbw","buttress plate","lcp","hip prosthesis","knee prosthesis","bone cement","pedicle screw"];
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
const APP_ONLY = /\b(operation note|pending|popup|google|backup|notification|purpose of this app|who am i|who iam|my role|designation|qr code|discharge card|low stock|how many|how much dr|kitne)\b/;

// 1.6.99 own flexible medical search layer over allowed source APIs
// only (Wikipedia, Wikimedia Commons, openFDA, RxNav). No Google or
// other search engine. Typo/synonym/abbreviation/Roman-Urdu tolerant.
const ABBREV: Record<string,string> = {
  dhs:"dynamic hip screw", dcs:"dynamic condylar screw", pfna:"proximal femoral nail antirotation", pfn:"proximal femoral nail",
  "im nail":"intramedullary nail", "im rod":"intramedullary rod",
  orif:"open reduction internal fixation", tbw:"tension band wiring",
  lcp:"locking compression plate", dcp:"dynamic compression plate",
  acl:"anterior cruciate ligament", pcl:"posterior cruciate ligament",
  thr:"total hip replacement", tkr:"total knee replacement",
  tha:"total hip arthroplasty", tka:"total knee arthroplasty",
  mcl:"medial collateral ligament", lcl:"lateral collateral ligament",
};
const ROMAN_URDU: Record<string,string> = {
  haddi:"bone", dawai:"medicine", dawa:"medicine", tasveer:"picture", tasveeren:"pictures",
  dard:"pain", ghutna:"knee", koolha:"hip", kulha:"hip", tang:"leg", bazu:"arm",
  kandha:"shoulder", kohni:"elbow", kalai:"wrist", takhna:"ankle", kamar:"back",
  tooti:"fracture", toota:"fracture", zakham:"wound", soojan:"swelling",
};
const TYPO_WORDS = ["fracture","femur","femoral","tibia","tibial","fibula","humerus","humeral","radius","radial","ulna","pelvis","pelvic","distal","proximal","plate","screw","nail","implant","operation","picture","pictures","augmentin","panadol","paracetamol","diclofenac","osteoporosis","osteomyelitis","arthritis","dislocation","ligament","meniscus","cartilage","anatomy","dosage","medicine","locking","compression","fixation","osteosynthesis","arthroplasty","replacement","external","fixator","dynamic","cannulated","prosthesis","clavicle","patella","ankle","wrist","elbow","shoulder","spine","vertebra","infection","abscess","cellulitis","internal","external","reduction","open","closed","send","show","more","please","patient","weight","dosage","usage","treatment","surgery","procedure","human","bone","joint","knee","hip","pain","fever","blood","heart","liver","kidney","brain","muscle","nerve","tendon","wound","burn","cast","splint","traction"];
function editDistance(a:string,b:string):number{
  const dp=Array.from({length:a.length+1},(_,i)=>[i,...Array(b.length).fill(0)]);
  for(let j=0;j<=b.length;j++)dp[0][j]=j;
  for(let i=1;i<=a.length;i++)for(let j=1;j<=b.length;j++)
    dp[i][j]=Math.min(dp[i-1][j]+1,dp[i][j-1]+1,dp[i-1][j-1]+(a[i-1]===b[j-1]?0:1));
  return dp[a.length][b.length];
}
export function normalizeMedicalQuery(raw:string):string{
  let q=" "+clean(raw).toLowerCase().replace(/[?.,!]/g," ").replace(/\s+/g," ")+" ";
  for(const [k,v] of Object.entries(ABBREV)) q=q.replace(new RegExp("\\b"+k.replace(/ /g,"\\s+")+"\\b","g")," "+v+" ");
  q=q.split(" ").map((w)=>{
    if(ROMAN_URDU[w]) return ROMAN_URDU[w];
    if(w.length>=5 && !TYPO_WORDS.includes(w)){
      let best="";let bd=3;
      for(const t of TYPO_WORDS){ if(t[0]!==w[0]||Math.abs(t.length-w.length)>2)continue; const d=editDistance(w,t);
        if(d<bd||(d===bd&&t.startsWith(w.slice(0,3)))){bd=d;best=t;} }
      if(best&&bd<=2) return best;
    }
    return w;
  }).join(" ");
  return clean(q);
}
export function isPictureFollowUp(raw:string):boolean{
  const q=clean(normalizeMedicalQuery(raw)).toLowerCase();
  if(/^(more|again|or dikhao|dikhao)$/.test(q)) return true;
  if(!/\b(pictures?|images?|photos?|diagrams?|x-?rays?|radiographs?)\b/.test(q)) return false;
  // Only filler + picture words: "send more xray pictures" is a
  // follow-up on the last topic, never a generic "more xray" search.
  const rest=q.replace(/\b(send|show|give|bring|me|more|please|pictures?|images?|photos?|diagrams?|x-?rays?|radiographs?|clinical|tasveer)\b/g," ").trim();
  return rest==="";
}
export function resolvePictureFollowUp(raw:string,lastTerm:string):OnlineIntent|null{
  if(!isPictureFollowUp(raw)||!clean(lastTerm)) return null;
  const q=clean(raw).toLowerCase();
  return {kind:"picture",term:clean(lastTerm).toLowerCase(),wantsPicture:true,strong:true,
    pictureKind:/\bclinical\b/.test(q)?"clinical":/\b(x-?rays?|radiographs?)\b/.test(q)?"xray":undefined};
}
const ANATOMY_SWAP: [RegExp,string][] = [
  [/\bfemur\b/g,"femoral"],[/\bfemoral\b/g,"femur"],[/\btibia\b/g,"tibial"],[/\btibial\b/g,"tibia"],
  [/\bhumerus\b/g,"humeral"],[/\bhumeral\b/g,"humerus"],[/\bradius\b/g,"radial"],[/\bulna\b/g,"ulnar"],
  [/\bpelvis\b/g,"pelvic"],[/\bfibula\b/g,"fibular"],
];
export function expandMedicalQueries(term:string,kind?:string):string[]{
  const t=clean(normalizeMedicalQuery(term)).toLowerCase()
    .replace(/\b(picture|pictures|image|images|photo|photos|diagram)\b/g," ").replace(/\s+/g," ").trim();
  const out:string[]=[]; const add=(x:string)=>{x=clean(x).toLowerCase(); if(x.length>=3&&!out.includes(x))out.push(x);};
  add(t);
  for(const [re,rep] of ANATOMY_SWAP) if(re.test(t)) add(t.replace(re,rep));
  // Implant decomposition: distal tibia plate -> best related searches.
  if(/\bplate\b/.test(t)){
    add(t.replace(/\btibia\b/g,"tibial")+" locking plate");
    add(t.replace(/\b(distal|proximal)\s+/,"")+" fracture fixation plate");
    add(t.replace(/\btibia\b/g,"tibial")+" plate osteosynthesis");
    add("orthopedic plate"); add("internal fixation"); add("locking compression plate");
    if(/\bdistal\b/.test(t)&&/\btibia|tibial\b/.test(t)) add("pilon fracture");
  }
  if(/dynamic condylar screw/.test(t)){ add("condylar screw"); add("dynamic condylar screw"); }
  if(/dynamic hip screw/.test(t)){ add("hip screw"); add("dynamic hip screw"); }
  if(/\b(screw|nail|rod|fixator|wire|pin)\b/.test(t)){ add(t+" orthopedic implant"); add("list of orthopedic implants"); add("internal fixation"); }
  if(/\bfracture\b/.test(t)){
    const bone=t.replace(/\bfracture\b/g,"").trim();
    if(bone) { add("fracture of "+bone); add(bone+" fracture treatment"); }
  }
  if(kind==="operation"){ add(t+" surgery"); add(t+" procedure"); }
  if(kind==="implant") add(t+" orthopedic implant");
  // word-order variant
  const words=t.split(" "); if(words.length>2) add([...words].reverse().join(" "));
  return out.slice(0,8);
}

export function parseOnlineIntent(raw: string): OnlineIntent | null {
  const q = " " + normalizeMedicalQuery(raw).toLowerCase().replace(/[?.,!]/g, " ").replace(/\s+/g, " ") + " ";
  if (APP_ONLY.test(q)) return null;
  const nums = numbers(q);
  const wantsPicture = /\b(picture|pictures|image|images|photo|photos|diagram|xray|x-ray|radiograph)\b/.test(q);
  const pictureKind = /\bclinical\b/.test(q) ? "clinical" as const
    : /\b(xray|x-ray|radiograph)\b/.test(q) ? "xray" as const : undefined;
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
    return { kind: "implant", term: name, wantsPicture, pictureKind, strong: true, ...nums };
  for (const name of OPERATIONS) if (q.includes(name))
    return { kind: "operation", term: name, wantsPicture, strong: true, ...nums };
  if (/\b(implant|plate|screw|nail|rod|fixator|prosthesis|wire|pin)\b/.test(q)) {
    const t = clean(q).replace(/\b(picture|pictures|image|images|photo|photos|diagram|show|send|me|please)\b/g, " ").replace(/\s+/g, " ").trim();
    if (t.length >= 2) return { kind: "implant", term: t, wantsPicture, pictureKind, strong: true, ...nums };
  }
  if (/\b(operation|surgery|procedure)\b/.test(q)) { const t = stripAsk(q); if (t.length >= 3) return { kind: "operation", term: t, wantsPicture, strong: true, ...nums }; }
  const term = stripAsk(q);
  if (term.length < 3) return null;
  if (wantsPicture) return { kind: "picture", term, wantsPicture: true, pictureKind, strong: true, ...nums };
  if (MEDICAL_WORDS.test(q)) return { kind: "medical", term, wantsPicture, pictureKind, strong: true, ...nums };
  if (/^\s*(what is|whats|tell me about|info about|about)\b/.test(q))
    return { kind: "medical", term, wantsPicture, pictureKind, strong: true, ...nums };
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
  lines.push("Check allergy/kidney/liver/pregnancy. Doctor confirm dose.");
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
      lines.push("Fixed adult dose (not mg/kg). Doctor confirm dose.");
    } else if (rule && intent.weightKg) {
      lines.push(calculateDose(rule, intent.weightKg, intent));
    } else if (rule && !intent.weightKg) {
      lines.push(`Label dose: ${rule.lowMgKg}–${rule.highMgKg} mg/kg${rule.perDay ? "/day" : ""}. Tell weight, e.g. “${intent.brand || term} dose 20 kg”.`);
    } else if (adult) {
      lines.push("Dose (label): " + adult);
      lines.push("Weight dose not clear — no guess. Doctor confirm dose.");
    } else {
      lines.push("⚠ Dose not clear — not calculated. Doctor confirm dose.");
    }
  } else {
    const d = adultDose(dosage) || shortSection(dosage, /recommended|adults|children|every/i, 260);
    if (d) lines.push("Dose: " + d);
  }
  const warnRaw = firstText(label.boxed_warning) || firstText(label.contraindications) || firstText(label.warnings_and_cautions || label.warnings);
  if (warnRaw) lines.push("Warning: " + shortSection(warnRaw, /hypersensitiv|allerg|renal|hepatic|liver|pregnan|bleed/i, 210));
  if (!/Doctor confirm/.test(lines.join(" "))) lines.push("Doctor confirm dose.");
  const setId = clean(label.set_id);
  const ans: OnlineAnswer = {
    text: lines.join("\n"), sourceName: "openFDA label",
    sourceUrl: setId ? "https://dailymed.nlm.nih.gov/dailymed/lookup.cfm?setid=" + setId : "https://open.fda.gov/apis/drug/label/",
    fetchedAt: new Date().toISOString().slice(0, 10),
  };
  if (intent.wantsPicture) {
    const imgs = await fetchMedicalPictures(term, fetchFn, [], { pictureKind: intent.pictureKind }).catch(() => [] as MedicalPicture[]);
    if (imgs.length) { ans.images = imgs; Object.assign(ans, imgs[0]); }
    else { ans.pictureFailed = true; ans.diagram = diagramFor(term); }
  }
  return ans;
}
// 1.6.99 pictures: root causes on phone were (1) Commons query
// "femur fracture x-ray" returns 0 files, (2) thumbnail host is now
// thumb.wikimedia.org and old code only accepted upload.wikimedia.org,
// so every picture was rejected. Fix: term variations, both hosts,
// Wikipedia pageimages, Commons filetype:bitmap, category, Openverse
// fallback, verified direct fallbacks. Remote URL only — never
// stored in Supabase/Drive; local cache text+URL only.
const stripUtm = (u: string) => clean(u).split("?")[0];
export const isWikimediaImageUrl = (u: any) =>
  /^https:\/\/(upload|thumb)\.wikimedia\.org\//.test(clean(u));
const pic = (imageUrl: string, imageCaption: string, imageSourceUrl: string): MedicalPicture =>
  ({ imageUrl: stripUtm(imageUrl), imageCaption: clip(imageCaption, 110), imageSourceUrl: clean(imageSourceUrl) });
// Verified live 2026-12-27 from VM: HEAD 200 image/* for every URL.
export const VERIFIED_PICTURES: Record<string, MedicalPicture[]> = {
  "femur fracture": [
    pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cd/Medical_X-Ray_imaging_IYN05_nevit.jpg/960px-Medical_X-Ray_imaging_IYN05_nevit.jpg", "Femoral fracture X-ray", "https://en.wikipedia.org/wiki/Femoral_fracture"),
    pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b9/Thigh_bone_fracture_-_Fracture_of_femur_1_--_Smart-Servier.png/960px-Thigh_bone_fracture_-_Fracture_of_femur_1_--_Smart-Servier.png", "Fracture of femur diagram", "https://commons.wikimedia.org/wiki/File:Thigh_bone_fracture_-_Fracture_of_femur_1_--_Smart-Servier.png"),
    pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/d/db/Thigh_bone_fracture_-_Fracture_of_femur_2_--_Smart-Servier.png/960px-Thigh_bone_fracture_-_Fracture_of_femur_2_--_Smart-Servier.png", "Fracture of femur diagram 2", "https://commons.wikimedia.org/wiki/File:Thigh_bone_fracture_-_Fracture_of_femur_2_--_Smart-Servier.png"),
  ],
  "hip fracture": [pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/1/11/Cdm_hip_fracture_343.jpg/960px-Cdm_hip_fracture_343.jpg", "Hip fracture", "https://en.wikipedia.org/wiki/Hip_fracture")],
  "tibia fracture": [pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/5/58/Tibia_%28Shinbone%29_Shaft_Fracture.JPG/960px-Tibia_%28Shinbone%29_Shaft_Fracture.JPG", "Tibia shaft fracture", "https://en.wikipedia.org/wiki/Tibia_shaft_fracture")],
  "humerus fracture": [pic("https://upload.wikimedia.org/wikipedia/commons/f/f5/Communitive_midshaft_humeral_fracture_callus.jpg", "Humeral fracture", "https://en.wikipedia.org/wiki/Humerus_fracture")],
  "distal radius fracture": [pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e3/Collesfracture.jpg/960px-Collesfracture.jpg", "Distal radius fracture", "https://en.wikipedia.org/wiki/Distal_radius_fracture")],
  "ankle fracture": [pic("https://upload.wikimedia.org/wikipedia/commons/e/eb/Bimalleolar_fracture_legend.jpg", "Ankle fracture", "https://en.wikipedia.org/wiki/Ankle_fracture")],
  "clavicle fracture": [pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/8/85/Clavicle_Fracture_Left.jpg/960px-Clavicle_Fracture_Left.jpg", "Clavicle fracture", "https://en.wikipedia.org/wiki/Clavicle_fracture")],
  "patella fracture": [pic("https://upload.wikimedia.org/wikipedia/commons/a/a0/Fracpetella.PNG", "Patella fracture", "https://en.wikipedia.org/wiki/Patella_fracture")],
  "dynamic hip screw": [pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/2/2b/Cdm_hip_hardware_369.jpg/960px-Cdm_hip_hardware_369.jpg", "Dynamic hip screw hardware", "https://en.wikipedia.org/wiki/Dynamic_hip_screw")],
  "total knee replacement": [pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/1/1f/Knee_Replacement.png/960px-Knee_Replacement.png", "Knee replacement", "https://en.wikipedia.org/wiki/Knee_replacement")],
  "total hip replacement": [pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/9/9c/X-ray_of_pelvis_with_total_arthroplasty.jpg/960px-X-ray_of_pelvis_with_total_arthroplasty.jpg", "Total hip arthroplasty X-ray", "https://en.wikipedia.org/wiki/Hip_replacement")],
  "external fixator": [pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/3/3a/Ilizarov_Apparatus_External_Fixator.JPG/960px-Ilizarov_Apparatus_External_Fixator.JPG", "External fixator", "https://en.wikipedia.org/wiki/External_fixation")],
  "osteoporosis": [pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/f/fe/OsteoCutout.png/960px-OsteoCutout.png", "Osteoporosis bone", "https://en.wikipedia.org/wiki/Osteoporosis")],
  "osteomyelitis": [pic("https://upload.wikimedia.org/wikipedia/commons/9/9b/OsteomylitisMark.png", "Osteomyelitis", "https://en.wikipedia.org/wiki/Osteomyelitis")],
  "distal tibia plate": [
    pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/6/68/Growing_to_meet_your_needs%2C_Langley_Orthopedics_is_bad_to_the_bone_130205-F-JC454-199.jpg/330px-Growing_to_meet_your_needs%2C_Langley_Orthopedics_is_bad_to_the_bone_130205-F-JC454-199.jpg", "Orthopedic plate fixation", "https://en.wikipedia.org/wiki/Orthopedic_plate"),
    pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/9/95/Pilon_fracture_xray.jpg/330px-Pilon_fracture_xray.jpg", "Pilon fracture (distal tibia) X-ray", "https://en.wikipedia.org/wiki/Pilon_fracture"),
  ],
};
VERIFIED_PICTURES["femoral fracture"] = VERIFIED_PICTURES["femur fracture"];
VERIFIED_PICTURES["tibial fracture"] = VERIFIED_PICTURES["tibia fracture"];
VERIFIED_PICTURES["distal tibial plate"] = VERIFIED_PICTURES["distal tibia plate"];
VERIFIED_PICTURES["dhs"] = VERIFIED_PICTURES["dynamic hip screw"];
VERIFIED_PICTURES["dynamic condylar screw"] = [
  pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/8/8d/Dynamic_condylar_screw.jpg/960px-Dynamic_condylar_screw.jpg", "Dynamic condylar screw (DCS) plate", "https://commons.wikimedia.org/wiki/File:Dynamic_condylar_screw.jpg"),
];
VERIFIED_PICTURES["dcs"] = VERIFIED_PICTURES["dynamic condylar screw"];
VERIFIED_PICTURES["dynamic condylar screw plate"] = VERIFIED_PICTURES["dynamic condylar screw"];
// 1.7.6 DCP blank-white fix: verified DCP picture first (fetched
// HTTP 200 image 2026-12-28), never a blank/white search result.
VERIFIED_PICTURES["dynamic compression plate"] = [
  pic("https://thumb.wikimedia.org/wikipedia/commons/thumb/1/1a/Dynamic_compression_plate.jpg/960px-Dynamic_compression_plate.jpg", "Dynamic compression plate (DCP)", "https://en.wikipedia.org/wiki/Dynamic_compression_plate"),
];
VERIFIED_PICTURES["dcp"] = VERIFIED_PICTURES["dynamic compression plate"];
VERIFIED_PICTURES["dcp plate"] = VERIFIED_PICTURES["dynamic compression plate"];
VERIFIED_PICTURES["compression plate"] = VERIFIED_PICTURES["dynamic compression plate"];
function verifiedPictures(term: string): MedicalPicture[] {
  const t = clean(normalizeMedicalQuery(term)).toLowerCase();
  if (VERIFIED_PICTURES[t]) return VERIFIED_PICTURES[t];
  for (const k of Object.keys(VERIFIED_PICTURES)) if (t.includes(k) || k.includes(t)) return VERIFIED_PICTURES[k];
  return [];
}
// 1.7.0 strict medical relevance: wrong pictures are worse than no
// picture. Title/description/category must match the medical query
// AND carry a medical marker; non-medical lookalikes are blacklisted
// (NASA galaxy for "xray", car number plate / picnic plates for
// "DCS plate", bloody snow injury photos for "femur fracture").
const PICTURE_BLACKLIST = /\b(nasa|galaxy|nebula|telescope|chandra|webb|space|astronomy|car|license plate|number plate|plate makers|picnic|food|dinner|snow|blood|bloody|president|limo|washington|figment|logo|map|flag|icon|portrait|arthropod|epiphyseal|biomechanics|simulation|\bcad\b|\bfem\b|happy .*patient|dodo|extinct|dinosaur|fossil|paleontology|anoplosaurus|birds plate)\b/;
const MEDICAL_MARKER = /\b(femur|femoral|tibia|tibial|fibula|humerus|humeral|radius|radial|ulna|ulnar|pelvis|pelvic|clavicle|patella|ankle|wrist|elbow|shoulder|knee|hip|spine|vertebra|bone|joint|fracture|dislocation|radiograph|x-?ray|diagram|anatomy|illustration|orthopedic|orthopaedic|implant|fixation|osteosynthesis|arthroplasty|prosthesis|screw|nail|rod|fixator|ligament|tendon|meniscus|cartilage|muscle|nerve|arthritis|osteoporosis|osteomyelitis|surgery|surgical|condylar|locking|compression|plate fixation)\b/;
const WORD_SYNONYMS: Record<string,string[]> = {
  femur:["femur","femoral","thigh bone"], femoral:["femoral","femur","thigh bone"],
  tibia:["tibia","tibial","shinbone"], tibial:["tibial","tibia","shinbone"],
  humerus:["humerus","humeral"], humeral:["humeral","humerus"],
  radius:["radius","radial"], ulna:["ulna","ulnar"], pelvis:["pelvis","pelvic"],
  fibula:["fibula","fibular"], xray:["x-ray","xray","radiograph"],
  "x-ray":["x-ray","xray","radiograph"], radiograph:["radiograph","x-ray","xray"],
};
export function pictureRelevance(term: string, titleText: string,
  opts: { pictureKind?: "xray" | "clinical" } = {}, metaText = ""): number {
  const title = clean(titleText).toLowerCase().replace(/_/g, " ");
  const meta = clean(metaText).toLowerCase().replace(/_/g, " ");
  const clinical = opts.pictureKind === "clinical" || /\b(open fracture|clinical)\b/.test(term.toLowerCase());
  if (PICTURE_BLACKLIST.test(title) || PICTURE_BLACKLIST.test(meta)) return -100;
  if (!clinical && /\b(open|wound|injury|patient)\b/.test(title)
      && !/radiograph|x-?ray|diagram/.test(title)) return -100;
  if (!MEDICAL_MARKER.test(title) && !MEDICAL_MARKER.test(meta)) return -100;
  const words = clean(normalizeMedicalQuery(term)).toLowerCase()
    .replace(/\b(picture|pictures|image|images|photo|photos|diagram|show|send|more|please)\b/g, " ")
    .split(/\s+/).filter((w) => w.length > 2);
  let score = 0; let matched = 0;
  for (const w of words) {
    const variants = WORD_SYNONYMS[w] || [w];
    if (variants.some((v) => title.includes(v))) { score += 3; matched++; }
  }
  if (!matched) return -100;
  // A lone generic word ("plate") is not medical relevance.
  const specific = words.filter((w) => !/^(plate|screw|nail|rod|pin|wire|bone|joint|picture)$/.test(w));
  if (specific.length && !specific.some((w) => (WORD_SYNONYMS[w] || [w]).some((v) => title.includes(v))))
    return -100;
  if (/radiograph|x-?ray/.test(title)) score += 3;
  if (/diagram|illustration|anatomy/.test(title)) score += 2;
  if (opts.pictureKind === "xray")
    score += /radiograph|x-?ray/.test(title) ? 4 : /diagram|illustration/.test(title) ? 1 : -3;
  return score;
}
export const PICTURE_MIN_SCORE = 6;

// 1.7.1 accurate picture details: type label + what it shows with
// anatomy/implant parts named, so gallery/viewer caption is exact.
export function pictureType(caption: string, term = ""): PictureType {
  const c = (caption + " " + term).toLowerCase();
  if (/diagram|illustration|smart-servier|drawing|schematic/.test(caption.toLowerCase())) return "Diagram";
  if (/x-?ray|radiograph/.test(c)) return "X-ray";
  if (/plate|screw|nail|fixator|prosthesis|implant|hardware|arthroplasty/.test(c)
      && !/fracture/.test(caption.toLowerCase())) return "Implant photo";
  if (/clinical|open fracture|wound/.test(c)) return "Clinical photo";
  if (/fracture|bone|joint/.test(c)) return "X-ray";
  return "Medical picture";
}
const PART_LABELS: [RegExp, string][] = [
  [/femur|femoral|thigh bone/, "femur (thigh bone)"], [/tibia|tibial|shinbone/, "tibia (shin bone)"],
  [/fibula|fibular/, "fibula"], [/humerus|humeral/, "humerus (arm bone)"],
  [/radius|radial/, "radius"], [/ulna|ulnar/, "ulna"], [/clavicle/, "clavicle (collar bone)"],
  [/patella/, "patella (knee cap)"], [/pelvis|pelvic|hip/, "pelvis / hip joint"],
  [/ankle|malleol/, "ankle joint"], [/knee/, "knee joint"], [/shoulder/, "shoulder joint"],
  [/wrist|colles/, "wrist"], [/spine|vertebra/, "spine vertebra"],
  [/condylar screw|dcs/, "condylar screw + side plate (DCS)"],
  [/hip screw|dhs/, "lag screw + side plate (DHS)"],
  [/plate/, "plate"], [/screw/, "screws"], [/nail|rod/, "intramedullary nail/rod"],
  [/fixator|ilizarov/, "external fixator frame + pins"],
  [/arthroplasty|replacement|prosthesis/, "prosthesis (replacement joint parts)"],
  [/fracture/, "fracture line / broken bone ends"],
  [/osteoporosis/, "thin porous bone"], [/osteomyelitis/, "infected bone area"],
];
export function pictureDetail(term: string, caption: string): string {
  const c = (term + " " + caption).toLowerCase();
  const parts = [...new Set(PART_LABELS.filter(([re]) => re.test(c)).map(([, l]) => l))].slice(0, 4);
  return parts.length ? "Shows: " + parts.join(", ") : "Shows: " + clip(caption, 80);
}
export function enrichPicture(term: string, p: MedicalPicture): MedicalPicture {
  const type = pictureType(p.imageCaption, term);
  return { ...p, imageType: type, imageDetail: pictureDetail(term, p.imageCaption),
    imageCaption: clip(p.imageCaption, 110) };
}
// In-app labelled diagram ONLY when no suitable real picture exists.
// Never a fake X-ray/photo — labelled clearly everywhere it shows.
export function diagramFor(term: string): MedicalDiagram {
  const t = clean(normalizeMedicalQuery(term)).toLowerCase();
  const parts = [...new Set(PART_LABELS.filter(([re]) => re.test(t)).map(([, l]) => l))];
  const labels = parts.length ? parts : [titleCase(t) || "Bone / joint"];
  if (/fracture/.test(t) && !labels.some((l) => /fracture/.test(l))) labels.push("fracture line");
  if (/plate/.test(t) && !labels.some((l) => /plate/.test(l))) labels.push("plate", "screws");
  return { title: titleCase(t) + " — labelled diagram", labels: labels.slice(0, 5),
    note: "Diagram only — not a real X-ray." };
}
// Structured best answer sections from source sentences (easy English).
export function structuredSections(kind: string, extract: string): string[] {
  const ss = sentences(extract);
  const pick = (re: RegExp, n = 2) => ss.filter((x) => re.test(x)).slice(0, n).join(" ");
  const lines: string[] = [];
  const what = clip(ss.slice(0, 2).join(" ") || extract, 400);
  if (what) lines.push("What: " + what);
  const cause = pick(/caused by|cause|due to|result of|trauma|fall|injury|infection|wear/i);
  if (cause && !what.includes(cause.slice(0, 40))) lines.push("Cause: " + clip(cause, 260));
  const signs = pick(/pain|swelling|symptom|sign|deform|unable|stiffness|fever|tenderness/i);
  if (signs && !what.includes(signs.slice(0, 40))) lines.push("Signs: " + clip(signs, 260));
  const treat = pick(/treatment|treated|surgery|surgical|fixation|reduction|cast|splint|physiotherapy|antibiotic|management/i);
  if (treat) lines.push("Treatment options: " + clip(treat, 300));
  if (kind === "implant") lines.push("Check size + side (L/R).");
  if (kind === "operation") lines.push("Check indication + risks in source.");
  lines.push("⚠ General info — doctor confirm.");
  return lines;
}

function scorePicture(term: string, title: string, opts?: { pictureKind?: "xray" | "clinical" }): number {
  return pictureRelevance(term, title, opts);
}
type PicOpts = { pictureKind?: "xray" | "clinical" };
async function commonsSearch(query: string, fetchFn: FetchFn, term = query, opts?: PicOpts): Promise<MedicalPicture[]> {
  const url = "https://commons.wikimedia.org/w/api.php?action=query&format=json&formatversion=2&origin=*"
    + "&generator=search&gsrnamespace=6&gsrlimit=10&gsrsearch=" + encodeURIComponent(query)
    + "&prop=imageinfo&iiprop=url%7Cmime%7Cextmetadata&iiurlwidth=960";
  const data = await fetchJsonRetry(fetchFn, url, 12000);
  return (data?.query?.pages || []).map((p: any) => {
    const info = p?.imageinfo?.[0] || {};
    const title = clean(p?.title).replace(/^File:/i, "");
    if (!/^image\/(jpeg|png)$/.test(info.mime || "")) return null;
    const u = stripUtm(info.thumburl || info.url || "");
    if (!isWikimediaImageUrl(u)) return null;
    const meta = clean((info.extmetadata?.Categories?.value || "") + " "
      + String(info.extmetadata?.ImageDescription?.value || "").replace(/<[^>]+>/g, " "));
    return { ...pic(u, title.replace(/\.(jpe?g|png)$/i, "").replace(/_/g, " "),
      clean(info.descriptionurl) || "https://commons.wikimedia.org/wiki/" + encodeURIComponent("File:" + title.replace(/ /g, "_"))),
      _s: pictureRelevance(term, title, opts, meta) };
  }).filter(Boolean);
}
async function commonsCategory(term: string, fetchFn: FetchFn, opts?: PicOpts): Promise<MedicalPicture[]> {
  const cats = [titleCase(term) + "s", titleCase(term.replace(/\bfemur\b/g, "femoral")) + "s"];
  const all: any[] = [];
  for (const cat of [...new Set(cats)]) {
    try {
      const url = "https://commons.wikimedia.org/w/api.php?action=query&format=json&formatversion=2&origin=*"
        + "&generator=categorymembers&gcmtitle=" + encodeURIComponent("Category:" + cat)
        + "&gcmtype=file&gcmlimit=10&prop=imageinfo&iiprop=url%7Cmime&iiurlwidth=960";
      const data = await fetchJson(fetchFn, url, 9000);
      for (const p of data?.query?.pages || []) {
        const info = p?.imageinfo?.[0] || {}; const title = clean(p?.title).replace(/^File:/i, "");
        const u = stripUtm(info.thumburl || info.url || "");
        if (/^image\/(jpeg|png)$/.test(info.mime || "") && isWikimediaImageUrl(u))
          all.push({ ...pic(u, title.replace(/\.(jpe?g|png)$/i, "").replace(/_/g, " "), clean(info.descriptionurl)), _s: scorePicture(term, title, opts) });
      }
    } catch {}
  }
  return all;
}
async function wikipediaPageImages(titles: string[], fetchFn: FetchFn, term = "", opts?: PicOpts): Promise<MedicalPicture[]> {
  if (!titles.length) return [];
  const url = "https://en.wikipedia.org/w/api.php?action=query&format=json&formatversion=2&origin=*&redirects=1"
    + "&titles=" + encodeURIComponent(titles.slice(0, 6).join("|"))
    + "&prop=pageimages&piprop=thumbnail%7Coriginal%7Cname&pithumbsize=960";
  const data = await fetchJsonRetry(fetchFn, url, 12000);
  return (data?.query?.pages || []).map((p: any) => {
    const u = stripUtm(p?.thumbnail?.source || p?.original?.source || "");
    if (!isWikimediaImageUrl(u)) return null;
    const rel = term ? pictureRelevance(term, clean(p?.title) + " " + clean(p?.pageimage), opts) : 6;
    if (rel < PICTURE_MIN_SCORE) return null;
    return { ...pic(u, clean(p?.title), "https://en.wikipedia.org/wiki/" + encodeURIComponent(clean(p?.title).replace(/ /g, "_"))), _s: rel + 5 };
  }).filter(Boolean);
}
async function openversePictures(term: string, fetchFn: FetchFn, opts?: PicOpts): Promise<MedicalPicture[]> {
  const data = await fetchJson(fetchFn,
    "https://api.openverse.org/v1/images/?page_size=6&q=" + encodeURIComponent(term), 9000);
  return (data?.results || []).map((r: any) => {
    const u = clean(r?.url);
    if (!/^https:\/\//.test(u) || !/\.(jpe?g|png)(\?|$)/i.test(u)) return null;
    return { ...pic(u, clean(r?.title) || term, clean(r?.foreign_landing_url) || u), _s: scorePicture(term, clean(r?.title), opts) };
  }).filter(Boolean);
}
export async function fetchMedicalPictures(term: string, fetchFn: FetchFn = fetch as any,
  articleTitles: string[] = [], opts?: PicOpts): Promise<MedicalPicture[]> {
  const queries = expandMedicalQueries(term).slice(0, 4);
  const guesses = [...new Set([...articleTitles, titleCase(queries[0] || term),
    ...(/\bplate\b/.test(term) ? ["Orthopedic plate"] : []),
    ...(/femur fracture/.test(term) ? ["Femoral fracture"] : [])])].filter(Boolean);
  const jobs = [
    wikipediaPageImages(guesses, fetchFn, term, opts),
    ...queries.map((q) => commonsSearch(q, fetchFn, term, opts)),
    ...queries.slice(0, 2).map((q) => commonsSearch(q + " filetype:bitmap", fetchFn, term, opts)),
    commonsCategory(term, fetchFn, opts),
  ];
  const settled = await Promise.allSettled(jobs);
  let all: any[] = [];
  for (const r of settled) if (r.status === "fulfilled") all.push(...r.value);
  if (!all.length) {
    try { all = await openversePictures(term, fetchFn, opts); } catch {}
  }
  // Verified direct fallback always merged (image CDN separate from
  // API): guarantees femur/distal-tibia-plate pictures even if every
  // search API is busy on slow LTE.
  // Verified curated medical pictures rank first, always.
  all.push(...verifiedPictures(term).map((v, i) => ({ ...v, _s: 30 - i })));
  // Accuracy ranking: exact term phrase first; asked X-ray -> real
  // X-ray before diagram; implant -> hardware photo/X-ray first.
  const termLow = clean(normalizeMedicalQuery(term)).toLowerCase();
  for (const x of all) {
    const cap = clean(x.imageCaption).toLowerCase();
    if (termLow && cap.includes(termLow)) x._s = (x._s || 0) + 8;
    const ty = pictureType(x.imageCaption, term);
    if (opts?.pictureKind === "xray") x._s = (x._s || 0) + (ty === "X-ray" ? 6 : ty === "Diagram" ? -4 : 0);
    if (/plate|screw|nail|implant|fixator/.test(termLow))
      x._s = (x._s || 0) + (ty === "Implant photo" || ty === "X-ray" ? 4 : ty === "Diagram" ? -2 : 0);
    if (cap.length < 8) x._s = (x._s || 0) - 3; // vague caption = less accurate
  }
  const seen = new Set<string>(); const seenCap = new Set<string>(); const out: MedicalPicture[] = [];
  for (const x of all.sort((a, b) => (b._s || 0) - (a._s || 0))) {
    const key = x.imageUrl.replace(/\/\d+px-/, "/");
    // Fewer correct pictures beat 4 wrong ones: strict threshold.
    const capKey = clean(x.imageCaption).toLowerCase();
    if (seen.has(key) || seenCap.has(capKey) || (x._s ?? 0) < PICTURE_MIN_SCORE) continue;
    seen.add(key); seenCap.add(capKey);
    out.push(enrichPicture(term, { imageUrl: x.imageUrl, imageCaption: x.imageCaption, imageSourceUrl: x.imageSourceUrl }));
    if (out.length >= 4) break;
  }
  return out;
}
export async function fetchCommonsImage(term: string, fetchFn: FetchFn = fetch as any):
  Promise<MedicalPicture | null> {
  const imgs = await fetchMedicalPictures(term, fetchFn);
  return imgs[0] || null;
}
type WikiCandidate = { title: string; description: string; extract: string; url: string; score: number; thumb?: string };
function scoreCandidate(term: string, kind: string, title: string, extract: string): number {
  const t = term.toLowerCase(); const words = t.split(/\s+/).filter((w) => w.length > 2);
  const lt = title.toLowerCase(); const le = extract.toLowerCase();
  let s = 0;
  if (lt === t) s += 30; if (lt.includes(t) || t.includes(lt)) s += 18;
  for (const w of words) {
    const stem = w.slice(0, Math.min(5, w.length));
    if (lt.includes(w) || lt.includes(stem)) s += 6;
    if (le.includes(w) || le.includes(stem)) s += 1.5;
  }
  if (/femoral fracture|tibial fracture|humeral fracture/.test(lt) && /fracture/.test(t)) s += 8;
  if (kind === "implant" && /plate|screw|nail|implant|fixation|prosthesis|rod/.test(lt)) s += 10;
  if (kind === "implant" && /orthopedic plate|internal fixation|orthopedic implant/.test(lt)) s += 14;
  if (kind === "operation" && /surgery|replacement|arthroplasty|fixation|reduction|procedure/.test(lt + " " + le.slice(0, 200))) s += 6;
  if (/epiphyseal|arthropod|human leg|list of|index of|disambiguation|plate \(|coupling|locking pliers/.test(lt)) s -= 25;
  if (/fracture/.test(t) && !/fracture/.test(lt)) s -= 12;
  if (/plate|screw|nail/.test(t) && !/plate|screw|nail|fixation|implant/.test(lt)) s -= 12;
  if (!extract || extract.length < 60) s -= 10;
  return s;
}
async function wikipediaCandidates(intent: OnlineIntent, fetchFn: FetchFn): Promise<WikiCandidate[]> {
  const queries = expandMedicalQueries(intent.term, intent.kind);
  const jobs = queries.slice(0, 6).map(async (q) => {
    const url = "https://en.wikipedia.org/w/api.php?action=query&format=json&formatversion=2&origin=*"
      + "&generator=search&gsrlimit=5&gsrsearch=" + encodeURIComponent(q)
      + "&prop=extracts%7Cpageimages%7Cdescription&exintro=1&explaintext=1&pithumbsize=960";
    const data = await fetchJsonRetry(fetchFn, url, 9000);
    return (data?.query?.pages || []) as any[];
  });
  // Direct title guesses in parallel too.
  const guesses = [titleCase(intent.term),
    ...(/femur fracture/.test(intent.term) ? ["Femoral fracture"] : []),
    ...(/tibia fracture/.test(intent.term) ? ["Tibia shaft fracture"] : []),
    ...(/\bplate\b/.test(intent.term) ? ["Orthopedic plate", "Internal fixation"] : [])];
  const direct = guesses.map(async (g) => {
    const d = await fetchJsonRetry(fetchFn,
      "https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(g.replace(/ /g, "_")), 9000);
    return [{ title: d?.title, description: d?.description, extract: d?.extract, thumbnail: d?.thumbnail }];
  });
  const settled = await Promise.allSettled([...jobs, ...direct]);
  const byTitle = new Map<string, WikiCandidate>();
  let anyOk = false; let sawOffline = false;
  for (const r of settled) if (r.status === "rejected" && r.reason?.code === "offline") sawOffline = true;
  for (const r of settled) {
    if (r.status !== "fulfilled") continue;
    anyOk = true;
    for (const p of r.value) {
      const title = clean(p?.title); const extract = clean(p?.extract);
      if (!title || !extract) continue;
      const cand: WikiCandidate = {
        title, description: clean(p?.description), extract,
        url: "https://en.wikipedia.org/wiki/" + encodeURIComponent(title.replace(/ /g, "_")),
        score: scoreCandidate(intent.term, intent.kind, title, extract),
        thumb: stripUtm(p?.thumbnail?.source || ""),
      };
      const old = byTitle.get(title.toLowerCase());
      if (!old || cand.score > old.score) byTitle.set(title.toLowerCase(), cand);
    }
  }
  if (!anyOk) throw new OnlineError(sawOffline ? "offline" : "source", sawOffline ? "offline" : "wikipedia busy");
  return [...byTitle.values()].sort((a, b) => b.score - a.score);
}
export async function fetchTopic(intent: OnlineIntent, fetchFn: FetchFn = fetch as any,
  opts: { onText?: (a: OnlineAnswer) => void } = {}): Promise<OnlineAnswer> {
  const term = intent.term;
  // Pictures + text multi-source in parallel; text shown first,
  // gallery updates the same answer when ready.
  const imgP = fetchMedicalPictures(term, fetchFn, [], { pictureKind: intent.pictureKind }).catch(() => [] as MedicalPicture[]);
  let candidates: WikiCandidate[] = [];
  let textError: any = null;
  try { candidates = await wikipediaCandidates(intent, fetchFn); }
  catch (e: any) { textError = e; }
  const best = candidates[0];
  if (!best) {
    const imgs = await imgP;
    if (imgs.length) {
      return {
        text: titleCase(term) + " — picture below." + (textError?.code === "offline" ? "\nNo internet — picture may not load." : ""),
        sourceName: "Wikimedia", sourceUrl: imgs[0].imageSourceUrl,
        fetchedAt: new Date().toISOString().slice(0, 10),
        images: imgs, ...imgs[0],
        sources: [{ name: "Wikimedia Commons", url: imgs[0].imageSourceUrl }],
      };
    }
    throw textError || new OnlineError("notfound", "topic not found");
  }
  const closest = best.score < 12;
  const lines = [`${best.title}${best.description ? " — " + best.description : ""}`];
  if (closest) lines.push(`Closest match: “${term}”`);
  lines.push(...structuredSections(intent.kind, best.extract));
  const sources = candidates.slice(0, 1).map((c) => ({ name: "Wikipedia: " + c.title, url: c.url }));
  const ans: OnlineAnswer = {
    text: lines.join("\n"), sourceName: "Wikipedia", sourceUrl: best.url,
    fetchedAt: new Date().toISOString().slice(0, 10), sources,
  };
  if (opts.onText && intent.wantsPicture) {
    opts.onText({ ...ans, text: ans.text + "\nLoading pictures…" });
  }
  let imgs = await imgP;
  if (!imgs.length && isWikimediaImageUrl(best.thumb || "")
      && pictureRelevance(term, best.title, { pictureKind: intent.pictureKind }) >= PICTURE_MIN_SCORE) {
    imgs = [pic(best.thumb!, best.title, best.url)];
  }
  if (imgs.length) { ans.images = imgs; Object.assign(ans, imgs[0]); }
  else if (intent.wantsPicture) {
    ans.pictureFailed = true;
    ans.diagram = diagramFor(term);
    ans.text += "\nNo real picture found — diagram below. Tap Retry.";
  }
  return ans;
}
export async function answerOnline(intent: OnlineIntent, fetchFn: FetchFn = fetch as any,
  opts: { onText?: (a: OnlineAnswer) => void } = {}): Promise<OnlineAnswer> {
  if (intent.kind === "medicine" || intent.kind === "dose") {
    const a = await fetchMedicine(intent, fetchFn);
    return a;
  }
  return fetchTopic(intent, fetchFn, opts);
}
export const ONLINE_CACHE_KEY = "ai_online_cache_v1";
