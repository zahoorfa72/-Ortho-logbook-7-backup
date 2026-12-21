import { Redirect } from "expo-router";
import { RouteErrorBoundary } from "@/src/components/error-boundary";

export const ErrorBoundary = RouteErrorBoundary;

// Unknown web paths (e.g. OAuth return URLs) go home instead of crashing.
export default function NotFound() {
  return <Redirect href="/" />;
}
