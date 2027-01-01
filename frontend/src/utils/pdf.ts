import * as Print from "expo-print";
import { printHtmlWeb } from "@/src/utils/web-file";
import * as Sharing from "expo-sharing";
import { formatInventoryLabel } from "./inventory-label";
import { Platform } from "react-native";
import * as ImageManipulator from "expo-image-manipulator";
import * as FileSystem from "expo-file-system/legacy";

import type { BrandingConfig } from "@/src/theme";

type Patient = {
  id: string;
  mrNo: string;
  name: string;
  gender: string;
  age: string;
  diagnosis: string;
  procedure: string;
  procedureII?: string;
  implant: string;
  implantII: string;
  date: string;
  operationCount?: number; // Nth-time operated (1 = first, 2 = 2nd time, ...)
  totalOperations?: number;
  address?: string; fileName?: string; photos?: string[]; customData?: Record<string,string>;
  implants?: any[];
};

type PatientPdfField = { key:string; label:string };

type InventoryItem = {
  id: string;
  name: string;
  quantity: number;
  unit: string;
  minimumStock: number;
  category?: string;
  size?: string;
  lowStockTriggeredAt?: string;
  lowStockEventAt?: string;
  lowStockEventType?: string;
};

type StatsData = {
  months?: { month:number; name:string; total_patients:number; procedures:{name:string;count:number}[]; proceduresII?:{name:string;count:number}[]; second_procedures?:number }[];
  total_patients: number;
  procedures: { name: string; count: number }[];
  proceduresII?: { name: string; count: number }[];
};

const escapeHtml = (v: any) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");


// Infection-screening checkboxes (HCV+, HBsAg, HIV, M.P, Dengue and any
// custom checkbox): a test appears in a PDF ONLY when it is checked in the
// patient file. Unchecked tests must never print — not as a column, not as a
// heading/sub-heading line ("HCV+ — No"), and not inside lab-result text.
export const SCREENING_TESTS: [string, string][] = [
  ["hcvPlus", "HCV+"], ["hbaSg", "HBsAg"], ["hiv", "HIV"],
  ["mp", "M.P"], ["dengue", "Dengue"],
];
export function isScreeningKey(key: string): boolean {
  return SCREENING_TESTS.some(([k]) => k === key) || String(key).startsWith("customScreening_");
}
export function screeningChecked(patient: any, key: string): boolean {
  if (patient?.[key] === true) return true;
  const raw = String((patient?.customData || {})[key] ?? "").trim().toLowerCase();
  return raw === "true" || raw === "yes" || raw === "positive" || raw === "1";
}
export function checkedScreeningTests(patient: any): { key: string; label: string }[] {
  const out = SCREENING_TESTS.filter(([key]) => screeningChecked(patient, key))
    .map(([key, label]) => ({ key, label }));
  const custom = patient?.customData || {};
  for (const key of Object.keys(custom)) {
    if (!key.startsWith("customScreening_") || !screeningChecked(patient, key)) continue;
    const id = key.slice("customScreening_".length);
    const label = String(custom["customScreeningLabel_" + id] || "").trim() || "Screening Test";
    out.push({ key, label });
  }
  return out;
}
// Which screening checkbox a lab-result row belongs to (null = ordinary lab).
export function screeningKeyForLabTest(testName: string): string | null {
  const t = String(testName || "").toLowerCase();
  if (/\bhcv\b|hepatitis\s*c|anti[\s-]*hcv/.test(t)) return "hcvPlus";
  if (/hbs\s*ag|hepatitis\s*b/.test(t)) return "hbaSg";
  if (/\bhiv\b|human immunodeficiency/.test(t)) return "hiv";
  if (/\bmp\b|malaria/.test(t)) return "mp";
  if (/dengue/.test(t)) return "dengue";
  return null;
}
export function labResultAllowedInPdf(patient: any, testName: string): boolean {
  const key = screeningKeyForLabTest(testName);
  return !key || screeningChecked(patient, key);
}

// Table headings must stay readable for ANY branding colour: the default
// header background is the light tertiary (#DCE5E1) while onPrimary is
// white, which made Month/Procedure/Count headings dim white-on-light in
// the 2027-01-01 screenshot. Pick dark or white text by the background's
// luminance instead of assuming the background is dark.
export function readableOnColor(bg: string): string {
  const m = String(bg || "").trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return "#FFFFFF";
  let hex = m[1];
  if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const luminance = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return luminance > 0.35 ? "#122019" : "#FFFFFF";
}

export type PdfProgress = (done: number, total: number, label?: string) => void;
// Yield to the UI thread between chunks so the progress indicator can paint
// and the app never looks frozen during a large (year / all-years) PDF.
export const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// Styles/header pieces depend only on branding; rebuilding the same large
// string (with embedded logo) for every export is wasted work.
const stylesCache = new WeakMap<object, string>();
const subtitleCache = new WeakMap<object, string>();
// Resized patient photos are reused across exports in the same session.
const photoDataCache = new Map<string, string>();
const PHOTO_CACHE_LIMIT = 240;
function cachePhoto(uri: string, data: string) {
  if (photoDataCache.size >= PHOTO_CACHE_LIMIT) {
    const oldest = photoDataCache.keys().next().value;
    if (oldest) photoDataCache.delete(oldest);
  }
  photoDataCache.set(uri, data);
}

function ordinalSuffix(n: number) {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function richSubtitleHtml(text: string, baseWeight: string) {
  const parts = String(text || "").split("**");
  return parts.map((part, i) => {
    const safe = escapeHtml(part);
    const weight = i % 2 === 1 ? "800" : baseWeight;
    return `<span style="font-weight:${weight}">${safe}</span>`;
  }).join("");
}

function subtitleLinesHtml(branding: BrandingConfig) {
  const hit = subtitleCache.get(branding as object);
  if (hit !== undefined) return hit;
  const built = buildSubtitleLinesHtml(branding);
  subtitleCache.set(branding as object, built);
  return built;
}
function buildSubtitleLinesHtml(branding: BrandingConfig) {
  const configured = Array.isArray(branding.pdfSubtitleLines) ? branding.pdfSubtitleLines : [];
  const lines = configured.length ? configured : String(branding.pdfSubtitle || "").split("\n").map(text => ({ text, size: Number(branding.pdfSubtitleSize || 12), font: branding.pdfSubtitleFont || "regular", bold: false }));
  return lines.slice(0, 4).filter((line: any) => String(line?.text || "").trim()).map((line: any) => {
    const font = line.font === "regular" ? "400" : line.font === "medium" ? "500" : line.font === "semibold" ? "600" : "800";
    const weight = line.bold ? "800" : font;
    const size = Math.max(8, Math.min(48, Number(line.size) || 12));
    return `<div style="font-size:${size}px;font-weight:${weight};line-height:1.35">${richSubtitleHtml(String(line.text), weight)}</div>`;
  }).join("");
}

function header(branding: BrandingConfig, subtitle: string, reportKey?: string) {
  const reportHeader = reportKey ? branding.pdfReportHeaders?.[reportKey] : undefined;
  const reportTitle = String(reportHeader?.title || "").trim() || branding.title;
  const customReportSubtitle = String(reportHeader?.subtitle || "").trim();
  const displaySubtitle = customReportSubtitle ? (subtitle ? customReportSubtitle + " — " + subtitle : customReportSubtitle) : subtitle;
  const leftLogo = branding.logoBase64
    ? `<img src="${branding.logoBase64}" class="logo" alt="left logo" />`
    : `<div class="logoPlaceholder">${escapeHtml(reportTitle.slice(0, 2).toUpperCase())}</div>`;
  const rightLogo = branding.logoBase64Right
    ? `<img src="${branding.logoBase64Right}" class="logo" alt="right logo" />`
    : branding.logoBase64
    ? `<img src="${branding.logoBase64}" class="logo" alt="right logo" />`
    : `<div class="logoPlaceholder">${escapeHtml(branding.title.slice(0, 2).toUpperCase())}</div>`;
  const titleWeight = branding.pdfTitleFont === "regular" ? "400" : branding.pdfTitleFont === "medium" ? "500" : branding.pdfTitleFont === "semibold" ? "600" : "800";
  const subtitleWeight = branding.pdfSubtitleFont === "regular" ? "400" : branding.pdfSubtitleFont === "medium" ? "500" : branding.pdfSubtitleFont === "semibold" ? "600" : "800";
  const titleSize = Number(branding.pdfTitleSize || 24);
  const titleColor = /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/.test(String(branding.pdfTitleColor || "")) ? String(branding.pdfTitleColor) : "#1C1C1E";
  const subtitleSize = Number(branding.pdfSubtitleSize || 12);
  const customBlock = subtitleLinesHtml(branding);
  const layout = branding.pdfLogoLayout || "center";
  if (layout === "left") {
    return `
      <div class="header headerLeft">
        <div class="logoSide">${leftLogo}</div>
        <div class="titleBlock titleBlockLeft">
          <div class="title" style="font-size:${titleSize}px;font-weight:${titleWeight};color:${titleColor}">${escapeHtml(reportTitle)}</div>
          ${customBlock}
          <div class="subtitle" style="font-size:${subtitleSize}px;font-weight:${subtitleWeight}">${escapeHtml(displaySubtitle)}</div>
          ${branding.pdfShowGeneratedAt === false ? "" : `<div class="printed">Generated on ${escapeHtml(new Date().toLocaleString())}</div>`}
        </div>
      </div>
    `;
  }
  return `
    <div class="header">
      <div class="logoSide">${leftLogo}</div>
      <div class="titleBlock">
        <div class="title" style="font-size:${titleSize}px;font-weight:${titleWeight};color:${titleColor}">${escapeHtml(branding.title)}</div>
        ${customBlock}
        <div class="subtitle" style="font-size:${subtitleSize}px;font-weight:${subtitleWeight}">${escapeHtml(subtitle)}</div>
        ${branding.pdfShowGeneratedAt === false ? "" : `<div class="printed">Generated on ${escapeHtml(new Date().toLocaleString())}</div>`}
      </div>
      <div class="logoSide">${rightLogo}</div>
    </div>
  `;
}

function styles(branding: BrandingConfig) {
  const hit = stylesCache.get(branding as object);
  if (hit !== undefined) return hit;
  const built = buildStyles(branding);
  stylesCache.set(branding as object, built);
  return built;
}
function buildStyles(branding: BrandingConfig) {
  const primaryText = readableOnColor(branding.primary);
  return `
    <style>
      * { box-sizing: border-box; }
      body { font-family: -apple-system, Helvetica, Arial, sans-serif; color: #1C1C1E; margin: 0; padding: ${Number(branding.pdfMargin || 28)}px; font-size:13px; line-height:1.5; background:#FFFFFF; }
      @page { size: ${branding.pdfPageSize || "A4"} ${branding.pdfOrientation || "portrait"}; margin: ${Number(branding.pdfMargin || 28)}px; }
      .header { display: flex; align-items: center; gap: 18px; background: linear-gradient(135deg, ${branding.tertiary}, #FFFFFF); border: 1px solid ${branding.primary}; border-bottom: 5px solid ${branding.primary}; border-radius: 16px; padding: 14px 16px; margin-bottom: 16px; }
      .logoSide { flex: 0 0 auto; }
      .logo { width: 62px; height: 62px; border-radius: 12px; object-fit: contain; background: ${branding.tertiary}; display: block; }
      .logoPlaceholder { width: 62px; height: 62px; border-radius: 12px; background: ${branding.primary}; color: ${primaryText}; display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 26px; }
      .titleBlock { flex: 1; text-align: center; }
      .titleBlockLeft { text-align: left; padding-left: 4px; }
      .headerLeft .logoSide { flex: 0 0 auto; }
      .title { font-size: 24px; font-weight: 800; color: ${branding.primary}; margin: 0; letter-spacing: 0.5px; }
      .pdfCustom { margin-top: 4px; font-size: 12px; color: #3A3A3C; line-height: 1.5; font-weight: 500; }
      .subtitle { font-size: 13px; color: #3A3A3C; margin-top: 8px; font-weight: 600; }
      .printed { font-size: 11px; color: #55524E; margin-top: 4px; }
      table { width: 100%; border-collapse: separate; border-spacing: 0; margin-bottom: 14px; font-size: 12.5px; border:1px solid ${branding.tertiary}; border-radius:12px; overflow:hidden; }
      th { text-align: left; padding: 10px; background: ${branding.primary}; color: ${primaryText}; font-weight: 800; font-size:12.5px; letter-spacing:.4px; }
      td { padding: 8px 10px; border-bottom: 1px solid #E2DFD8; vertical-align: top; line-height:1.4; }
      tr:nth-child(even) td { background: ${branding.pdfTableStripeColor || "#FAFAF7"}; }
      .badge { display: inline-block; padding: 2px 8px; border-radius: 10px; background: ${branding.primary}; color: ${primaryText}; font-size: 10px; font-weight: 700; margin-left: 6px; }
      .badgeWarn { background: #C27803; color: #FFF; }
      .kpiRow { display: flex; gap: 12px; margin-bottom: 24px; }
      .kpi { flex: 1; padding: 18px; border-radius: 16px; background: linear-gradient(135deg, ${branding.primary}, ${branding.secondary}); color: ${primaryText}; }
      .kpiValue { font-size: 34px; font-weight: 800; color: ${primaryText}; line-height:1.1; }
      .kpiLabel { font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: 1px; }
      .bar { height: 10px; background: #EFECE6; border-radius: 5px; overflow: hidden; margin-top: 4px; }
      .barFill { height: 100%; background: linear-gradient(90deg, ${branding.secondary}, ${branding.primary}); border-radius:5px; }
      .section { page-break-after: avoid; break-after: avoid; page-break-inside: avoid; break-inside: avoid; margin-top: 22px; font-size: 17px; font-weight: 800; color: ${primaryText}; background:${branding.primary}; border-radius:999px; padding:8px 14px; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 12px; }
      .footer { margin-top: 30px; padding:12px; border-top: 3px solid ${branding.primary}; background:${branding.tertiary}; border-radius:12px; font-size:11px; color: ${readableOnColor(branding.tertiary)}; text-align: center; font-weight:700; }
      .listPage { page-break-after: always; break-inside: avoid; }
      .listPage:last-child { page-break-after: auto; }
      .listPage table { page-break-inside: avoid; }
      thead { display: table-header-group; }
      tr { page-break-inside: avoid; break-inside: avoid; }
      .statsSection { page-break-inside: avoid; break-inside: avoid; }
      .statsSectionLong { page-break-inside: auto; break-inside: auto; }
      .empty { padding: 30px; text-align: center; color: #7C7872; font-style: italic; }
    </style>
  `;
}

function footer(branding: BrandingConfig) {
  const suffix = String(branding.pdfFooterText || "Offline Report").trim();
  return `<div class="footer">${escapeHtml(branding.title)} — ${escapeHtml(suffix)}</div>`;
}

export function buildPatientListHtml(branding: BrandingConfig, patients: Patient[], fromDate?: string, toDate?: string): string {
  const parseDate = (v:string) => {
    const raw=String(v||"").trim();
    if(!raw) return "";
    const iso=raw.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
    if(iso) return iso[1]+iso[2].padStart(2,"0")+iso[3].padStart(2,"0");
    const dmy=raw.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
    if(dmy) return dmy[3]+dmy[2].padStart(2,"0")+dmy[1].padStart(2,"0");
    const parsed=new Date(raw);
    if(!Number.isNaN(parsed.getTime())) return String(parsed.getFullYear())+String(parsed.getMonth()+1).padStart(2,"0")+String(parsed.getDate()).padStart(2,"0");
    const yearOnly=raw.match(/(19|20)\d{2}/);
    return yearOnly ? yearOnly[0]+"0101" : "";
  };
  const fromKey=parseDate(fromDate||"");
  const toKey=parseDate(toDate||"");
  const filteredPatients=patients.filter(p=>{
    const d=parseDate(String(p.date||""))||parseDate(String((p as any).createdAt||(p as any).created_at||""));
    if(fromKey && (!d || d<fromKey)) return false;
    if(toKey && (!d || d>toKey)) return false;
    return true;
  });
  patients=filteredPatients;
  const configuredFields = Array.isArray(branding.pdfPatientFields) && branding.pdfPatientFields.length
    ? branding.pdfPatientFields
    : ["date","mrNo","name","gender","age","diagnosis","procedure"];
  const fields = patients.some((p: any) => String(p.procedureII || "").trim()) && !configuredFields.includes("procedureII")
    ? [...configuredFields, "procedureII"]
    : configuredFields;
  const labels: Record<string,string> = {date:"Date",mrNo:"MR No",name:"Patient",gender:"Gender",age:"Age",address:"Address",diagnosis:"Diagnosis",procedure:"Procedure",procedureII:String((branding as any).procedureSecondLabel||"Procedure 2"),implants:"Implants",fileName:"File Name",hcvPlus:"HCV+",hbaSg:"HBsAg",hiv:"HIV",mp:"M.P",dengue:"Dengue",labOcrManualResults:"Manually Verified Lab Results"};
  // Custom field keys include a stable unique suffix (for example description_bcf286b5).
  // Use a readable label in every PDF location instead of exposing the storage key.
  const fieldLabel = (key: string) => labels[key] || key.replace(/_[a-f0-9]{6,}$/i, "").replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
  const savedHeadingMap:any = branding.pdfHeadingMap && typeof branding.pdfHeadingMap==="object" ? branding.pdfHeadingMap : {};
  const legacyGroups = Array.isArray(branding.pdfHeadingLevels) ? branding.pdfHeadingLevels : [];
  const legacyHeadingFields = legacyGroups
    .filter((g:any)=>["Sub-heading","Sub-heading 1"].includes(String(g?.label||"")))
    .flatMap((g:any)=>Array.isArray(g?.fields)?g.fields.map(String):[]);
  const legacySubHeadingFields = legacyGroups
    .filter((g:any)=>["Sub-sub-heading","Sub-sub-heading 1"].includes(String(g?.label||"")))
    .flatMap((g:any)=>Array.isArray(g?.fields)?g.fields.map(String):[]);
  const headingMap:any = { ...savedHeadingMap };
  // Match the editor's legacy fallback for older saved settings, but preserve
  // any explicit per-entry mapping (including an intentionally empty one).
  for (const mainKey of fields) {
    if (!Object.prototype.hasOwnProperty.call(headingMap, String(mainKey)) &&
        (legacyHeadingFields.length || legacySubHeadingFields.length)) {
      headingMap[String(mainKey)] = { heading: [...legacyHeadingFields], subHeading: [...legacySubHeadingFields] };
    }
  }
  const hierarchyChildFields = new Set<string>();
  Object.values(headingMap).forEach((cfg:any) => {
    (Array.isArray(cfg?.heading) ? cfg.heading : []).forEach((k:any) => hierarchyChildFields.add(String(k)));
    (Array.isArray(cfg?.subHeading) ? cfg.subHeading : []).forEach((k:any) => hierarchyChildFields.add(String(k)));
  });
  // A field used as a Heading/Sub-heading belongs under its parent Main Entry,
  // so it must not also appear as a separate Main Entry column.
  const mainFields = fields.filter((k:string) => !hierarchyChildFields.has(String(k)) && !isScreeningKey(String(k)));
  const manualLabResultsText = (p: Patient) => {
    try {
      const saved = JSON.parse(String((p.customData || {}).labOcrManualResults || "[]"));
      if (!Array.isArray(saved)) return "";
      return saved.filter((item:any) => item && String(item.test || "").trim() && String(item.result || "").trim() && labResultAllowedInPdf(p, String(item.test)))
        .map((item:any) => {
          const range = String(item.reference || "").match(/([-+]?\d+(?:[.,]\d+)?)\s*(?:-|–|—|to)\s*([-+]?\d+(?:[.,]\d+)?)/i);
          const min = Number(String(item.min ?? (range ? range[1] : "")).replace(",", "."));
          const max = Number(String(item.max ?? (range ? range[2] : "")).replace(",", "."));
          const result = Number(String(item.result).replace(",", "."));
          const outside = !!range && Number.isFinite(result) && Number.isFinite(min) && Number.isFinite(max) && (result < min || result > max);
          return (outside ? "ALERT — " : "") + String(item.test) + ": " + String(item.result) + (item.unit ? " " + String(item.unit) : "") + (item.reference ? " (Ref: " + String(item.reference) + ")" : "");
        }).join(" | ");
    } catch { return ""; }
  };
  // Parse each patient's lab JSON once, not once per check/row/column.
  const labTextById = new Map<string,string>();
  for (const p of patients) { const t = manualLabResultsText(p); if (t) labTextById.set(p.id, t); }
  const hasManualLabResults = labTextById.size > 0;
  const value = (p: Patient, key: string) => {
    if(key === "labOcrManualResults") return labTextById.get(p.id) || "";
    if(key === "gender") return p.gender || "";
    if(key === "age") return p.age || "";
    if(key === "address") return p.address || "";
    if(key === "fileName") return p.fileName || "";
    if(key === "date") return p.date || "";
    if(key === "mrNo") return p.mrNo || "";
    if(key === "name") return p.name || "";
    if(key === "diagnosis") return p.diagnosis || "";
    if(key === "procedure") return p.procedure || "";
    if(key === "procedureII") return (p as any).procedureII || "";
    if(isScreeningKey(key)) return screeningChecked(p, key) ? "Yes" : "No";
    if(key === "implants") {
      const items = Array.isArray(p.implants) && p.implants.length
        ? p.implants.map((x:any)=>formatInventoryLabel(x.category,x.name,x.size)+(Number(x.quantity)>1?" × "+x.quantity:""))
        : [p.implant,p.implantII].filter(Boolean);
      return items.join(" • ");
    }
    return String((p.customData||{})[key] || "");
  };
  const groups = new Map<string, Patient[]>();
  const keyOf = (p: Patient) => (p.name||"").trim().toLowerCase()+"|"+(p.mrNo||"").trim().toLowerCase();
  for(const p of patients){ const key=keyOf(p); const list=groups.get(key)||[]; list.push(p); groups.set(key,list); }
  const counts = new Map<string,number>();
  for(const list of groups.values()){ const sorted=[...list].sort((a,b)=>String(a.date||"").localeCompare(String(b.date||""))||String(a.id||"").localeCompare(String(b.id||""))); sorted.forEach((p,i)=>counts.set(p.id,i+1)); }
  const mainFieldConfigs = mainFields.map((k) => {
    const cfg:any = headingMap[String(k)] || {};
    return {
      key: k,
      headingKeys: (Array.isArray(cfg.heading) ? cfg.heading.map(String) : []) as string[],
      subKeys: (Array.isArray(cfg.subHeading) ? cfg.subHeading.map(String) : []) as string[],
    };
  });
  const pageTables:string[]=[]; const pageSize=Math.max(1, Math.min(200, Number(branding.pdfPatientsPerPage || 20)));
  for(let start=0; start<patients.length || (patients.length===0&&start===0); start+=pageSize){
    const page=patients.slice(start,start+pageSize);
    let rows="";
    page.forEach((p,idx)=>{
      const occurrence=Number(counts.get(p.id) || p.operationCount || 1);
      const total=Number(groups.get(keyOf(p))?.length || p.totalOperations || 0);
      const badge=branding.pdfShowOccurrenceBadge!==false && occurrence>1
        ? '<span class="occurrence occurrence-'+occurrence+'">'+escapeHtml(ordinalSuffix(occurrence))+' time</span>'
        : "";
      const infectionLines = checkedScreeningTests(p).map(({label}) =>
        "<div class='infectionLine'><b>"+escapeHtml(label)+"</b></div>"
      ).join("");
      const infectionAttachKey = mainFields.includes("diagnosis") ? "diagnosis" : mainFields[0];
      rows += "<tr><td class='indexCell'>"+(start+idx+1)+"</td>"+mainFieldConfigs.map(({key:k,headingKeys,subKeys})=>{
        const raw=escapeHtml(value(p,k)||"—");
        const headingLines=headingKeys.filter(h=>!isScreeningKey(String(h))).map(h=>"<div class='pdfHeadingLine pdfHierarchyText'><b>"+escapeHtml(fieldLabel(h))+"</b> — "+escapeHtml(value(p,h)||"—")+"</div>").join("");
        const subLines=subKeys.filter(h=>!isScreeningKey(String(h))).map(h=>"<div class='pdfSubHeadingLine pdfHierarchyText'><b>"+escapeHtml(labels[h]||h)+"</b> — "+escapeHtml(value(p,h)||"—")+"</div>").join("");
        // Main-entry fields always use the independent Main Entry typography.
        // Heading/Sub-heading typography is applied only to the nested fields
        // emitted below from pdfHeadingMap, preventing mixed tones in one entry.
        const styled=raw;
        const infectionAfterDiagnosis = k === infectionAttachKey ? infectionLines : "";
        return "<td>"+styled+headingLines+subLines+infectionAfterDiagnosis+(k===mainFields[0]?badge:"")+"</td>";
      }).join("")+(hasManualLabResults ? "<td>"+escapeHtml(labTextById.get(p.id)||"—")+"</td>" : "")+"</tr>";
    });
    if(!rows) rows='<tr><td colspan="'+(mainFields.length+1)+'"><div class="empty">No patients recorded.</div></td></tr>';
    const heads=mainFields.map(k=>"<th>"+escapeHtml(fieldLabel(k))+"</th>").join("")+(hasManualLabResults ? "<th>Manually Verified Lab Results</th>" : "");
    const pageHeader = start === 0 ? header(branding,'Patient List — '+patients.length+' record'+(patients.length===1?'':'s')+(fromDate||toDate?' — '+(fromDate||'Start')+' to '+(toDate||'End'):' — All Years'), "patientList") : "";
    pageTables.push('<section class="listPage">'+pageHeader+'<table><thead><tr><th class="indexHead">#</th>'+heads+'</tr></thead><tbody>'+rows+'</tbody></table></section>');
  }
  const pageScale = pageSize >= 30 ? 0.70 : pageSize >= 25 ? 0.78 : pageSize >= 20 ? 0.86 : pageSize >= 15 ? 0.94 : 1;
  const mainSize = (branding.pdfMainEntryTextSize==="small" ? 7.2 : branding.pdfMainEntryTextSize==="large" ? 9.4 : 8.2) * pageScale;
  const mainWeight = ({normal:400,medium:500,semibold:600,bold:700} as any)[branding.pdfMainEntryTextWeight || "bold"] || 700;
  const mainTone = branding.pdfMainEntryTextTone==="light" ? "#7C7872" : branding.pdfMainEntryTextTone==="dark" ? "#1C1C1E" : "#3A3A3C";
  const headingSize = branding.pdfHeadingTextSize==="small" ? 0.92 : branding.pdfHeadingTextSize==="large" ? 1.12 : 1;
  const subHeadingSize = branding.pdfSubHeadingTextSize==="small" ? 0.88 : branding.pdfSubHeadingTextSize==="large" ? 1.08 : 0.96;
  const headingWeight = ({normal:400,medium:500,semibold:600,bold:700} as any)[branding.pdfHeadingTextWeight || "normal"] || 400;
  const subHeadingWeight = ({normal:400,medium:500,semibold:600,bold:700} as any)[branding.pdfSubHeadingTextWeight || "normal"] || 400;
  const tone = (v:any) => v==="light" ? "#7C7872" : v==="dark" ? "#1C1C1E" : "#3A3A3C";
  const headingTone = tone(branding.pdfHeadingTextTone);
  const subHeadingTone = tone(branding.pdfSubHeadingTextTone);
  return '<html><head><meta charset="utf-8"/>'+styles(branding)+'<style>'+
    '.header{page-break-inside:avoid;break-inside:avoid;page-break-after:avoid;break-after:avoid}.titleBlock,.logoSide{page-break-inside:avoid;break-inside:avoid}table{page-break-inside:auto;break-inside:auto;font-size:'+mainSize+'px;table-layout:fixed;width:100%;border-collapse:collapse}.listPage{display:block;overflow:visible;page-break-before:always;break-before:page;page-break-after:always;break-after:page;page-break-inside:avoid;break-inside:avoid}.listPage:first-of-type{page-break-before:auto;break-before:auto}.listPage:last-child{page-break-after:auto;break-after:auto}th,td{padding:1.8px 3px;line-height:1.02;vertical-align:middle}td{color:'+mainTone+';font-weight:'+mainWeight+'}.indexHead,.indexCell{width:22px;text-align:center}.headingText{display:block}.headingLevel1,.headingLevel2,.headingLevel3,.headingLevel4{font-size:'+headingSize+'em;font-weight:'+headingWeight+';color:'+headingTone+'}.pdfHeadingLine{margin-top:2px;padding:0;color:'+headingTone+';font-weight:'+headingWeight+';font-size:'+headingSize+'em;line-height:1.05}.pdfSubHeadingLine{margin-top:1px;padding:0;color:'+subHeadingTone+';font-weight:'+subHeadingWeight+';font-size:'+subHeadingSize+'em;line-height:1.02}.pdfHeadingLine b,.pdfSubHeadingLine b{color:inherit;font-weight:inherit}.pdfSubHeadingLine{margin-left:0}.infectionLine{color:#7C7872;font-size:.82em;line-height:1.02;margin-top:1px;font-weight:400}.occurrence{display:inline-block;font-size:.76em;font-weight:700;margin-left:5px;white-space:nowrap;padding:2px 7px;border-radius:999px;line-height:1.2}.occurrence-2{background:#B8860B;color:#fff}.occurrence-3{background:#3F6B8A;color:#fff}.occurrence-4{background:#6B4C8A;color:#fff}.occurrence-5{background:#2F7D5B;color:#fff}.occurrence-6{background:#A64B2A;color:#fff}.occurrence-7{background:#8A5A2B;color:#fff}.occurrence-8{background:#4C566A;color:#fff}.occurrence-9{background:#9A3E5E;color:#fff}.occurrence-10{background:#356B73;color:#fff}.badge{font-size:.78em;margin-left:3px;white-space:nowrap}tbody tr{page-break-inside:avoid}'+
    '</style></head><body>'+
    
    pageTables.join("")+footer(branding)+'</body></html>';
}

export async function buildPatientDetailHtml(
  branding: BrandingConfig,
  patients: Patient[],
  fields: PatientPdfField[],
  photoMode: "none" | "first" | "all" = "first",
  onProgress?: PdfProgress,
): Promise<string> {
  // Keep occurrence numbering identical to the Patient List: same patient means
  // the same trimmed, case-insensitive Name + MR No identity.
  const identity = (p: Patient) =>
    `${(p.name || "").trim().toLowerCase()}|${(p.mrNo || "").trim().toLowerCase()}`;
  const groups = new Map<string, Patient[]>();
  for (const p of patients) {
    if (!(p.name || "").trim() && !(p.mrNo || "").trim()) continue;
    const key = identity(p);
    const list = groups.get(key) || [];
    list.push(p);
    groups.set(key, list);
  }
  const occurrenceMap = new Map<string, { occurrence:number; total:number }>();
  for (const list of groups.values()) {
    const sorted = [...list].sort(
      (a,b) => String(a.date || "").localeCompare(String(b.date || "")) ||
        String(a.id || "").localeCompare(String(b.id || "")),
    );
    sorted.forEach((p,i) => occurrenceMap.set(p.id,{ occurrence:i+1,total:sorted.length }));
  }

  const mainWeight = ({normal:400,medium:500,semibold:600,bold:700} as any)[branding.pdfMainEntryTextWeight || "bold"] || 700;
  const mainTone = branding.pdfMainEntryTextTone==="light" ? "#7C7872" : branding.pdfMainEntryTextTone==="dark" ? "#1C1C1E" : "#3A3A3C";
  const headingSize = branding.pdfHeadingTextSize==="small" ? 0.92 : branding.pdfHeadingTextSize==="large" ? 1.12 : 1;
  const subHeadingSize = branding.pdfSubHeadingTextSize==="small" ? 0.88 : branding.pdfSubHeadingTextSize==="large" ? 1.08 : 0.96;
  const headingWeight = ({normal:400,medium:500,semibold:600,bold:700} as any)[branding.pdfHeadingTextWeight || "normal"] || 400;
  const subHeadingWeight = ({normal:400,medium:500,semibold:600,bold:700} as any)[branding.pdfSubHeadingTextWeight || "normal"] || 400;
  const tone = (v:any) => v==="light" ? "#7C7872" : v==="dark" ? "#1C1C1E" : "#3A3A3C";
  const headingTone = tone(branding.pdfHeadingTextTone);
  const subHeadingTone = tone(branding.pdfSubHeadingTextTone);

  const photoToData = async (uri:string) => {
    if (!uri) return "";
    if (uri.startsWith("data:image/")) return uri;
    const cached = photoDataCache.get(uri);
    if (cached !== undefined) return cached;
    try {
      // Print on Android is much more reliable with small embedded JPEGs than
      // full-resolution gallery/document images. Resize before embedding so
      // multiple patient photos cannot make the print renderer fail.
      const result = await ImageManipulator.manipulateAsync(
        uri,
        // Displayed at 110px in the PDF; 480px is already print-sharp and
        // roughly 3-4x smaller/faster than the old 900px embed.
        [{ resize: { width: 480 } }],
        { compress: 0.55, format: ImageManipulator.SaveFormat.JPEG, base64: true },
      );
      const base64 = result.base64 || "";
      if (!base64) return "";
      const data = "data:image/jpeg;base64," + base64;
      cachePhoto(uri,data);
      return data;
    } catch {
      try {
        const base64=await FileSystem.readAsStringAsync(uri,{encoding:FileSystem.EncodingType.Base64});
        if (!base64) return "";
        const data="data:image/jpeg;base64,"+base64;
        cachePhoto(uri,data);
        return data;
      } catch {
        return "";
      }
    }
  };

  // Load only the photos this PDF will actually show, 4 at a time instead
  // of one-by-one (the old sequential loop was the main year-PDF delay).
  const selectedPhotosById = new Map<string,string[]>();
  if (photoMode !== "none") {
    const wanted = new Set<string>();
    for (const p of patients) {
      const raw = Array.isArray(p.photos) && p.photos.length ? p.photos.filter(Boolean)
        : ((p as any).photoUri ? [String((p as any).photoUri)] : []);
      const sel = photoMode === "all" ? raw : raw.slice(0,1);
      selectedPhotosById.set(p.id, sel);
      sel.forEach((u) => wanted.add(u));
    }
    const queue = [...wanted];
    let donePhotos = 0;
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const uri = queue.shift() as string;
        await photoToData(uri);
        donePhotos++;
        if (donePhotos % 10 === 0 || donePhotos === wanted.size) {
          onProgress?.(donePhotos, Math.max(1, wanted.size), "Loading photos");
          await yieldToUi();
        }
      }
    });
    await Promise.all(workers);
  }

  const pages:string[]=[];
  for(let idx=0; idx<patients.length; idx++){
    if (idx > 0 && idx % 25 === 0) {
      onProgress?.(idx, patients.length, "Creating patient pages");
      await yieldToUi();
    }
    const p=patients[idx];
    const fieldValues = new Map<string,string>();
    const getValue = (key:string) => {
      if(fieldValues.has(key)) return fieldValues.get(key) || "";
      let value="";
      if(key==="date") value=p.date;
      else if(key==="mrNo") value=p.mrNo;
      else if(key==="name") value=p.name;
      else if(key==="gender") value=p.gender;
      else if(key==="age") value=p.age;
      else if(key==="address") value=p.address||"";
      else if(key==="diagnosis") value=p.diagnosis;
      else if(key==="procedure") value=p.procedure || "";
      else if(key==="procedureII") value=(p as any).procedureII || "";
      else if(isScreeningKey(key)) value=screeningChecked(p, key) ? "Yes" : "No";
      else if(key==="implants") {
        const items = Array.isArray(p.implants) && p.implants.length
          ? p.implants.map((x:any)=>formatInventoryLabel(x.category,x.name,x.size)+(Number(x.quantity)>1?" × "+x.quantity:""))
          : [p.implant,p.implantII].filter(Boolean);
        value = items.join(" • ");
      }
      else if(key==="fileName") value=p.fileName||"";
      else if(key==="labOcrManualResults") {
        try {
          const saved = JSON.parse(String((p.customData||{}).labOcrManualResults || "[]"));
          value = Array.isArray(saved) ? saved
            .filter((item:any)=>item && String(item.test||"").trim() && String(item.result||"").trim() && labResultAllowedInPdf(p, String(item.test)))
            .map((item:any)=>String(item.test)+": "+String(item.result)+(item.unit?" "+String(item.unit):"")+(item.reference?" (Ref: "+String(item.reference)+")":""))
            .join("\n") : "";
        } catch { value = ""; }
      }
      else value=String((p.customData||{})[key]||"");
      fieldValues.set(key,value);
      return value;
    };
    const availableFields = fields.filter(f=>f.key!=="photos" && f.key!=="name" && f.key!=="mrNo" && !isScreeningKey(String(f.key)));
    const labels = new Map(availableFields.map(f=>[String(f.key),String(f.label)]));
    const map:any = branding.pdfHeadingMap && typeof branding.pdfHeadingMap==="object" ? branding.pdfHeadingMap : {};
    const legacySub = Array.isArray(branding.pdfHeadingLevels) ? branding.pdfHeadingLevels.filter((g:any)=>["Sub-heading","Sub-heading 1"].includes(String(g?.label||""))).flatMap((g:any)=>Array.isArray(g?.fields)?g.fields.map(String):[]) : [];
    const legacySubSub = Array.isArray(branding.pdfHeadingLevels) ? branding.pdfHeadingLevels.filter((g:any)=>["Sub-sub-heading","Sub-sub-heading 1"].includes(String(g?.label||""))).flatMap((g:any)=>Array.isArray(g?.fields)?g.fields.map(String):[]) : [];
    const rows=availableFields.map(f=>{
      const raw:any=map[String(f.key)];
      const headingKeys:string[]=raw && Array.isArray(raw.heading) ? raw.heading.map(String) : legacySub;
      const subHeadingKeys:string[]=raw && Array.isArray(raw.subHeading) ? raw.subHeading.map(String) : legacySubSub;
      const headingRows=headingKeys.filter(k=>labels.has(k) && !isScreeningKey(String(k))).map(k=>"<div class=\"nestedEntry headingEntry\"><span class=\"nestedLabel\">"+escapeHtml(labels.get(k)||k)+"</span><span class=\"nestedValue\">"+escapeHtml(getValue(k)||"—")+"</span></div>").join("");
      const subRows=subHeadingKeys.filter(k=>labels.has(k) && !isScreeningKey(String(k))).map(k=>"<div class=\"nestedEntry subHeadingEntry\"><span class=\"nestedLabel\">"+escapeHtml(labels.get(k)||k)+"</span><span class=\"nestedValue\">"+escapeHtml(getValue(k)||"—")+"</span></div>").join("");
      const infectionAttachKey = availableFields.some(x=>String(x.key)==="diagnosis") ? "diagnosis" : String(availableFields[0]?.key || "");
      const infectionRows = String(f.key) === infectionAttachKey ? checkedScreeningTests(p).map(({label}) =>
        "<div class=\"infectionLine\"><span class=\"infectionLabel\">"+escapeHtml(label)+"</span><span class=\"infectionValue\">Positive</span></div>"
      ).join("") : "";
      return "<tr><th>"+escapeHtml(f.label)+"</th><td class=\"detailValue\"><div class=\"mainEntryValue\">"+escapeHtml(getValue(String(f.key))||"—")+"</div>"+headingRows+subRows+infectionRows+"</td></tr>";
    }).join("");

    const photos:string[]=[];
    for(const uri of selectedPhotosById.get(p.id) || []){
      const src = uri.startsWith("data:image/") ? uri : (photoDataCache.get(uri) || "");
      if(src) photos.push("<img src=\"" + src + "\" class=\"patientPhoto\" />");
    }

    const derived=occurrenceMap.get(p.id);
    const occurrence=Number(derived?.occurrence || p.operationCount || 1);
    const total=Number(derived?.total || p.totalOperations || 0);
    const occurrenceTag=branding.pdfShowOccurrenceBadge!==false && occurrence>1
      ? "<span class='occurrenceTag occurrence-"+occurrence+"'>"+escapeHtml(ordinalSuffix(occurrence))+" time</span>"
      : "";

    pages.push(
      (idx===0 ? header(branding,"Detailed Patient Report — "+patients.length+" record"+(patients.length===1?"":"s"), "patientDetail") : "")+

      "<section class='patientPage'>"+
      "<div class='patientNumber'>Patient "+(idx+1)+" of "+patients.length+"</div>"+
      "<div class='patientName'>"+escapeHtml(p.name||"Unnamed patient")+occurrenceTag+"</div>"+
      (p.mrNo?"<div class='patientMr'>MR No: "+escapeHtml(p.mrNo)+"</div>":"")+
      "<table class='detailTable'><tbody>"+rows+"</tbody></table>"+
      (photos.length?"<div class='photoGrid'>"+photos.join("")+"</div>":"")+
      "</section>"
    );
  }

  onProgress?.(patients.length, patients.length, "Creating patient pages");
  return "<html><head><meta charset='utf-8'/>"+styles(branding)+
    "<style>"+
    ".infectionLine{color:#7C7872;font-size:.88em;line-height:1.15;font-weight:400;margin-top:2px;display:flex;gap:8px}.infectionLabel{font-weight:400}.infectionValue{font-weight:400}"+
    ".patientPage{page-break-after:always;page-break-inside:avoid;break-inside:avoid;border:1px solid #E2DFD8;border-radius:14px;padding:16px;margin-bottom:8px}"+
    ".patientPage:last-child{page-break-after:auto}"+
    ".patientNumber{font-size:10px;color:#7C7872;text-transform:uppercase;letter-spacing:1px;margin-bottom:5px}"+
    ".patientName{font-size:22px;font-weight:800;color:"+branding.primary+";display:flex;align-items:center;gap:8px;flex-wrap:wrap}"+
    ".occurrenceTag{display:inline-block;font-size:12px;font-weight:700;margin-left:6px;white-space:nowrap;padding:3px 9px;border-radius:999px;line-height:1.2}.occurrenceTag.occurrence-2{background:#B8860B;color:#fff}.occurrenceTag.occurrence-3{background:#3F6B8A;color:#fff}.occurrenceTag.occurrence-4{background:#6B4C8A;color:#fff}.occurrenceTag.occurrence-5{background:#2F7D5B;color:#fff}.occurrenceTag.occurrence-6{background:#A64B2A;color:#fff}.occurrenceTag.occurrence-7{background:#8A5A2B;color:#fff}.occurrenceTag.occurrence-8{background:#4C566A;color:#fff}.occurrenceTag.occurrence-9{background:#9A3E5E;color:#fff}.occurrenceTag.occurrence-10{background:#356B73;color:#fff}"+
    ".patientMr{font-size:12px;color:#3A3A3C;margin-top:4px;margin-bottom:12px}"+
    ".detailTable th{width:28%;background:"+branding.tertiary+";color:"+readableOnColor(branding.tertiary)+";font-weight:800}"+
    ".detailTable td{padding:5px 6px;vertical-align:top;line-height:1.25}.mainEntryValue{font-size:"+(branding.pdfMainEntryTextSize==="small"?"0.92":branding.pdfMainEntryTextSize==="large"?"1.08":"1")+"em;font-weight:"+mainWeight+";color:"+mainTone+";margin-bottom:5px}.nestedEntry{display:flex;gap:8px;padding:3px 0 3px 10px;border-left:3px solid #555555;line-height:1.2}.nestedLabel{font-weight:"+headingWeight+";font-size:"+headingSize+"em;color:"+headingTone+"}.nestedValue{font-weight:"+headingWeight+";font-size:"+headingSize+"em;color:"+headingTone+"}.subHeadingEntry{margin-left:12px;border-left-color:#5B5145;font-weight:"+subHeadingWeight+";font-size:"+subHeadingSize+"em;color:"+subHeadingTone+"}.subHeadingEntry .nestedLabel,.subHeadingEntry .nestedValue{font-weight:"+subHeadingWeight+";color:"+subHeadingTone+"}"+
    ".photoGrid{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;align-items:flex-start;page-break-inside:avoid}"+
    ".patientPhoto{width:110px;height:110px;object-fit:cover;border-radius:8px;border:1px solid #E2DFD8}"+
    "</style></head><body>"+
    
    pages.join("")+
    footer(branding)+
    "</body></html>";
}


export function buildImplantRecordsHtml(branding: BrandingConfig, records:any[]): string {
  const rows=records.map((r:any,i:number)=>{
    let bills:any[]=[];try{const x=JSON.parse(r.bill_files_json||"[]");if(Array.isArray(x))bills=x;}catch{}
    const detail=[r.category,r.size,r.manufacturer,r.model].filter(Boolean).join(" · ");
    const trace=[r.lot_number&&"Lot: "+r.lot_number,r.serial_number&&"SN: "+r.serial_number,r.expiry_date&&"Expiry: "+r.expiry_date].filter(Boolean).join(" · ");
    return "<tr><td>"+(i+1)+"</td><td><strong>"+escapeHtml(r.name)+"</strong><br/><span style='color:#7C7872;font-size:10px'>"+escapeHtml(detail)+"</span></td><td>"+escapeHtml(trace||"—")+"</td><td style='text-align:right'>"+Number(r.quantity||0)+" "+escapeHtml(r.unit||"pcs")+"</td><td>"+escapeHtml(r.supplier||"—")+"</td><td>"+(bills.length?escapeHtml(bills.map((b:any)=>b.name||"Bill").join(", ")):"—")+"</td></tr>";
  }).join("");
  return "<html><head><meta charset='utf-8'/>"+styles(branding)+"</head><body>"+header(branding,"Detailed Implant Records — "+records.length+" record"+(records.length===1?"":"s"), "implantRecords")+"<table><thead><tr><th>#</th><th>Implant / Details</th><th>Traceability</th><th style='text-align:right'>Quantity</th><th>Supplier</th><th>Attached Bills</th></tr></thead><tbody>"+(rows||"<tr><td colspan='6'><div class='empty'>No implant records.</div></td></tr>")+"</tbody></table>"+footer(branding)+"</body></html>";
}

export function buildStatsHtml(
  branding: BrandingConfig,
  stats: StatsData,
  periodLabel: string,
  reportKey = "statistics",
): string {
  const max = Math.max(1, ...stats.procedures.map((p) => p.count));
  const secondProcedures = stats.proceduresII || [];
  const maxSecond = Math.max(1, ...secondProcedures.map((p) => p.count));
  const rows = stats.procedures.length
    ? stats.procedures
        .map(
          (p) => `
        <tr>
          <td>${escapeHtml(p.name)}</td>
          <td style="width:80px;text-align:right"><strong>${p.count}</strong></td>
          <td style="width:200px"><div class="bar"><div class="barFill" style="width:${
            (p.count / max) * 100
          }%"></div></div></td>
        </tr>
      `,
        )
        .join("")
    : `<tr><td colspan="3"><div class="empty">No procedure data.</div></td></tr>`;
  const secondRows = secondProcedures.length
    ? secondProcedures.map((p) => `
        <tr>
          <td>${escapeHtml(p.name)}</td>
          <td style="width:80px;text-align:right"><strong>${p.count}</strong></td>
          <td style="width:200px"><div class="bar"><div class="barFill" style="width:${(p.count / maxSecond) * 100}%"></div></div></td>
        </tr>
      `).join("")
    : `<tr><td colspan="3"><div class="empty">No second-procedure data.</div></td></tr>`;
  return `
    <html>
      <head><meta charset="utf-8"/>${styles(branding)}</head>
      <body>
        ${header(branding, `${reportKey === "procedureIIStatistics" ? "Second Procedure Statistics" : "Statistics"} — ${periodLabel}`, reportKey)}
        <div class="kpiRow">
          <div class="kpi">
            <div class="kpiLabel">${reportKey === "procedureIIStatistics" ? "Second Procedures Recorded" : "Total Surgeries"}</div>
            <div class="kpiValue">${stats.total_patients}</div>
          </div>
          <div class="kpi">
            <div class="kpiLabel">${reportKey === "procedureIIStatistics" ? "Distinct Second Procedures" : "Distinct Procedures"}</div>
            <div class="kpiValue">${reportKey === "procedureIIStatistics" ? stats.procedures.length : new Set([...stats.procedures.map((p) => p.name), ...secondProcedures.map((p) => p.name)]).size}</div>
          </div>
        </div>
        ${Array.isArray(stats.months) && stats.months.length ? `
          <div class="statsSection"><div class="section">Month by Month — All 12 Months</div>
          <table><thead><tr><th>Month</th><th style="text-align:right">Total Surgeries</th><th style="text-align:right">Second Procedures</th><th>Top Procedure</th><th>Share</th></tr></thead>
          <tbody>${stats.months.map((m)=>`<tr><td><strong>${escapeHtml(m.name)}</strong></td><td style="text-align:right"><strong>${m.total_patients}</strong></td><td style="text-align:right">${m.second_procedures ?? (m.proceduresII||[]).reduce((a,p)=>a+p.count,0)}</td><td>${escapeHtml(m.procedures[0] ? m.procedures[0].name+" ("+m.procedures[0].count+")" : "—")}</td><td style="width:180px"><div class="bar"><div class="barFill" style="width:${stats.total_patients ? Math.round(m.total_patients/stats.total_patients*100) : 0}%"></div></div></td></tr>`).join("")}
          <tr><td><strong>12-Month Total</strong></td><td style="text-align:right"><strong>${stats.months.reduce((a,m)=>a+m.total_patients,0)}</strong></td><td style="text-align:right"><strong>${stats.months.reduce((a,m)=>a+(m.second_procedures ?? 0),0)}</strong></td><td colspan="2"><strong>Full year total</strong></td></tr></tbody></table></div>
          ${stats.months.map((m)=>`<div class="${m.procedures.length <= 30 ? "statsSection" : "statsSectionLong"}"><div class="section">${escapeHtml(m.name)} — ${m.total_patients} surgeries</div><table><thead><tr><th>Procedure</th><th style="text-align:right">Count</th></tr></thead><tbody>${m.procedures.length ? m.procedures.map((pr)=>`<tr><td>${escapeHtml(pr.name)}</td><td style="text-align:right"><strong>${pr.count}</strong></td></tr>`).join("") : `<tr><td colspan="2"><div class="empty">No surgeries this month.</div></td></tr>`}</tbody></table></div>`).join("")}
        ` : ""}
        <div class="${stats.procedures.length <= 30 ? "statsSection" : "statsSectionLong"}"><div class="section">Procedure Breakdown — Full Period Total</div>
        <table>
          <thead>
            <tr>
              <th>Procedure</th>
              <th style="text-align:right">Count</th>
              <th>Share</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table></div>
        ${reportKey === "procedureIIStatistics" ? "" : `
          <div class="${secondProcedures.length <= 30 ? "statsSection" : "statsSectionLong"}"><div class="section">Second Procedure Breakdown</div>
          <table>
            <thead><tr><th>Second Procedure</th><th style="text-align:right">Count</th><th>Share</th></tr></thead>
            <tbody>${secondRows}</tbody>
          </table></div>
        `}
        ${footer(branding)}
      </body>
    </html>
  `;
}

export function buildSecondProcedureStatsHtml(branding: BrandingConfig, stats: StatsData, periodLabel: string): string {
  const proceduresII = Array.isArray(stats.proceduresII) ? stats.proceduresII : [];
  const totalSecondProcedures = proceduresII.reduce((total, procedure) => total + Math.max(0, Number(procedure.count || 0)), 0);
  return buildStatsHtml(branding, { total_patients: totalSecondProcedures, procedures: proceduresII }, periodLabel, "procedureIIStatistics");
}

export function buildInventoryHtml(
  branding: BrandingConfig,
  items: InventoryItem[],
  lowOnly: boolean,
  reportTitle?: string,
): string {
  const list = lowOnly ? items.filter((i) => i.quantity <= i.minimumStock) : items;
  if (lowOnly) {
    const rows = list.length ? list.map((item, index) => {
      const quantity = Number(item.quantity);
      const minimum = Number(item.minimumStock);
      const unit = escapeHtml(item.unit || "pcs");
      const eventDate = item.lowStockEventAt || item.lowStockTriggeredAt || "";
      const detected = eventDate ? escapeHtml(new Date(eventDate).toLocaleString()) : "Date not recorded";
      const status = quantity <= 0 ? "OUT OF STOCK" : "LOW STOCK";
      const statusColor = quantity <= 0 ? "#991B1B" : "#9A5700";
      return "<tr><td class=\"lowIndex\">" + (index + 1) + "</td>" +
        "<td class=\"lowItem\"><strong>" + escapeHtml(formatInventoryLabel(item.category, item.name, item.size)) + "</strong></td>" +
        "<td class=\"lowNumber\"><strong>" + escapeHtml(quantity) + " " + unit + "</strong></td>" +
        "<td class=\"lowNumber\">" + escapeHtml(minimum) + " " + unit + "</td>" +
        "<td><span class=\"lowStatus\" style=\"color:" + statusColor + ";\">" + status + "</span><div class=\"lowDate\">" + detected + "</div></td></tr>";
    }).join("") : "<tr><td colspan=\"5\" class=\"empty\">No low-stock items for this reporting period.</td></tr>";
    const compactStyles = "<style>body.lowStockReport{padding:16px!important;font-size:10px}.lowStockReport .header{gap:10px;padding-bottom:7px;margin-bottom:8px;border-bottom-width:2px}.lowStockReport .logo,.lowStockReport .logoPlaceholder{width:44px;height:44px;border-radius:8px}.lowStockReport .title{font-size:18px!important}.lowStockReport .subtitle{font-size:10px!important;margin-top:3px}.lowStockReport .printed{font-size:8px;margin-top:2px}.lowStockReport .lowSummary{font-size:10px;font-weight:700;margin:0 0 7px;color:#444}.lowStockReport table{font-size:9px;margin-bottom:4px}.lowStockReport th{padding:5px 6px;font-size:9.5px;white-space:nowrap}.lowStockReport td{padding:5px 6px;vertical-align:middle}.lowStockReport tr{page-break-inside:avoid}.lowStockReport .lowIndex{width:22px;color:#777;text-align:center}.lowStockReport .lowItem{font-size:9.5px}.lowStockReport .lowNumber{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}.lowStockReport .lowStatus{font-size:8px;font-weight:800;white-space:nowrap}.lowStockReport .lowDate{font-size:7.5px;color:#666;margin-top:2px;white-space:nowrap}.lowStockReport .footer{margin-top:10px;padding-top:5px;font-size:8px}.lowStockReport .empty{padding:12px}</style>";
    const compactHeader = header(branding, reportTitle || "Low Stock Report — " + list.length + " item" + (list.length === 1 ? "" : "s"), "lowStock");
    return "<html><head><meta charset=\"utf-8\"/>" + styles(branding) + compactStyles + "</head>" +
      "<body class=\"lowStockReport\">" + compactHeader +
      "<div class=\"lowSummary\">" + list.length + " implant item(s) require replenishment · quantities shown in the item's stock unit</div>" +
      "<table><thead><tr><th style=\"width:24px\">#</th><th>Implant / Size</th><th style=\"width:82px;text-align:right\">Current Stock</th><th style=\"width:76px;text-align:right\">Minimum</th><th style=\"width:120px\">Status / Detected</th></tr></thead><tbody>" + rows + "</tbody></table>" +
      footer(branding) + "</body></html>";
  }
  const rows = list.length
    ? list
        .map((i, idx) => {
          const low = i.quantity <= i.minimumStock;
          return `
        <tr>
          <td>${idx + 1}</td>
          <td>
            <strong>${escapeHtml(formatInventoryLabel(i.category, i.name, i.size))}</strong>
            ${low ? '<div style="color:#A24B00;font-size:10px;font-weight:800;margin-top:3px">THIS ITEM IS LOW STOCK</div>' : ""}
            ${i.lowStockEventAt ? '<div style="color:#555;font-size:9px;margin-top:3px">Event: ' + escapeHtml(new Date(i.lowStockEventAt).toLocaleString()) + (i.lowStockEventType ? ' · ' + escapeHtml(i.lowStockEventType) : '') + '</div>' : ""}
          </td>
          <td style="text-align:right">${i.quantity} ${escapeHtml(i.unit || "pcs")}</td>
          <td style="text-align:right">${i.minimumStock}</td>
          <td>${low ? `<span class="badge badgeWarn">LOW — ${i.quantity} / ${i.minimumStock}</span>` : '<span class="badge">OK</span>'}</td>
        </tr>
      `;
        })
        .join("")
    : `<tr><td colspan="5"><div class="empty">No ${lowOnly ? "low-stock" : ""} items.</div></td></tr>`;
  return `
    <html>
      <head><meta charset="utf-8"/>${styles(branding)}</head>
      <body>
        ${header(branding, reportTitle || (lowOnly ? `Low Stock Report — ${list.length} item${list.length === 1 ? "" : "s"}` : `Inventory — ${list.length} items`), lowOnly ? "lowStock" : "stock")}
        <table>
          <thead>
            <tr>
              <th style="width:32px">#</th>
              <th>Category / Item / Size</th>
              <th style="width:100px;text-align:right">Quantity</th>
              <th style="width:80px;text-align:right">Minimum</th>
              <th style="width:70px">Status</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
        ${footer(branding)}
      </body>
    </html>
  `;
}

// Re-sharing the identical report (same HTML) reuses the already-rendered
// PDF file instead of printing it again from scratch.
const pdfFileCache = new Map<string,string>();
function htmlCacheKey(html: string) {
  let h = 2166136261;
  for (let i = 0; i < html.length; i += 4096) {
    const chunk = html.slice(i, i + 4096);
    for (let j = 0; j < chunk.length; j++) { h ^= chunk.charCodeAt(j); h = Math.imul(h, 16777619); }
  }
  return html.length + ":" + (h >>> 0).toString(36);
}

export async function generateAndSharePdf(html: string, fileNameHint: string, onProgress?: PdfProgress): Promise<void> {
  onProgress?.(0, 1, "Preparing PDF");
  await yieldToUi();
  if (Platform.OS === "web") {
    // printToFileAsync does not exist in a browser; print dialog lets
    // the user save the same HTML as PDF.
    await printHtmlWeb(html);
    return;
  }
  const cacheKey = htmlCacheKey(html);
  let uri = pdfFileCache.get(cacheKey) || "";
  try {
    if (!uri) {
      onProgress?.(0, 1, "Rendering PDF");
      await yieldToUi();
      uri = (await Print.printToFileAsync({ html, base64: false })).uri;
      if (pdfFileCache.size >= 3) pdfFileCache.delete(pdfFileCache.keys().next().value as string);
      pdfFileCache.set(cacheKey, uri);
    }
  } catch (fileError: any) {
    // Older Android phones can fail printToFileAsync; the system print
    // dialog still lets the user save/share the same PDF.
    try { await Print.printAsync({ html }); return; }
    catch { throw new Error("Could not create PDF on this phone. " + String(fileError?.message || fileError || "")); }
  }
  let shareFailure: unknown = null;
  try {
    const canShare = await Sharing.isAvailableAsync();
    if (canShare) {
      await Sharing.shareAsync(uri, { mimeType: "application/pdf", dialogTitle: fileNameHint,
        ...(Platform.OS === "ios" ? { UTI: "com.adobe.pdf" } : {}) });
      return;
    }
  } catch (error) { shareFailure = error; }
  try {
    await Print.printAsync({ uri });
  } catch (printError: any) {
    const shareMessage = shareFailure instanceof Error ? shareFailure.message : String(shareFailure || "sharing is unavailable");
    throw new Error("Could not share or open the PDF. Share error: " + shareMessage + ". " + String(printError?.message || printError || ""));
  }
}
