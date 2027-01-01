import assert from 'node:assert'; import fs from 'node:fs';
const s=fs.readFileSync('frontend/src/utils/pdf.ts','utf8');
assert(s.includes('font-size:13px; line-height:1.5'),'body 13px');
assert(s.includes('font-size: 12.5px; border:1px'),'table 12.5px');
assert(s.includes('background: ${branding.primary}; color: ${primaryText}; font-weight: 800; font-size:12.5px'),'dark heading white text');
assert(!s.includes('background: ${branding.pdfTableHeaderColor'),'no light header bg');
console.log('pdf-text-size-v127 PASS');
