from pathlib import Path
n = 0

p = Path("frontend/src/api/client.ts")
t = p.read_text()

old_match = '''          // Merge into an existing inventory row whenever category/name + size + unit\n          // already exist. Never create a duplicate variant for the same plate/size.\n          const norm = (value: unknown) => String(value ?? "").trim().replace(/\\s+/g, " ").toLowerCase();\n          const nSize = norm(size);\n          const nUnit = norm(unit) || "pcs";\n          const nCat = norm(categoryName);\n          let existing=db.getFirstSync<any>(\n            `SELECT i.* FROM inventory i\n             LEFT JOIN inventory_categories c ON c.id=i.category_id\n             WHERE LOWER(TRIM(COALESCE(i.unit,'pcs')))=?\n               AND LOWER(TRIM(COALESCE(i.size,'')))=?\n               AND (\n                 i.category_id=?\n                 OR LOWER(TRIM(COALESCE(NULLIF(i.category,''),c.name,'')))=?\n                 OR LOWER(TRIM(COALESCE(i.name,'')))=?\n               )\n             ORDER BY CASE WHEN i.category_id=? THEN 0 ELSE 1 END, i.id\n             LIMIT 1`,\n            [nUnit, nSize, categoryId, nCat, nCat, categoryId],\n          );\n          // Legacy rows sometimes store the plate type in name and leave size empty\n          // or store the size text in name with category matching.\n          if(!existing && nSize){\n            existing=db.getFirstSync<any>(\n              `SELECT i.* FROM inventory i\n               LEFT JOIN inventory_categories c ON c.id=i.category_id\n               WHERE LOWER(TRIM(COALESCE(i.unit,'pcs')))=?\n                 AND (\n                   (LOWER(TRIM(COALESCE(i.name,'')))=? AND (i.category_id=? OR LOWER(TRIM(COALESCE(NULLIF(i.category,''),c.name,'')))=?))\n                   OR (LOWER(TRIM(COALESCE(i.name,'')))=? AND LOWER(TRIM(COALESCE(i.size,'')))=?)\n                 )\n               ORDER BY i.id LIMIT 1`,\n              [nUnit, nCat, categoryId, nCat, nCat, nSize],\n            );\n          }'''

# The file on disk uses real newlines; rebuild from source without double escapes
old_match = """          // Merge into an existing inventory row whenever category/name + size + unit
          // already exist. Never create a duplicate variant for the same plate/size.
          const norm = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
          const nSize = norm(size);
          const nUnit = norm(unit) || "pcs";
          const nCat = norm(categoryName);
          let existing=db.getFirstSync<any>(
            `SELECT i.* FROM inventory i
             LEFT JOIN inventory_categories c ON c.id=i.category_id
             WHERE LOWER(TRIM(COALESCE(i.unit,'pcs')))=?
               AND LOWER(TRIM(COALESCE(i.size,'')))=?
               AND (
                 i.category_id=?
                 OR LOWER(TRIM(COALESCE(NULLIF(i.category,''),c.name,'')))=?
                 OR LOWER(TRIM(COALESCE(i.name,'')))=?
               )
             ORDER BY CASE WHEN i.category_id=? THEN 0 ELSE 1 END, i.id
             LIMIT 1`,
            [nUnit, nSize, categoryId, nCat, nCat, categoryId],
          );
          // Legacy rows sometimes store the plate type in name and leave size empty
          // or store the size text in name with category matching.
          if(!existing && nSize){
            existing=db.getFirstSync<any>(
              `SELECT i.* FROM inventory i
               LEFT JOIN inventory_categories c ON c.id=i.category_id
               WHERE LOWER(TRIM(COALESCE(i.unit,'pcs')))=?
                 AND (
                   (LOWER(TRIM(COALESCE(i.name,'')))=? AND (i.category_id=? OR LOWER(TRIM(COALESCE(NULLIF(i.category,''),c.name,'')))=?))
                   OR (LOWER(TRIM(COALESCE(i.name,'')))=? AND LOWER(TRIM(COALESCE(i.size,'')))=?)
                 )
               ORDER BY i.id LIMIT 1`,
              [nUnit, nCat, categoryId, nCat, nCat, nSize],
            );
          }"""

new_match = """          // Merge into an existing inventory row whenever category/name + size + unit
          // already exist. Never create a duplicate variant for the same plate/size.
          const norm = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
          const normUnit = (value: unknown) => {
            const u = norm(value) || "pcs";
            if (u === "pc" || u === "piece" || u === "pieces" || u === "unit" || u === "units") return "pcs";
            return u;
          };
          const nSize = norm(size);
          const nUnit = normUnit(unit);
          const nCat = norm(categoryName);
          let existing=db.getFirstSync<any>(
            `SELECT i.* FROM inventory i
             LEFT JOIN inventory_categories c ON c.id=i.category_id
             WHERE LOWER(REPLACE(TRIM(COALESCE(i.unit,'pcs')),' ','')) IN (?, 'pc', 'piece', 'pieces')
               AND LOWER(REPLACE(TRIM(COALESCE(i.size,'')),' ',''))=REPLACE(?,' ','')
               AND (
                 i.category_id=?
                 OR LOWER(REPLACE(TRIM(COALESCE(NULLIF(i.category,''),c.name,'')),' ',''))=REPLACE(?,' ','')
                 OR LOWER(REPLACE(TRIM(COALESCE(i.name,'')),' ',''))=REPLACE(?,' ','')
               )
             ORDER BY CASE WHEN i.category_id=? THEN 0 ELSE 1 END, i.id
             LIMIT 1`,
            [nUnit, nSize, categoryId, nCat, nCat, categoryId],
          );
          if(!existing && nSize){
            existing=db.getFirstSync<any>(
              `SELECT i.* FROM inventory i
               LEFT JOIN inventory_categories c ON c.id=i.category_id
               WHERE LOWER(REPLACE(TRIM(COALESCE(i.unit,'pcs')),' ','')) IN (?, 'pc', 'piece', 'pieces')
                 AND (
                   (LOWER(REPLACE(TRIM(COALESCE(i.name,'')),' ',''))=REPLACE(?,' ','') AND (i.category_id=? OR LOWER(REPLACE(TRIM(COALESCE(NULLIF(i.category,''),c.name,'')),' ',''))=REPLACE(?,' ','')))
                   OR (LOWER(REPLACE(TRIM(COALESCE(i.name,'')),' ',''))=REPLACE(?,' ','') AND LOWER(REPLACE(TRIM(COALESCE(i.size,'')),' ',''))=REPLACE(?,' ',''))
                 )
               ORDER BY i.id LIMIT 1`,
              [nUnit, nCat, categoryId, nCat, nCat, nSize],
            );
          }
          // Final JS scan — SQL collation/spacing differences used to create duplicates.
          if (!existing) {
            const rows = db.getAllSync<any>(
              `SELECT i.*, c.name AS category_name FROM inventory i
               LEFT JOIN inventory_categories c ON c.id=i.category_id`,
            );
            existing = rows.find((row: any) => {
              const rowUnit = normUnit(row.unit);
              const rowSize = norm(row.size);
              const rowCat = norm(row.category || row.category_name || "");
              const rowName = norm(row.name);
              if (rowUnit !== nUnit) return false;
              if (rowSize === nSize && (rowCat === nCat || rowName === nCat || String(row.category_id || "") === categoryId)) return true;
              if (!rowSize && nSize && rowName === nSize && (rowCat === nCat || String(row.category_id || "") === categoryId)) return true;
              if (rowName === nCat && rowSize === nSize) return true;
              if (rowName === nSize && rowCat === nCat) return true;
              return false;
            }) || null;
          }"""

if old_match in t and "Final JS scan" not in t:
    t = t.replace(old_match, new_match, 1)
    n += 1
    print("stock-merge")
elif "Final JS scan" in t:
    print("stock-merge already")
else:
    print("WARN stock-merge")

old_del_end = """  async del<T = any>(path: string): Promise<T> {
    initializeDatabase();
    const normalizedPath = normalizeRoute(path);
    const trashMatch = normalizedPath.match(/^\\/trash\\/(.+)$/);
"""
# fix regex escapes for real file
old_del_end = """  async del<T = any>(path: string): Promise<T> {
    initializeDatabase();
    const normalizedPath = normalizeRoute(path);
    const trashMatch = normalizedPath.match(/^\/trash\/(.+)$/);
"""

new_del_end = """  async del<T = any>(path: string): Promise<T> {
    initializeDatabase();
    const normalizedPath = normalizeRoute(path);
    const userDeleteMatch = normalizedPath.match(/^\/users\/(.+)$/);
    if (userDeleteMatch) {
      await requireAdmin();
      const targetId = decodeURIComponent(userDeleteMatch[1]);
      const me = await currentUser();
      if (String(me) === String(targetId)) throw new Error("You cannot delete your own administrator account.");
      const target = db.getFirstSync<any>("SELECT id,email,role FROM users WHERE id=? LIMIT 1", [targetId]);
      if (!target) throw new Error("User not found.");
      db.runSync("UPDATE users SET disabled=1 WHERE id=?", [targetId]);
      try {
        const { setOrthoLocalUserActive } = await import("@/src/auth/supabase-auth");
        if (target.email) await setOrthoLocalUserActive(String(target.email), false);
      } catch {}
      db.runSync("DELETE FROM users WHERE id=?", [targetId]);
      removeCachedRowsById([targetId], [["users"]]);
      return { ok: true, id: targetId } as any;
    }
    const trashMatch = normalizedPath.match(/^\/trash\/(.+)$/);
"""

if old_del_end in t and "userDeleteMatch" not in t:
    t = t.replace(old_del_end, new_del_end, 1)
    n += 1
    print("user-delete-api")
elif "userDeleteMatch" in t:
    print("user-delete-api already")
else:
    print("WARN user-delete-api")

p.write_text(t)

um = Path("frontend/app/user-management.tsx")
t = um.read_text()
if "const deleteUser = useMutation" not in t:
    t = t.replace("  const toggleDisabled = useMutation({", '''
  const deleteUser = useMutation({
    mutationFn: async (u: User) => {
      await api.del("/users/" + u.id);
      try {
        await setOrthoLocalUserActive(u.email, false);
      } catch {}
      return u;
    },
    onSuccess: (u) => {
      qc.invalidateQueries({ queryKey: ["users"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-members"] });
      qc.invalidateQueries({ queryKey: ["ortho-cloud-invitations"] });
      toast(`Deleted ${u.name || u.email}.`, "success");
    },
    onError: (error: any) => toast(error?.message || "Could not delete user.", "error"),
  });

  const toggleDisabled = useMutation({
''', 1)
    n += 1
    print("delete-mut")

old = """              {u.id !== user.id ? (
                <Pressable onPress={() => toggleDisabled.mutate(u)} style={styles.actionBtn} testID={`toggle-${u.id}`}>
                  <Ionicons name={u.disabled ? "checkmark-circle-outline" : "close-circle-outline"} size={16} color={u.disabled ? colors.brandPrimary : colors.error} />
                  <Text style={[styles.actionText, u.disabled ? undefined : { color: colors.error }]}>{u.disabled ? "Enable" : "Disable"}</Text>
                </Pressable>
              ) : null}"""
new = """              {u.id !== user.id ? (
                <>
                <Pressable onPress={() => toggleDisabled.mutate(u)} style={styles.actionBtn} testID={`toggle-${u.id}`}>
                  <Ionicons name={u.disabled ? "checkmark-circle-outline" : "close-circle-outline"} size={16} color={u.disabled ? colors.brandPrimary : colors.error} />
                  <Text style={[styles.actionText, u.disabled ? undefined : { color: colors.error }]}>{u.disabled ? "Enable" : "Disable"}</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    Alert.alert(
                      "Delete user?",
                      `Permanently remove ${u.name || u.email} from this phone. Cloud access is disabled when online.`,
                      [
                        { text: "Cancel", style: "cancel" },
                        { text: "Delete", style: "destructive", onPress: () => deleteUser.mutate(u) },
                      ],
                    );
                  }}
                  style={styles.actionBtn}
                  testID={`delete-${u.id}`}
                >
                  <Ionicons name="trash-outline" size={16} color={colors.error} />
                  <Text style={[styles.actionText, { color: colors.error }]}>Delete</Text>
                </Pressable>
                </>
              ) : null}"""
if old in t and "testID={`delete-" not in t:
    t = t.replace(old, new, 1)
    n += 1
    print("delete-btn")
elif "testID={`delete-" in t:
    print("delete-btn already")
else:
    print("WARN delete-btn")
um.write_text(t)
print("TOTAL", n)
