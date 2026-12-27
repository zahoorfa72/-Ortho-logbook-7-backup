import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const online=read("frontend/src/assistant/ortho-online-logic.ts");
const comp=read("frontend/src/components/ortho-assistant.tsx");
const face=read("frontend/src/components/face-vitals.tsx");
const m=await import("../frontend/src/assistant/ortho-online-logic.ts");
const logic=await import("../frontend/src/assistant/ortho-assistant-logic.ts");
const fv=await import("../frontend/src/assistant/face-vitals-logic.ts");

test("version 1.7.0",()=>assert.equal(app.version,"1.7.3"));
test("exact screenshot: Who iam in this app -> local who am i",()=>{
  assert.equal(logic.isWhoAmI("Who iam in this app"),true);
  const a=logic.answerWhoAmI({name:"Zahoor",role:"admin",designation:"HOD"});
  assert.match(a,/You are Zahoor/); assert.match(a,/Role in this app: admin/);
  assert.match(a,/not sent online/);
  assert.equal(m.parseOnlineIntent("Who iam in this app"),null);
});
test("exact screenshot: Femur fracture + pictures -> medical/picture",()=>{
  const a=m.parseOnlineIntent("Femur fracture");
  assert.equal(a.kind,"medical"); assert.equal(a.term,"femur fracture"); assert.equal(a.strong,true);
  const b=m.parseOnlineIntent("Femur fracture pictures");
  assert.equal(b.kind,"picture"); assert.equal(b.term,"femur fracture"); assert.equal(b.wantsPicture,true);
});
test("exact screenshot: augmentin 60kg brand+generic, panadol concise",async()=>{
  const intent=m.parseOnlineIntent("The patient weight 60kg how i use dosage of augmentin");
  assert.equal(intent.kind,"dose"); assert.equal(intent.brand,"augmentin");
  assert.equal(intent.term,"amoxicillin and clavulanate potassium"); assert.equal(intent.weightKg,60);
  const urls=[];
  const fetchFn=async(url)=>{
    urls.push(String(url));
    if(String(url).includes("brand_name")) return {ok:true,json:async()=>({results:[{
      set_id:"aug-1", openfda:{generic_name:["AMOXICILLIN AND CLAVULANATE POTASSIUM"],brand_name:["AUGMENTIN"]},
      indications_and_usage:["Indicated for bacterial infections of ear, sinus, lung and skin. Long extra text here that should not dump fully into the answer at all."],
      dosage_and_administration:["Adults: 500 mg tablet every 12 hours or 250 mg every 8 hours. Children: 25 to 45 mg/kg/day divided every 12 hours."],
      contraindications:["Hypersensitivity to penicillin."],
    }]})};
    return {ok:false,status:404,json:async()=>({})};
  };
  const a=await m.answerOnline(intent,fetchFn);
  assert.match(a.text,/Amoxicillin And Clavulanate Potassium \(Augmentin\)/);
  assert.match(a.text,/adult label, 60 kg/); assert.match(a.text,/500 mg/);
  assert.ok(a.text.length<900, "concise not raw dump: "+a.text.length);
  const pan=m.parseOnlineIntent("Panadol usage");
  assert.equal(pan.term,"acetaminophen"); assert.equal(pan.brand,"panadol");
});
test("femur fracture pictures returns remote image URL, not stored",async()=>{
  const fetchFn=async(url)=>{
    const u=String(url);
    if(u.includes("opensearch")) return {ok:true,json:async()=>[ "femur fracture", ["Femur fracture"], [], []]};
    if(u.includes("commons.wikimedia")) return {ok:true,json:async()=>({query:{pages:[{
      title:"File:Femur fracture x-ray.jpg",
      imageinfo:[{mime:"image/jpeg",thumburl:"https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Femur.jpg/640px-Femur.jpg",
        url:"https://upload.wikimedia.org/wikipedia/commons/a/ab/Femur.jpg",
        descriptionurl:"https://commons.wikimedia.org/wiki/File:Femur_fracture_x-ray.jpg"}]}]}})};
    return {ok:true,json:async()=>({title:"Femur fracture",description:"broken thigh bone",
      extract:"A femur fracture is a break in the thigh bone. It usually needs urgent hospital care. Treatment depends on type and place.",
      content_urls:{desktop:{page:"https://en.wikipedia.org/wiki/Femur_fracture"}}})};
  };
  const a=await m.answerOnline(m.parseOnlineIntent("Femur fracture pictures"),fetchFn);
  assert.match(a.imageUrl,/^https:\/\/(thumb|upload)\.wikimedia\.org\//);
  assert.match(a.text,/What:/); assert.equal(a.sourceName,"Wikipedia");
  for(const src of [online,comp,face]){
    assert.doesNotMatch(src,/from\s+["'][^"']*supabase|createClient/i);
    assert.doesNotMatch(src,/drive\.google|googleapis\.com\/drive/i);
  }
  assert.match(comp,/not saved in Supabase\/Drive/);
  assert.match(online,/commons\.wikimedia\.org/);
});
test("error states distinguish offline vs notfound",async()=>{
  const off=async()=>{ throw new TypeError("Failed to fetch"); };
  const offAns=await m.answerOnline(m.parseOnlineIntent("Femur fracture pictures"),off);
  assert.match(offAns.text,/No internet on this device/); assert.ok(offAns.images?.length>=1);
  assert.match(comp,/No internet on this device/);
  assert.match(comp,/Not found in medical sources/);
  assert.match(comp,/Medical sources busy/);
});
test("face vitals: synthetic 72 pulse median, low quality refuses",()=>{
  const mk=(amp,motion,light)=>Array.from({length:450},(_,i)=>{
    const t=i*100, sec=i/10;
    return {t, green:120+amp*Math.sin(2*Math.PI*1.2*sec),
      brightness:light+3*Math.sin(2*Math.PI*0.25*sec), motion,
      eyeDark:0.08+(i%70<3?0.15:0), mouthDark:0.05, browDark:0.04};
  });
  const good=fv.estimateFaceVitals(mk(2.5,1,130));
  assert.equal(good.ok,true, JSON.stringify(good));
  assert.ok(Math.abs(good.pulse-72)<=4, "pulse "+good.pulse);
  assert.ok(good.breathing && Math.abs(good.breathing-15)<=3, "breathing "+good.breathing);
  assert.ok(good.blinks>0);
  const bad=fv.estimateFaceVitals(mk(0.01,30,20));
  assert.equal(bad.ok,false); assert.equal(bad.pulse,undefined);
  const short=fv.estimateFaceVitals(mk(2.5,1,130).slice(0,100));
  assert.equal(short.ok,false);
});
test("face vitals in AI, consent, confirm save, no storage, honest limits",()=>{
  assert.match(comp,/Live face vitals/);
  assert.match(face,/face-vitals-consent/);
  assert.match(face,/face-vitals-confirm/);
  assert.match(face,/FACE_VITALS_SOURCE/);
  assert.match(face,/Cannot measure BP, SpO2, temperature from face/);
  assert.match(face,/combined APK/);
  assert.doesNotMatch(face,/AsyncStorage|localStorage|upload|INSERT INTO/i);
  assert.doesNotMatch(face,/110%|medical-grade accurate/i);
});
test("BP face: no calibration refuses, calibrated range only",()=>{
  const good={ok:true,pulse:78,quality:90,confidence:"high",expression:[],blinks:5,seconds:45};
  assert.equal(fv.estimateBpTrend(good,null).ok,false);
  assert.match(fv.estimateBpTrend(good,null).reason,/refused/);
  assert.equal(fv.estimateBpTrend(good,{sys:120,dia:80,minutesAgo:600}).ok,false);
  assert.equal(fv.estimateBpTrend({...good,quality:60},{sys:120,dia:80,minutesAgo:10}).ok,false);
  const bp=fv.estimateBpTrend(good,{sys:120,dia:80,minutesAgo:10,pulseAtCalibration:72});
  assert.equal(bp.ok,true); assert.ok(bp.sysRange[1]-bp.sysRange[0]===24);
  assert.match(face,/BP estimate only — confirm with cuff, do not treat from this/);
  assert.match(face,/bp: ""/);
});
test("accurate BP: manual cuff + bluetooth 0x1810 parse, android honest",()=>{
  const buf=new ArrayBuffer(9); const v=new DataView(buf);
  v.setUint8(0,0x04); v.setUint16(1,120,true); v.setUint16(3,80,true); v.setUint16(5,93,true); v.setUint16(7,72,true);
  assert.deepEqual(fv.parseBpMeasurement(v),{sys:120,dia:80,map:93,pulse:72});
  assert.match(face,/Accurate BP options/);
  assert.match(face,/Source: cuff \(doctor measured/);
  assert.match(face,/0x1810/); assert.match(face,/0x2a35/);
  assert.match(face,/combined APK/);
});
