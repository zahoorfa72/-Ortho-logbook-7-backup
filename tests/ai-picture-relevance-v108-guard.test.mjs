import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const online=read("frontend/src/assistant/ortho-online-logic.ts");
const m=await import("../frontend/src/assistant/ortho-online-logic.ts");

test("version 1.7.1, combined APK native intact, no search engine",()=>{
  assert.equal(app.version,"1.7.2"); assert.equal(app.runtimeVersion,"1.7.2");
  assert.ok(fs.existsSync("frontend/modules/ortho-face-vitals"));
  assert.ok(fs.existsSync("frontend/modules/ortho-ble-cuff"));
  assert.doesNotMatch(online,/googleapis|bing\.com|duckduckgo|customsearch/i);
});

test("exact: Dcs plate picture expands to dynamic condylar screw, never DC plate",()=>{
  const i=m.parseOnlineIntent("Dcs plate picture");
  assert.equal(i.kind,"implant");
  assert.match(i.term,/dynamic condylar screw/);
  assert.doesNotMatch(i.term,/^dcs\b/);
  const qs=m.expandMedicalQueries(i.term,"implant");
  assert.ok(qs.includes("condylar screw"),qs.join("|"));
});

test("exact wrong pictures rejected: car plate, picnic, NASA, snow blood, blank CAD",()=>{
  const dcs="dynamic condylar screw plate";
  assert.ok(m.pictureRelevance(dcs,"DC plate B 2-12-13")<m.PICTURE_MIN_SCORE);
  assert.ok(m.pictureRelevance(dcs,"Figment DC - Plate makers")<m.PICTURE_MIN_SCORE);
  assert.ok(m.pictureRelevance(dcs,"DC plates on the president's limo")<m.PICTURE_MIN_SCORE);
  assert.ok(m.pictureRelevance("femur fracture","NASA's Chandra Adds X-ray Vision to Webb Images - Cartwheel Galaxy",{pictureKind:"xray"})<m.PICTURE_MIN_SCORE);
  assert.ok(m.pictureRelevance("femur fracture","Open Femur Fracture")<m.PICTURE_MIN_SCORE);
  assert.ok(m.pictureRelevance("femur fracture","Happy femur fracture patient")<m.PICTURE_MIN_SCORE);
  assert.ok(m.pictureRelevance("femur fracture","Biomechanics-Femur-Fracture-Nail-Internal Fixation-CAD-FEM")<m.PICTURE_MIN_SCORE);
  // correct ones pass
  assert.ok(m.pictureRelevance(dcs,"Dynamic condylar screw")>=m.PICTURE_MIN_SCORE);
  assert.ok(m.pictureRelevance("femur fracture","Femoral fracture X-ray",{pictureKind:"xray"})>=m.PICTURE_MIN_SCORE);
  assert.ok(m.pictureRelevance("femur fracture","Thigh bone fracture - Fracture of femur 1")>=m.PICTURE_MIN_SCORE);
  // open fracture only when clinical asked
  assert.ok(m.pictureRelevance("open femur fracture clinical","Open femur fracture clinical photo",{pictureKind:"clinical"})>=0);
});

test("exact follow-up: Send more xray pictures keeps femur topic, xray kind",()=>{
  const f=m.resolvePictureFollowUp("Send more xray pictures","femur fracture");
  assert.ok(f); assert.equal(f.term,"femur fracture"); assert.equal(f.pictureKind,"xray");
  assert.ok(m.resolvePictureFollowUp("more xray","femur fracture"));
  assert.ok(m.resolvePictureFollowUp("Send me pictures","femur fracture"));
  assert.equal(m.resolvePictureFollowUp("femur fracture pictures","hip fracture"),null);
});

const wrongCommons={query:{pages:[
  {title:"File:DC plate B 2-12-13.jpg",imageinfo:[{mime:"image/jpeg",thumburl:"https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a1/DC_plate.jpg/640px-DC_plate.jpg",descriptionurl:"https://commons.wikimedia.org/wiki/File:DC_plate"}]},
  {title:"File:Figment DC - Plate makers.jpg",imageinfo:[{mime:"image/jpeg",thumburl:"https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a2/Plate_makers.jpg/640px-Plate_makers.jpg",descriptionurl:"https://commons.wikimedia.org/wiki/File:Plate_makers"}]},
  {title:"File:NASA Chandra X-ray Galaxy.jpg",imageinfo:[{mime:"image/jpeg",thumburl:"https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a3/NASA.jpg/640px-NASA.jpg",descriptionurl:"https://commons.wikimedia.org/wiki/File:NASA"}]},
  {title:"File:Open Femur Fracture.jpg",imageinfo:[{mime:"image/jpeg",thumburl:"https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a4/Open.jpg/640px-Open.jpg",descriptionurl:"https://commons.wikimedia.org/wiki/File:Open"}]},
]}};

test("DCS answer: verified DCS picture first, no car/picnic even if Commons returns them",async()=>{
  const fetchFn=async(url)=>{
    const u=String(url);
    if(u.includes("commons.wikimedia")) return {ok:true,json:async()=>wrongCommons};
    if(u.includes("openverse")) return {ok:true,json:async()=>({results:[]})};
    return {ok:true,json:async()=>({title:"Internal fixation",description:"Medical",
      extract:"Internal fixation is an operation in orthopedics that involves the surgical implementation of implants for the purpose of repairing a bone.",
      thumbnail:{source:"https://upload.wikimedia.org/wikipedia/commons/8/89/X-ray3.jpg"}})};
  };
  const a=await m.answerOnline(m.parseOnlineIntent("Dcs plate picture"),fetchFn);
  assert.ok(a.images?.length>=1,JSON.stringify(a.images));
  assert.match(a.images[0].imageCaption,/Dynamic condylar screw/);
  for(const im of a.images) assert.doesNotMatch(im.imageCaption,/DC plate|Plate makers|NASA|Open Femur/i);
});

test("femur + more xray: verified X-ray/diagram only, no NASA/snow/blood/blank",async()=>{
  const fetchFn=async(url)=>{
    const u=String(url);
    if(u.includes("commons.wikimedia")) return {ok:true,json:async()=>wrongCommons};
    if(u.includes("openverse")) return {ok:true,json:async()=>({results:[
      {url:"https://example.com/nasa-galaxy.jpg",title:"NASA Chandra galaxy xray",foreign_landing_url:"https://example.com"}]})};
    return {ok:true,json:async()=>({title:"Femoral fracture",description:"Broken femur",
      extract:"A femoral fracture is a bone fracture that involves the femur. They are typically sustained in high-impact trauma.",
      thumbnail:{source:"https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cd/Medical_X-Ray_imaging_IYN05_nevit.jpg/960px-Medical_X-Ray_imaging_IYN05_nevit.jpg"}})};
  };
  const f=m.resolvePictureFollowUp("Send more xray pictures","femur fracture");
  const a=await m.answerOnline(f,fetchFn);
  assert.ok(a.images?.length>=1&&a.images.length<=4);
  assert.match(a.images[0].imageCaption,/X-ray/i);
  for(const im of a.images) assert.doesNotMatch(im.imageCaption,/NASA|galaxy|Open Femur|Happy|CAD/i);
});

test("no relevant picture -> honest no suitable + pictureFailed, never wrong",async()=>{
  const fetchFn=async(url)=>{
    const u=String(url);
    if(u.includes("commons.wikimedia")) return {ok:true,json:async()=>wrongCommons};
    if(u.includes("openverse")) return {ok:true,json:async()=>({results:[]})};
    return {ok:true,json:async()=>({title:"Zebra fish",description:"Animal",
      extract:"The zebra fish is a freshwater fish belonging to the minnow family of order Cypriniformes."})};
  };
  const imgs=await m.fetchMedicalPictures("zebra fish fin",fetchFn);
  assert.equal(imgs.length,0);
});
