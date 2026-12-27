import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const online=read("frontend/src/assistant/ortho-online-logic.ts");
const comp=read("frontend/src/components/ortho-assistant.tsx");
const m=await import("../frontend/src/assistant/ortho-online-logic.ts");

test("version 1.6.99",()=>assert.equal(app.version,"1.6.99"));
test("online intent: medicine/dose/implant/operation, app help stays local",()=>{
  assert.equal(m.parseOnlineIntent("paracetamol dose 20 kg").kind,"dose");
  assert.equal(m.parseOnlineIntent("paracetamol dose 20 kg").term,"acetaminophen");
  assert.equal(m.parseOnlineIntent("what is DHS implant").term,"dynamic hip screw");
  assert.equal(m.parseOnlineIntent("total knee replacement operation info").kind,"operation");
  assert.equal(m.parseOnlineIntent("pending notes"),null);
  assert.equal(m.parseOnlineIntent("operation note how write"),null);
  assert.equal(m.parseOnlineIntent("purpose of this app"),null);
});
test("dose math exact from sourced fixture",()=>{
  const rule=m.parseDoseRule("Children: 10 to 15 mg/kg/dose every 6 hours. Maximum 75 mg/kg/day.");
  assert.ok(rule);
  const out=m.calculateDose(rule,20,{concentrationMgPerMl:32});
  assert.match(out,/Per dose: 200–300 mg/);
  assert.match(out,/800–1200 mg\/day/);
  assert.match(out,/Max: 1500 mg\/day/);
  assert.match(out,/6\.3–9\.4 ml/);
  const over=m.calculateDose(rule,20,{});
  assert.doesNotMatch(over,/Above max/);
  const capRule=m.parseDoseRule("15 mg/kg/dose every 4 hours. Maximum 60 mg/kg/day.");
  assert.match(m.calculateDose(capRule,10,{}),/Above max 600 mg\/day/);
});
test("unclear/conflicting dose refuses calculation",()=>{
  assert.equal(m.parseDoseRule("Take 2 tablets every 6 hours."),null);
  assert.equal(m.parseDoseRule("5 mg/kg/dose. Severe: 20 mg/kg/dose."),null);
});
test("zero Supabase, no patient data sent, allowed sources only, no key",()=>{
  for(const src of [online,comp]){
    assert.doesNotMatch(src,/from\s+["'][^"']*supabase|createClient/i);
    assert.doesNotMatch(src,/api[_-]?key/i);
  }
  assert.match(online,/api\.fda\.gov/);
  assert.match(online,/rxnav\.nlm\.nih\.gov/);
  assert.match(online,/en\.wikipedia\.org/);
  assert.doesNotMatch(online,/mrNo|mr_no|patient\.name|selected\.patient/i);
  assert.match(online,/ai_online_cache_v1/);
  assert.match(comp,/AsyncStorage/);
  assert.match(comp,/Clear online cache|clearOnlineCache/);
});
test("online only on ask, timeout, source+date shown, never auto-save",()=>{
  assert.match(online,/AbortController/);
  assert.match(online,/fetchedAt/);
  assert.match(comp,/parseOnlineIntent/);
  assert.match(comp,/Searching online/);
  assert.doesNotMatch(comp,/INSERT INTO|runSync\(/);
});
test("medicine fetch parses label fixture, dose from label text",async()=>{
  const fetchFn=async(url)=>{
    if(String(url).includes("rxnav")) return {ok:true,json:async()=>({suggestionGroup:{suggestionList:{suggestion:[]}}})};
    return {ok:true,json:async()=>({results:[{
      set_id:"abc-123",
      openfda:{generic_name:["ACETAMINOPHEN"],brand_name:["TYLENOL"]},
      indications_and_usage:["Indicated for fever and pain."],
      dosage_and_administration:["Children 10 to 15 mg/kg/dose every 6 hours. Maximum 75 mg/kg/day."],
      contraindications:["Hypersensitivity."],
    }]})};
  };
  const a=await m.answerOnline({kind:"dose",term:"acetaminophen",weightKg:20},fetchFn);
  assert.match(a.text,/Per dose: 200–300 mg/);
  assert.equal(a.sourceName,"openFDA label");
  assert.match(a.sourceUrl,/dailymed/);
  assert.match(a.fetchedAt,/^\d{4}-\d{2}-\d{2}$/);
});
