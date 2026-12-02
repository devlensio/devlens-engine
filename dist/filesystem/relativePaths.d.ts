import type { BackendRouteNode, RouteNode } from "../types.js";
/**
 * Route scanners read absolute paths (fs walks, ts-morph), but every other node
 * carries a repo-relative path and the raw routes array is persisted and shipped
 * to clients verbatim. Normalise at the scanner boundary so an absolute clone
 * path never reaches the graph. Idempotent.
 */
export declare function toRepoRelative(repoPath: string, target: string): string;
export declare function relativizeRoutes<T extends RouteNode | BackendRouteNode>(routes: T[], repoPath: string): T[];
