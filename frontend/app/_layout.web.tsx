// Web bypasses the native boot gate: the web app opens fine and must
// not gain a stage screen or a dynamic-import chunk for the layout.
import FullLayout from "@/src/full-layout";
import { RouteErrorBoundary } from "@/src/components/error-boundary";

export const ErrorBoundary = RouteErrorBoundary;
export default FullLayout;
