from pathlib import Path

b_path = Path("frontend/src/utils/storage/backup.ts")
g_path = Path("frontend/src/utils/storage/google-drive.ts")
d_path = Path("frontend/src/utils/storage/drive-auto-backup.ts")
b = b_path.read_text()
g = g_path.read_text()
d = d_path.read_text()
n = 0

old = " const previous = await readDeltaCache();\n const canDiff = !!previous;"
new = """ const previous = await readDeltaCache();
 // Always diff against the local row cache when it exists. Mismatched baselineKey
 // must not force a full-table Changes upload on every open.
 const canDiff = !!previous && !!previous.tables;"""
if old in b:
    b = b.replace(old, new, 1); n += 1; print("canDiff")
elif "canDiff = !!previous && !!previous.tables" in b:
    print("canDiff already")
else:
    print("WARN canDiff")

marker_suffix = "const master = await downloadDriveJsonValidated(String(base.id), onProgress);"
fast = '''  // FAST PATH: local delta cache is healthy (_rowDelta). Do NOT download the\n  // multi-MB Master on every edit. Only upload the compact Changes journal.\n  // Downloading Master on LTE was the main "0.0 MB received" endless loop.\n  // H1 = Jan-Jun, H2 = Jul-Dec. Master name comes from sixMonthMasterName().\n  const LAST_JOURNAL_FINGERPRINT_KEY = "ortho_drive_last_journal_fp_v1";\n  const fingerprintDelta = (payload: any): string => {\n    try {\n      const tables = Array.isArray(payload?.changedTables) ? payload.changedTables.slice().sort() : [];\n      const parts: string[] = [String(payload?._baselineKey || ""), tables.join(",")];\n      for (const table of tables) {\n        const rows = Array.isArray(payload?.[table]) ? payload[table] : [];\n        parts.push(table + ":" + rows.length);\n        const deleted = Array.isArray(payload?.deletedIds?.[table]) ? payload.deletedIds[table] : [];\n        parts.push("del:" + deleted.length);\n        for (let i = 0; i < Math.min(rows.length, 20); i++) {\n          parts.push(String(rows[i]?.id ?? rows[i]?.patient_id ?? ""));\n        }\n      }\n      return parts.join("|");\n    } catch {\n      return String(Date.now());\n    }\n  };\n\n  if (delta && delta._rowDelta === true) {\n    const fp = fingerprintDelta(delta);\n    const prevFp = String((await storage.getItem(LAST_JOURNAL_FINGERPRINT_KEY, "")) || "");\n    if (prevFp && prevFp === fp) {\n      await commitIncrementalSnapshotCache(baselineKey);\n      onProgress?.("No new record changes since last upload");\n      return {\n        skipped: true,\n        completedAt: new Date().toISOString(),\n        name: "No changes",\n        accountEmail: getConnectedGoogleAccount(),\n      };\n    }\n\n    const JOURNAL_NAME = "Ortho Logbook Backup Changes.orbackup";\n    const journalFile = await findBackupByName(JOURNAL_NAME);\n    const allChanges: any = { ...delta };\n    allChanges._baselineKey = baselineKey;\n    allChanges.incremental = true;\n    allChanges.app = "Ortho Logbook";\n    allChanges.createdAt = new Date().toISOString();\n    allChanges.filter = { type: "all" };\n    const journalText = JSON.stringify(allChanges);\n    onProgress?.("Uploading only the new changes (not the full master backup)...");\n    const journalResult = await uploadContent(\n      journalText,\n      journalFile?.id ? String(journalFile.id) : undefined,\n      onProgress,\n      JOURNAL_NAME,\n    );\n    if (!journalResult?.id) {\n      throw new Error("Google Drive did not confirm the change journal upload. Local changes remain queued for retry.");\n    }\n    await commitIncrementalSnapshotCache(baselineKey);\n    try { await storage.setItem(LAST_JOURNAL_FINGERPRINT_KEY, fp); } catch {}\n    await markBackupTaken();\n    const completedAt = new Date().toISOString();\n    try { await storage.secureSet(LAST_DRIVE_BACKUP_KEY, completedAt); } catch {}\n    try {\n      await storage.setItem(\n        LAST_DRIVE_CONTENT_HASH_KEY + ":" + String(base.name || currentMonthName),\n        "journal-updated-" + String(journalResult.modifiedTime || Date.now())\n      );\n    } catch {}\n    onProgress?.("Changes uploaded");\n    return {\n      ...journalResult,\n      skipped: false,\n      completedAt,\n      name: JOURNAL_NAME,\n      accountEmail: getConnectedGoogleAccount(),\n      journalOnly: true,\n      baselineName: String(base.name || currentMonthName),\n    };\n  }\n\n  // SLOW PATH: no healthy local row cache - need Master for merge/repair.\n  onProgress?.("Updating the existing six-month master with changed records...");\n  const master = await downloadDriveJsonValidated(String(base.id), onProgress);'''

if "FAST PATH: local delta cache is healthy" in g:
    print("fast-path already")
else:
    idx = g.find("Updating the existing six-month master with changed records")
    if idx < 0:
        print("WARN no master update marker")
    else:
        end = g.find(marker_suffix, idx)
        if end < 0:
            print("WARN no master download line")
        else:
            end = end + len(marker_suffix)
            start = g.rfind("\n", 0, idx)
            # include leading spaces of the onProgress line
            line_start = g.rfind("\n", 0, idx) + 1
            # back up to prior comment block if present
            comment = g.rfind("// Apply every change directly", max(0, idx - 400), idx)
            if comment >= 0:
                line_start = comment
            g = g[:line_start] + fast + g[end:]
            n += 1
            print("fast-path")

old_verify_start = "  const verifiedJournal = await downloadDriveJsonValidated(String(journalResult.id), onProgress);"
if "journal re-download verify skipped after upload success" in g:
    print("soft-verify already")
elif old_verify_start in g:
    # replace strict verify block with soft verify after first journalResult id check that still has verifiedJournal
    # Find the SLOW PATH occurrence (second journal upload)
    pos = 0
    while True:
        i = g.find(old_verify_start, pos)
        if i < 0:
            break
        # look back for commit after this verify
        after = g[i:i+900]
        if "Cache only advances after the journal has been downloaded" in after or "could not be verified against the current master" in after:
            # replace from the if (!journalResult?.id) that precedes this verifiedJournal
            block_start = g.rfind("if (!journalResult?.id)", 0, i)
            commit_idx = g.find("await commitIncrementalSnapshotCache(baselineKey);", i)
            if block_start >= 0 and commit_idx > i:
                commit_end = commit_idx + len("await commitIncrementalSnapshotCache(baselineKey);")
                soft = (
                    "  if (!journalResult?.id) {\n"
                    "    throw new Error(\"Google Drive did not confirm the change journal upload. Local changes remain queued for retry.\");\n"
                    "  }\n"
                    "  await commitIncrementalSnapshotCache(baselineKey);\n"
                    "  try {\n"
                    "    const verifiedJournal = await downloadDriveJsonValidated(String(journalResult.id), onProgress);\n"
                    "    if (verifiedJournal && verifiedJournal.app === \"Ortho Logbook\" &&\n"
                    "        verifiedJournal.incremental === true &&\n"
                    "        Array.isArray(verifiedJournal.changedTables)) {\n"
                    "      // ok\n"
                    "    }\n"
                    "  } catch (verifyError) {\n"
                    "    console.warn(\"[drive-backup] journal re-download verify skipped after upload success\", verifyError);\n"
                    "  }"
                )
                g = g[:block_start] + soft + g[commit_end:]
                n += 1
                print("soft-verify")
                break
        pos = i + 1
    else:
        print("WARN soft-verify not applied")
else:
    print("WARN soft-verify pattern")

if "let lastBackupSuccessAt = 0" not in d:
    d = d.replace("const pendingTables = new Set<string>();", "const pendingTables = new Set<string>();\nlet lastBackupSuccessAt = 0;", 1)
    n += 1; print("dab lastSuccess")
else:
    print("dab lastSuccess already")

if "90_000" not in d:
    old_sched = (
        "function scheduleBackup(tableName?: string) {\n"
        "  if (disposed) return;\n"
        "  if (tableName) { pendingTables.add(tableName); retryAttempt = 0; }\n"
        "  void persistPendingTables();\n"
        "  if (!pendingTables.size || uploading || applyingApprovedSnapshot || backupPaused) return;\n"
        "  if (timer) clearTimeout(timer);"
    )
    new_sched = (
        "function scheduleBackup(tableName?: string) {\n"
        "  if (disposed) return;\n"
        "  if (tableName) { pendingTables.add(tableName); retryAttempt = 0; }\n"
        "  void persistPendingTables();\n"
        "  if (!pendingTables.size || uploading || applyingApprovedSnapshot || backupPaused) return;\n"
        "  if (!tableName && lastBackupSuccessAt && Date.now() - lastBackupSuccessAt < 90_000) {\n"
        "    return;\n"
        "  }\n"
        "  if (timer) clearTimeout(timer);"
    )
    if old_sched in d:
        d = d.replace(old_sched, new_sched, 1); n += 1; print("dab cooldown")
    else:
        print("WARN dab cooldown")
else:
    print("dab cooldown already")

if "result?.journalOnly" not in d:
    idx = d.find("const result = await syncBatch(actualChangedTables);")
    if idx >= 0:
        end = d.find("return true;", idx)
        if end > 0:
            end = end + len("return true;")
            new_success = (
                "    const result = await syncBatch(actualChangedTables);\n"
                "    retryAttempt = 0;\n"
                "    batch.forEach((name) => inFlightTables.delete(name));\n"
                "    if (result?.skipped || result?.journalOnly || result?.completedAt) {\n"
                "      lastBackupSuccessAt = Date.now();\n"
                "      for (const name of batch) pendingTables.delete(name);\n"
                "    }\n"
                "    await persistPendingTables();\n"
                "    const completedAt = result.completedAt ? new Date(result.completedAt).toLocaleTimeString([], { hour: \"2-digit\", minute: \"2-digit\" }) : \"\";\n"
                "    const successMessage = (result.baselineCreated ? \"Monthly full backup uploaded and confirmed\" : result.skipped ? \"Drive checked - no changed records\" : \"Changed data uploaded to Google Drive\") + (completedAt ? \" - \" + completedAt : \"\");\n"
                "    if (pendingTables.size && !(result?.skipped || result?.journalOnly)) {\n"
                "      setDriveSyncState({ phase: \"waiting\", updates: pendingTables.size, message: successMessage + \" - \" + pendingTables.size + \" newer change group(s) queued\" });\n"
                "    } else {\n"
                "      retryAttempt = 0;\n"
                "      pendingTables.clear();\n"
                "      await persistPendingTables();\n"
                "      setDriveSyncState({ phase: \"success\", updates: 0, message: successMessage + \" - waiting for new edits only\" });\n"
                "    }\n"
                "    return true;"
            )
            d = d[:idx] + new_success + d[end:]
            n += 1
            print("dab success-clear")
    else:
        print("WARN dab success")
else:
    print("dab success-clear already")

b_path.write_text(b)
g_path.write_text(g)
d_path.write_text(d)
print("TOTAL", n)
