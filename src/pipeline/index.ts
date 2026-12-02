import path from "path";
import { createHash } from "crypto";
import { execSync } from "child_process";
import { analyzeFingerprint } from "../fingerprint/index.js";
import { analyzeFilesystem } from "../filesystem/index.js";
import { toRepoRelative } from "../filesystem/relativePaths.js";
import { parseRepo } from "../parser/index.js";
import { detectEdges } from "../graph/index.js";
import { buildThirdPartyNodes } from "../graph/thirdPartyLibs.js";
import { scoreAndFilter } from "../scoring/index.js";
import type { FilterThresholds } from "../scoring/noiseFilter.js";
import type {
  CodeNode,
  CodeEdge,
  ProjectFingerprint,
  RouteNode,
  BackendRouteNode,
  GraphExports,
} from "../types.js";
import { runExtractor } from "../extractors/runner.js";

export type { FilterThresholds };

//  Types 

export interface GitInfo {
  commitHash: string;   // 8-char short hash, or timestamp string if no git
  branch: string;
  message: string;
  hasGit: boolean;
}

export interface PipelineOptions {
  thresholds?: FilterThresholds;
  onStep?: (step: "fingerprint" | "filesystem" | "parse" | "edges" | "scoring") => void;
  includedThirdPartyLibs?: string[];
}

export interface PipelineStats {
  totalNodesBeforeFilter: number;
  totalEdgesBeforeFilter: number;
  totalNodesAfterFilter: number;
  totalEdgesAfterFilter: number;
  removedNodeCount: number;
  removedEdgeCount: number;
  averageNodeScore: number;
  topScoringNodes: { nodeId: string; name: string; score: number; type: string }[];
  topScoringFiles: { name: string; score: number; filePath: string }[];
}

export interface PipelineResult {
  graphId: string;       // stable hash of repoPath — same repo always same id
  repoPath: string;
  analyzedAt: string;
  fingerprint: ProjectFingerprint;
  routes: (RouteNode | BackendRouteNode)[];
  exports?: GraphExports;
  nodes: CodeNode[];   // filtered — what frontend renders
  edges: CodeEdge[];   // filtered
  allNodes: CodeNode[];   // unfiltered — needed for refiltering
  allEdges: CodeEdge[];   // unfiltered — needed for refiltering
  nodeScores: Record<string, number>;  // ALL scores including removed nodes
  stats: PipelineStats;
  isGithubRepo: boolean;
  gitInfo: GitInfo;
}

//  Helpers 

// Deterministic graphId — same repo always produces same id
// This ensures multiple analyses of the same repo go into the same folder
function generateGraphId(repoPath: string, isGithubRepo: boolean): string {
  const normalized = isGithubRepo
    ? repoPath.toLowerCase().trim()         // normalize GitHub URL
    : path.resolve(repoPath).toLowerCase(); // normalize local path

  return createHash("sha256")
    .update(normalized)
    .digest("hex")
    .slice(0, 16);
}

// Stable id for repos without git: derived from node ids + code hashes, so the
// same content overwrites one snapshot in place instead of accumulating timestamps
export function worktreeCommitHash(nodes: CodeNode[]): string {
  const parts = nodes.map((n) => `${n.id}:${n.codeHash ?? ""}`).sort();
  return "worktree-" + createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 12);
}

// Gets current git state of the repo
// Falls back gracefully if git is not initialized
function getGitInfo(repoPath: string): GitInfo {
  try {
    const commitHash = execSync("git rev-parse HEAD", { cwd: repoPath })
      .toString().trim();
    const branch = execSync("git rev-parse --abbrev-ref HEAD", { cwd: repoPath })
      .toString().trim();
    const message = execSync("git log -1 --pretty=%s", { cwd: repoPath })
      .toString().trim();

    return { commitHash, branch, message, hasGit: true };
  } catch {
    // No git, or no commits yet. Placeholder resolved to a content-derived
    // id after extraction (see worktreeCommitHash) so unchanged repos reuse
    // one snapshot instead of growing a new timestamped one per analyze
    return {
      commitHash: "worktree-pending",
      branch: "unknown",
      message: "no git history",
      hasGit: false,
    };
  }
}

function buildStats(
  scoringResult: ReturnType<typeof scoreAndFilter>,
  allNodes: CodeNode[]
): PipelineStats {
  const topScoringFiles = allNodes
    .filter((n) => n.type === "FILE")
    .map((n) => ({
      name: n.name,
      score: scoringResult.nodeScores.get(n.id) ?? 0,
      filePath: n.filePath,
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);

  return {
    ...scoringResult.stats,
    topScoringFiles,
  };
}

function mapToRecord(map: Map<string, number>): Record<string, number> {
  const record: Record<string, number> = {};
  for (const [k, v] of map) record[k] = v;
  return record;
}


//  routesToCodeNodes 
//
// Converts RouteNode[] / BackendRouteNode[] into ROUTE CodeNodes so they
// participate in the graph as first-class nodes.
//
// Route-specific fields go into metadata — CodeNode schema stays clean.
// IDs follow the same filePath::name convention as all other nodes so
// the lookup maps in buildLookupMaps() work without any changes.
//
// Naming convention:
//   Next.js page/layout/API:  "GET /api/users"  → id = "app/api/users/route.ts::GET /api/users"
//   Backend (Express etc.):   "POST /users"      → id = "src/routes/users.ts::POST /users"

export function routesToCodeNodes(
  routes: (RouteNode | BackendRouteNode)[],
  repoPath: string,
): CodeNode[] {
  const nodes: CodeNode[] = [];

  // A Next.js folder with both page and layout yields two routes for one url.
  // Keep the page: layoutPath already records the layout file.
  const LAYOUT_RANK: Record<string, number> = {
    PAGE: 0, NOT_FOUND: 1, ERROR: 2, LOADING: 3, LAYOUT: 4,
  };
  const keepByUrl = new Map<string, (RouteNode | BackendRouteNode)>();
  for (const route of routes) {
    const rank = LAYOUT_RANK[route.type as string];
    if (rank === undefined) continue;
    const current = keepByUrl.get(route.urlPath);
    const currentRank = current ? LAYOUT_RANK[current.type as string] : Number.POSITIVE_INFINITY;
    if (!current || rank < currentRank) keepByUrl.set(route.urlPath, route);
  }

  for (const route of routes) {
    const kept = keepByUrl.get(route.urlPath);
    if (kept && kept !== route && LAYOUT_RANK[route.type as string] !== undefined) continue;

    // Same filePath shape the parser gives every other node.
    const relativeFilePath = toRepoRelative(repoPath, route.filePath);

    if (route.type === "BACKEND_ROUTE") {
      // Each backend route = one node per HTTP method + path combination
      const name = `${route.httpMethod} ${route.urlPath}`;
      const id   = `${relativeFilePath}::${name}`;


      // create synthetic function type nodes for the inline handlers
      let inlineHandlerId: string | undefined;
      if(route.inlineHandler){
        inlineHandlerId = `${relativeFilePath}::${name}::handler`;
        nodes.push({
          id:         inlineHandlerId,
          name:       `${name} handler`,
          type:       "FUNCTION",
          filePath:   relativeFilePath,
          startLine:  route.inlineHandler.startLine,
          endLine:    route.inlineHandler.endLine,
          rawCode:    route.inlineHandler.rawCode,
          codeHash:   createHash("sha256").update(route.inlineHandler.rawCode).digest("hex").slice(0, 16),
          parentFile: `file::${relativeFilePath}`,
          metadata: {
            isHttpHandler:   true,
            httpMethod:      route.httpMethod,
            isInlineHandler: true,
          },
        });
      }


      nodes.push({
        id,
        name,
        type:      "ROUTE",
        filePath:  relativeFilePath,
        startLine: 0,
        endLine:   0,
        parentFile: `file::${relativeFilePath}`,
        metadata: {
          urlPath:      route.urlPath,
          httpMethod:   route.httpMethod,
          isDynamic:    route.isDynamic,
          params:       route.params ?? [],
          framework:    route.framework,
          handlerName:  route.handlerName,  // used by routeEdges to resolve handler
          routeKind:    "backend",
        },
      });

    }else if (route.type === "REACT_ROUTER_ROUTE"){
      // React Router / TanStack / wouter route — a single ROUTE node, no method.
      const name = route.urlPath;
      const id = `${relativeFilePath}::${name}`;

      nodes.push({
         id,
        name,
        type:      "ROUTE",
        filePath:  relativeFilePath,
        startLine: 0,
        endLine:  0,
        parentFile: `file::${relativeFilePath}`,
        metadata: {
          urlPath:       route.urlPath,
          httpMethod:    null,
          isDynamic:     route.isDynamic,
          isCatchAll:    route.isCatchAll,
          isGroupRoute:  route.isGroupRoute,
          params:        route.params ?? [],
          routeNodeType:    "REACT_ROUTER_ROUTE",
          framework:        "react-router",
          routeKind:        "react-router",
          rendersComponent: route.rendersComponent,  // resolved to a HANDLES edge in routeEdge.ts
        },
      });

    } else {
      // Next.js RouteNode — one node per HTTP method for API routes,
      // one node for page/layout/etc.
      const httpMethods = route.httpMethods && route.httpMethods.length > 0
        ? route.httpMethods
        : route.type === "API_ROUTE"
          ? ["GET", "PUT", "POST", "DELETE", "PATCH"]   // fallback — we'll refine via routeEdges handler lookup
          : [null];           // non-API routes (PAGE, LAYOUT etc.) have no method

      for (const method of httpMethods) {
        const name = method
          ? `${method} ${route.urlPath}`
          : route.urlPath;
        const id = `${relativeFilePath}::${name}`;

        nodes.push({
          id,
          name,
          type:      "ROUTE",
          filePath:  relativeFilePath,
          startLine: 0,
          endLine:   0,
          parentFile: `file::${relativeFilePath}`,
          metadata: {
            urlPath:      route.urlPath,
            httpMethod:   method ?? null,
            isDynamic:    route.isDynamic,
            isCatchAll:   route.isCatchAll,
            isGroupRoute: route.isGroupRoute,
            params:       route.params ?? [],
            routeNodeType: route.type,        // PAGE | LAYOUT | API_ROUTE | etc.
            layoutPath:   route.layoutPath,
            framework:    "nextjs",
            routeKind:    "nextjs",
          },
        });
      }
    }
  }

  return nodes;
}


//  analyzePipeline 

export async function analyzePipeline(
  repoPath: string,
  isGithubRepo: boolean,
  options?: PipelineOptions
): Promise<PipelineResult> {

  const absoluteRepoPath = path.resolve(repoPath);


  const graphId = generateGraphId(repoPath, isGithubRepo);// stable, deterministic ID based on repo path
  const gitInfo = getGitInfo(absoluteRepoPath);
  const analyzedAt = new Date().toISOString();

  console.log(`\n🔍 devlens — analyzing ${absoluteRepoPath}`);
  console.log(`   Graph ID:   ${graphId}`);
  console.log(`   Commit:     ${gitInfo.commitHash} (${gitInfo.branch})`);
  console.log(`   Message:    ${gitInfo.message}`);

  // ── Steps 1-4: Run the extractor (inline for JS/TS, subprocess for others)
  //
  // The extractor handles fingerprinting, filesystem/route detection, parsing,
  // and edge detection. It returns nodes, edges, routes, and fingerprint
  // all in one ExtractorResult.
  //
  // For JS/TS: runs inline via ts-morph (same code as before, no subprocess)
  // For Python/Java/Go/Rust: spawns a child process

  const extractorResult = await runExtractor(absoluteRepoPath, {
    includeThirdPartyLibs: options?.includedThirdPartyLibs,
    onStep: options?.onStep,
  });

  console.log(
    `  Framework: ${extractorResult.fingerprint.framework}  |  ` +
    `Language: ${extractorResult.fingerprint.language}  |  ` +
    `Type: ${extractorResult.fingerprint.projectType}`
  );
  console.log(
    `  Files: ${extractorResult.stats.totalFiles}  |  ` +
    `Nodes: ${extractorResult.stats.totalNodes}  |  ` +
    `Skipped: ${extractorResult.stats.skippedFiles}`
  );
  console.log(`  Edges: ${extractorResult.edges.length}`);

  if (extractorResult.errors.length > 0) {
    console.warn(`  ⚠ ${extractorResult.errors.length} files had errors:`);
    for (const err of extractorResult.errors.slice(0, 5)) {
      console.warn(`    - ${err.file}: ${err.error}`);
    }
  }


  const allNodes: CodeNode[] = extractorResult.nodes;
  const allEdges: CodeEdge[] = extractorResult.edges;

  if (!gitInfo.hasGit) {
    gitInfo.commitHash = worktreeCommitHash(allNodes);
    gitInfo.message = "worktree snapshot";
  }

  //  Step 5: Score and filter 
  console.log("\n[5/5] Scoring and filtering...");
  const scoringResult = scoreAndFilter(allNodes, allEdges, options?.thresholds);

  const nodeScores = mapToRecord(scoringResult.nodeScores);
  const stats = buildStats(scoringResult, allNodes);
  
  // Embed score directly onto every node — allNodes and filteredNodes both.
  // nodeScores map stays for diffCommits and refilterPipeline which need it,
  // but consumers (frontend, Neo4j, summarizer) get score on the node itself.
  for(const node of allNodes) {
    node.score = nodeScores[node.id] ?? 0;
  }

  console.log(`\n✅ Analysis complete — graph ${graphId} @ commit ${gitInfo.commitHash}`);

  return {
    graphId,
    repoPath: absoluteRepoPath,
    analyzedAt,
    fingerprint: extractorResult.fingerprint,
    routes: extractorResult.routes ?? [],
    exports: extractorResult.exports,
    nodes: scoringResult.filteredNodes,
    edges: scoringResult.filteredEdges,
    allNodes,
    allEdges,
    nodeScores,
    stats,
    isGithubRepo,
    gitInfo,
  };
}

//  refilterPipeline 

export function refilterPipeline(
  stored: PipelineResult,
  thresholds: FilterThresholds
): Pick<PipelineResult, "nodes" | "edges" | "stats"> {
  const existingScores = new Map<string, number>(
    Object.entries(stored.nodeScores)
  );

  const scoringResult = scoreAndFilter(
    stored.allNodes,
    stored.allEdges,
    thresholds,
    existingScores
  );

  const stats = buildStats(scoringResult, stored.allNodes);

  return {
    nodes: scoringResult.filteredNodes,
    edges: scoringResult.filteredEdges,
    stats,
  };
}

