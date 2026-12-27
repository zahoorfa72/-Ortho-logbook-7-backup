import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const online=await import("../frontend/src/assistant/ortho-online-logic.ts");
const sheet=fs.readFileSync("frontend/src/components/ortho-assistant.tsx","utf8");
test("DCP verified picture first + blank/error falls to next picture with loading + retry",async()=>{
  const imgs=await online.fetchMedicalPictures("dynamic compression plate", async()=>{throw new Error("offline");});
  assert.ok(imgs.length>=1);
  assert.ok(imgs[0].imageUrl.includes("Dynamic_compression_plate.jpg"), imgs[0].imageUrl);
  assert.equal(online.parseOnlineIntent("DCP pictures").term,"dynamic compression plate");
  assert.ok(sheet.includes("ortho-assistant-picture-loading"));
  assert.ok(sheet.includes("onError={fail}"));
  assert.ok(sheet.includes("(tryIdx + 1) % pics.length")); // next picture
  assert.ok(sheet.includes("Picture not loaded — tap Retry"));
});
