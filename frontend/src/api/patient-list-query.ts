/**
 * Pure SQL builder for the paged Logbook patient list. No imports, no I/O,
 * so the repo's Node harness can import it directly and run the exact
 * shipped SQL against a real SQLite database.
 *
 * The operation counts are computed by window functions over the UNFILTERED
 * patient table (inner query), so "2nd operation" counts match the old
 * full-list behaviour even while a search is active. Only the requested page
 * is returned; the search, sort and "missing first procedure" filter all run
 * in SQLite instead of in JS over 600+ parsed rows.
 */
export type PatientListSort =
  | "date-desc" | "date-asc" | "name-asc" | "name-desc" | "mr-asc" | "mr-desc";

export type PatientListPageOptions = {
  includePhotos?: boolean;
  date?: string;
  limit?: number;
  offset?: number;
  search?: string;
  procedureFilter?: "all" | "missing";
  sort?: PatientListSort;
};

export type PatientListPageQuery = {
  sql: string;
  args: unknown[];
  countSql: string;
  countArgs: unknown[];
  missingSql: string;
  yearsSql: string;
};

export const PATIENT_LIST_BASE_COLUMNS =
  "id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,implant_id,implant_ii_id,address,file_name,date,created_at,created_by,created_by_name,updated_at,updated_by,custom_data_json";

export function buildPatientListPageQuery(options: PatientListPageOptions): PatientListPageQuery {
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100) || 100));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0) || 0);
  const search = String(options.search || "").trim().toLowerCase();
  const date = String(options.date || "").trim();
  const sort = options.sort || "date-desc";
  const inner =
    `SELECT ${PATIENT_LIST_BASE_COLUMNS}${options.includePhotos === true ? ",photo_uri,photos_json" : ""}` +
    `,
    CASE WHEN TRIM(COALESCE(name,''))='' AND TRIM(COALESCE(mr_no,''))='' THEN NULL
      ELSE ROW_NUMBER() OVER (PARTITION BY LOWER(TRIM(name)), LOWER(TRIM(mr_no)) ORDER BY date ASC, created_at ASC, id ASC) END AS operation_count,
    CASE WHEN TRIM(COALESCE(name,''))='' AND TRIM(COALESCE(mr_no,''))='' THEN NULL
      ELSE COUNT(*) OVER (PARTITION BY LOWER(TRIM(name)), LOWER(TRIM(mr_no))) END AS total_operations
    FROM patients`;
  const where: string[] = [];
  const args: unknown[] = [];
  if (date) { where.push("date=?"); args.push(date); }
  if (options.procedureFilter === "missing") where.push("TRIM(COALESCE(procedure,''))=''");
  if (search) {
    const like = "%" + search.replace(/[%_]/g, "") + "%";
    where.push(`(LOWER(mr_no) LIKE ? OR LOWER(name) LIKE ? OR LOWER(diagnosis) LIKE ? OR LOWER(procedure) LIKE ? OR LOWER(procedure_ii) LIKE ? OR LOWER(implant) LIKE ? OR LOWER(implant_ii) LIKE ? OR EXISTS (SELECT 1 FROM patient_implants pi WHERE pi.patient_id = p.id AND (LOWER(pi.category) LIKE ? OR LOWER(pi.name) LIKE ? OR LOWER(pi.size) LIKE ?)))`);
    for (let i = 0; i < 10; i++) args.push(like);
  }
  const whereSql = where.length ? " WHERE " + where.join(" AND ") : "";
  const orderBy =
    sort === "date-asc" ? "date ASC, created_at ASC" :
    sort === "name-asc" ? "name COLLATE NOCASE ASC, date DESC" :
    sort === "name-desc" ? "name COLLATE NOCASE DESC, date DESC" :
    sort === "mr-asc" ? "(mr_no GLOB '*[^0-9]*') ASC, CAST(mr_no AS INTEGER) ASC, mr_no COLLATE NOCASE ASC, date DESC" :
    sort === "mr-desc" ? "(mr_no GLOB '*[^0-9]*') ASC, CAST(mr_no AS INTEGER) DESC, mr_no COLLATE NOCASE DESC, date DESC" :
    "date DESC, created_at DESC";
  return {
    sql: `SELECT * FROM (${inner}) AS p${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    args: [...args, limit, offset],
    countSql: `SELECT COUNT(*) AS total FROM (${inner}) AS p${whereSql}`,
    countArgs: args,
    missingSql: "SELECT COUNT(*) AS total FROM patients WHERE TRIM(COALESCE(procedure,''))=''",
    yearsSql: "SELECT DISTINCT substr(date,1,4) AS y FROM patients WHERE date IS NOT NULL AND TRIM(date)<>'' ORDER BY y DESC",
  };
}
