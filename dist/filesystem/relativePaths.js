import path from "path";
/**
 * Route scanners read absolute paths (fs walks, ts-morph), but every other node
 * carries a repo-relative path and the raw routes array is persisted and shipped
 * to clients verbatim. Normalise at the scanner boundary so an absolute clone
 * path never reaches the graph. Idempotent.
 */
export function toRepoRelative(repoPath, target) {
    if (!target)
        return target;
    const root = path.resolve(repoPath);
    const relative = path.relative(root, path.resolve(root, target));
    return relative === "" ? "." : relative.replace(/\\/g, "/");
}
export function relativizeRoutes(routes, repoPath) {
    return routes.map((route) => {
        const layoutPath = route.layoutPath;
        return {
            ...route,
            filePath: toRepoRelative(repoPath, route.filePath),
            ...(layoutPath === undefined
                ? {}
                : { layoutPath: toRepoRelative(repoPath, layoutPath) }),
        };
    });
}
