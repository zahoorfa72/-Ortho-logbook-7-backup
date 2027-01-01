import fs from 'node:fs'; import assert from 'node:assert';
const read=(f)=>fs.readFileSync(new URL('../'+f,import.meta.url),'utf8');
const pdf=read('frontend/src/utils/pdf.ts');
const client=read('frontend/src/api/client.ts');
const detail=read('app/patient-detail-pdf.tsx'.replace('app/','frontend/app/'));
const index=read('frontend/app/(tabs)/index.tsx');
const stats=read('frontend/app/(tabs)/stats.tsx');
// photos: parallel pool, smaller embed, persistent cache, selected only
assert(pdf.includes('Math.min(4, queue.length)'));
assert(pdf.includes('resize: { width: 480 }') && !pdf.includes('width: 900'));
assert(pdf.includes('photoDataCache') && pdf.includes('selectedPhotosById'));
// chunked progress + yield, no frozen UI
assert(pdf.includes('idx % 25') && pdf.includes('yieldToUi') && pdf.includes('PdfProgress'));
assert(detail.includes('onProgress') && detail.includes('Loading photos'));
// avoid loading all images/data unnecessarily
assert(detail.includes('/patients-detail?photos=0'));
assert(client.includes('params.get("photos") !== "0"'));
assert(index.includes('/patients?pdf=1'));
// caches: styles + rendered PDF file
assert(pdf.includes('stylesCache') && pdf.includes('pdfFileCache') && pdf.includes('htmlCacheKey'));
// progress shown before load finishes
assert(index.indexOf('setExporting(true)') < index.indexOf('const list = await filteredForPdf()'));
assert(stats.includes('Creating PDF…'));
console.log('pdf speed v126 guard PASS');
