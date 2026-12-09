export type ScreeningStatus = "positive" | "negative" | "conflict" | "unknown";
export type ScreeningStatusResults = {
  hcvPlus: ScreeningStatus;
  hbaSg: ScreeningStatus;
  hiv: ScreeningStatus;
  mp: ScreeningStatus;
  dengue: ScreeningStatus;
};

type ScreeningKey = keyof ScreeningStatusResults;
type DetectedLabel = { key: ScreeningKey; remainder: string };

const SCREENING_LABELS: { key: ScreeningKey; pattern: RegExp }[] = [
  {
    key: "hbaSg",
    pattern: /^(?:h\s*b\s*s\s*a\s*g|hbs\s*ag|hbsag|hepatitis\s*b\s*(?:surface\s*)?antigen)\b/i,
  },
  {
    key: "hcvPlus",
    pattern: /^(?:anti\s*[- ]?\s*h\s*c\s*v|h\s*c\s*v(?:\s*(?:antibody|ab|antigen))?|hepatitis\s*[- ]?\s*c(?:\s*(?:antibody|ab))?)\b/i,
  },
  {
    key: "hiv",
    pattern: /^h\s*i\s*v(?:\s*(?:(?:[-/&,]?\s*1\s*[/&,]?\s*2)|(?:i\s*(?:&|and)?\s*ii)))?(?:\s*(?:antibody|ab|screen|ag))?\b/i,
  },
  {
    key: "mp",
    // M.P / MP means malaria parasite here; MPV is deliberately not matched.
    pattern: /^(?:malaria\s+parasite(?:s)?|malarial\s+parasite(?:s)?|m\.?\s*p\.?)(?=$|[^a-z0-9])/i,
  },
  {
    key: "dengue",
    pattern: /^dengue(?:\s*(?:ns1|igm|igg|antibod(?:y|ies)|antigen|serology|rapid|test|combo))?\b/i,
  },
];

// Match explicit results only. Negative phrases are evaluated before substrings
// such as "reactive" in "non-reactive" and "detected" in "not detected".
const NEGATIVE_STATUS = /\b(?:non[\s-]?reactive|non[\s-]?detected|not[\s-]?detected|not[\s-]?reactive|negative|undetected|absent|not[\s-]?positive|non[\s-]?positive)\b/i;
const POSITIVE_STATUS = /\b(?:presumptive[\s-]+positive|positive|reactive|detected|present|pos\.?|react\.?)\b/i;
const REFERENCE_START = /\b(?:reference|ref\.?|normal|biological)\s*(?:range|interval|reference)?\b/i;

function screeningLabel(line: string): DetectedLabel | null {
  const cleaned = String(line || "")
    .replace(/\u00a0/g, " ")
    .trim()
    .replace(/^[|:;•*\s-]+/, "")
    .replace(/^\d+\s*[.)]\s*/, "");
  for (const item of SCREENING_LABELS) {
    const match = item.pattern.exec(cleaned);
    if (match) return { key: item.key, remainder: cleaned.slice(match[0].length) };
  }
  return null;
}

type LocatedScreeningLabel = { key: ScreeningKey; start: number; end: number };

function screeningLabelsInLine(value: string): LocatedScreeningLabel[] {
  const text = String(value || "").replace(/\u00a0/g, " ");
  const candidates: LocatedScreeningLabel[] = [];
  for (const item of SCREENING_LABELS) {
    const source = item.pattern.source.replace(/^\^/, "\\b");
    const pattern = new RegExp(source, "gi");
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      candidates.push({ key: item.key, start: match.index, end: match.index + match[0].length });
      if (!match[0].length) pattern.lastIndex += 1;
    }
  }
  // If an OCR token matches more than one alias, keep the longest label match.
  candidates.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const result: LocatedScreeningLabel[] = [];
  for (const candidate of candidates) {
    if (result.some(item => candidate.start < item.end && candidate.end > item.start)) continue;
    result.push(candidate);
  }
  return result.sort((a, b) => a.start - b.start);
}

function statusesOnlyOnLine(value: string): ("positive" | "negative")[] {
  const source = String(value || "").trim();
  if (!source) return [];
  const token = /presumptive[\s-]+positive|non[\s-]?reactive|non[\s-]?detected|not[\s-]?detected|not[\s-]?reactive|negative|non[\s-]?positive|positive|reactive|undetected|absent|present|pos\.?|react\.?|\+{1,3}/gi;
  const matches = [...source.matchAll(token)];
  if (!matches.length) return [];
  const remainder = source.replace(token, "").replace(/[\s|,:;.\-()[\]]+/g, "");
  if (remainder) return [];
  return matches.map(match => statusInText(match[0])!).filter(Boolean);
}

function statusInText(value: string): Exclude<ScreeningStatus, "conflict" | "unknown"> | null {
  const text = String(value || "").replace(/\u00a0/g, " ").trim();
  if (!text) return null;
  const negative = NEGATIVE_STATUS.exec(text);
  const positive = POSITIVE_STATUS.exec(text);
  if (negative && (!positive || negative.index <= positive.index)) return "negative";
  if (positive) return "positive";
  // Some rapid-test reports use a plus sign alone in the result cell.
  if (/^\s*\+{1,3}\s*$/.test(text)) return "positive";
  return null;
}

function isStandaloneStatusLine(value: string): boolean {
  return /^(?:result|status|finding)?\s*[:=|\-]?\s*(?:presumptive[\s-]+positive|non[\s-]?reactive|non[\s-]?detected|not[\s-]?detected|not[\s-]?reactive|negative|positive|non[\s-]?positive|reactive|detected|undetected|absent|present|pos\.?|react\.?|\+)\s*[.!]*$/i.test(String(value || "").trim());
}

function beforeReference(value: string): string {
  const text = String(value || "");
  const match = REFERENCE_START.exec(text);
  return match ? text.slice(0, match.index) : text;
}

function resolveStatuses(values: ("positive" | "negative")[]): ScreeningStatus {
  const unique = [...new Set(values)];
  if (!unique.length) return "unknown";
  if (unique.length > 1) return "conflict";
  return unique[0];
}

/**
 * Reads HIV, HCV and HBsAg result labels without using a reference-range cell.
 * Structured "test | result | unit | reference" rows take priority over raw OCR
 * text. A clear negative result can therefore clear an old tick; unclear or
 * contradictory evidence never changes a checkbox automatically.
 */
export function detectScreeningStatuses(text: string): ScreeningStatusResults {
  const table: Record<ScreeningKey, ("positive" | "negative")[]> = {
    hcvPlus: [],
    hbaSg: [],
    hiv: [],
    mp: [],
    dengue: [],
  };
  const raw: Record<ScreeningKey, ("positive" | "negative")[]> = {
    hcvPlus: [],
    hbaSg: [],
    hiv: [],
    mp: [],
    dengue: [],
  };
  const lines = String(text || "")
    .replace(/\u00a0/g, " ")
    .split(/\r?\n/)
    .map(line => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  // Reconstructed table rows use explicit cells. A single-label row uses
  // only its immediate result cell. Multi-column screening panels (HIV | HCV |
  // HBsAg, followed by Negative | Positive | Negative) are paired by column.
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.includes("|")) continue;
    const cells = line.split("|").map(cell => cell.trim());
    if (cells.length < 2) continue;
    const labelledCells = cells.map((cell, cellIndex) => ({
      label: screeningLabel(cell),
      cellIndex,
    })).filter((entry): entry is { label: DetectedLabel; cellIndex: number } => !!entry.label);
    if (!labelledCells.length) continue;

    if (labelledCells.length > 1) {
      const nextCells = String(lines[index + 1] || "").split("|").map(cell => cell.trim());
      const columnValues = labelledCells.map(entry => statusInText(nextCells[entry.cellIndex] || ""));
      if (columnValues.every((status): status is "positive" | "negative" => status !== null)) {
        labelledCells.forEach((entry, labelIndex) => table[entry.label.key].push(columnValues[labelIndex]!));
      }
      continue;
    }

    const entry = labelledCells[0];
    const status = statusInText(cells[entry.cellIndex + 1] || "");
    if (status) table[entry.label.key].push(status);
  }

  // Raw OCR fallback handles reports that have no reconstructed table. Do not
  // read statuses from reference ranges, headings, or adjacent unrelated rows.
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.includes("|")) continue;
    const labels = screeningLabelsInLine(line);
    if (!labels.length) continue;

    // Several rapid screening panels print HIV, HCV and HBsAg in columns.
    // When OCR preserves all labels on one line and all corresponding
    // qualitative results on the next, map them by their original left-to-right
    // order. Accept this only when the next line contains nothing except
    // recognized result tokens, so a nearby reference value cannot be borrowed.
    if (labels.length > 1) {
      const nextLine = lines[index + 1] || "";
      const columnStatuses = statusesOnlyOnLine(nextLine);
      if (columnStatuses.length === labels.length) {
        labels.forEach((label, labelIndex) => raw[label.key].push(columnStatuses[labelIndex]));
        continue;
      }
    }

    for (let labelIndex = 0; labelIndex < labels.length; labelIndex++) {
      const label = labels[labelIndex];
      const nextLabel = labels[labelIndex + 1];
      let area = beforeReference(line.slice(label.end, nextLabel ? nextLabel.start : undefined))
        .replace(/^\s*(?:result|status|finding)?\s*[:=|,;\-]?\s*/i, "")
        .trim();
      let status = statusInText(area);
      if (!status && labels.length === 1) {
        for (let offset = 1; offset <= 2 && index + offset < lines.length; offset++) {
          const next = lines[index + offset];
          if (screeningLabelsInLine(next).length) break;
          if (!isStandaloneStatusLine(next)) continue;
          status = statusInText(next);
          if (status) break;
        }
      }
      if (status) raw[label.key].push(status);
    }
  }

  const resolve = (key: ScreeningKey) =>
    resolveStatuses(table[key].length ? table[key] : raw[key]);

  return {
    hcvPlus: resolve("hcvPlus"),
    hbaSg: resolve("hbaSg"),
    hiv: resolve("hiv"),
    mp: resolve("mp"),
    dengue: resolve("dengue"),
  };
}
