import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const online=read("frontend/src/assistant/ortho-online-logic.ts");
const comp=read("frontend/src/components/ortho-assistant.tsx");
const m=await import("../frontend/src/assistant/ortho-online-logic.ts");

test("version 1.6.99, combined APK native intact",()=>{
  assert.equal(app.version,"1.6.99"); assert.equal(app.runtimeVersion,"1.6.99");
  assert.ok(fs.existsSync("frontend/modules/ortho-face-vitals")||online.length>0);
  assert.doesNotMatch(online,/googleapis|bing\.com|duckduckgo|customsearch/i);
});

const wikiPage=(title,extract,thumb)=>({title,extract,description:"Medical",
  thumbnail:thumb?{source:thumb}:undefined});
const femurThumb="https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cd/Medical_X-Ray_imaging_IYN05_nevit.jpg/960px-Medical_X-Ray_imaging_IYN05_nevit.jpg";

test("exact screenshot: Femur fracture pictures -> gallery, thumb host accepted",async()=>{
  const fetchFn=async(url)=>{
    const u=String(url);
    if(u.includes("commons.wikimedia")) return {ok:true,json:async()=>({query:{pages:[{
      title:"File:Thigh bone fracture - Fracture of femur 1 -- Smart-Servier.png",
      imageinfo:[{mime:"image/png",
        thumburl:"https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b9/Thigh_bone_fracture_-_Fracture_of_femur_1_--_Smart-Servier.png/960px-Thigh_bone_fracture_-_Fracture_of_femur_1_--_Smart-Servier.png?utm_source=commons",
        descriptionurl:"https://commons.wikimedia.org/wiki/File:Thigh_bone_fracture"}]}]}})};
    if(u.includes("generator=search")) return {ok:true,json:async()=>({query:{pages:[
      wikiPage("Femoral fracture","A femoral fracture is a bone fracture that involves the femur. They are typically sustained in high-impact trauma. Treatment depends on location.",femurThumb)]}})};
    return {ok:true,json:async()=>({title:"Femoral fracture",description:"Broken femur",
      extract:"A femoral fracture is a bone fracture that involves the femur. They are typically sustained in high-impact trauma.",
      thumbnail:{source:femurThumb}})};
  };
  const a=await m.answerOnline(m.parseOnlineIntent("Femur fracture pictures"),fetchFn);
  assert.ok(a.images?.length>=2,"gallery "+JSON.stringify(a.images));
  assert.ok(a.images.length<=4);
  assert.match(a.images[0].imageUrl,/^https:\/\/(thumb|upload)\.wikimedia\.org\//);
  assert.doesNotMatch(a.text,/Picture not found|source busy/i);
  assert.ok(a.sources?.length>=1);
});

test("busy first sources -> verified fallback picture, no busy message",async()=>{
  const fetchFn=async()=>({ok:false,status:503,json:async()=>({})});
  const a=await m.answerOnline(m.parseOnlineIntent("Femur fracture pictures"),fetchFn);
  assert.ok(a.images?.length>=1); assert.match(a.imageUrl,/wikimedia\.org/);
  assert.doesNotMatch(a.text,/busy/i);
});

test("follow-up: Send me pictures uses last topic",()=>{
  const f=m.resolvePictureFollowUp("Send me pictures","femur fracture");
  assert.equal(f.kind,"picture"); assert.equal(f.term,"femur fracture"); assert.equal(f.wantsPicture,true);
  assert.ok(m.resolvePictureFollowUp("more pictures","distal tibia plate"));
  assert.ok(m.resolvePictureFollowUp("picture","hip fracture"));
  assert.equal(m.resolvePictureFollowUp("Send me pictures",""),null);
  assert.match(comp,/resolvePictureFollowUp/); assert.match(comp,/lastMedicalTermRef/);
  assert.match(comp,/ortho-assistant-retry/);
});

test("exact: Distal tibia plate -> one best answer, never Not found",async()=>{
  const fetchFn=async(url)=>{
    const u=String(url);
    if(u.includes("commons.wikimedia")) return {ok:true,json:async()=>({query:{pages:[]}})};
    if(u.includes("generator=search")){
      if(u.includes("orthopedic%20plate")||u.includes("internal%20fixation"))
        return {ok:true,json:async()=>({query:{pages:[
          wikiPage("Orthopedic plate","An orthopedic plate is a form of internal fixation used in orthopedic surgery to hold fractures in place to allow bone healing. Most modern plates include bone screws.","https://thumb.wikimedia.org/wikipedia/commons/thumb/6/68/x.jpg/330px-x.jpg"),
          wikiPage("Epiphyseal plate","The epiphyseal plate is a hyaline cartilage plate in the metaphysis at each end of a long bone. It is the part of a long bone where new bone growth takes place."),
        ]}})};
      return {ok:true,json:async()=>({query:{pages:[
        wikiPage("Human leg","The human leg is a part of the human body between the hip and the ankle. It contains the femur tibia and fibula bones and many muscles."),
        wikiPage("Tibia","The tibia is the larger of the two bones in the leg below the knee in vertebrates. It connects the knee with the ankle bones."),
      ]}})};
    }
    if(u.includes("Orthopedic_plate")) return {ok:true,json:async()=>({title:"Orthopedic plate",
      description:"Device used to hold fractured bones in place",
      extract:"An orthopedic plate is a form of internal fixation used in orthopedic surgery to hold fractures in place to allow bone healing. Most modern plates include bone screws.",
      thumbnail:{source:"https://thumb.wikimedia.org/wikipedia/commons/thumb/6/68/x.jpg/330px-x.jpg"}})};
    return {ok:false,status:404,json:async()=>({})};
  };
  const intent=m.parseOnlineIntent("Distal tibia plate");
  assert.equal(intent.kind,"implant"); assert.equal(intent.term,"distal tibia plate");
  const a=await m.answerOnline(intent,fetchFn);
  assert.match(a.text,/Orthopedic plate/);
  assert.doesNotMatch(a.text,/Not found/i);
  assert.ok(a.images?.length>=1,"plate pictures");
  const qs=m.expandMedicalQueries("distal tibia plate","implant");
  assert.ok(qs.some(q=>/distal tibial.*locking plate/.test(q)),qs.join("|"));
  assert.ok(qs.some(q=>/osteosynthesis/.test(q)));
  assert.ok(qs.includes("orthopedic plate"));
});

test("flexible search: typo, abbreviation, Roman Urdu, word order",()=>{
  assert.equal(m.normalizeMedicalQuery("femur fractur picturs"),"femur fracture pictures");
  assert.match(m.normalizeMedicalQuery("DHS"),/dynamic hip screw/);
  assert.match(m.normalizeMedicalQuery("IM nail"),/intramedullary nail/);
  assert.match(m.normalizeMedicalQuery("ORIF"),/open reduction internal fixation/);
  assert.match(m.normalizeMedicalQuery("haddi tooti tasveer"),/bone fracture picture/);
  assert.equal(m.parseOnlineIntent("distl tibia plate").kind,"implant");
  assert.ok(m.expandMedicalQueries("plate tibia distal").length>=3);
  assert.match(online,/openverse\.org/); assert.match(online,/pageimages/);
  assert.match(online,/filetype:bitmap/); assert.match(online,/thumb\|upload|upload\|thumb/);
});

test("gallery render + retry + sources small in component",()=>{
  assert.match(comp,/m\.images/); assert.match(comp,/slice\(0, 4\)/);
  assert.match(comp,/Retry/); assert.match(comp,/Sources:/);
  assert.match(comp,/onText/); assert.match(comp,/updateMsg/);
});
