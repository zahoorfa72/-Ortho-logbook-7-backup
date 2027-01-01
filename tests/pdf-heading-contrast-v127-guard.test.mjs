// Guard: PDF table headings readable for any branding colour.
// Screenshot case 2027-01-01: header bg light tertiary #DCE5E1 with white
// onPrimary text = dim Month/Total/Procedure/Count headings.
import assert from "node:assert";
import fs from "node:fs";
const pdf = fs.readFileSync(new URL("../frontend/src/utils/pdf.ts", import.meta.url), "utf8");
const stock = fs.readFileSync(new URL("../frontend/app/(tabs)/stock.tsx", import.meta.url), "utf8");
// extract + eval the pure helper
const m = pdf.match(/export function readableOnColor[\s\S]*?\n}\n/);
assert(m, "readableOnColor exists");
const readableOnColor = eval("(" + m[0].replace("export function", "function").replace("(bg: string): string", "(bg)").replace("(v: number)", "(v)") + ")");
assert.equal(readableOnColor("#DCE5E1"), "#122019", "light tertiary -> dark text");
assert.equal(readableOnColor("#385347"), "#FFFFFF", "dark green -> white text");
assert.equal(readableOnColor("#4A6B5D"), "#FFFFFF", "app primary -> white text");
assert.equal(readableOnColor("#FFEEC7"), "#122019", "amber tertiary -> dark text");
assert.equal(readableOnColor("#fff"), "#122019");
assert.equal(readableOnColor(""), "#FFFFFF", "fallback white");
// th rule uses contrast text, not blind onPrimary
assert(pdf.includes('background: ${branding.primary}; color: ${primaryText}'), "th dark bg contrast colour");
assert(!/th \{[^}]*color: \$\{branding\.onPrimary\}/.test(pdf), "th not white-on-light");
// detail + section + footer headings contrast-safe
assert(pdf.includes('readableOnColor(branding.tertiary)'), "detail/footer contrast");
assert(pdf.includes('color: ${primaryText}'), "section/kpi contrast");
// stock receive-history PDF heading dark bg white text
assert(stock.includes("th{background:#385347;color:#ffffff"), "stock heading contrast");
console.log("pdf-heading-contrast-v127 PASS");
