import path from "path";
import type { BackendRouteNode, RouteNode } from "../types.js";

/**
 * Route scanners read absolute paths (fs walks, ts-morph), but every other node
 * carries a repo-relative path and the raw routes array is persisted and shipped
 * to clients verbatim. Normalise at the scanner boundary so an absolute clone
 * path never reaches the graph. Idempotent.
 */
export function toRepoRelative(repoPath: string, target: string): string {
  if (!target) return target;
  const root = path.resolve(repoPath);
  const relative = path.relative(root, path.resolve(root, target));
  return relative === "" ? "." : relative.replace(/\\/g, "/");
}

export function relativizeRoutes<T extends RouteNode | BackendRouteNode>(
  routes: T[],
  repoPath: string,
): T[] {
  return routes.map((route) => {
    const layoutPath = (route as RouteNode).layoutPath;
    return {
      ...route,
      filePath: toRepoRelative(repoPath, route.filePath),
      ...(layoutPath === undefined
        ? {}
        : { layoutPath: toRepoRelative(repoPath, layoutPath) }),
    } as T;
  });
}
