import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const online=read("frontend/src/assistant/ortho-online-logic.ts");
const comp=read("frontend/src/components/ortho-assistant.tsx");
const face=read("frontend/src/components/face-vitals.tsx");
const m=await import("../frontend/src/assistant/ortho-online-logic.ts");
const fv=await import("../frontend/src/assistant/face-vitals-logic.ts");

test("version 1.6.98",()=>{assert.equal(app.version,"1.6.98");assert.equal(app.runtimeVersion,"1.6.98");});

test("exact: Femur Fracture picture, slow text source -> picture fallback parallel",async()=>{
  const order=[];
  const fetchFn=async(url)=>{
    const u=String(url); order.push(u.includes("commons")?"commons":u.includes("opensearch")?"search":"summary");
    if(u.includes("commons.wikimedia")) return {ok:true,json:async()=>({query:{pages:[{
      title:"File:Femur fracture x-ray.jpg",
      imageinfo:[{mime:"image/jpeg",thumburl:"https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Femur.jpg/640px-Femur.jpg",
        url:"https://upload.wikimedia.org/wikipedia/commons/a/ab/Femur.jpg",
        descriptionurl:"https://commons.wikimedia.org/wiki/File:Femur_fracture_x-ray.jpg"}]}]}})};
    // text sources busy/slow every time
    return {ok:false,status:503,json:async()=>({})};
  };
  const a=await m.answerOnline(m.parseOnlineIntent("Femur Fracture picture"),fetchFn);
  assert.match(a.imageUrl,/^https:\/\/upload\.wikimedia\.org\//);
  assert.equal(a.sourceName,"Wikimedia Commons");
  assert.equal(order[0],"commons","picture starts first/parallel, not after text timeout");
  assert.match(online,/Promise\.any/); assert.match(online,/fetchJsonRetry/);
});

test("picture retry: first commons fails, retry succeeds",async()=>{
  let n=0;
  const fetchFn=async(url)=>{
    const u=String(url);
    if(u.includes("commons.wikimedia")){ n++;
      if(n===1) return {ok:false,status:503,json:async()=>({})};
      return {ok:true,json:async()=>({query:{pages:[{title:"File:Femur fracture x-ray.jpg",
        imageinfo:[{mime:"image/jpeg",thumburl:"https://upload.wikimedia.org/x/Femur.jpg",
        descriptionurl:"https://commons.wikimedia.org/wiki/File:Femur_fracture_x-ray.jpg"}]}]}})}; }
    return {ok:true,json:async()=>({title:"Femoral fracture",extract:"A femoral fracture is a break in the thigh bone. It needs urgent care. Treatment varies.",
      content_urls:{desktop:{page:"https://en.wikipedia.org/wiki/Femoral_fracture"}}})};
  };
  const a=await m.answerOnline(m.parseOnlineIntent("Femur fracture pictures"),fetchFn);
  assert.ok(n>=2,"retried"); assert.match(a.imageUrl,/upload\.wikimedia/); assert.match(a.text,/What:/);
});

const mk=(bpm,secs,fps,amp=2.5,light=130,motion=1)=>Array.from({length:Math.round(secs*fps)},(_,i)=>{
  const sec=i/fps;
  // sharp-ish waveform with harmonics (225-fake shape)
  const g=120+amp*Math.sin(2*Math.PI*(bpm/60)*sec)+amp*0.55*Math.sin(2*Math.PI*3*(bpm/60)*sec+0.6);
  return {t:Math.round(i*(1000/fps)),green:g,brightness:light+3*Math.sin(2*Math.PI*0.25*sec),motion,
    eyeDark:0.08+(i%Math.round(fps*3.5)<2?0.15:0),mouthDark:0.05,browDark:0.04};
});

test("synthetic 75 pulse is 75, never 225 (20s, 10fps and 20fps)",()=>{
  for(const fps of [10,20]){
    const r=fv.estimateFaceVitals(mk(75,20,fps));
    assert.equal(r.ok,true,JSON.stringify(r));
    assert.ok(Math.abs(r.pulse-75)<=5,"fps "+fps+" pulse "+r.pulse);
    assert.ok(r.pulse<=180); assert.ok(r.quality<100,"quality honest "+r.quality);
    assert.ok(r.seconds<=30);
  }
});

test("black camera frames refuse, no number",()=>{
  const r=fv.estimateFaceVitals(mk(75,20,20,0.01,8,0));
  assert.equal(r.ok,false); assert.equal(r.pulse,undefined); assert.match(r.reason,/black/i);
  assert.ok(r.quality<=10);
});

test("duration: 20s default, hard max 30",()=>{
  assert.equal(fv.FACE_MEASURE_SECONDS,20); assert.equal(fv.FACE_MAX_SECONDS,30);
  assert.match(face,/FACE_MEASURE_SECONDS/); assert.match(face,/Start 20s measure/);
  assert.doesNotMatch(face,/45s|45 seconds|MEASURE_SECONDS = 45/);
  const long=fv.estimateFaceVitals(mk(72,69,10));
  assert.ok(long.seconds<=30,"capped "+long.seconds);
});

test("layout: oval inside, cuff inputs wrap, short English, gradient button",()=>{
  assert.match(face,/marginLeft: -65/); assert.match(face,/maxWidth: 320/);
  assert.match(face,/flexWrap: "wrap"/); assert.match(face,/minWidth: 88/);
  assert.doesNotMatch(face,/karen|chahiye|nahi|rakhen|dhundh/);
  assert.match(comp,/LinearGradient/); assert.match(comp,/ortho-assistant-face-vitals/);
  assert.match(comp,/name="heart"/); assert.match(comp,/name="pulse"/);
  assert.doesNotMatch(comp,/45s still/);
});
