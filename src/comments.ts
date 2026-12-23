import dedent from "dedent";

import {
  CheckoutError,
  CherryPickError,
  CreatePRError,
  GitPushError,
  TargetResult,
} from "./errors.js";
import { GitRefNotFoundError } from "./git.js";
import { describeSkippedCommits } from "./utils.js";

/**
 * Per-run context required to render the summary comment.
 *
 * Kept intentionally minimal: every other piece of information the
 * formatters need is on the {@link TargetResult} or its embedded error.
 */
export type CommentContext = {
  runId: string;
  runUrl: string;
  /**
   * `owner/repo` of the repository the backport pull requests are created in.
   * Set only when that differs from the workflow's repository (the
   * `downstream_repo` experimental config), so references to backport pull
   * requests don't resolve in the wrong repository.
   */
  downstreamRepo?: string;
};

const ACTION_LINK =
  "[Backport-action](https://github.com/korthout/backport-action)";

/**
 * Renders the full progressive summary comment.
 *
 * @param results   per-target outcomes that have already been processed
 * @param pendingTargets target branches that have not been processed yet
 * @param context   run-id and run-url for the workflow run link
 * @param error     pre-loop failure message (e.g. PR not merged); when set,
 *                  `results` should be empty
 */
export function formatRunComment(
  results: TargetResult[],
  pendingTargets: string[],
  context: CommentContext,
  error?: string,
): string {
  const intro = formatIntroduction(results, pendingTargets, context, error);
  const errorBlock = error ? `\n\n${error}` : "";
  const table = formatTable(results, pendingTargets, context);
  const detailsBlocks = results
    .filter(
      (r): r is Extract<TargetResult, { status: "failed" }> =>
        r.status === "failed",
    )
    .map((r) => formatSingleTargetComment(r, context))
    .join("\n\n");

  let out = intro;
  if (errorBlock) out += errorBlock;
  if (table) out += `\n\n${table}`;
  if (detailsBlocks) out += `\n\n${detailsBlocks}`;
  return out;
}

function formatIntroduction(
  results: TargetResult[],
  pendingTargets: string[],
  context: CommentContext,
  error?: string,
): string {
  const runLink = `[workflow run ${context.runId}](${context.runUrl})`;
  if (error) {
    return `${ACTION_LINK} failed to backport this pull request in ${runLink}.`;
  }
  if (pendingTargets.length > 0) {
    return `${ACTION_LINK} is backporting this pull request in ${runLink}.`;
  }
  const failedCount = results.filter((r) => r.status === "failed").length;
  if (failedCount > 0 && failedCount === results.length) {
    return `${ACTION_LINK} failed to backport this pull request in ${runLink}.`;
  }
  if (failedCount > 0) {
    return `${ACTION_LINK} completed backporting this pull request with failures in ${runLink}.`;
  }
  if (results.length > 0 && results.every((r) => r.status === "skipped")) {
    return `${ACTION_LINK} found nothing left to backport from this pull request in ${runLink}.`;
  }
  return `${ACTION_LINK} backported this pull request in ${runLink}.`;
}

/**
 * Initial placeholder body posted right after the action starts, before
 * targets are known. Replaced by `formatRunComment` updates on subsequent
 * events.
 */
export function formatInitialComment(context: CommentContext): string {
  const runLink = `[workflow run ${context.runId}](${context.runUrl})`;
  return `${ACTION_LINK} is backporting this pull request in ${runLink}.`;
}

/**
 * Body for the terminal "no target branches found" outcome. The action ran,
 * determined there was nothing to backport, and stopped — neither a success
 * nor a failure, so it gets its own wording instead of being squeezed into
 * `formatRunComment`.
 */
export function formatNoTargetsComment(context: CommentContext): string {
  const runLink = `[workflow run ${context.runId}](${context.runUrl})`;
  return dedent`${ACTION_LINK} found no target branches to backport this pull request to in ${runLink}.

                This can happen when the pull request has no labels matching \`label_pattern\`, or when no \`target_branches\` were configured.

                To avoid unnecessary action runs, update your workflow so this action only runs for PRs that should be backported, such as PRs with a matching backport label or runs with explicit \`target_branches\`.`;
}

/** Body for a run with no commits left after excluding merge commits. */
export function formatNoCommitsComment(
  context: CommentContext,
  reason: string,
): string {
  const runLink = `[workflow run ${context.runId}](${context.runUrl})`;
  return `${ACTION_LINK} found nothing left to backport from this pull request in ${runLink}.\n\n${reason}`;
}

function formatTable(
  results: TargetResult[],
  pendingTargets: string[],
  context: CommentContext,
): string {
  if (results.length === 0 && pendingTargets.length === 0) return "";

  const rows: string[] = [];
  for (const result of results) {
    rows.push(
      `| \`${result.targetBranch}\` | ${formatStatusCell(result, context)} |`,
    );
  }
  for (const target of pendingTargets) {
    rows.push(`| \`${target}\` | :hourglass: Pending |`);
  }

  return ["| Target | Status |", "|--------|--------|", ...rows].join("\n");
}

function formatStatusCell(
  result: TargetResult,
  context: CommentContext,
): string {
  switch (result.status) {
    case "success":
      return `:white_check_mark: Created ${formatPrRef(result.newPrNumber, context)}${formatSkippedSuffix(result.skippedShas)}`;
    case "success_with_conflicts":
      return `:warning: Drafted with conflicts ${formatPrRef(result.newPrNumber, context)}${formatSkippedSuffix(result.skippedShas)}`;
    case "skipped":
      return `:heavy_minus_sign: Skipped (${result.reason})`;
    case "failed":
      return ":x: Failed";
  }
}

function formatPrRef(prNumber: number, context: CommentContext): string {
  return `${context.downstreamRepo ?? ""}#${prNumber}`;
}

function formatSkippedSuffix(skippedShas: string[]): string {
  if (skippedShas.length === 0) return "";
  return ` — ${describeSkippedCommits(skippedShas)}`;
}

/**
 * Renders the collapsible `<details>` block for a single failed target.
 *
 * Private building block of {@link formatRunComment}. Exported only for
 * unit testing — callers should use `formatRunComment` to render full
 * progressive comments.
 */
export function formatSingleTargetComment(
  result: Extract<TargetResult, { status: "failed" }>,
  _context: CommentContext,
): string {
  const { targetBranch, error } = result;

  if (error instanceof GitRefNotFoundError) {
    return wrapDetails(
      `:x: ${targetBranch} — target branch not found`,
      dedent`Tried to fetch \`${error.ref}\`, but the ref was not found on the remote.

             Please ensure that this GitHub repo has a branch named \`${error.ref}\`.`,
    );
  }

  if (error instanceof CheckoutError) {
    return wrapDetails(
      `:x: ${targetBranch} — unable to create backport branch`,
      dedent`Tried to create a backport branch \`${error.branch}\` from \`${targetBranch}\`, but the checkout failed.

             Please cherry-pick the changes locally:
             \`\`\`bash
             git fetch origin ${targetBranch}
             git worktree add -d .worktree/${error.branch} origin/${targetBranch}
             cd .worktree/${error.branch}
             git switch --create ${error.branch}
             git cherry-pick -x ${error.commits.join(" ")}
             \`\`\``,
    );
  }

  if (error instanceof CherryPickError) {
    return wrapDetails(
      `:x: ${targetBranch} — unable to cherry-pick`,
      dedent`Tried to cherry-pick commits onto \`${targetBranch}\`, but the cherry-pick failed.

             Please cherry-pick the changes locally and resolve any conflicts:
             \`\`\`bash
             git fetch origin ${targetBranch}
             git worktree add -d .worktree/${error.branch} origin/${targetBranch}
             cd .worktree/${error.branch}
             git switch --create ${error.branch}
             git cherry-pick -x ${error.commits.join(" ")}
             \`\`\``,
    );
  }

  if (error instanceof GitPushError) {
    return wrapDetails(
      `:x: ${targetBranch} — push failed`,
      dedent`Tried to push backport branch \`${error.branch}\` to \`${error.remote}\`, but the push failed (exit code ${error.exitCode}).

             This usually means the token lacks permission to push to this repository. Consider using a Personal Access Token (PAT) with \`repo\` scope as \`github_token\`.`,
    );
  }

  if (error instanceof CreatePRError) {
    const responseLine = error.responseMessage
      ? `\n\nResponse: ${error.responseMessage}`
      : "";
    return wrapDetails(
      `:x: ${targetBranch} — failed to create pull request`,
      dedent`Backport branch was created, but creating the pull request failed with status ${error.status}.${responseLine}

             See the workflow run logs for the full response.`,
    );
  }

  return wrapDetails(
    `:x: ${targetBranch} — unexpected failure`,
    dedent`An unexpected error occurred while backporting to \`${targetBranch}\`.

           Please check the workflow run logs for the full error and stack trace, and consider reporting this as a bug at https://github.com/korthout/backport-action/issues.`,
  );
}

function wrapDetails(summary: string, body: string): string {
  return `<details><summary>${summary}</summary>\n\n${body}\n\n</details>`;
}
