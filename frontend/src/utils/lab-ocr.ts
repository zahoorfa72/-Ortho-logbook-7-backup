import { recognizeText } from "@/src/utils/ocr";
import { Image } from "react-native";
import * as ImageManipulator from "expo-image-manipulator";
import * as FileSystem from "expo-file-system/legacy";

export type LabTestDefinition = { id: string; name: string; maleMin: string; maleMax: string; femaleMin: string; femaleMax: string; unit: string; aliases?: string };

export type ParsedLabRow = {
  test: string;
  result: string;
  unit: string;
  reference: string;
  severity: "WARNING" | "ALERT" | "";
  sourceLine: string;
};

const TEST_ALIASES = [
  "complete blood count", "fasting blood sugar", "random blood sugar", "blood urea nitrogen",
  "alkaline phosphatase", "urine routine", "urinalysis", "haemoglobin", "hemoglobin",
  "hematocrit", "haematocrit", "platelet count", "platelets", "creatinine",
  "triglycerides", "total cholesterol", "cholesterol", "total bilirubin", "direct bilirubin",
  "indirect bilirubin", "bilirubin", "electrolytes", "uric acid", "neutrophils",
  "lymphocytes", "eosinophils", "monocytes", "basophils", "hba1c", "hbsag",
  "hcv antibody", "glucose", "urea", "calcium", "potassium", "sodium", "chloride",
  "mcv", "mch", "mchc", "mpv", "rdw-cv", "rdw-sd", "rdw", "esr", "crp", "tsh",
  "sgpt", "sgot", "alt", "ast", "fbs", "rbs", "hgb", "hct", "wbc", "rbc",
  "ggt", "gamma gt", "albumin", "total protein", "globulin", "ferritin", "iron",
  "vitamin d", "vitamin b12", "magnesium", "phosphate", "prothrombin time", "aptt",
  "inr", "d dimer", "troponin", "hiv", "t3", "t4", "hb", "alp", "bun", "uc",
].sort((a, b) => b.length - a.length);

const META_LINE = /\b(?:patient\s*(?:name|id|no|number)|mr\s*(?:no|number)|registration|accession|collection\s*date|reporting\s*date|reported\s*date|request\s*date|sample\s*date|specimen\s*date|date\s*of\s*(?:birth|collection|report)|dob|age|gender|sex|address|phone|mobile|doctor|consultant|laboratory|lab\s*name|test\s*date|printed\s*on|page\s*\d+)\b/i;
const HEADER_LINE = /\b(?:reference\s*(?:range|interval)|normal\s*range|biological\s*reference|test\s*name|investigation|parameter|units?\s*only|result\s*only)\b/i;
const DATE_ONLY = /\b\d{1,4}[\/-]\d{1,2}[\/-]\d{1,4}\b/;
const NUM = "[-+]?\\d+(?:[.,]\\d+)?";
const INTERVAL_RE = new RegExp("(" + NUM + ")\\s*(?:-|–|—|\\bto\\b)\\s*(" + NUM + ")", "i");

function normaliseName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

const TEST_EQUIVALENCE_GROUPS: string[][] = [
  ["hemoglobin", "haemoglobin", "hgb", "hb"],
  ["hematocrit", "haematocrit", "hct", "pcv"],
  ["white blood cell count", "wbc", "total leukocyte count", "tlc"],
  ["red blood cell count", "rbc", "erythrocyte count"],
  ["platelet count", "platelets", "platelet", "plt"],
  ["mean corpuscular volume", "mcv"],
  ["mean corpuscular hemoglobin", "mch"],
  ["mean corpuscular hemoglobin concentration", "mchc"],
  ["red cell distribution width", "rdw", "rdw-cv"],
  ["mean platelet volume", "mpv"],
  ["erythrocyte sedimentation rate", "esr"],
  ["c reactive protein", "crp"],
  ["gamma glutamyl transferase", "ggt", "gamma gt"],
  ["total bilirubin", "bilirubin total"],
  ["direct bilirubin", "bilirubin direct"],
  ["indirect bilirubin", "bilirubin indirect"],
  ["serum albumin", "albumin"],
  ["total protein", "serum total protein"],
  ["prothrombin time", "pt"],
  ["international normalized ratio", "inr"],
  ["activated partial thromboplastin time", "aptt"],
  ["vitamin d", "25 oh vitamin d", "25-hydroxy vitamin d"],
  ["vitamin b12", "cobalamin"],
  ["serum ferritin", "ferritin"],
  ["serum iron", "iron"],
  ["serum magnesium", "magnesium"],
  ["serum phosphate", "phosphate"],
  ["fasting blood sugar", "fbs", "fasting glucose"],
  ["random blood sugar", "rbs", "random glucose"],
  ["alanine aminotransferase", "sgpt", "alt"],
  ["aspartate aminotransferase", "sgot", "ast"],
  ["alkaline phosphatase", "alp"],
  ["glycated hemoglobin", "glycosylated hemoglobin", "hba1c"],
  ["blood urea nitrogen", "bun"],
  ["triglycerides", "triglyceride"],
  ["serum calcium", "calcium"],
  ["serum sodium", "sodium"],
  ["serum potassium", "potassium"],
  ["serum chloride", "chloride"],
  ["total cholesterol", "cholesterol"],
  ["thyroid stimulating hormone", "tsh"],
];

function canonicalTestName(value: string): string {
  const normal = normaliseName(value);
  const group = TEST_EQUIVALENCE_GROUPS.find(items => items.some(item => normaliseName(item) === normal));
  return group ? normaliseName(group[0]) : normal;
}

function configuredAliases(item: LabTestDefinition): string[] {
  return [String(item.name || ""), ...String(item.aliases || "").split(/[,;\n]+/)]
    .map(value => value.trim()).filter(Boolean);
}

function configuredTestForName(name: string, configuredTests: LabTestDefinition[]): LabTestDefinition | undefined {
  const nameNormal = normaliseName(name);
  const key = canonicalTestName(name);
  const isKnownEquivalence = TEST_EQUIVALENCE_GROUPS.some(group => group.some(label => normaliseName(label) === key));
  return configuredTests.find(item => configuredAliases(item).some(alias => {
    const aliasNormal = normaliseName(alias);
    const aliasKey = canonicalTestName(alias);
    if (aliasKey === key || aliasNormal === nameNormal) return true;
    // Admin labels often include an abbreviation in parentheses, e.g.
    // "Hemoglobin (Hb)". Link that abbreviation to the saved definition without
    // using any reference interval from the photographed report.
    if (!isKnownEquivalence) return false;
    const aliasTokens = aliasNormal.split(" ").filter(Boolean);
    const nameTokens = nameNormal.split(" ").filter(Boolean);
    return nameTokens.some(token =>
      canonicalTestName(token) === key &&
      aliasTokens.some(aliasToken => canonicalTestName(aliasToken) === key)
    );
  }));
}

// Conservative edit-distance matching helps recover common OCR misspellings
// in admin-configured test names (for example "hemoglobln"). Short labels such
// as HIV, HCV, Hb and WBC still require an exact match to avoid false matches.
function editDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j];
      previous[j] = Math.min(
        previous[j] + 1,
        previous[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return previous[b.length];
}

function fuzzyConfiguredTestPrefix(cleaned: string, configuredTests: LabTestDefinition[]) {
  const words = cleaned.split(/\s+/).filter(Boolean);
  let best: { name: string; end: number; configured: LabTestDefinition; distance: number } | null = null;
  for (const configured of configuredTests) {
    for (const alias of configuredAliases(configured)) {
      const aliasWords = normaliseName(alias).split(" ").filter(Boolean);
      if (!aliasWords.length) continue;
      const candidate = words.slice(0, aliasWords.length).join(" ");
      if (!candidate) continue;
      const expected = aliasWords.join(" ");
      const compactExpected = expected.replace(/\s/g, "");
      const compactCandidate = normaliseName(candidate).replace(/\s/g, "");
      if (compactExpected.length < 5 || compactCandidate.length < 5) continue;
      const maxDistance = compactExpected.length >= 10 ? 2 : 1;
      const distance = editDistance(compactExpected, compactCandidate);
      if (distance > maxDistance || (best && distance >= best.distance)) continue;
      const end = words.slice(0, aliasWords.length).join(" ").length;
      best = { name: cleaned.slice(0, end).trim(), end, configured, distance };
    }
  }
  return best ? { name: best.name, end: best.end, configured: best.configured } : null;
}

export function hasKnownLabTestName(line: string, configuredTests: LabTestDefinition[] = []): boolean { return !!findTestPrefix(line, configuredTests); }

export function isLabMetadataLine(line: string, configuredTests: LabTestDefinition[] = []): boolean { return isNonResultLine(line, configuredTests); }

function findTestPrefix(line: string, configuredTests: LabTestDefinition[] = []): { name: string; end: number; configured?: LabTestDefinition } | null {
  const cleaned = line.replace(/^\s*[•*|:;\-]+\s*/, "");
  const lower = cleaned.toLowerCase();
  const configuredVariants = configuredTests.flatMap(configured => configuredAliases(configured).map(alias => ({ configured, alias })))
    .sort((a, b) => b.alias.length - a.alias.length);
  for (const { configured, alias } of configuredVariants) {
    const tokens = normaliseName(alias).split(" ").filter(Boolean);
    if (!tokens.length) continue;
    // Normalize punctuation and spacing variants such as Hb, H.B. and H-B.
    const flexible = tokens.join("[\\s._/-]*");
    const match = new RegExp("^" + flexible + "(?=$|\\s|:|\\||\\(|\\[|\\{|/|%)", "i").exec(cleaned);
    if (match) return { name: cleaned.slice(0, match[0].length).trim(), end: match[0].length, configured };
  }
  for (const alias of TEST_ALIASES) {
    const pattern = new RegExp("^" + alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=$|\\s|:|\\||\\(|\\[|\\{|/|%)", "i");
    const match = pattern.exec(cleaned);
    if (match) { const name = cleaned.slice(0, match[0].length).trim(); return { name, end: match[0].length, configured: configuredTestForName(name, configuredTests) }; }
  }
  // Use only admin-configured labels for cautious typo recovery; this does not
  // fuzzy-match arbitrary text or short infectious-disease abbreviations.
  const fuzzy = fuzzyConfiguredTestPrefix(cleaned, configuredTests);
  if (fuzzy) return fuzzy;
  // A known test may be prefixed by a short lab code, but never infer arbitrary words.
  const normal = normaliseName(lower);
  for (const alias of TEST_ALIASES) {
    if (normal.startsWith(alias + " ")) {
      const index = lower.indexOf(alias);
      if (index >= 0 && index <= 8) { const name = cleaned.slice(index, index + alias.length).trim(); return { name, end: index + alias.length, configured: configuredTestForName(name, configuredTests) }; }
    }
  }
  return null;
}

function isNonResultLine(line: string, configuredTests: LabTestDefinition[] = []): boolean {
  if (!line || (line.length < 4 && !findTestPrefix(line, configuredTests)) || META_LINE.test(line) || HEADER_LINE.test(line)) return true;
  if (DATE_ONLY.test(line) && !findTestPrefix(line, configuredTests)) return true;
  if (/^\s*(?:m|male|f|female)\s*[:=]?\s*\d/i.test(line) && !findTestPrefix(line, configuredTests)) return true;
  if (/^\s*(?:ref(?:erence)?|normal)\s*(?:range|interval)?\s*[:=]/i.test(line)) return true;
  return false;
}

export function isLikelyLabReportText(text: string, configuredTests: LabTestDefinition[] = []): boolean {
  const lines = String(text || "").split(/\r?\n/).map(line => line.replace(/\s+/g, " ").trim());
  let validRows = 0;
  const hasMeasuredValue = (value: string) => {
    const referenceStart = firstReferenceStart(value);
    const measuredArea = referenceStart >= 0 ? value.slice(0, referenceStart) : value;
    return resultNumber(measuredArea) !== null ||
      /\b(?:positive|negative|reactive|nonreactive|non[\s-]?reactive|detected|not\s+detected)\b/i.test(measuredArea);
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (isNonResultLine(line, configuredTests)) continue;
    const test = findTestPrefix(line, configuredTests);
    if (!test) continue;
    const rest = line.slice(test.end).replace(/^\s*\((?!\s*[-+]?\d)[^)]{1,30}\)\s*/, " ");
    if (hasMeasuredValue(rest)) {
      validRows++;
      continue;
    }

    // A test with no measured value on its own line does not increase the OCR
    // quality score; guessing from adjacent rows can promote the wrong engine.
  }
  return validRows >= 1;
}

const numericValue = (raw: string) => Number(raw.replace(",", "."));
const NUMBER_PATTERN = "[-+]?\\d+(?:[.,]\\d+)?";
const INTERVAL_PATTERN = new RegExp("(" + NUMBER_PATTERN + ")\\s*(?:-|–|—|\\bto\\b)\\s*(" + NUMBER_PATTERN + ")", "i");

type ReferenceInterval = { low: number; high: number; text: string; start: number };

function genderKind(gender: string): "male" | "female" | "" {
  // Patient records may store sex as F/M or as a full label (including
  // forms like "F (Female)"). Use the first explicit token consistently.
  const first = (String(gender || "").trim().toLowerCase().match(/[a-z]+/g) || [])[0] || "";
  if (["m", "male", "man", "men"].includes(first)) return "male";
  if (["f", "female", "woman", "women"].includes(first)) return "female";
  return "";
}

function configuredReference(test: LabTestDefinition | undefined, gender: string): ReferenceInterval | null {
  const sex = genderKind(gender);
  if (!test || !sex) return null;
  const minRaw = sex === "male" ? test.maleMin : test.femaleMin;
  const maxRaw = sex === "male" ? test.maleMax : test.femaleMax;
  if (!String(minRaw ?? "").trim() || !String(maxRaw ?? "").trim()) return null;
  const min = numericValue(String(minRaw));
  const max = numericValue(String(maxRaw));
  if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max) return null;
  return { low: min, high: max, text: String(minRaw) + "–" + String(maxRaw), start: -1 };
}

/**
 * Select the interval matching the patient's sex when a report prints both
 * male and female ranges. Never use the last numeric interval by default:
 * that can accidentally treat the male range's upper limit as the result.
 */
function extractReferenceInterval(text: string, gender: string): ReferenceInterval | null {
  const sex = genderKind(gender);
  const matches = [...text.matchAll(new RegExp(NUMBER_PATTERN + "\\s*(?:-|–|—|\\bto\\b)\\s*" + NUMBER_PATTERN, "gi"))];
  if (matches.length > 1) {
    const labelledIntervals: (ReferenceInterval & { sex: "male" | "female" })[] = [];
    let previousEnd = 0;
    for (const match of matches) {
      const start = match.index ?? 0;
      const preceding = text.slice(previousEnd, start);
      const labels = [...preceding.matchAll(/\b(male|female|men|women|m|f)\b/gi)];
      const lastLabel = labels[labels.length - 1]?.[1] || "";
      const intervalSex = /^(?:male|men|m)$/i.test(lastLabel) ? "male" : /^(?:female|women|f)$/i.test(lastLabel) ? "female" : "";
      const pair = INTERVAL_PATTERN.exec(match[0]);
      if (intervalSex && pair) {
        const a = numericValue(pair[1]);
        const b = numericValue(pair[2]);
        if (Number.isFinite(a) && Number.isFinite(b) && a !== b) {
          labelledIntervals.push({ low: Math.min(a, b), high: Math.max(a, b), text: pair[1] + "–" + pair[2], start, sex: intervalSex });
        }
      }
      previousEnd = start + match[0].length;
    }
    if (labelledIntervals.length) return (sex ? labelledIntervals.find(item => item.sex === sex) : undefined) || null;
    return null; // Multiple unlabelled intervals are ambiguous.
  }
  if (matches.length !== 1) return null;

  // A single interval is usable only when it is not explicitly labelled for
  // the opposite sex. A report's lone male interval must not be applied to a female.
  const match = matches[0];
  const before = text.slice(0, match.index ?? 0);
  const labels = [...before.matchAll(/\b(male|female|men|women|m|f)\b/gi)];
  const label = labels[labels.length - 1]?.[1] || "";
  if (label) {
    const intervalSex = /^(?:male|men|m)$/i.test(label) ? "male" : "female";
    if (!sex || intervalSex !== sex) return null;
  }
  const pair = INTERVAL_PATTERN.exec(match[0]);
  if (!pair) return null;
  const a = numericValue(pair[1]);
  const b = numericValue(pair[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return null;
  return { low: Math.min(a, b), high: Math.max(a, b), text: pair[1] + "–" + pair[2], start: match.index ?? 0 };
}

function firstReferenceStart(text: string): number {
  const candidates = [
    text.search(/\b(?:male|female|men|women|m|f)\b/i),
    text.search(/\b(?:reference|ref|normal|biological)\s*(?:range|interval|reference)?\b/i),
    (() => { const match = new RegExp(NUMBER_PATTERN + "\\s*(?:-|–|—|\\bto\\b)\\s*" + NUMBER_PATTERN, "i").exec(text); return match?.index ?? -1; })(),
  ].filter(index => index >= 0);
  return candidates.length ? Math.min(...candidates) : -1;
}

function resultNumber(text: string): string | null {
  const value = String(text || "").replace(/\s+/g, " ").trim()
    .replace(/^[\s|:;]+/, "")
    .replace(/^(?:result|value|reading)\s*[:=|]?\s*/i, "")
    .replace(/^(?:high|low|h|l)\s*[:=|]?\s*(?=[<>≤≥]?\s*[-+]?\d)/i, "");
  if (!value || /\b(?:male|female|men|women|reference|normal|range|interval)\b/i.test(value)) return null;

  // F/M (including OCR forms iF/iM) may be a sex marker, not a result.
  const withoutSexMarker = value
    .replace(/^\s*(?:i?[fm])\s+(?=[<>≤≥]?\s*[-+]?\d)/i, "")
    .replace(/(?:^|\s)(?:i?[fm])\s*$/i, "")
    .trim();

  const qualitative = /^(?:non[\s-]?reactive|not\s+detected|negative|positive|reactive|detected|absent|present|normal|abnormal)\b/i.exec(withoutSexMarker);
  if (qualitative) return qualitative[0].replace(/\s+/g, " ").trim();

  // Repair common OCR digit/letter confusions only inside numeric tokens.
  // Do not rewrite test names or qualitative words such as "Positive".
  const numericText = withoutSexMarker
    .replace(/^([<>≤≥]?\s*)[Oo](?=\d|[.,]\d)/, (_match, prefix) => prefix + "0")
    .replace(/([0-9])[Oo](?=[0-9.,])/g, (_match, digit) => digit + "0")
    .replace(/^([<>≤≥]?\s*)[Il|](?=\d|[.,]\d)/, (_match, prefix) => prefix + "1")
    .replace(/([0-9])[Il|](?=[0-9.,])/g, (_match, digit) => digit + "1");

  // Never take a reference-range endpoint or a second unrelated number as a result.
  if (INTERVAL_PATTERN.test(numericText)) return null;
  const scalar = new RegExp("^\\s*([<>≤≥]?\\s*" + NUMBER_PATTERN + ")").exec(numericText);
  if (!scalar) return null;
  const raw = scalar[1].replace(/[<>≤≥\s]/g, "");
  const remainder = numericText.slice(scalar[0].length).trim();
  const remainderWithoutScientificUnit = remainder
    .replace(/[x×]\s*10\s*\^?\s*[-+]?\d+/gi, "")
    .replace(/\b(?:10\^?\d+)\b/gi, "")
    .trim();
  if (new RegExp(NUMBER_PATTERN).test(remainderWithoutScientificUnit)) return null;
  if (/^[.\-–—/]/.test(remainderWithoutScientificUnit)) return null;
  return raw;
}

function defaultUnitForTest(name: string): string {
  const key = canonicalTestName(name);
  const units: [string[], string][] = [
    [["hemoglobin", "haemoglobin", "hgb", "hb"], "g/dL"],
    [["hematocrit", "haematocrit", "hct", "pcv"], "%"],
    [["red blood cell count", "rbc", "erythrocyte count"], "x10^6 cells/uL"],
    [["white blood cell count", "wbc", "total leukocyte count", "tlc"], "x10^3 cells/uL"],
    [["platelet count", "platelets", "platelet", "plt"], "x10^3 cells/uL"],
    [["mcv"], "fL"], [["mch"], "pg"], [["mchc"], "g/dL"], [["mpv"], "fL"], [["rdw", "rdw-cv"], "%"],
    [["neutrophils", "lymphocytes", "eosinophils", "monocytes", "basophils"], "%"],
    [["fasting blood sugar", "random blood sugar", "glucose", "fbs", "rbs"], "mg/dL"],
    [["creatinine"], "mg/dL"], [["urea", "blood urea nitrogen", "bun"], "mg/dL"],
    [["total cholesterol", "cholesterol", "triglycerides"], "mg/dL"],
    [["sodium", "potassium", "chloride"], "mmol/L"],
  ];
  const match = units.find(([names]) => names.some(item => canonicalTestName(item) === key));
  return match?.[1] || "";
}

function normalizeLabUnit(testName: string, unit: string): string {
  const value = String(unit || "").trim().replace(/\s+/g, "");
  const test = canonicalTestName(testName);
  if (["hemoglobin", "haemoglobin", "hgb", "hb"].some(name => canonicalTestName(name) === test)) {
    const compact = value.toLowerCase().replace(/[^a-z0-9/]/g, "");
    // Preserve an explicitly clear alternative unit, but normalize common OCR
    // confusions (R/aL, R/al, R/dL, g/aL, etc.) to the conventional g/dL.
    if (!compact || /^(?:g|r|q|9)\/?(?:d|a)\/?d?\/?[li1]$/.test(compact) ||
        /^(?:g|r|q|9)\/(?:d|a)[li1]$/.test(compact) ||
        /^(?:g|r|q|9)(?:d|a)[li1]$/.test(compact) ||
        /^(?:r|q|9)\/(?:a|d)l$/.test(compact)) return "g/dL";
    if (/^g\/?d\/?l$/.test(compact)) return "g/dL";
    if (/^mmol\/?l$/.test(compact)) return "mmol/L";
  }
  return value;
}

function normalizeHemoglobinUnitText(text: string): string {
  // These OCR strings are not valid lab units. Normalize them even when the OCR
  // engine puts the unit on a separate line from the test name.
  const normalized = String(text || "")
    .replace(/\b(?:r|q|9)\s*\/\s*(?:a|d)\s*\/?\s*[lI1]\b/gi, "g/dL")
    .replace(/\b(?:r|q|9)\s*(?:a|d)\s*[lI1]\b/gi, "g/dL");
  return normalized.split(/\r?\n/).map(line => {
    if (!/\b(?:hemoglobin|haemoglobin|hgb|hb)\b/i.test(line)) return line;
    return line.replace(/\bg\s*\/\s*a\s*\/?\s*[lI1]\b/gi, "g/dL")
      .replace(/\bg\s*a\s*[lI1]\b/gi, "g/dL");
  }).join("\n");
}

function unitFromResultCell(value: string): string {
  const text = String(value || "").trim();
  // Capture common units that may be attached to the result when the OCR
  // misses the separate Units column.
  const match = text.match(/(?:g\s*\/\s*d?l|mg\s*\/\s*d?l|mmol\s*\/\s*l|mol\s*\/\s*l|iu\s*\/\s*l|u\s*\/\s*l|cells?\s*\/\s*(?:ul|µl|μl)|x\s*10\s*\^?\s*\d+\s*(?:cells?\s*\/\s*(?:ul|µl|μl))?|fl|pg|%|seconds?|sec)(?![a-z])/i);
  return match?.[0]?.replace(/\s+/g, "") || "";
}

function qualitativePositiveForViralMarker(testName: string, resultRaw: string): ParsedLabRow["severity"] | null {
  const test = normaliseName(testName);
  const result = normaliseName(resultRaw);
  const isViralMarker = /(?:hbsag|hepatitis b surface antigen|hcv|hepatitis c|hiv|human immunodeficiency)/.test(test);
  if (!isViralMarker) return null;
  if (/^(?:positive|reactive|detected|present)$/.test(result)) return "ALERT";
  return null;
}

function classifyDeviation(resultRaw: string, reference: ReferenceInterval, warningPercent = 10): ParsedLabRow["severity"] | null {
  const result = numericValue(resultRaw);
  if (!Number.isFinite(result)) return null;
  if (result >= reference.low && result <= reference.high) return null;
  const boundary = result < reference.low ? reference.low : reference.high;
  const excursionPercent = boundary === 0
    ? (result === boundary ? 0 : Number.POSITIVE_INFINITY)
    : Math.abs(result - boundary) / Math.abs(boundary) * 100;
  // Ignore tiny deviations (up to and including 1%) to avoid noisy false alerts.
  if (excursionPercent <= 1) return null;
  return excursionPercent <= Math.max(1, Math.min(100, warningPercent)) ? "WARNING" : "ALERT";
}


/**
 * Extract only an explicitly labelled laboratory report/sample/test date.
 * Never fall back to the patient's operation/file date or an unlabelled DOB.
 */
export function extractLabReportDate(text: string): string {
  const source = String(text || "").replace(/[\t\r]+/g, " ").split("\n").map(line => line.replace(/\s+/g, " ").trim()).join("\n").replace(/(\d{1,2})\s*[-/.]\s*([A-Za-z]{3,9})\s*[-/.]\s*(\d{4})/g, "$1-$2-$3").replace(/(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})/g, "$1-$2-$3");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthIndex = (raw: string): number => {
    const token = String(raw || "").toLowerCase().trim().replace(/[|!]/g, "t").replace(/^0(?=ct(?:ober)?$)/, "o").replace(/\.$/, "");
    const cleaned = token.replace(/[^a-z]/g, "");
    return cleaned.length < 3 ? -1 : months.findIndex(name => name.toLowerCase() === cleaned.slice(0, 3));
  };
  const normalize = (raw: string): string => {
    let value = String(raw || "").trim().replace(/,/g, "").replace(/\s+/g, " ");
    value = value.replace(/(^|[-/. ])([0-9OoIl|!]+)(?=$|[-/. ])/g, (whole, separator, token) => {
      if (!/\d/.test(token)) return whole;
      return separator + token.replace(/[Oo]/g, "0").replace(/[Il|!]/g, "1");
    });
    let match = /^(\d{4})[-/. ](\d{1,2})[-/. ](\d{1,2})$/.exec(value);
    if (match) {
      const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
      if (year >= 1900 && year <= 2200 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        const check = new Date(year, month - 1, day);
        if (check.getFullYear() === year && check.getMonth() === month - 1 && check.getDate() === day) return String(day).padStart(2, "0") + "-" + months[month - 1] + "-" + year;
      }
      return "";
    }
    match = /^(\d{1,2})[-/. ]([A-Za-z0-9|!]{3,9})[-/. ](\d{2,4})$/.exec(value);
    if (match) {
      const month = monthIndex(match[2]);
      let year = Number(match[3]);
      if (match[3].length === 2) year += year >= 50 ? 1900 : 2000;
      const day = Number(match[1]);
      if (month >= 0 && day >= 1 && day <= 31 && year >= 1900 && year <= 2200) {
        const check = new Date(year, month, day);
        if (check.getFullYear() === year && check.getMonth() === month && check.getDate() === day) return String(day).padStart(2, "0") + "-" + months[month] + "-" + year;
      }
      return "";
    }
    match = /^(\d{1,2})[/. -](\d{1,2})[/. -](\d{4})$/.exec(value);
    if (match) {
      const day = Number(match[1]), month = Number(match[2]), year = Number(match[3]);
      if (day >= 1 && day <= 31 && month >= 1 && month <= 12 && year >= 1900 && year <= 2200) {
        const check = new Date(year, month - 1, day);
        if (check.getFullYear() === year && check.getMonth() === month - 1 && check.getDate() === day) return String(day).padStart(2, "0") + "-" + months[month - 1] + "-" + year;
      }
      return "";
    }
    match = /^([A-Za-z0-9|!]{3,9})[-/. ](\d{1,2})[-/. ](\d{4})$/.exec(value) || /^([A-Za-z0-9|!]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/.exec(value);
    if (match) {
      const month = monthIndex(match[1]), day = Number(match[2]), year = Number(match[3]);
      if (month >= 0 && day >= 1 && day <= 31 && year >= 1900 && year <= 2200) {
        const check = new Date(year, month, day);
        if (check.getFullYear() === year && check.getMonth() === month && check.getDate() === day) return String(day).padStart(2, "0") + "-" + months[month] + "-" + year;
      }
    }
    return "";
  };
  const monthToken = "(?:[A-Za-z0-9|!]{3,9})";
  const dateToken = "(?:\\d{4}[-/. ]\\d{1,2}[-/. ]\\d{1,2}|[0-9OoIl|!]{1,2}[-/. ]" + monthToken + "[-/. ][0-9OoIl|!]{2,4}|\\d{1,2}[-/. ]\\d{1,2}[-/. ]\\d{4}|" + monthToken + "\\s+[0-9OoIl|!]{1,2},?\\s+\\d{4})";
  const tokenPattern = new RegExp(dateToken, "gi");
  const candidates: { date: string; rank: number; index: number }[] = [];
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(source)) !== null) {
    const normalized = normalize(match[0]);
    if (!normalized) continue;
    const before = source.slice(Math.max(0, match.index - 140), match.index).toLowerCase();
    const after = source.slice(match.index + match[0].length, Math.min(source.length, match.index + match[0].length + 70)).toLowerCase();
    const context = before.slice(-120) + " " + after;
    if (/(?:date\s*of\s*birth|birth\s*date|\bd\.?\s*o\.?\s*b\.?\b|\bdob\b|operation\s*date|surgery\s*date|admission\s*date|discharge\s*date)\s*[:= -]?\s*$/.test(before) || /^\s*(?:of\s*birth|of\s*surgery|of\s*operation)\b/.test(after)) continue;
    let rank = 1;
    if (/(?:lab(?:oratory)?\s*)?(?:report|reporting|result)\s*date|date\s*of\s*(?:report|result)|report\s*generated|reported\s*on/.test(context)) rank = 6;
    else if (/(?:collection\s*date|date\s*of\s*collection|sample\s*date|specimen\s*date|collected\s*on|sample\s*collected|specimen\s*collected|received\s*on|verified\s*on|tested\s*on|test\s*date)/.test(context)) rank = 5;
    else if (/(?:^|[\s|,])date\s*[:= -]?\s*[^|\n;]{0,70}$/.test(before)) rank = 4;
    else if (/\b(?:dob|birth|operation|surgery|admission|discharge)\b/.test(context)) continue;
    candidates.push({ date: normalized, rank, index: match.index });
  }
  candidates.sort((a, b) => b.rank - a.rank || a.index - b.index);
  if (!candidates.length) return "";
  const bestRank = candidates[0].rank;
  const bestDates = [...new Set(candidates.filter(candidate => candidate.rank === bestRank).map(candidate => candidate.date))];
  // Multiple dates can share the same rank on one report. Keep the first strongest candidate instead of losing the date entirely.
  return candidates[0].date;
}


// Recover a result printed immediately below its own test label only when the
// next OCR line is a single scalar (optionally followed by a common unit).
// Never cross another test label, a reference-range heading, or a multi-number row.
function safeAdjacentMeasuredResult(lines: string[], index: number, configuredTests: LabTestDefinition[]): string | null {
  const candidate = String(lines[index + 1] || "").replace(/\s+/g, " ").trim();
  if (!candidate || candidate.length > 32 ||
      /(?:reference|normal|range|male|female|result|units?|specimen|method|interpretation|flag|previous|\bdate\b)/i.test(candidate) ||
      findTestPrefix(candidate, configuredTests)) return null;
  const match = /^\s*[<>≤≥]?\s*([-+]?\d+(?:[.,]\d+)?)\s*(?:%|g\s*\/\s*d?l|mg\s*\/\s*dl|mmol\s*\/\s*l|µ?mol\s*\/\s*l|fl|pg)?\s*$/i.exec(candidate);
  return match?.[1] || null;
}

export function parseLabReportRows(text: string, configuredTests: LabTestDefinition[] = [], gender = "", warningPercent = 10, includeNormal = false, allowAdjacentMeasuredResult = true): ParsedLabRow[] {
  const rows: ParsedLabRow[] = [];
  const seen = new Set<string>();

  // Each page includes reconstructed table rows followed by raw OCR for review.
  // When structured rows exist for a page, never parse the raw section as a
  // second source of numbers: it can contain both male and female ranges.
  const pages = String(text || "").split(/(?=LAB REPORT IMAGE\s+\d+)/i);
  for (const page of pages) {
    const structuredMarker = "RECONSTRUCTED TABLE ROWS (test | result | unit | reference range)";
    const rawMarker = "RAW OCR TEXT FOR REVIEW";
    const structuredAt = page.indexOf(structuredMarker);
    const rawAt = page.indexOf(rawMarker);
    const structuredSection = structuredAt >= 0 ? page.slice(structuredAt + structuredMarker.length, rawAt >= 0 ? rawAt : undefined) : "";
    const rawSection = rawAt >= 0 ? page.slice(rawAt + rawMarker.length) : page;
    const structuredSource = structuredSection.trim() ? structuredSection : "";
    // Process reconstructed rows first, then raw OCR lines as a fallback for
    // tests the column geometry missed. Duplicate test/result pairs are removed below.
    // Pass 1: index only tests whose structured row actually contains a
    // usable measured result. A label-only/badly aligned row must not block
    // pass 2 from finding that test's result in the original OCR text.
    const structuredResultKeys = new Set<string>();
    if (structuredSource) {
      for (const structuredLine of structuredSource.split(/\r?\n/)) {
        const cells = structuredLine.split("|").map(cell => cell.trim());
        const structuredPrefix = cells.length >= 2 ? findTestPrefix(cells[0], configuredTests) : null;
        // A structured row label reserves that test's row even when its
        // result is unreadable. Do not let the flattened OCR fallback borrow
        // a neighboring value (e.g. hemoglobin) for platelets.
        if (structuredPrefix) {
          const testKey = canonicalTestName(structuredPrefix.name);
          const resultCell = cells[1] || "";
          const resultNumbers = resultCell.match(/[-+]?\\d+(?:[.,]\\d+)?/g) || [];
          // Hemoglobin is often missed when OCR merges its measured value and
          // the printed reference interval into the same result cell (e.g.
          // "7.0 g/dL 12-16"). Let the labeled raw OCR line recover that value
          // instead of marking the test as already handled with no usable result.
          // Keep the conservative row reservation for every other test.
          const ambiguousHemoglobinCell =
            testKey === canonicalTestName("hemoglobin") && resultNumbers.length > 1;
          if (!ambiguousHemoglobinCell) structuredResultKeys.add(testKey);
        }
      }
    }
    const sources = structuredSource
      ? [structuredSource, ...(rawSection.trim() ? [rawSection] : [])]
      : [page];

    for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex++) {
    const source = sources[sourceIndex];
    const sourceLines = source.split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < sourceLines.length; lineIndex++) {
      const rawLine = sourceLines[lineIndex];
      const line = rawLine.replace(/\s+/g, " ").trim();
      if (isNonResultLine(line, configuredTests)) continue;

      const cells = line.includes("|") ? line.split("|").map(cell => cell.trim()) : [];
      const structured = cells.length >= 2 ? findTestPrefix(cells[0], configuredTests) : null;
      let testPrefix: { name: string; end: number; configured?: LabTestDefinition } | null = structured || findTestPrefix(line, configuredTests);
      if (!testPrefix) continue;
      // The row geometry has already attempted this test. Never parse the flat
      // raw text as a fallback for it, because the next numeric token may belong
      // to a different CBC row (e.g. WBC vs neutrophils or Hb vs platelets).
      if (sourceIndex > 0 && structuredResultKeys.has(canonicalTestName(testPrefix.name))) continue;

      let resultRaw: string | null = null;
      let unit = "";
      let reference: ReferenceInterval | null = null;

      if (structured) {
        // OCR is trusted only for the test label and measured result. Units and
        // reference intervals are taken from the saved test definition because
        // OCR commonly mixes the male and female intervals or reads them as results.
        // If the inferred result cell contains multiple numeric values, the
        // column geometry is ambiguous (often a neighboring test row/range).
        // Reject it and let the raw OCR fallback recover the result by label.
        const numericTokens = cells[1].match(/[-+]?\d+(?:[.,]\d+)?/g) || [];
        if (numericTokens.length > 1) continue;
        resultRaw = resultNumber(cells[1]);
      } else {
        const rest = line.slice(testPrefix.end).replace(/^\s*\((?!\s*[-+]?\d)[^)]{1,30}\)\s*/, " ").replace(/^\s*[:|\-]+\s*/, "");
        const referenceStart = firstReferenceStart(rest);
        const resultArea = referenceStart >= 0 ? rest.slice(0, referenceStart) : rest;
        resultRaw = resultNumber(resultArea);
        if (resultRaw === null && allowAdjacentMeasuredResult) {
          // Some reports put the value directly below its test label. Recover
          // only an isolated scalar on the immediately following OCR line.
          resultRaw = safeAdjacentMeasuredResult(sourceLines, lineIndex, configuredTests);
        }
      }
      // Do not borrow numbers from neighboring unlabeled OCR lines. CBC and electrolyte
      // tables are often flattened out of reading order; an uncertain value must stay
      // missing for manual review rather than be silently assigned to another test.
      unit = String(testPrefix.configured?.unit || "").trim();
      // Never use a reference interval printed on the report for alerting.
      // Use only the saved range for this patient's sex (M/male or F/female).
      if (!resultRaw) continue;
      reference = configuredReference(testPrefix.configured, gender);
      if (!reference && !includeNormal) continue;

      // When includeNormal is true, missing sex-specific ranges are retained as
      // unclassified rows for the age-of-report check only; never label them normal.
      // Positive viral screening results must alert even though these tests use
      // qualitative values rather than numeric reference intervals.
      const severity = qualitativePositiveForViralMarker(testPrefix.name, resultRaw) ||
        (reference ? classifyDeviation(resultRaw, reference, warningPercent) : null) || "";
      if (!severity && !includeNormal) continue;
      const result = numericValue(resultRaw);
      const cleanedUnit = unit
        // OCR frequently merges sex labels (F, M, iM) or stray glyphs into
        // the unit column. These are not measurement units and must not be
        // shown as part of the patient's result.
        .replace(/\b(?:result|value|ref|reference|range|normal|male|female|men|women|im)\b/gi, " ")
        .replace(/\b[fm]\b/gi, " ")
        .replace(/\by\b/gi, " ")
        .replace(/[0-9.,+\-–—:|;]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const resultKey = Number.isFinite(result) ? String(result) : normaliseName(resultRaw);
      const key = (normaliseName(testPrefix.name) + "|" + resultKey + "|" + (reference?.text || "no-reference")).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        test: testPrefix.name,
        result: resultRaw,
        unit: normalizeLabUnit(testPrefix.name, cleanedUnit || testPrefix.configured?.unit || defaultUnitForTest(testPrefix.name)).slice(0, 24),
        reference: reference?.text || "",
        severity,
        sourceLine: line,
      });
    }
    }
  }
  return rows;
}

type OcrPositionedLine = { text: string; x: number; y: number; width: number; height: number };

function imageSize(uri: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    Image.getSize(uri, (width, height) => resolve({ width, height }), reject);
  });
}

/**
 * Rebuild table rows from OCR bounding boxes instead of trusting the OCR
 * engine's flattened text order. All coordinates are in original image pixels.
 */
function structureLabColumns(blocks: any[], imageWidth: number, imageHeight: number, configuredTests: LabTestDefinition[] = []): string {
  const suppliedBlocks = Array.isArray(blocks) ? blocks : [];
  // Paragraph boxes can be mixed with valid single-baseline boxes. Ignore
  // multi-line boxes individually below instead of discarding all table geometry.

  const positioned: OcrPositionedLine[] = [];
  for (const block of suppliedBlocks) {
    const box = block?.boundingBox;
    const text = String(block?.text || "").trim();
    // A paragraph box has no per-line baseline or result-column coordinates.
    // Skip that box only; retain the usable single-line OCR boxes.
    if (!box || !text || /\r|\n/.test(text)) continue;
    positioned.push({
      text,
      x: Number(box.x) || 0,
      y: Number(box.y) || 0,
      width: Number(box.width) || 0,
      height: Number(box.height) || 1,
    });
  }
  if (!positioned.length || !imageWidth || !imageHeight) return "";

  const xCenter = (item: OcrPositionedLine) => (item.x + item.width / 2) / imageWidth;
  const yCenter = (item: OcrPositionedLine) => item.y + item.height / 2;
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
  const median = (values: number[]) => {
    if (!values.length) return undefined;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };

  // Rebuild baselines first. Use a tight tolerance and the nearest baseline,
  // not the first row that happens to overlap a tall OCR bounding box.
  const typicalHeight = median(positioned.map(item => item.height)) || imageHeight * 0.02;
  const rowTolerance = Math.max(typicalHeight * 0.32, imageHeight * 0.0025);
  const rowGroups: OcrPositionedLine[][] = [];
  for (const item of [...positioned].sort((a, b) => yCenter(a) - yCenter(b))) {
    const y = yCenter(item);
    const itemIsTestLabel = !!findTestPrefix(item.text, configuredTests);
    let bestGroup: OcrPositionedLine[] | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const group of rowGroups) {
      const avgY = mean(group.map(yCenter));
      const distance = Math.abs(y - avgY);
      const tolerance = Math.max(rowTolerance, Math.min(item.height, median(group.map(entry => entry.height)) || item.height) * 0.25);
      if (distance > tolerance || distance >= bestDistance) continue;
      const existingText = group.map(entry => entry.text).join(" ");
      if (itemIsTestLabel && findTestPrefix(existingText, configuredTests)) continue;
      bestGroup = group;
      bestDistance = distance;
    }
    if (bestGroup) bestGroup.push(item);
    else rowGroups.push([item]);
  }

  const rowDetails = rowGroups.map(group => {
    const ordered = [...group].sort((a, b) => a.x - b.x);
    let cursor = 0;
    const spans = ordered.map((item, index) => {
      if (index) cursor += 1;
      const start = cursor;
      cursor += item.text.length;
      return { item, start, end: cursor };
    });
    const text = ordered.map(item => item.text).join(" ");
    const prefix = findTestPrefix(text, configuredTests);
    if (!prefix) return { ordered, spans, text, prefix: null as ReturnType<typeof findTestPrefix>, labelRight: null as number | null };

    const labelStart = text.toLowerCase().indexOf(prefix.name.toLowerCase());
    const labelEnd = labelStart >= 0 ? labelStart + prefix.name.length : prefix.end;
    const labelSpans = spans.filter(span => span.end > Math.max(0, labelStart) && span.start < labelEnd);
    const labelRight = labelSpans.length
      ? Math.max(...labelSpans.map(span => (span.item.x + span.item.width) / imageWidth))
      : null;
    // Anchor every result candidate to the actual vertical baseline of its test
    // label. OCR engines can return a value from the next row in reading order;
    // horizontal column similarity alone must never pull that value into this row.
    const labelY = labelSpans.length
      ? mean(labelSpans.map(span => yCenter(span.item)))
      : mean(ordered.map(yCenter));
    return { ordered, spans, text, prefix, labelRight, labelY };
  });

  const knownRows = rowDetails.filter(row => row.prefix && row.labelRight !== null);
  if (!knownRows.length) return "";

  const headerResult = positioned.find(item => /^result\s*:?$/i.test(item.text.trim()));
  const headerResultX = headerResult ? xCenter(headerResult) : null;
  const qualitative = /^(?:positive|negative|reactive|nonreactive|non[\s-]?reactive|not[\s-]?detected|detected|absent|present|normal|abnormal)$/i;
  const candidatesForRow = (row: typeof knownRows[number]) => {
    // Some OCR row shapes do not have a reliable label baseline. Skip those
    // rows rather than comparing numeric coordinates against undefined.
    const rowLabelY = row.labelY;
    if (rowLabelY === undefined || !Number.isFinite(rowLabelY)) return [];
    const candidates: { item: OcrPositionedLine; text: string; center: number; verticalDistance: number }[] = [];
    for (let index = 0; index < row.ordered.length; index++) {
      const item = row.ordered[index];
      const center = xCenter(item);
      if (center <= row.labelRight! + 0.002) continue;
      const verticalDistance = Math.abs(yCenter(item) - rowLabelY);
      // Reject boxes that are horizontally to the right but vertically belong
      // to a neighboring test row. This is the key guard against Hb being
      // attached to platelets/WBC when OCR returns columns out of order.
      const sameRowTolerance = Math.max(typicalHeight * 0.72, imageHeight * 0.005);
      if (verticalDistance > sameRowTolerance) continue;
      let valueText = item.text.trim();
      let parsed = resultNumber(valueText);
      if (!parsed && index + 1 < row.ordered.length) {
        const next = row.ordered[index + 1];
        const combined = valueText + " " + next.text.trim();
        const combinedParsed = resultNumber(combined);
        const combinedVerticalDistance = Math.abs(yCenter(next) - rowLabelY);
        if (combinedParsed && combinedVerticalDistance <= sameRowTolerance && /^(?:non|not)$/i.test(valueText)) {
          valueText = combined;
          parsed = combinedParsed;
        }
      }
      if (parsed !== null || qualitative.test(valueText)) candidates.push({ item, text: valueText, center, verticalDistance });
    }
    return candidates;
  };
  const rowCandidates = knownRows.map(row => candidatesForRow(row));
  // Without a readable "Result" header, infer the result column from x-positions
  // repeated across rows instead of always taking each row's left-most number.
  const candidateCenters = rowCandidates.flatMap((items, rowIndex) =>
    items.map(item => ({ center: item.center, rowIndex }))
  );
  let inferredResultX: number | null = headerResultX;
  if (inferredResultX === null && candidateCenters.length) {
    const clusters = candidateCenters.map(seed => {
      const members = candidateCenters.filter(candidate => Math.abs(candidate.center - seed.center) <= 0.035);
      return { center: members.reduce((sum, item) => sum + item.center, 0) / members.length, rows: new Set(members.map(item => item.rowIndex)).size };
    }).sort((a, b) => b.rows - a.rows || a.center - b.center);
    if (clusters[0].rows >= 2) inferredResultX = clusters[0].center;
  }
  const output: string[] = [];

  for (let rowIndex = 0; rowIndex < knownRows.length; rowIndex++) {
    const row = knownRows[rowIndex];
    const prefix = row.prefix!;
    const candidates = rowCandidates[rowIndex];
    // Use the header or repeated column alignment when available; otherwise
    // fall back to the left-most measured value after the test label.
    candidates.sort((a, b) => {
      // A detected RESULT header is the strongest evidence for the result
      // column. Prefer that column over nearby reference-range numbers, while
      // still rejecting candidates that belong to a different physical row.
      const verticalDifference = a.verticalDistance - b.verticalDistance;
      const verticalTieTolerance = Math.max(typicalHeight * 0.08, imageHeight * 0.0005);
      if (headerResultX !== null && inferredResultX !== null) {
        const columnDifference =
          Math.abs(a.center - inferredResultX) - Math.abs(b.center - inferredResultX);
        const columnTieTolerance = 0.006;
        if (Math.abs(columnDifference) > columnTieTolerance) return columnDifference;
      }
      // When there is no explicit result header, baseline alignment is the
      // safer first signal; repeated x-position is only a tie-breaker.
      if (Math.abs(verticalDifference) > verticalTieTolerance) return verticalDifference;
      return inferredResultX !== null
        ? Math.abs(a.center - inferredResultX) - Math.abs(b.center - inferredResultX)
        : a.center - b.center;
    });
    const chosen = candidates[0];
    if (!chosen) {
      // Keep the test name visible for review, but deliberately leave its result
      // blank so downstream parsing cannot borrow a value from an adjacent row.
      output.push(row.text.slice(0, Math.max(prefix.end, 1)).trim() + " |  |  | ");
      continue;
    }

    const labelCell = row.ordered
      .filter(item => xCenter(item) < chosen.center - 0.001)
      .map(item => item.text)
      .join(" ")
      .trim();
    const after = row.ordered
      .filter(item => xCenter(item) > chosen.center && item !== chosen.item)
      .map(item => item.text)
      .join(" ")
      .trim();
    output.push(labelCell + " | " + chosen.text + " | " + after + " | ");
  }

  return output.join("\n");
}

/**
 * Validate geometry-reconstructed results against the OCR engine's original
 * text before they can trigger an automatic clinical alert. A row/column
 * alignment error can otherwise assign a neighboring CBC value (for example,
 * Hb) to another test (for example, platelets).
 *
 * Prefer the original OCR text when it explicitly associates a measured value
 * with a test. Otherwise retain the geometry-derived result instead of blanking
 * it, while column inference uses repeated result positions to reduce row shifts.
 * Reference intervals are never intentionally used as results.
 */
function rawMeasuredResultForTest(
  testName: string,
  rawText: string,
  configuredTests: LabTestDefinition[],
): string | null {
  const target = canonicalTestName(testName);
  const lines = String(rawText || "").split(/\r?\n/).map(line => line.replace(/\s+/g, " ").trim());

  const measuredValue = (value: string): string | null => {
    const referenceStart = firstReferenceStart(value);
    const measuredArea = referenceStart >= 0 ? value.slice(0, referenceStart) : value;
    return resultNumber(measuredArea);
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const prefix = findTestPrefix(line, configuredTests);
    if (!prefix || canonicalTestName(prefix.name) !== target) continue;

    const rest = line.slice(prefix.end)
      .replace(/^\s*\((?!\s*[-+]?\d)[^)]{1,30}\)\s*/, " ")
      .replace(/^\s*[:|;\-]+\s*/, "");
    const direct = measuredValue(rest);
    if (direct !== null) return direct;
    // Platelet values are especially easy to misassign when OCR flattens a CBC
    // table by columns. Require a value on the same explicitly labelled line;
    // never borrow the next scalar line for a platelet result.
    const isPlateletTest = isPlateletTestName(testName);
    if (!isPlateletTest) {
      const adjacent = safeAdjacentMeasuredResult(lines, index, configuredTests);
      if (adjacent !== null) return adjacent;
    }

    // A result on another line is accepted only by the scalar-only helper above;
    // multi-value or label-separated layouts remain unpaired.
  }
  return null;
}

function isPlateletTestName(name: string): boolean {
  const normal = normaliseName(name);
  // Include configured labels such as "Platelets (PLT)" and "Platelet Count - PLT".
  return /^(?:platelet|platelets|platelet count|plt)(?: (?:plt|count|platelets?))*$/.test(normal) ||
    /\b(?:platelet|platelets)\b/.test(normal) ||
    /\bplt\b/.test(normal);
}

function sameMeasuredResult(first: string, second: string): boolean {
  const firstNumber = Number(first.replace(",", "."));
  const secondNumber = Number(second.replace(",", "."));
  if (first.trim() && second.trim() && Number.isFinite(firstNumber) && Number.isFinite(secondNumber)) {
    return Math.abs(firstNumber - secondNumber) < 0.000001;
  }
  return normaliseName(first) === normaliseName(second);
}

function validateStructuredLabResults(
  structuredText: string,
  rawText: string,
  configuredTests: LabTestDefinition[],
): string {
  if (!String(structuredText || "").trim()) return "";
  return structuredText.split(/\r?\n/).map(line => {
    const cells = line.split("|").map(cell => cell.trim());
    if (cells.length < 2) return line;
    const prefix = findTestPrefix(cells[0], configuredTests);
    if (!prefix) return line; // Keep unmatched labels visible for review.

    const rawResult = rawMeasuredResultForTest(prefix.name, rawText, configuredTests);
    const reconstructedResult = resultNumber(cells[1] || "");
    const isPlateletTest = isPlateletTestName(prefix.name);
    if (isPlateletTest && rawResult === null) {
      // Fail closed: a geometry-derived platelet number without a matching
      // same-line OCR association may actually be hemoglobin or another CBC row.
      cells[1] = "";
    } else if (rawResult !== null && (reconstructedResult === null || !sameMeasuredResult(reconstructedResult, rawResult))) {
      // Prefer a result explicitly associated with this exact test in raw OCR.
      cells[1] = rawResult;
    } else if (rawResult === null && reconstructedResult !== null) {
      // If the same reconstructed number is explicitly tied to a different
      // configured test, it may have drifted across rows. Fail closed instead
      // of silently attaching (for example) Hb's number to platelets.
      const target = canonicalTestName(prefix.name);
      const borrowedByAnotherTest = configuredTests.some(other => {
        if (canonicalTestName(other.name) === target) return false;
        const otherResult = rawMeasuredResultForTest(other.name, rawText, configuredTests);
        return otherResult !== null && sameMeasuredResult(otherResult, reconstructedResult);
      });
      if (borrowedByAnotherTest) cells[1] = "";
    }
    while (cells.length < 4) cells.push("");
    return cells.slice(0, 4).join(" | ");
  }).join("\n");
}

type OnlineOcrResult = { text: string; blocks: any[] };

async function recognizeOnlineLabText(uri: string, apiKey: string): Promise<OnlineOcrResult> {
  const key = String(apiKey || "").trim();
  if (!key) return { text: "", blocks: [] };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const body = new FormData();
    body.append("file", { uri, name: "lab-report.jpg", type: "image/jpeg" } as any);
    body.append("language", "eng");
    body.append("isOverlayRequired", "true");
    body.append("detectOrientation", "true");
    body.append("scale", "true");
    body.append("isTable", "true");
    body.append("OCREngine", "2");
    const controller = new AbortController();
    timeout = setTimeout(() => controller.abort(), 25000);
    const response = await fetch("https://api.ocr.space/parse/image", {
      method: "POST", headers: { apikey: key }, body, signal: controller.signal,
    });
    if (!response.ok) return { text: "", blocks: [] };
    const payload: any = await response.json();
    if (payload?.IsErroredOnProcessing || payload?.IsError) return { text: "", blocks: [] };
    const parsed = Array.isArray(payload?.ParsedResults) ? payload.ParsedResults : [];
    const text = parsed.map((item: any) => String(item?.ParsedText || "")).filter(Boolean).join("\n").trim();
    const blocks: any[] = [];
    for (const result of parsed) {
      const lines = Array.isArray(result?.TextOverlay?.Lines) ? result.TextOverlay.Lines : [];
      for (const line of lines) {
        const words = Array.isArray(line?.Words) ? line.Words : [];
        const validWords = words.filter((word: any) => String(word?.WordText || "").trim() &&
          Number.isFinite(Number(word?.Left)) && Number.isFinite(Number(word?.Top)) &&
          Number.isFinite(Number(word?.Width)) && Number.isFinite(Number(word?.Height)));
        if (!validWords.length) continue;
        const left = Math.min(...validWords.map((word: any) => Number(word.Left)));
        const top = Math.min(...validWords.map((word: any) => Number(word.Top)));
        const right = Math.max(...validWords.map((word: any) => Number(word.Left) + Number(word.Width)));
        const bottom = Math.max(...validWords.map((word: any) => Number(word.Top) + Number(word.Height)));
        blocks.push({ text: validWords.map((word: any) => String(word.WordText).trim()).join(" "),
          boundingBox: { x: left, y: top, width: right - left, height: bottom - top } });
      }
    }
    return { text, blocks };
  } catch {
    return { text: "", blocks: [] };
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function recognizeLabText(
  uri: string,
  configuredTests: LabTestDefinition[] = [],
  gender = "",
  fastMode = false,
  onlineApiKey = "",
): Promise<{ text: string; structuredText: string; mode: "online" | "offline" }> {
  // Run on-device OCR on the original and, for small/blurry-looking captures,
  // an enlarged high-quality copy. Upscaling cannot restore lost detail, but
  // often helps OCR read small printed digits without sending data online.
  let best: any = null;
  let bestSize: { width: number; height: number } | null = null;
  let originalDimensions: { width: number; height: number } | null = null;
  try {
    const originalSize = await imageSize(uri);
    originalDimensions = originalSize;
    bestSize = originalSize;
    best = await recognizeText(uri);
    // Do not upscale and OCR every image by default. Patient files contain X-rays,
    // clinical photos and documents that are not lab reports; repeated OCR on all of
    // them causes severe lag. Retry with transformed copies only when the first pass
    // is weak or does not produce recognizable lab rows.
  } catch {
    best = await recognizeText(uri);
  }
  const initialText = String(best?.text || "").trim();
  const potentialLabMarker = /\b(?:hemoglobin|haemoglobin|hgb|platelets?|plt|hbs\s*ag|hbsag|hcv|hepatitis|hiv|wbc|rbc|mcv|mchc?|glucose|creatinine|bilirubin|urea|sodium|potassium|chloride|result|investigation|reference\s*range|lab(?:oratory)?\s*report)\b/i.test(initialText);
  const initialRows = parseLabReportRows(initialText, configuredTests, gender, 10, true, !fastMode);
  const hasInitialLabSignal = potentialLabMarker || initialRows.length > 0;
  // Keep automatic scanning quick for ordinary clinical photos, but permit two
  // inexpensive orientation retries when the first pass barely reads anything.
  // If the first OCR pass finds no lab marker, it may have read a rotated
  // report as ordinary text. Try both orientations before rejecting the image.
  // This is limited to photos with no lab signal; normal lab pages keep the fast path.
  const localScore = (value: any) => {
    const text = String(value?.text || "");
    // Judge OCR passes by recognized test/result pairs and the saved sex-specific
    // ranges, not merely by how much text or how many reference-range numbers they contain.
    const parsedRows = parseLabReportRows(text, configuredTests, gender, 10, true, !fastMode);
    const matchedNames = configuredTests.filter(test => {
      const name = normaliseName(test.name);
      return name.length > 1 && normaliseName(text).includes(name);
    }).length;
    const flagged = parsedRows.filter(row => row.severity === "ALERT" || row.severity === "WARNING").length;
    return text.length * 0.2 +
      (text.match(/\d+(?:[.,]\d+)?/g) || []).length * 3 +
      (text.match(/\b(?:result|reference|range|hemoglobin|haemoglobin|platelets|glucose|creatinine)\b/gi) || []).length * 10 +
      parsedRows.length * 160 + matchedNames * 90 + flagged * 35 +
      (extractLabReportDate(text) ? 25 : 0);
  };
  // Manual scans retry weak images; automatic scans retry rotations only when
  // the image already looks like a lab report but its configured rows are
  // incomplete. Ordinary patient photographs keep the fast path.
  const expectedRows = Math.min(3, Math.max(1, configuredTests.length));
  const shouldRetryOrientation = fastMode
    ? hasInitialLabSignal && initialRows.length < expectedRows
    : localScore(best) < 220 || initialRows.length === 0;
  if (shouldRetryOrientation) {
    for (const degrees of [90, 270]) {
      let rotatedUri = "";
      try {
        const rotated = await ImageManipulator.manipulateAsync(uri, [{ rotate: degrees }], { compress: 1, format: ImageManipulator.SaveFormat.PNG });
        rotatedUri = rotated.uri;
        const candidate = await recognizeText(rotated.uri);
        if (localScore(candidate) > localScore(best)) {
          best = candidate;
          bestSize = originalDimensions ? { width: originalDimensions.height, height: originalDimensions.width } : bestSize;
        }
      } catch {}
      if (rotatedUri) { try { await FileSystem.deleteAsync(rotatedUri, { idempotent: true }); } catch {} }
    }
  }
  // Re-read the page in overlapping enlarged bands. This helps reports photographed
  // from farther away, where the full-page OCR often loses small test values.
  // Keep the original full-page OCR blocks for table geometry and append crop text
  // as a fallback source so labels/results split across crops are not silently lost.
  if (!fastMode || (hasInitialLabSignal && initialRows.length < Math.min(3, Math.max(1, configuredTests.length)))) try {
    const size = originalDimensions || await imageSize(uri);
    const rowCount = parseLabReportRows(String(best?.text || ""), configuredTests, gender, 10, true).length;
    // For automatic scans, run enlarged overlapping crops only when the report
    // appears incomplete. This recovers small printed values without making
    // every patient photo pay the cost of extra OCR passes.
    if ((fastMode && hasInitialLabSignal && rowCount < Math.min(3, Math.max(1, configuredTests.length))) ||
        (rowCount < Math.min(3, Math.max(1, configuredTests.length)) && localScore(best) < 420) ||
        localScore(best) < 220) {
      const bandHeight = Math.max(1, Math.round(size.height * 0.56));
      const starts = [0, Math.max(0, size.height - bandHeight)];
      const cropTexts: string[] = [];
      for (const originY of [...new Set(starts)]) {
        let cropUri = "";
        try {
          const crop = await ImageManipulator.manipulateAsync(uri, [
            { crop: { originX: 0, originY, width: size.width, height: Math.min(bandHeight, size.height - originY) } },
            { resize: size.width >= 2200 ? { height: Math.round(Math.min(bandHeight, size.height - originY) * 1.25) } : { width: 2600 } },
          ], { compress: 1, format: ImageManipulator.SaveFormat.PNG });
          cropUri = crop.uri;
          const read = await recognizeText(cropUri);
          const cropText = String(read?.text || "").trim();
          if (cropText && localScore(read) > 20) cropTexts.push(cropText);
        } catch {}
        if (cropUri) { try { await FileSystem.deleteAsync(cropUri, { idempotent: true }); } catch {} }
      }
      if (cropTexts.length) {
        const merged = [String(best?.text || "").trim(), ...cropTexts].filter(Boolean).join("\n");
        if (localScore({ text: merged }) >= localScore(best)) best = { ...best, text: merged };
      }
    }
  } catch {}

  // Always read the header separately, even if the full-page pass found a date:
  // a full-page read can mistake DOB/other dates for the report date or misread
  // a clear printed date such as 06-Oct-2026.
  if (!fastMode && !extractLabReportDate(String(best?.text || ""))) {
    let headerUri = "";
    try {
      const size = originalDimensions || await imageSize(uri);
      const headerHeight = Math.max(1, Math.round(size.height * 0.46));
      const cropped = await ImageManipulator.manipulateAsync(uri, [
        { crop: { originX: 0, originY: 0, width: size.width, height: headerHeight } },
        { resize: size.width >= 2200 ? { height: Math.round(headerHeight * 1.35) } : { width: 2800 } },
      ], { compress: 1, format: ImageManipulator.SaveFormat.PNG });
      headerUri = cropped.uri;
      const headerRead = await recognizeText(headerUri);
      const headerText = String(headerRead?.text || "").trim();
      const currentText = String(best?.text || "");
      if (headerText && (extractLabReportDate(headerText) || localScore(headerRead) > localScore(best))) {
        best = { ...best, text: headerText + "\n" + currentText };
      }
    } catch {}
    if (headerUri) { try { await FileSystem.deleteAsync(headerUri, { idempotent: true }); } catch {} }
  }
  // Prefer table-aware online OCR only when enabled and when it matches or
  // improves on local OCR. Word bounding boxes feed the same row/column parser.
  let selectedMode: "online" | "offline" = "offline";
  if (String(onlineApiKey || "").trim()) {
    try {
      const online = await recognizeOnlineLabText(uri, onlineApiKey);
      if (online.text.trim()) {
        const onlineScore = localScore({ text: online.text });
        const localScoreValue = localScore(best);
        const onlineRows = parseLabReportRows(online.text, configuredTests, gender, 10, true).length;
        const localRows = parseLabReportRows(String(best?.text || ""), configuredTests, gender, 10, true).length;
        if (onlineRows > localRows || (onlineRows === localRows && onlineScore >= localScoreValue * 0.8)) {
          best = { text: online.text, blocks: online.blocks };
          bestSize = originalDimensions || await imageSize(uri);
          selectedMode = "online";
        }
      }
    } catch {
      // Keep the local result if online OCR fails.
    }
  }
  const rawOcrText = normalizeHemoglobinUnitText(String(best?.text || ""));
  const reportDate = extractLabReportDate(rawOcrText);
  const mode = selectedMode;
  // Keep the full raw OCR only inside this function for result association and
  // date extraction. The caller receives only configured test labels, their
  // result cells, and the report date; patient identifiers, headings, comments,
  // units, and printed reference ranges are not exposed as OCR output.
  let structuredText = "";
  try {
    const size = bestSize || await imageSize(uri);
    const sourceBlocks = best?.blocks || [];
    const reconstructed = structureLabColumns(sourceBlocks, size.width, size.height, configuredTests);
    structuredText = validateStructuredLabResults(reconstructed, rawOcrText, configuredTests);
  } catch {
    // Return no guessed rows if geometry is unavailable.
  }
  const structuredRows = structuredText.split(/\r?\n/).map(line => {
    const cells = line.split("|").map(cell => cell.trim());
    if (cells.length < 2) return null;
    const prefix = findTestPrefix(cells[0], configuredTests);
    if (!prefix) return null;
    let result = resultNumber(cells[1] || "") || "";
    if (isPlateletTestName(prefix.name)) {
      const rawPlatelet = rawMeasuredResultForTest(prefix.name, rawOcrText, configuredTests);
      // Platelets require a number explicitly associated with their own label.
      if (rawPlatelet === null) result = "";
      else result = rawPlatelet;
    }
    return {
      key: canonicalTestName(prefix.name),
      result,
      line: String(prefix.configured?.name || prefix.name).trim() + " | " + result + " |  | ",
    };
  }).filter((item): item is { key: string; result: string; line: string } => !!item);
  // Some on-device OCR versions return plain text but no word bounding boxes.
  // Recover only test/result pairs explicitly present on the SAME OCR line.
  // Do not use adjacent-line values here: CBC tables can be flattened in the
  // wrong column order, which could silently assign Hb to Platelets or vice versa.
  const rawTextRows = parseLabReportRows(rawOcrText, configuredTests, gender, 10, true, false);
  const structuredHasResult = new Set(structuredRows.filter(item => !!item.result).map(item => item.key));
  const mergedRows = [...structuredRows.map(item => item.line)];
  for (const row of rawTextRows) {
    const key = canonicalTestName(row.test);
    if (structuredHasResult.has(key)) continue;
    if (!row.result || mergedRows.some(line => canonicalTestName(line.split("|")[0]) === key && line.split("|")[1]?.trim())) continue;
    mergedRows.push(String(row.test).trim() + " | " + String(row.result).trim() + " |  | ");
    structuredHasResult.add(key);
  }
  const filteredRows = mergedRows.filter(line => !!line.split("|")[1]?.trim());
  const dateLine = reportDate ? "REPORT DATE: " + reportDate : "";
  const reviewText = [dateLine, ...filteredRows].filter(Boolean).join("\n");
  return { text: reviewText, structuredText: filteredRows.join("\n"), mode };
}
