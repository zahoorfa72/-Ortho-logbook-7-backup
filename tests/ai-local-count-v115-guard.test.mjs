import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const logic=await import("../frontend/src/assistant/ortho-assistant-logic.ts");
const online=await import("../frontend/src/assistant/ortho-online-logic.ts");
const sheet=fs.readFileSync("frontend/src/components/ortho-assistant.tsx","utf8");
test("count questions local: dr/users/patients/staff/pending, typo + Roman Urdu, never online",()=>{
  assert.equal(logic.countIntent("How much dr. In app"),"doctors");
  assert.equal(logic.countIntent("how many doctors in app"),"doctors");
  assert.equal(logic.countIntent("kitne doctor hain app me"),"doctors");
  assert.equal(logic.countIntent("how many docter"),"doctors");
  assert.equal(logic.countIntent("how many users"),"users");
  assert.equal(logic.countIntent("total patients"),"patients");
  assert.equal(logic.countIntent("how many staff"),"staff");
  assert.equal(logic.countIntent("how many pending"),"pending");
  assert.equal(logic.countIntent("femur fracture pictures"),null);
  assert.equal(online.parseOnlineIntent("How much dr. In app"),null);
  const out=logic.formatCounts("doctors",{doctors:3,doctorNames:["A","B","C"],staff:2,admins:1,users:5,patients:9,admitted:1,pending:4});
  assert.match(out,/Doctors in app: 3/);
  assert.ok(sheet.indexOf("countIntent(command)") < sheet.indexOf("resolveAiAction(command"));
  assert.ok(sheet.includes("FROM users WHERE disabled=0"));
});
test("bare M.ismail / 2121 local patient search, Notes short, never online",()=>{
  assert.equal(logic.barePatientQuery("M.ismail"),"M.ismail");
  assert.equal(logic.barePatientQuery("2121"),"2121");
  assert.equal(logic.barePatientQuery("MR 2121"),"2121");
  assert.equal(logic.barePatientQuery("femur fracture"),null);
  assert.equal(logic.barePatientQuery("augmentin dose"),null);
  assert.equal(logic.isNotesAsk("Notes"),true);
  assert.ok(sheet.indexOf("barePatientQuery(command)") < sheet.indexOf("const online = parseOnlineIntent(command)"));
  for(const id of ["ortho-assistant-patient-go","ortho-assistant-patient-note","ortho-assistant-patient-implant"])
    assert.ok(sheet.includes(id),id);
  assert.ok(sheet.includes("Pending notes — tap Open now."));
  assert.ok(sheet.includes("LOWER(mr_no) = ?")); // exact MR first
});
