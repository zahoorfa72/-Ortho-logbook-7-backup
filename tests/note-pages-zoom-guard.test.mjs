import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  canAddNotePage, canEditNotePage, clampPageIndex, pageIndexFromSwipe,
  textToHandwritingStrokes,
} from "../frontend/src/department/dept-logic.ts";
import { clampPan, clampZoom, pinchScale, swipeDirection, zoomBy } from "../frontend/src/utils/image-zoom.ts";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("note pages: only doctor and admin can add; author or admin edits", () => {
  assert.equal(canAddNotePage("doctor"), true);
  assert.equal(canAddNotePage("admin"), true);
  assert.equal(canAddNotePage("staff"), false);
  assert.equal(canAddNotePage(""), false);
  const page = { createdBy: "doc1", createdByEmail: "doc@example.com" };
  assert.equal(canEditNotePage({ id: "doc1", email: "x@y.z", role: "doctor" }, page), true);
  assert.equal(canEditNotePage({ id: "doc2", email: "doc@example.com", role: "doctor" }, page), true);
  assert.equal(canEditNotePage({ id: "doc2", email: "other@example.com", role: "doctor" }, page), false);
  assert.equal(canEditNotePage({ id: "a", email: "a@b.c", role: "admin" }, page), true);
  assert.equal(canEditNotePage({ id: "doc1", email: "doc@example.com", role: "staff" }, page), false);
  const store = read("frontend/src/department/dept-store.ts");
  assert.match(store, /"note_page"/);
  assert.match(store, /Only doctor and admin can add note pages/);
  assert.match(store, /export function addNotePage/);
  assert.match(store, /export function updateNotePage/);
  assert.match(store, /export function deleteNotePage/);
});

test("note pages swipe pagination clamps", () => {
  assert.equal(pageIndexFromSwipe(0, 320, 5), 0);
  assert.equal(pageIndexFromSwipe(650, 320, 5), 2);
  assert.equal(pageIndexFromSwipe(99999, 320, 5), 4);
  assert.equal(pageIndexFromSwipe(-500, 320, 5), 0);
  assert.equal(clampPageIndex(3, 0), 0);
  const file = read("frontend/app/patient-file.tsx");
  assert.match(file, /LinedNotePages/);
  assert.match(file, /note-pages-pager/);
  assert.match(file, /pagingEnabled/);
  assert.match(file, /note-pages-dots/);
  assert.match(file, /note-pages-dots/);
  assert.match(file, /note-page-add-image/);
  assert.match(file, /single-note-pager-hint/);
  assert.match(file, /one combined note system/);
});

test("image zoom logic: pinch, buttons, pan clamp, swipe only at 1x", () => {
  assert.equal(clampZoom(0.5), 1);
  assert.equal(clampZoom(99), 5);
  assert.ok(zoomBy(1, 1.35) > 1.3);
  assert.equal(pinchScale(1, 100, 200), 2);
  assert.deepEqual(clampPan({ x: 9999, y: -9999 }, 2, { width: 400, height: 600 }), { x: 200, y: -300 });
  assert.deepEqual(clampPan({ x: 50, y: 50 }, 1, { width: 400, height: 600 }), { x: 0, y: 0 });
  assert.equal(swipeDirection(-100, 1), "next");
  assert.equal(swipeDirection(100, 1), "prev");
  assert.equal(swipeDirection(-100, 2), null);
  const viewer = read("frontend/src/components/ZoomableImageViewer.tsx");
  for (const id of ["image-zoom-in", "image-zoom-out", "image-zoom-reset", "image-prev", "image-next"]) {
    assert.match(viewer, new RegExp(id));
  }
});

test("upper Scan Existing Images removed, Note Pages there, Scan Document kept faster", () => {
  const form = read("frontend/app/patient-form.tsx");
  assert.doesNotMatch(form, /Scan Existing Images/);
  assert.doesNotMatch(form, /Scan Existing Photo/);
  assert.match(form, /open-note-pages-button/);
  assert.match(form, /section: "Note Pages"/);
  assert.match(form, /scan-patient-document-button/);
  assert.match(form, /"Scan Document"/);
  assert.match(form, /persistPhotosParallel/);
  assert.match(form, /Math\.min\(3, uris\.length\)/);
  assert.match(form, /scan-progress/);
});

test("type to handwriting is natural size, many words per page", () => {
  const strokes = textToHandwritingStrokes("Patient comes with RTA and pain in right knee since morning", "doctor@example.com");
  assert.ok(strokes.length > 20);
  const ys = strokes.flat().map((p) => p.y);
  const xs = strokes.flat().map((p) => p.x);
  // Whole sentence fits in top lines, not huge letters filling the page.
  assert.ok(Math.max(...ys) < 0.55, `maxY ${Math.max(...ys)}`);
  assert.ok(Math.max(...xs) <= 1);
  const one = textToHandwritingStrokes("Patient", "a@b.c");
  const height = Math.max(...one.flat().map((p) => p.y)) - Math.min(...one.flat().map((p) => p.y));
  assert.ok(height < 0.09, `letter height ${height}`);
  // Different users get different style.
  const other = textToHandwritingStrokes("Patient comes with RTA", "other@example.com");
  const mine = textToHandwritingStrokes("Patient comes with RTA", "doctor@example.com");
  assert.notDeepEqual(other, mine);
});
