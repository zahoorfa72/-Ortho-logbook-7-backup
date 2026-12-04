from pathlib import Path

n = 0

g_path = Path("frontend/src/utils/storage/google-drive.ts")
g = g_path.read_text()

old_fp = '''  const fingerprintDelta = (payload: any): string => {
    try {
      const tables = Array.isArray(payload?.changedTables) ? payload.changedTables.slice().sort() : [];
      const parts: string[] = [String(payload?._baselineKey || ""), tables.join(",")];
      for (const table of tables) {
        const rows = Array.isArray(payload?.[table]) ? payload[table] : [];
        parts.push(table + ":" + rows.length);
        const deleted = Array.isArray(payload?.deletedIds?.[table]) ? payload.deletedIds[table] : [];
        parts.push("del:" + deleted.length);
        for (let i = 0; i < Math.min(rows.length, 20); i++) {
          parts.push(String(rows[i]?.id ?? rows[i]?.patient_id ?? ""));
        }
      }
      return parts.join("|");
    } catch {
      return String(Date.now());
    }
  };'''

new_fp = '''  const fingerprintDelta = (payload: any): string => {
    try {
      // Include row content, not only ids. A second edit to the same patient or
      // inventory row must not look identical and skip upload as "no changes".
      const tables = Array.isArray(payload?.changedTables) ? payload.changedTables.slice().sort() : [];
      const parts: string[] = [String(payload?._baselineKey || ""), tables.join(",")];
      for (const table of tables) {
        const rows = Array.isArray(payload?.[table]) ? payload[table] : [];
        parts.push(table + ":" + rows.length);
        const deleted = Array.isArray(payload?.deletedIds?.[table]) ? payload.deletedIds[table] : [];
        parts.push("del:" + deleted.join(","));
        const slice = rows.slice(0, 50).map((row: any) => {
          try { return JSON.stringify(row); } catch { return String(row?.id ?? ""); }
        });
        parts.push(slice.join("||"));
      }
      return parts.join("|");
    } catch {
      return String(Date.now());
    }
  };'''

if old_fp in g:
    g = g.replace(old_fp, new_fp, 1)
    n += 1
    print("fingerprint-content")
elif "Include row content, not only ids" in g:
    print("fingerprint already")
else:
    print("WARN fingerprint")

g_path.write_text(g)

pf_path = Path("frontend/app/patient-form.tsx")
pf = pf_path.read_text()

old = '''  const duplicate = useMemo(() => {
    const rawName = p.name.trim().toLowerCase();
    const rawMr = p.mrNo.trim().toLowerCase();
    if (!rawName || !rawMr || !patients?.length) return null;
    const matches = patients.filter(
      (x) =>
        String(x.id ?? "") !== String(p.id ?? "") &&
        String(x.name || "").trim().toLowerCase() === rawName &&
        String(x.mrNo || "").trim().toLowerCase() === rawMr,
    );'''
new = '''  const duplicate = useMemo(() => {
    const rawName = String(p?.name || "").trim().toLowerCase();
    const rawMr = String(p?.mrNo || "").trim().toLowerCase();
    if (!rawName || !rawMr || !patients?.length) return null;
    const matches = patients.filter(
      (x) =>
        !!x &&
        String(x.id ?? "") !== String(p?.id ?? "") &&
        String(x.name || "").trim().toLowerCase() === rawName &&
        String(x.mrNo || "").trim().toLowerCase() === rawMr,
    );'''
if old in pf:
    pf = pf.replace(old, new, 1)
    n += 1
    print("patient-form-null")
elif "String(p?.name ||" in pf:
    print("patient-form-null already")
else:
    print("WARN patient-form-null")

if "triggerAutomaticDriveBackup" not in pf:
    needle = 'import { checkAndSendImmediateLowStockAlerts } from "@/src/utils/low-stock-auto-report";'
    insert = needle + '\nimport { triggerAutomaticDriveBackup } from "@/src/utils/storage/drive-auto-backup";'
    if needle in pf:
        pf = pf.replace(needle, insert, 1)
        n += 1
        print("pf-import")
    else:
        print("WARN pf-import")

old_on = '''    onSuccess: async (savedPatient: Patient) => {
      if (!isEdit && savedPatient?.id) {'''
new_on = '''    onSuccess: async (savedPatient: Patient) => {
      // Explicit dirty flags so new/edited patients always enter Drive upload
      // even if the SQLite change listener is delayed on some devices.
      try {
        triggerAutomaticDriveBackup("patients");
        triggerAutomaticDriveBackup("patientHistory");
        triggerAutomaticDriveBackup("patientImplants");
        triggerAutomaticDriveBackup("inventory");
        triggerAutomaticDriveBackup("inventoryMovements");
      } catch {}
      if (!isEdit && savedPatient?.id) {'''
if old_on in pf and 'triggerAutomaticDriveBackup("patients")' not in pf:
    pf = pf.replace(old_on, new_on, 1)
    n += 1
    print("pf-onsuccess-backup")
elif 'triggerAutomaticDriveBackup("patients")' in pf:
    print("pf-onsuccess already")
else:
    print("WARN pf-onsuccess")

pf_path.write_text(pf)

idx_path = Path("frontend/app/(tabs)/index.tsx")
if idx_path.exists():
    idx = idx_path.read_text()
    old = '''      return [p.mrNo, p.name, p.diagnosis, p.procedure, p.procedureII, p.implant, p.implantII, ...implants.flatMap(x => [x.category, x.name, x.size])]
        .map(value => String(value || "")).join(" ").toLowerCase()'''
    new = '''      return [p.mrNo, p.name, p.diagnosis, p.procedure, p.procedureII, p.implant, p.implantII, ...implants.flatMap((x: any) => [x?.category, x?.name, x?.size])]
        .map(value => String(value || "")).join(" ").toLowerCase()'''
    if old in idx:
        idx = idx.replace(old, new, 1)
        n += 1
        print("index-null")
        idx_path.write_text(idx)
    else:
        print("index-null skip")

print("TOTAL", n)
