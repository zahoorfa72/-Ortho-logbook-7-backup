import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const assistant=read("frontend/src/components/ortho-assistant.tsx");
const viewer=read("frontend/src/components/ZoomableImageViewer.tsx");
const face=read("frontend/src/components/face-vitals.tsx");
const kotlin=read("frontend/modules/ortho-face-vitals/android/src/main/java/expo/modules/orthofacevitals/OrthoFaceVitalsView.kt");
const logic=await import("../frontend/src/assistant/face-vitals-logic.ts");
const actions=await import("../frontend/src/assistant/ai-actions-logic.ts");

test("version 1.7.1 runtime, combined APK native intact",()=>{
  assert.equal(app.version,"1.7.1"); assert.equal(app.runtimeVersion,"1.7.1");
  assert.ok(fs.existsSync("frontend/modules/ortho-face-vitals"));
  assert.ok(fs.existsSync("frontend/modules/ortho-ble-cuff"));
});

test("picture tap opens in-app viewer, NOT direct link; Source button only external",()=>{
  assert.match(assistant,/testID="ortho-assistant-picture" onPress=\{\(\) => setPicViewer/);
  assert.doesNotMatch(assistant,/ortho-assistant-picture" onPress=\{\(\) => Linking\.openURL/);
  assert.match(assistant,/ZoomableImageViewer/);
  assert.match(assistant,/captions=\{picViewer/);
  // openURL only: text source line + viewer onSource
  assert.equal((assistant.match(/Linking\.openURL/g)||[]).length,2);
  assert.match(assistant,/onSource=\{/);
  assert.match(viewer,/image-viewer-source/);
  assert.match(viewer,/image-viewer-caption/);
  assert.match(viewer,/image-viewer-loading/);
  assert.match(viewer,/image-viewer-retry/);
  assert.match(viewer,/pinchScale/); assert.match(viewer,/swipeDirection/);
  assert.match(viewer,/doubleTapZoom/); assert.match(viewer,/BackHandler/);
  assert.match(assistant,/tap to view in app/);
});

test("detection states: no face / too far / too close / move / low light / moving / good",()=>{
  const d=logic.detectFaceFrame;
  assert.equal(d({brightness:10,motion:0,skinRatio:0}).state,"no-face");
  assert.equal(d({brightness:120,motion:0,skinRatio:0}).state,"no-face");
  assert.equal(d({brightness:35,motion:0,skinRatio:0.4,faceCx:0.5,faceCy:0.45,faceW:0.45}).state,"low-light");
  assert.equal(d({brightness:120,motion:0,skinRatio:0.4,faceCx:0.5,faceCy:0.45,faceW:0.15}).state,"too-far");
  assert.equal(d({brightness:120,motion:0,skinRatio:0.4,faceCx:0.5,faceCy:0.45,faceW:0.9}).state,"too-close");
  assert.equal(d({brightness:120,motion:0,skinRatio:0.4,faceCx:0.2,faceCy:0.45,faceW:0.45}).state,"move-right");
  assert.equal(d({brightness:120,motion:0,skinRatio:0.4,faceCx:0.8,faceCy:0.45,faceW:0.45}).state,"move-left");
  assert.equal(d({brightness:120,motion:0,skinRatio:0.4,faceCx:0.5,faceCy:0.15,faceW:0.45}).state,"move-down");
  assert.equal(d({brightness:120,motion:0,skinRatio:0.4,faceCx:0.5,faceCy:0.8,faceW:0.45}).state,"move-up");
  assert.equal(d({brightness:120,motion:20,skinRatio:0.4,faceCx:0.5,faceCy:0.45,faceW:0.45}).state,"moving");
  const good=d({brightness:120,motion:1,skinRatio:0.5,faceCx:0.5,faceCy:0.45,faceW:0.45});
  assert.equal(good.state,"good"); assert.equal(good.good,true); assert.ok(good.quality>=70);
});

test("auto countdown only after good 2s; duration max 30; low quality refuse",()=>{
  assert.equal(logic.countdownReady(1000,2999),false);
  assert.equal(logic.countdownReady(1000,3000),true);
  assert.equal(logic.countdownReady(null,99999),false);
  assert.equal(logic.FACE_MEASURE_SECONDS,20); assert.equal(logic.FACE_MAX_SECONDS,30);
  const black=Array.from({length:400},(_,i)=>({t:i*50,green:5,brightness:8,motion:0,eyeDark:0,mouthDark:0,browDark:0}));
  const r=logic.estimateFaceVitals(black); assert.equal(r.ok,false); assert.equal(r.pulse,undefined);
  assert.equal(logic.earlyFinishResult(black),null);
  const wave=logic.pulseWaveform(black); assert.equal(wave.length,42);
  assert.match(logic.liveExpression({eyeDark:0.1,mouthDark:0.3,browDark:0.2},null),/Mouth: open/);
});

test("live UI: detection feedback, countdown, quality meter, waveform, expression, native fields",()=>{
  assert.match(face,/face-vitals-detection/); assert.match(face,/face-vitals-countdown/);
  assert.match(face,/face-vitals-quality/); assert.match(face,/face-vitals-waveform/);
  assert.match(face,/Start live detection/); assert.match(face,/countdownReady/);
  assert.match(face,/earlyFinishResult/); assert.match(face,/skinRatio/);
  assert.match(face,/requireOptionalNativeModule/); // old APK safe probe
  assert.match(face,/needs the new combined APK/);
  assert.match(kotlin,/skinBlob/); assert.match(kotlin,/"skinRatio"/); assert.match(kotlin,/"faceCx"/);
  assert.doesNotMatch(face,/from "@\/src\/.*supabase|createClient/);
});

test("AI actions exact: pending notes + change name, Roman Urdu, routes",()=>{
  const p=actions.resolveAiAction("pending notes kholo","doctor");
  assert.equal(p.allowed,true); assert.equal(p.action.id,"pending-notes"); assert.equal(p.action.inAi,"pending-popup");
  const n=actions.resolveAiAction("naam change karna hai","staff");
  assert.equal(n.allowed,true); assert.equal(n.action.id,"change-name");
  assert.equal(n.action.route,"/settings?focus=profile");
  assert.equal(actions.resolveAiAction("change my name","doctor").action.id,"change-name");
  assert.equal(actions.resolveAiAction("password badlo","staff").action.route,"/settings?focus=password");
  assert.equal(actions.resolveAiAction("google connect karo","staff").action.route,"/google-drive");
  assert.equal(actions.resolveAiAction("pending mail setup","admin").action.route,"/department?section=Alerts");
  assert.equal(actions.resolveAiAction("new patient add","staff").action.route,"/patient-form");
  assert.equal(actions.resolveAiAction("receive stock kholo","staff").action.route,"/(tabs)/stock");
  assert.equal(actions.resolveAiAction("dark mode","staff").action.id,"appearance");
  assert.equal(actions.resolveAiAction("femur fracture pictures","doctor"),null);
});

test("AI actions role refusal: staff pending-mail/user-mgmt/pending-popup honest, no open",()=>{
  const mail=actions.resolveAiAction("pending mail setup","staff");
  assert.equal(mail.allowed,false); assert.match(mail.refusal,/admin-only/);
  assert.equal(actions.resolveAiAction("user management kholo","doctor").allowed,false);
  const pend=actions.resolveAiAction("pending notes kholo","staff");
  assert.equal(pend.allowed,false); assert.match(pend.refusal,/doctor\/admin/);
  assert.match(assistant,/ortho-assistant-open-/);
  assert.match(assistant,/Open now/);
  assert.match(assistant,/ortho_open_pending_notes/);
  assert.match(assistant,/ortho_ai_guide/);
  const popup=read("frontend/src/components/pending-notes-popup.tsx");
  assert.match(popup,/ortho_open_pending_notes/); assert.match(popup,/pending-notes-empty/);
  const layout=read("frontend/src/full-layout.tsx");
  assert.match(layout,/ai-guide-banner/);
  const settings=read("frontend/app/settings.tsx");
  assert.match(settings,/settings-ai-focus/);
});

test("accurate picture details: type label, parts, diagram labelling, structured answer", async () => {
  const m = await import("../frontend/src/assistant/ortho-online-logic.ts");
  assert.equal(m.pictureType("Femoral fracture X-ray","femur fracture"),"X-ray");
  assert.equal(m.pictureType("Fracture of femur diagram","femur fracture"),"Diagram");
  assert.equal(m.pictureType("Dynamic condylar screw plate","dcs plate"),"Implant photo");
  const e=m.enrichPicture("femur fracture",{imageUrl:"https://thumb.wikimedia.org/x.jpg",imageCaption:"Femoral fracture X-ray",imageSourceUrl:"https://en.wikipedia.org/wiki/Femoral_fracture"});
  assert.equal(e.imageType,"X-ray"); assert.match(e.imageDetail,/femur \(thigh bone\)/); assert.match(e.imageDetail,/fracture line/);
  const d=m.diagramFor("distal tibia plate fracture");
  assert.match(d.note,/Diagram — not a real X-ray\/photo/);
  assert.ok(d.labels.some(l=>/tibia/.test(l))); assert.ok(d.labels.some(l=>/plate/.test(l)));
  const sec=m.structuredSections("implant","A plate is a metal implant fixed to bone with screws. It is used after trauma fracture. Pain and swelling are common signs. Treatment is surgical fixation with plate and screws.");
  assert.match(sec.join("\n"),/What:/); assert.match(sec.join("\n"),/Signs:/);
  assert.match(sec.join("\n"),/Treatment options:/); assert.match(sec.join("\n"),/Implant:/);
  assert.match(sec.join("\n"),/Warning:.*Doctor final/);
  const a=read("frontend/src/components/ortho-assistant.tsx");
  assert.match(a,/ortho-assistant-diagram/); assert.match(a,/Diagram — not a real X-ray\/photo/);
  assert.match(a,/imageDetail/);
});
