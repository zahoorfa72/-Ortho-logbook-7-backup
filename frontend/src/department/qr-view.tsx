import { useMemo } from "react";
import { View } from "react-native";
import { qrMatrix } from "@/src/department/qr-matrix";

/** Renders a QR code as plain Views (no SVG library in the app). */
export function QrView({ value, size = 180 }: { value: string; size?: number }) {
  const matrix = useMemo(() => {
    try { return qrMatrix(value); } catch { return [] as boolean[][]; }
  }, [value]);
  if (!matrix.length) return <View style={{ width: size, height: size, backgroundColor: "#FFFFFF" }} />;
  const cell = size / (matrix.length + 8);
  return (
    <View
      accessibilityLabel={`QR code ${value}`}
      style={{
        width: size, height: size, backgroundColor: "#FFFFFF",
        padding: cell * 4, alignSelf: "center",
      }}
    >
      {matrix.map((row, r) => (
        <View key={r} style={{ flexDirection: "row", height: cell }}>
          {row.map((dark, c) => (
            <View key={c} style={{ width: cell, height: cell, backgroundColor: dark ? "#000000" : "#FFFFFF" }} />
          ))}
        </View>
      ))}
    </View>
  );
}

/** QR as an HTML table for print/PDF (DC card, QR pool sheet). */
export function qrHtmlTable(value: string, px = 180): string {
  let matrix: boolean[][] = [];
  try { matrix = qrMatrix(value); } catch { return ""; }
  const cell = Math.max(2, Math.floor(px / (matrix.length + 8)));
  const rows = matrix.map((row) =>
    `<tr>${row.map((dark) => `<td style="width:${cell}px;height:${cell}px;background:${dark ? "#000" : "#fff"}"></td>`).join("")}</tr>`,
  ).join("");
  return `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:#fff;padding:${cell * 4}px;margin:0 auto"><tbody>${rows}</tbody></table>`;
}

export function escapeHtmlText(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
