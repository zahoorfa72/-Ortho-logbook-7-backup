import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
import { textToHandwritingStrokes, eraseStrokesNear, noteStartLineY } from "../frontend/src/department/dept-logic.ts";
import { dragPan } from "../frontend/src/utils/image-zoom.ts";
const src=fs.readFileSync(new URL("../frontend/app/patient-file.tsx",import.meta.url),"utf8");
const zoom=fs.readFileSync(new URL("../frontend/src/components/ZoomableImageViewer.tsx",import.meta.url),"utf8");
test("type choice handwriting or only letters, start top/selected line",()=>{
 assert.match(src,/note-type-hand/); assert.match(src,/note-type-letters/); assert.match(src,/Only type letters/);
 assert.match(src,/noteStartLineY\(startLine\)/); assert.equal(noteStartLineY(0),0.014); assert.ok(noteStartLineY(3)>0.3);
 const st=textToHandwritingStrokes("This patient","a@x.com",{startY:noteStartLineY(0)}); const pts=st.flat();
 assert.ok(Math.min(...pts.map(p=>p.x))>=0.09,"right of red margin");
 assert.ok(Math.max(...pts.map(p=>p.x))<0.85,"no overlap/squash to edge");
 assert.ok(Math.max(...pts.map(p=>p.y))<0.13,"top line only");
});
test("eraser removes touched stroke only",()=>{
 const a=[[{x:.1,y:.1},{x:.2,y:.1}]]; const b=[[{x:.8,y:.8},{x:.9,y:.8}]];
 assert.deepEqual(eraseStrokesNear([...a,...b],{x:.12,y:.1}),b); assert.match(src,/note-page-eraser/);
});
test("new page ghost cleared",()=>{ assert.match(src,/new-note-page-\$\{pages\.length\}/); assert.match(src,/if \(isNew\) \{ setPen\(\[\]\)/); });
test("follow-up same lined paper no pen box",()=>{
 const fu=src.slice(src.indexOf("function FollowUpPaper"),src.indexOf("function Labs("));
 assert.match(fu,/followup-note-paper/); assert.doesNotMatch(fu,/PenField|Pen writing attached/); assert.match(fu,/followup-eraser/);
});
test("zoom drag pan moves and clamps, capture handlers",()=>{
 assert.deepEqual(dragPan({x:0,y:0},50,20,2,{width:400,height:800}),{x:50,y:20});
 assert.match(zoom,/onMoveShouldSetPanResponderCapture/); assert.match(zoom,/dragPan\(g\.startPan/); assert.match(zoom,/image-zoom-surface/);
});
