import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const assistant=read("frontend/src/components/ortho-assistant.tsx");
const notes=read("frontend/src/components/ai-note-complete.tsx");
const features=read("frontend/src/components/dept-features.tsx");
const dept=read("frontend/app/(tabs)/department.tsx");
const store=read("frontend/src/department/dept-store.ts");
const logic=await import("../frontend/src/department/dept-features-logic.ts");
const actions=await import("../frontend/src/assistant/ai-actions-logic.ts");

const rec=(kind,patientId,payload={},eventDate="2026-12-27",extra={})=>({
  id:kind+patientId+Math.random(),patientId,kind,title:kind,eventDate,
  summary:"",payload,createdAt:eventDate+"T10:00:00Z",
  createdByName:"Dr A",createdByEmail:"a@x.com",...extra});
const adm=(id,name,ward,bed)=>rec("admission",id,
  {status:"admitted",patientName:name,mrNo:id,ward,bed,diagnosis:"Femur fracture",preOp:"ready"});
const NOW=new Date("2026-12-27T12:00:00Z");

test("version 1.7.2, native combined APK intact",()=>{
  assert.equal(app.version,"1.7.5"); assert.equal(app.runtimeVersion,"1.7.5");
  assert.ok(fs.existsSync("frontend/modules/ortho-face-vitals"));
  assert.ok(fs.existsSync("frontend/modules/ortho-ble-cuff"));
});

test("AI complete notes within AI: small steps, explicit Save only, next, skip/later/shift",()=>{
  assert.match(assistant,/AiNoteComplete/);
  assert.match(assistant,/complete\.\*notes/);
  assert.match(notes,/testID="ai-note-complete"/);
  assert.match(notes,/Step \{step\} of 3/);
  assert.match(notes,/PatientHelpDetails/); // help-only strip
  assert.match(notes,/pendingSequenceLabel/); // 1/5 -> 2/5
  assert.match(notes,/getPendingNotesForUser/); // specialty routing queue
  assert.match(notes,/aiNoteDraft/);
  assert.match(notes,/HoldVoiceMic/); // voice short input
  // Save only on explicit tap: pending saveAndNext + select OK save
  assert.equal((notes.match(/addNotePage\(/g)||[]).length,2);
  assert.match(notes,/const saveAndNext/);
  assert.match(notes,/operationNoteDone: current\.noteType === "operation"/);
  assert.match(notes,/ai-note-skip/); assert.match(notes,/ai-note-later/);
  assert.match(notes,/ai-note-shift/); assert.match(notes,/snoozePendingNote/);
  assert.match(notes,/shiftPendingNote/);
  assert.match(notes,/never auto-saved/);
  assert.match(notes,/doctor\/admin only/); // staff refusal
  // zero Supabase AI: no supabase client in AI note component
  assert.doesNotMatch(notes,/supabase\.from|createClient/);
  const a=actions.resolveAiAction("Can you complete patients notes?","doctor");
  assert.equal(a.action.inAi,"notes"); assert.equal(a.allowed,true);
  const staff=actions.resolveAiAction("complete patients notes","staff");
  assert.equal(staff.allowed,false);
});

test("implant details easy: patient implant + stock low + buttons, no online patient data",()=>{
  const d=logic.implantDetails({patientLabel:"Ali (MR 790)",procedure:"DHS",date:"2026-12-20",
    implants:[{name:"DHS plate",category:"DHS",size:"135° 4 hole",quantity:1}],
    stock:[{name:"DHS plate",size:"135",category:"DHS",quantity:1,minimumStock:2}]});
  assert.match(d.text,/DHS plate/); assert.match(d.text,/stock left 1 ⚠ LOW/);
  assert.match(assistant,/answerImplant/);
  assert.match(assistant,/ortho-assistant-implant-open-patient/);
  assert.match(assistant,/ortho-assistant-implant-open-inventory/);
  assert.match(assistant,/Implant details/);
});

test("all 10 saved features logic basic",()=>{
  assert.equal(logic.FEATURES.length,10);
  const records=[
    adm("1","Ali","Ward A","2"), adm("2","Bibi","Ward A","1"),
    rec("ward_round","2",{},"2026-12-27"),
    rec("operation","1",{patientName:"Ali",mrNo:"1",procedure:"DHS",operationDate:"2026-12-28",surgeon:"Dr A",status:"scheduled"},"2026-12-28"),
    rec("discharge","3",{patientName:"Old",mrNo:"3",followUpDate:"2026-12-20"},"2026-12-10"),
    rec("lab_report","1",{patientName:"Ali",mrNo:"1",testName:"Hb",result:"6.5",unit:"g/dL",referenceRange:"12-16"}),
    rec("lab_report","2",{patientName:"Bibi",mrNo:"2",testName:"Hb",result:"13",unit:"g/dL",referenceRange:"12-16"}),
    rec("note_page","1",{text:"op note"}),
    rec("discharge_checklist","1",{ticked:["Doctor reviewed patient"]}),
  ];
  const round=logic.wardRoundList(records,NOW);
  assert.equal(round.length,2); assert.equal(round[0].seenToday,false);
  assert.equal(round.find(r=>r.patientId==="2").seenToday,true);
  const ot=logic.otListTomorrow(records,NOW);
  assert.equal(ot[0].procedure,"DHS"); assert.equal(ot[0].confirmed,true);
  const check=logic.dischargeChecklist(records,"1");
  assert.equal(check.doneCount,1); assert.equal(check.ready,false);
  const low=logic.stockLowList([{name:"DCS plate",size:"",category:"DCS",quantity:0,minimumStock:2},
    {name:"Screw",size:"",category:"",quantity:50,minimumStock:5}]);
  assert.equal(low.length,1); assert.match(low[0].label,/DCS plate: 0 left/);
  const due=logic.followUpDueList(records,NOW);
  assert.equal(due.length,1); assert.equal(due[0].overdue,true);
  const crit=logic.criticalLabList(records);
  assert.equal(crit.length,1); assert.equal(crit[0].test,"Hb");
  assert.equal(logic.isCriticalLab("13","12-16"),false);
  const report=logic.doctorWorkReport(records,"2026-12-01","2026-12-31");
  assert.ok(report[0].notes>=1);
  const tl=logic.patientTimeline(records,{id:"1",mrNo:"1",name:"Ali",diagnosis:"Femur",procedure:"DHS",date:""});
  assert.match(tl.text,/Patient Timeline — Ali \(MR 1\)/);
  const board=logic.bedWardBoard(records,18);
  assert.equal(board.admittedCount,2); assert.equal(board.freeQr,18);
  assert.equal(board.groups[0].beds[0].bed,"1");
  const hand=logic.handoverDraft(records,[{name:"DCS",size:"",category:"",quantity:0,minimumStock:1}],NOW);
  assert.match(hand,/Handover — 2026-12-27/); assert.match(hand,/Critical labs/);
});

test("features home: Dept side menu + AI Open now, backup kinds",()=>{
  assert.match(dept,/Rounds & Lists/);
  assert.match(dept,/FEATURES\.map/);
  assert.match(dept,/DeptFeatures/);
  for(const id of ["ward-round","ot-list","discharge-checklist","stock-low",
    "followup-due","critical-lab","doctor-report","timeline","bed-board","handover"]){
    assert.match(features,new RegExp(id.replace("-","\\-")) ,id);
  }
  assert.match(store,/"ward_round", "discharge_checklist", "handover_note"/);
  assert.match(features,/queueDriveBackupForTable\("dept_records"\)/);
  assert.match(features,/Staff view only|canWrite/);
  for(const q of ["ward round","ot list tomorrow","discharge checklist",
    "follow-up due list","critical lab alert","doctor work report",
    "patient timeline print","bed board","handover note"]){
    const a=actions.resolveAiAction(q,"doctor");
    assert.ok(a?.action?.route?.includes("feature="),q+" -> "+JSON.stringify(a));
  }
});

test("face vitals fullscreen live scanning design",()=>{
  const face=read("frontend/src/components/face-vitals.tsx");
  assert.match(face,/face-vitals-fullscreen-scan/);
  assert.match(face,/face-vitals-scan-line/);
  assert.match(face,/face-vitals-corner-/);
  assert.match(face,/face-vitals-oval-glow/);
  assert.match(face,/face-vitals-live-chips/);
  assert.match(face,/face-vitals-countdown-ring/);
  assert.match(face,/face-vitals-waveform/);
  assert.match(face,/face-vitals-minimize/);
  assert.match(face,/face-vitals-scan-close/);
  assert.match(face,/face-vitals-result-sheet/);
  assert.match(face,/\{!scanning && \(<View testID="face-vitals-accurate-bp"/);
  assert.match(assistant,/\{!showFace && !showNotes &&/); // chat/inputs hidden, no top overlap
});
