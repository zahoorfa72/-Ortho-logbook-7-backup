import { supabase } from "@/src/lib/supabase";

// A conflicted request is never silently overwritten. The admin must review
// the current record and explicitly call this force-resolution operation.
export async function forceResolveOrthoConflict(
  requestId: string,
  decision: "approve" | "decline",
  note: string,
): Promise<{ status: string; event_id?: number; version?: number; current_version?: number; base_version?: number }> {
  const { data, error } = await supabase.rpc("review_change_request", {
    p_request_id: requestId,
    p_decision: decision,
    p_note: note,
    p_force: decision === "approve",
  });
  if (error) throw new Error(error.message);
  return data as {
    status: string;
    event_id?: number;
    version?: number;
    current_version?: number;
    base_version?: number;
  };
}
