// Content-based detection of an already-stamped patient PDF page.
//
// Why this exists (round 32): the "already has name/border/background" rule
// used to depend only on a marker list of device-local file URIs recorded
// when a Drive PDF was downloaded (`drivePatientImportedImageUris`). That
// marker is missing or stale for many EXISTING patients: images downloaded
// before the marker existed, downloaded on another phone, restored from a
// backup (photos return under new file names / as data URIs), or re-added
// from the gallery. With no marker match the archiver treated a rendered
// PDF page as a new photo and stamped name + border + background again —
// second, third, fourth time (Arz Mohd. MR 1586 doubled, Gh. Mustafa MR 30
// tripled, 2026-12-13).
//
// The stamped page layout is deterministic (see makeHtml in
// patient-image-archive.ts): an A4 layout printed by expo-print onto its
// default US Letter page (white side bands around the green A4 content),
// #EEF2EE page background band,
// #F7F9F7 content box with a #D8E2D9 border inset by 7mm, dark name/MR
// header text at the top-left of the content box, then a white image frame
// with a #E1E7E1 border. Those features survive JPEG re-encoding and the
// download -> persistPhoto recompression, so they can be detected from the
// pixels alone, with no marker.
//
// Two verdicts:
//  - stamped: enough signals that this image already carries the stamp.
//    It must NEVER be stamped again; embed it plain if nothing else.
//  - strong: every signal present at the expected geometry. Only then is
//    it safe to crop the outer stamp layer off (cropRect) and re-stamp the
//    inner picture exactly once. Repeating detect+crop peels burned-in
//    double/triple layers one at a time. A merely "stamped" image is never
//    cropped, so real photo content cannot be cut by a weak match.
//
// This file has no imports so the repo's Node harness can import it
// directly and run it against real JPEGs (decoded by fracture-aid's
// baseline JPEG decoder, supplied by the caller).

export type StampedPageVerdict = {
  /** Already carries name/border/background: never stamp again. */
  stamped: boolean;
  /** All geometry signals present: safe to crop one stamp layer off. */
  strong: boolean;
  /** Crop rectangle (fractions of width/height) removing one stamp layer. */
  crop: { x0: number; y0: number; x1: number; y1: number } | null;
  signals: Record<string, boolean>;
};

// One stamp layer, as fractions of the A4 page (210mm x 297mm):
// .photo padding 7mm, .photoContent padding 6mm, header block ~13mm,
// .imageFrame padding 2mm. The photo itself therefore sits inside
// x 15..195mm, y ~28..282mm. Cropping slightly inside that rectangle
// removes the outer background band, content border, header and frame
// border while keeping the inner picture (which, for a nested stamped
// page, fills that rectangle almost exactly: 180/254 = 0.709 vs A4 0.707).
const CROP = { x0: 15.4 / 210, y0: 28.6 / 297, x1: 194.6 / 210, y1: 281.4 / 297 };

type Gray = { width: number; height: number; gray: Uint8Array };

function regionStats(img: Gray, fx0: number, fy0: number, fx1: number, fy1: number) {
  const x0 = Math.max(0, Math.floor(fx0 * img.width));
  const x1 = Math.min(img.width, Math.max(x0 + 1, Math.ceil(fx1 * img.width)));
  const y0 = Math.max(0, Math.floor(fy0 * img.height));
  const y1 = Math.min(img.height, Math.max(y0 + 1, Math.ceil(fy1 * img.height)));
  let sum = 0;
  let dark = 0;
  let band = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * img.width;
    for (let x = x0; x < x1; x++) {
      const v = img.gray[row + x];
      sum += v;
      if (v < 140) dark++;
      if (v >= 220 && v <= 253) band++;
      n++;
    }
  }
  return { mean: n ? sum / n : 0, darkFrac: n ? dark / n : 0, bandFrac: n ? band / n : 0 };
}

export function detectStampedPage(img: Gray): StampedPageVerdict {
  const signals: Record<string, boolean> = {};
  const none: StampedPageVerdict = { stamped: false, strong: false, crop: null, signals };
  if (!img || img.width < 120 || img.height < 160) return none;
  const ratio = img.width / img.height;
  // Round 33 root cause: expo-print's default page is US Letter
  // (612x792pt, ratio 0.773), NOT A4. makeHtml lays out an A4 page
  // (210x297mm, ratio 0.707), so the print engine scales it to fit the
  // Letter page height and leaves WHITE bands on the left/right. A
  // downloaded page render is therefore Letter-ratio with the green A4
  // stamp page inset inside it. The round-32 detector required ratio
  // <= 0.76 and rejected every real downloaded page before checking any
  // stamp signal, so existing patients were stamped again on every edit
  // (Wahid MR 1269, Arz Mohd. MR 1586, Gh. Mustafa MR 30, 2026-12-13;
  // full-page screenshot crops measure ratio 0.771-0.773).
  // Accept page-like portrait ratios, then LOCATE the stamped A4 content
  // rectangle inside any white print bands and run the layout signals on
  // that rectangle only.
  signals.pagePortrait = ratio >= 0.6 && ratio <= 0.84;
  signals.a4Portrait = signals.pagePortrait;
  if (!signals.pagePortrait) return none;

  // Locate the stamped content rectangle: the outer #EEF2EE background
  // band (luminance ~240) forms a frame. Scan inward from each edge for
  // the first column/row that is mostly band-coloured; white Letter
  // bands (255) and viewer margins are skipped. For a true A4 render
  // with no white bands the rectangle is the whole image.
  const isBand = (v: number) => v >= 230 && v <= 247;
  const colBandFrac = (x: number) => {
    let band = 0;
    for (let y = 0; y < img.height; y++) if (isBand(img.gray[y * img.width + x])) band++;
    return band / img.height;
  };
  const rowBandFrac = (y: number) => {
    let band = 0;
    const row = y * img.width;
    for (let x = 0; x < img.width; x++) if (isBand(img.gray[row + x])) band++;
    return band / img.width;
  };
  let rx0 = 0;
  while (rx0 < img.width * 0.2 && colBandFrac(rx0) < 0.5) rx0++;
  let rx1 = img.width - 1;
  while (rx1 > img.width * 0.8 && colBandFrac(rx1) < 0.5) rx1--;
  let ry0 = 0;
  while (ry0 < img.height * 0.2 && rowBandFrac(ry0) < 0.5) ry0++;
  let ry1 = img.height - 1;
  while (ry1 > img.height * 0.8 && rowBandFrac(ry1) < 0.5) ry1--;
  const rectW = rx1 - rx0 + 1;
  const rectH = ry1 - ry0 + 1;
  signals.contentRect =
    rectW >= img.width * 0.7 && rectH >= img.height * 0.7 &&
    rectW / rectH >= 0.65 && rectW / rectH <= 0.77 &&
    colBandFrac(rx0) >= 0.5 && colBandFrac(rx1) >= 0.5 &&
    rowBandFrac(ry0) >= 0.5 && rowBandFrac(ry1) >= 0.5;
  if (!signals.contentRect) return none;

  // Run every layout signal on the content rectangle alone.
  const page = { width: rectW, height: rectH, gray: new Uint8Array(rectW * rectH) };
  for (let y = 0; y < rectH; y++) {
    page.gray.set(img.gray.subarray((ry0 + y) * img.width + rx0, (ry0 + y) * img.width + rx0 + rectW), y * rectW);
  }

  // Outer page-background band (#EEF2EE, luminance ~240) on all four sides.
  const top = regionStats(page, 0.02, 0.001, 0.98, 0.02);
  const bottom = regionStats(page, 0.02, 0.98, 0.98, 0.999);
  const left = regionStats(page, 0.001, 0.02, 0.026, 0.98);
  const right = regionStats(page, 0.974, 0.02, 0.999, 0.98);
  const sideOk = (s: { mean: number; darkFrac: number; bandFrac: number }) =>
    s.mean >= 226 && s.mean <= 252 && s.bandFrac >= 0.85 && s.darkFrac <= 0.02;
  const sides = [top, bottom, left, right].filter(sideOk).length;
  signals.backgroundBand = sides >= 3;
  signals.backgroundBandAll = sides === 4;

  // Content box fill (#F7F9F7, ~248) just inside the 7mm inset, sampled in
  // the top strip beside/above the header and in the bottom strip.
  const contentTop = regionStats(page, 0.75, 0.028, 0.95, 0.04);
  const contentBottom = regionStats(page, 0.1, 0.962, 0.9, 0.973);
  signals.contentFill =
    contentTop.mean >= 240 && contentTop.mean <= 255 &&
    contentBottom.mean >= 240 && contentBottom.mean <= 255;

  // Dark name + "MR No" header text, top-left inside the content box.
  const header = regionStats(page, 0.055, 0.04, 0.6, 0.078);
  const headerRight = regionStats(page, 0.75, 0.04, 0.95, 0.078);
  signals.headerText =
    header.darkFrac >= 0.0015 && header.darkFrac <= 0.3 &&
    headerRight.darkFrac <= 0.01;

  // Image-frame left border (#E1E7E1, ~229) at x = 13mm (6.2%): a 1px
  // vertical line, so scan single columns near the expected position for
  // the darkest one and compare with the content fill to its left.
  const columnMean = (fx: number, fy0: number, fy1: number) => {
    const x = Math.min(page.width - 1, Math.max(0, Math.floor(fx * page.width)));
    const y0 = Math.floor(fy0 * page.height);
    const y1 = Math.min(page.height, Math.ceil(fy1 * page.height));
    let sum = 0;
    for (let y = y0; y < y1; y++) sum += page.gray[y * page.width + x];
    return sum / Math.max(1, y1 - y0);
  };
  const darkestColumn = (fx0: number, fx1: number, fy0: number, fy1: number) => {
    let best = Number.POSITIVE_INFINITY;
    const steps = Math.max(4, Math.floor((fx1 - fx0) * page.width));
    for (let i = 0; i <= steps; i++) {
      best = Math.min(best, columnMean(fx0 + ((fx1 - fx0) * i) / steps, fy0, fy1));
    }
    return best;
  };
  const frameLine = darkestColumn(0.054, 0.068, 0.15, 0.9);
  const besideFrame = columnMean(0.045, 0.15, 0.9);
  signals.frameBorder = frameLine <= besideFrame - 4 && frameLine >= 205;

  // Content-box left border (#D8E2D9, ~224) at x = 7mm (3.3%), darker than
  // the page background band outside it (x = 1.5%).
  const contentLine = darkestColumn(0.027, 0.04, 0.1, 0.9);
  const outsideContent = columnMean(0.015, 0.1, 0.9);
  signals.contentBorder = contentLine <= outsideContent - 3 && contentLine >= 200;

  const stamped = signals.backgroundBand && signals.headerText &&
    (signals.contentFill || signals.frameBorder || signals.contentBorder);
  // Strong = safe to crop. The 1px frame border line blurs away at
  // analysis size on inner (already-nested) layers, so it is not
  // required: content rectangle + background band on all sides +
  // content fill + content border + header text already pin the exact
  // geometry. Requiring the frame line stopped peeling at two layers
  // on the real triple-stamped page (Gh. Mustafa MR 30).
  const strong = stamped && signals.backgroundBandAll && signals.contentFill &&
    signals.contentBorder;
  // Map the one-layer crop from content-rectangle fractions back to
  // fractions of the whole image (which may include white Letter bands),
  // so peeling removes the white bands and the outer stamp layer together.
  const crop = strong ? {
    x0: (rx0 + CROP.x0 * rectW) / img.width,
    y0: (ry0 + CROP.y0 * rectH) / img.height,
    x1: (rx0 + CROP.x1 * rectW) / img.width,
    y1: (ry0 + CROP.y1 * rectH) / img.height,
  } : null;
  return { stamped, strong, crop, signals };
}
