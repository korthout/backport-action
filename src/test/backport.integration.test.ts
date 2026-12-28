/**
 * Orchestration integration tests for Backport.run()
 *
 * These tests use a FakeGithub (stateful test double) and a mock GitApi to
 * test the orchestration logic in Backport.run() quickly and deterministically.
 *
 * ## When to add tests HERE (orchestration tests):
 *
 * - Post-creation toggles (copy_milestone, copy_assignees, add_labels, etc.)
 *   → These test that Backport.run() calls the right GitHub API method when a
 *     config flag is set. Git behavior is irrelevant.
 *
 * - Error handling paths (API failures, PR already exists, push recovery)
 *   → These test orchestration responses to errors from either boundary.
 *
 * - Output correctness (was_successful, was_successful_by_target, created_pull_numbers)
 *   → These test that outputs are set correctly based on the run outcome.
 *
 * - Template/naming features (PR title, body, branch name placeholders)
 *   → These test string substitution in createPR calls.
 *
 * - Any new feature that follows the pattern:
 *   action.yml input → Config field → if-block in run() → GitHub API call
 *
 * ## When to add tests in git.integration.test.ts (real git tests) instead:
 *
 * - Cherry-pick behavior (conflicts, multiple commits, commit ordering)
 * - Branch operations (checkout, fetch, push to real remotes)
 * - Merge commit detection
 * - Any scenario where the TEST VALUE comes from real git behavior,
 *   not from how Backport.run() reacts to a mocked return value
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Backport } from "../backport.js";
import { GitPushError } from "../errors.js";
import { GitRefNotFoundError } from "../git.js";
import { MergeStrategy } from "../github.js";
import { FakeGithub, requestError } from "./helpers/fake-github.js";
import { createMockGit } from "./helpers/mock-git.js";
import { makeConfig } from "./helpers/config.js";

vi.mock("@actions/core", () => ({
  setFailed: vi.fn(),
  setOutput: vi.fn(),
}));

import * as core from "@actions/core";

describe("Backport.run() orchestration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("core behavior", () => {
    it("happy path: creates backport PR and posts success comment", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
      expect(github.comments).toContainEqual(
        expect.objectContaining({
          body: expect.stringContaining("Successfully created backport PR"),
        }),
      );
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);

      // No post-creation side-effects when all toggles are off
      expect(github.milestonesByPR.size).toBe(0);
      expect(github.assigneesByPR.size).toBe(0);
      expect(github.reviewersByPR.size).toBe(0);
      expect(github.teamReviewersByPR.size).toBe(0);
      expect(github.labelsByPR.size).toBe(0);
      expect(github.autoMergeByPR.size).toBe(0);
    });

    it("multiple targets: creates two backport PRs", async () => {
      const github = new FakeGithub({
        sourcePr: {
          labels: [{ name: "backport main" }, { name: "backport release" }],
        },
      });
      const git = createMockGit();
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(2);
    });

    it("no matching labels: no PRs created, no comments", async () => {
      const github = new FakeGithub({
        sourcePr: { labels: [{ name: "bug" }] },
      });
      const git = createMockGit();
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(0);
      expect(github.comments).toHaveLength(0);
    });

    it("unmerged PR: posts 'not merged' comment, no PRs", async () => {
      const github = new FakeGithub({ merged: false });
      const git = createMockGit();
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(0);
      expect(github.comments).toContainEqual(
        expect.objectContaining({
          body: expect.stringContaining("Only merged pull requests"),
        }),
      );
    });

    it("partial failure: one PR created, one failure, was_successful = false", async () => {
      let cherryPickCallCount = 0;
      const github = new FakeGithub({
        sourcePr: {
          labels: [{ name: "backport main" }, { name: "backport release" }],
        },
      });
      const git = createMockGit({
        cherryPick: vi.fn().mockImplementation(async () => {
          cherryPickCallCount++;
          if (cherryPickCallCount === 1)
            return { status: "picked", skippedShas: [] };
          throw new Error("cherry-pick failed");
        }),
      });
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", false);
    });

    it("RequestError in post-creation step: continues with remaining steps", async () => {
      const github = new FakeGithub({
        sourcePr: {
          milestone: { number: 1, id: 1, title: "v1" },
          assignees: [{ login: "user1", id: 1 }],
        },
      });
      github.failOn("setMilestone", requestError(403));
      const git = createMockGit();
      const config = makeConfig({
        copy_milestone: true,
        copy_assignees: true,
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
      expect(github.milestonesByPR.size).toBe(0);
      expect(github.assigneesByPR.get(100)).toEqual(["user1"]);
      expect(github.comments).toContainEqual(
        expect.objectContaining({
          body: expect.stringContaining("Successfully created backport PR"),
        }),
      );
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
    });

    it("non-RequestError in post-creation step: target marked as failed", async () => {
      const github = new FakeGithub({
        sourcePr: { milestone: { number: 1, id: 1, title: "v1" } },
      });
      github.failOn("setMilestone", new Error("unexpected"));
      const git = createMockGit();
      const config = makeConfig({ copy_milestone: true });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
      expect(github.milestonesByPR.size).toBe(0);
      // todo: this might be a small bug, we probably should still mark it as successful as the PR was created successfully
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", false);
    });
  });

  describe("fetch", () => {
    it("target branch fetch fails with GitRefNotFoundError: posts failure comment, continues", async () => {
      const github = new FakeGithub({
        sourcePr: {
          labels: [{ name: "backport nonexistent" }, { name: "backport main" }],
        },
      });
      const git = createMockGit({
        fetch: vi.fn().mockImplementation(async (ref: string) => {
          if (ref === "nonexistent") {
            throw new GitRefNotFoundError("not found", "nonexistent");
          }
        }),
      });
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.comments).toContainEqual(
        expect.objectContaining({
          body: expect.stringContaining("couldn't find remote ref"),
        }),
      );
      expect(github.createdPRs).toHaveLength(1);
    });
  });

  describe("cherry-pick", () => {
    for (const conflictResolution of [
      "fail",
      "draft_commit_conflicts",
    ] as const) {
      it(`excludes all merge commits without creating a backport (${conflictResolution})`, async () => {
        const github = new FakeGithub({
          sourcePr: {
            labels: [{ name: "backport main" }, { name: "backport release" }],
            commitShas: ["merge-sha"],
          },
          mergeStrategyResult: MergeStrategy.MERGECOMMIT,
        });
        const git = createMockGit({
          findMergeCommits: vi.fn().mockResolvedValue(["merge-sha"]),
        });
        const config = makeConfig({
          commits: {
            cherry_picking: "auto",
            cherry_picking_merge_mode: "default",
            merge_commits: "skip",
          },
          experimental: { conflict_resolution: conflictResolution },
        });
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        try {
          await new Backport(github, config, git).run();
          expect(log).toHaveBeenCalledWith(
            "Nothing to backport. This pull request contains only merge commits, and `merge_commits: skip` excludes them.",
          );
        } finally {
          log.mockRestore();
        }

        expect(git.checkout).not.toHaveBeenCalled();
        expect(git.cherryPick).not.toHaveBeenCalled();
        expect(git.push).not.toHaveBeenCalled();
        expect(github.createdPRs).toHaveLength(0);
        expect(github.comments).toHaveLength(1);
        expect(github.comments[0]).toEqual(
          expect.objectContaining({
            issue_number: 42,
            body: expect.stringContaining(
              "This pull request contains only merge commits, and `merge_commits: skip` excludes them",
            ),
          }),
        );
        expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
        expect(core.setOutput).toHaveBeenCalledWith(
          "was_successful_by_target",
          "",
        );
        expect(core.setOutput).toHaveBeenCalledWith("created_pull_numbers", "");
      });
    }

    it("excludes all merge commits in the summary comment", async () => {
      const github = new FakeGithub({
        sourcePr: {
          labels: [{ name: "backport main" }, { name: "backport release" }],
          commitShas: ["merge-sha"],
        },
        mergeStrategyResult: MergeStrategy.MERGECOMMIT,
      });
      const git = createMockGit({
        findMergeCommits: vi.fn().mockResolvedValue(["merge-sha"]),
      });
      const config = makeConfig({
        commits: {
          cherry_picking: "auto",
          cherry_picking_merge_mode: "default",
          merge_commits: "skip",
        },
        comment_style: "summary",
      });
      await new Backport(github, config, git).run();

      const final = github.updatedComments.at(-1);
      expect(final?.body).toContain(
        "found nothing left to backport from this pull request",
      );
      expect(final?.body).toContain(
        "This pull request contains only merge commits, and `merge_commits: skip` excludes them",
      );
      expect(final?.body).not.toContain("| Target |");
      expect(final?.body).not.toContain(":hourglass: Pending");
      expect(github.comments).toHaveLength(1);
      expect(git.checkout).not.toHaveBeenCalled();
      expect(github.createdPRs).toHaveLength(0);
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
      expect(core.setOutput).toHaveBeenCalledWith(
        "was_successful_by_target",
        "",
      );
      expect(core.setOutput).toHaveBeenCalledWith("created_pull_numbers", "");
    });

    it("continues when a non-merge commit remains", async () => {
      const github = new FakeGithub({
        sourcePr: { commitShas: ["merge-sha", "change-sha"] },
        mergeStrategyResult: MergeStrategy.MERGECOMMIT,
      });
      const git = createMockGit({
        findMergeCommits: vi.fn().mockResolvedValue(["merge-sha"]),
      });
      const config = makeConfig({
        commits: {
          cherry_picking: "auto",
          cherry_picking_merge_mode: "default",
          merge_commits: "skip",
        },
      });
      await new Backport(github, config, git).run();

      expect(git.cherryPick).toHaveBeenCalledWith(
        ["change-sha"],
        "fail",
        "/tmp",
        "default",
      );
      expect(github.createdPRs).toHaveLength(1);
    });

    it("keeps a failed legacy explanation comment from failing the run", async () => {
      const github = new FakeGithub({
        sourcePr: { commitShas: ["merge-sha"] },
        mergeStrategyResult: MergeStrategy.MERGECOMMIT,
      });
      github.failOn("createComment", new Error("comment unavailable"));
      const git = createMockGit({
        findMergeCommits: vi.fn().mockResolvedValue(["merge-sha"]),
      });
      const config = makeConfig({
        commits: {
          cherry_picking: "auto",
          cherry_picking_merge_mode: "default",
          merge_commits: "skip",
        },
      });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await new Backport(github, config, git).run();
        expect(log).toHaveBeenCalledWith(
          "Failed to create comment on original pull request:",
          expect.objectContaining({ message: "comment unavailable" }),
        );
        expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
        expect(core.setFailed).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    it("pull_request_head cherry-picking: uses PR commits, not merge commit", async () => {
      const github = new FakeGithub({
        sourcePr: {
          commitShas: ["sha1", "sha2"],
          mergeCommitSha: "squash-sha",
        },
        mergeStrategyResult: MergeStrategy.SQUASHED,
      });
      const git = createMockGit();
      const config = makeConfig({
        commits: {
          cherry_picking: "pull_request_head",
          cherry_picking_merge_mode: "default",
          merge_commits: "fail",
        },
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
      expect(git.cherryPick).toHaveBeenCalledWith(
        ["sha1", "sha2"],
        expect.anything(),
        expect.anything(),
        "default",
      );
    });

    it("every commit already on the target: no PR, no comment, still successful", async () => {
      const github = new FakeGithub();
      const git = createMockGit({
        cherryPick: vi.fn().mockResolvedValue({ status: "empty" }),
      });
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(0);
      expect(github.comments).toHaveLength(0);
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
      // Like a target whose PR already exists, it is left out of the outputs.
      expect(core.setOutput).toHaveBeenCalledWith(
        "was_successful_by_target",
        "",
      );
      expect(core.setOutput).toHaveBeenCalledWith("created_pull_numbers", "");
    });

    it("skipped commits: legacy success comment names them, backport PR gets its own comment", async () => {
      const github = new FakeGithub({ nextPrNumber: 777 });
      const git = createMockGit({
        cherryPick: vi
          .fn()
          .mockResolvedValue({ status: "picked", skippedShas: ["abc123"] }),
      });
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.comments).toContainEqual(
        expect.objectContaining({
          issue_number: 42,
          body: expect.stringContaining(
            "#777 — 1 commit skipped (target already contains changes)",
          ),
        }),
      );
      expect(github.comments).toContainEqual(
        expect.objectContaining({
          issue_number: 777,
          body: expect.stringContaining(
            "Skipped 1 commit from #42 because `main` already contains its changes:\n\n- abc123",
          ),
        }),
      );
    });

    it("multiple skipped commits: backport PR comment uses plural wording", async () => {
      const github = new FakeGithub({ nextPrNumber: 777 });
      const git = createMockGit({
        cherryPick: vi.fn().mockResolvedValue({
          status: "picked",
          skippedShas: ["abc123", "bcd234"],
        }),
      });
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.comments).toContainEqual(
        expect.objectContaining({
          issue_number: 777,
          body: expect.stringContaining(
            "Skipped 2 commits from #42 because `main` already contains their changes:\n\n- abc123\n- bcd234",
          ),
        }),
      );
    });

    it("skipped commits with conflicts: legacy comment counts them alongside the conflicts", async () => {
      const github = new FakeGithub({ nextPrNumber: 777 });
      const git = createMockGit({
        cherryPick: vi.fn().mockResolvedValue({
          status: "conflicts",
          uncommittedShas: ["def456"],
          skippedShas: ["abc123"],
        }),
      });
      const config = makeConfig({
        experimental: { conflict_resolution: "draft_commit_conflicts" },
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.comments).toContainEqual(
        expect.objectContaining({
          issue_number: 42,
          body: expect.stringContaining(
            "#777 with remaining conflicts! — 1 commit skipped (target already contains changes)",
          ),
        }),
      );
    });

    it("no skipped commits: no extra comment on the backport PR", async () => {
      const github = new FakeGithub({ nextPrNumber: 777 });
      const git = createMockGit();
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(
        github.comments.filter((c) => c.issue_number === 777),
      ).toHaveLength(0);
      expect(github.comments).not.toContainEqual(
        expect.objectContaining({
          body: expect.stringContaining("skipped"),
        }),
      );
    });

    it("cherry-pick fails: posts failure comment with manual instructions", async () => {
      const github = new FakeGithub();
      const git = createMockGit({
        cherryPick: vi.fn().mockRejectedValue(new Error("cherry-pick failed")),
      });
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(0);
      expect(github.comments).toContainEqual(
        expect.objectContaining({
          body: expect.stringContaining("unable to cherry-pick"),
        }),
      );
    });

    it("cherry-pick with conflicts (draft mode): creates draft PR, posts conflict comment", async () => {
      const github = new FakeGithub();
      const git = createMockGit({
        cherryPick: vi.fn().mockResolvedValue({
          status: "conflicts",
          uncommittedShas: ["abc123"],
          skippedShas: [],
        }),
      });
      const config = makeConfig({
        experimental: { conflict_resolution: "draft_commit_conflicts" },
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs[0].draft).toBe(true);
      expect(github.comments).toContainEqual(
        expect.objectContaining({
          body: expect.stringContaining("remaining conflicts"),
        }),
      );
    });
  });

  describe("push", () => {
    it("push fails, branch exists: recovers and creates PR", async () => {
      const github = new FakeGithub();
      const git = createMockGit({
        push: vi
          .fn()
          .mockRejectedValue(
            new GitPushError("push failed", "branch", "origin", 1),
          ),
      });
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
    });

    it("push fails, branch doesn't exist: posts failure comment", async () => {
      const github = new FakeGithub();
      const git = createMockGit({
        push: vi
          .fn()
          .mockRejectedValue(
            new GitPushError("push failed", "branch", "origin", 1),
          ),
        fetch: vi
          .fn()
          .mockResolvedValue(undefined)
          .mockImplementation(async (ref: string) => {
            if (ref.startsWith("backport-")) {
              throw new GitRefNotFoundError("not found", ref);
            }
          }),
      });
      const config = makeConfig();

      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(0);
      expect(github.comments).toContainEqual(
        expect.objectContaining({
          body: expect.stringContaining("Git push to origin failed"),
        }),
      );
    });
  });

  describe("PR creation", () => {
    it("PR already exists (422): skips silently", async () => {
      const github = new FakeGithub({
        existingPRBranches: ["backport-42-to-main"],
      });
      const git = createMockGit();
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      const failureComment = github.comments.find(
        (c) => c.body.includes("failed") || c.body.includes("Failed"),
      );
      expect(failureComment).toBeUndefined();
    });

    it("custom PR title template: replaces placeholders", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs[0]).toEqual(
        expect.objectContaining({ title: "[Backport main] Test PR" }),
      );
    });

    it("repeated placeholders: replaces every occurrence", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig({
        pull: {
          title: "${target_branch}: backport to ${target_branch}",
          description: "Backport of #${pull_number} (see #${pull_number})",
          branch_name:
            "${target_branch}/backport-${pull_number}-to-${target_branch}",
        },
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs[0]).toEqual(
        expect.objectContaining({
          title: "main: backport to main",
          body: "Backport of #42 (see #42)",
          head: "main/backport-42-to-main",
        }),
      );
    });

    it("issue_refs placeholder: refers to the original pull request's repository", async () => {
      const github = new FakeGithub({
        sourcePr: {
          body: "Fixes #1 and camunda/camunda#1, see korthout/backport-action#1",
          base: {
            sha: "def456",
            repo: { name: "camunda", owner: { login: "camunda" } },
          },
        },
      });
      const git = createMockGit();
      const config = makeConfig({
        pull: {
          title: "[Backport ${target_branch}] ${pull_title}",
          description: "Refers to ${issue_refs}",
          branch_name: "backport-${pull_number}-to-${target_branch}",
        },
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs[0]).toEqual(
        expect.objectContaining({
          body: "Refers to camunda/camunda#1 korthout/backport-action#1",
        }),
      );
    });
  });

  describe("assignees", () => {
    it("copy assignees: assigns same users to backport PR", async () => {
      const github = new FakeGithub({
        sourcePr: { assignees: [{ login: "user1", id: 1 }] },
      });
      const git = createMockGit();
      const config = makeConfig({ copy_assignees: true });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.assigneesByPR.get(100)).toEqual(["user1"]);
    });

    it("add author as assignee: assigns PR author to backport PR", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig({ add_author_as_assignee: true });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.assigneesByPR.get(100)).toEqual(["author"]);
    });
  });

  describe("reviewers", () => {
    it("copy requested reviewers: requests same reviewers on backport PR", async () => {
      const github = new FakeGithub({
        sourcePr: { requested_reviewers: [{ login: "reviewer1" }] },
      });
      const git = createMockGit();
      const config = makeConfig({ copy_requested_reviewers: true });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.reviewersByPR.get(100)).toEqual(["reviewer1"]);
    });

    it("copy all reviewers: requests both requested and submitted reviewers", async () => {
      const github = new FakeGithub({
        sourcePr: { requested_reviewers: [{ login: "reviewer1" }] },
        reviews: [{ user: { login: "reviewer2" } }],
      });
      const git = createMockGit();
      const config = makeConfig({ copy_all_reviewers: true });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.reviewersByPR.get(100)).toEqual(
        expect.arrayContaining(["reviewer1", "reviewer2"]),
      );
      expect(github.reviewersByPR.get(100)).toHaveLength(2);
    });

    it("copy all reviewers: deduplicates reviewers appearing in both requested and submitted", async () => {
      const github = new FakeGithub({
        sourcePr: { requested_reviewers: [{ login: "reviewer1" }] },
        reviews: [{ user: { login: "reviewer1" } }],
      });
      const git = createMockGit();
      const config = makeConfig({ copy_all_reviewers: true });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.reviewersByPR.get(100)).toEqual(["reviewer1"]);
    });

    it("copy all reviewers: copies submitted reviewers when no reviewers are requested", async () => {
      const github = new FakeGithub({
        reviews: [{ user: { login: "submitted-reviewer" } }],
      });
      const git = createMockGit();
      const config = makeConfig({ copy_all_reviewers: true });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.reviewersByPR.get(100)).toEqual(["submitted-reviewer"]);
    });

    it("copy all reviewers: listReviews failure falls back to requested reviewers only", async () => {
      const github = new FakeGithub({
        sourcePr: { requested_reviewers: [{ login: "reviewer1" }] },
        reviews: [{ user: { login: "reviewer2" } }],
      });
      github.failOn("listReviews", requestError(403));
      const git = createMockGit();
      const config = makeConfig({ copy_all_reviewers: true });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.reviewersByPR.get(100)).toEqual(["reviewer1"]);
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
    });

    it("copy all reviewers and copy requested reviewers: both request reviewers independently", async () => {
      const github = new FakeGithub({
        sourcePr: { requested_reviewers: [{ login: "reviewer1" }] },
      });
      const git = createMockGit();
      const config = makeConfig({
        copy_all_reviewers: true,
        copy_requested_reviewers: true,
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.reviewersByPR.get(100)).toEqual(["reviewer1", "reviewer1"]);
    });

    it("add author as reviewer: requests PR author as reviewer on backport PR", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig({ add_author_as_reviewer: true });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.reviewersByPR.get(100)).toEqual(["author"]);
    });

    it("add reviewers: requests configured reviewers on backport PR", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig({ add_reviewers: ["alice", "bob"] });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.reviewersByPR.get(100)).toEqual(["alice", "bob"]);
    });

    it("add reviewers: deduplicates reviewers", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig({ add_reviewers: ["alice", "alice"] });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.reviewersByPR.get(100)).toEqual(["alice"]);
    });

    it("add reviewers: RequestError is swallowed and backport succeeds", async () => {
      const github = new FakeGithub();
      github.failOn("requestReviewers", requestError(422));
      const git = createMockGit();
      const config = makeConfig({ add_reviewers: ["alice"] });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
      expect(github.reviewersByPR.size).toBe(0);
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
    });

    it("add team reviewers: requests configured team reviewers on backport PR", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig({
        add_team_reviewers: ["team-a", "team-b"],
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.teamReviewersByPR.get(100)).toEqual(["team-a", "team-b"]);
    });

    it("add team reviewers: deduplicates team reviewers", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig({
        add_team_reviewers: ["team-a", "team-a"],
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.teamReviewersByPR.get(100)).toEqual(["team-a"]);
    });

    it("add team reviewers: RequestError is swallowed and backport succeeds", async () => {
      const github = new FakeGithub();
      github.failOn("requestReviewers", requestError(422));
      const git = createMockGit();
      const config = makeConfig({ add_team_reviewers: ["team-a"] });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
      expect(github.teamReviewersByPR.size).toBe(0);
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
    });
  });

  describe("labels", () => {
    it("copy labels: copies matching labels excluding backport labels", async () => {
      const github = new FakeGithub({
        sourcePr: {
          labels: [
            { name: "backport main" },
            { name: "bug" },
            { name: "enhancement" },
          ],
        },
      });
      const git = createMockGit();
      const config = makeConfig({ copy_labels_pattern: /.*/ });
      const backport = new Backport(github, config, git);
      await backport.run();

      const labels = github.labelsByPR.get(100);
      expect(labels).toContain("bug");
      expect(labels).toContain("enhancement");
      expect(labels).not.toContain("backport main");
    });

    it("add static labels: adds configured labels to backport PR", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig({ add_labels: ["bug"] });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.labelsByPR.get(100)).toEqual(["bug"]);
    });
  });

  describe("milestone", () => {
    it("copy milestone: sets milestone on backport PR", async () => {
      const github = new FakeGithub({
        sourcePr: { milestone: { number: 5, id: 123, title: "v1.0" } },
      });
      const git = createMockGit();
      const config = makeConfig({ copy_milestone: true });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.milestonesByPR.get(100)).toBe(5);
    });
  });

  describe("auto-merge", () => {
    it("auto-merge enabled: enables auto-merge on backport PR", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig({ auto_merge_enabled: true });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.autoMergeByPR.get(100)).toBe("merge");
    });

    it("auto-merge enabled: skips for backport PR with conflicts", async () => {
      const github = new FakeGithub();
      const git = createMockGit({
        cherryPick: vi.fn().mockResolvedValue({
          status: "conflicts",
          uncommittedShas: ["abc123"],
          skippedShas: [],
        }),
      });
      const config = makeConfig({
        auto_merge_enabled: true,
        experimental: { conflict_resolution: "draft_commit_conflicts" },
      });
      const backport = new Backport(github, config, git);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      try {
        await backport.run();

        expect(github.createdPRs).toHaveLength(1);
        const [draftPr] = github.createdPRs;
        expect(draftPr.draft).toBe(true);
        expect(github.autoMergeByPR.has(draftPr.number)).toBe(false);
        expect(info).toHaveBeenCalledWith(
          `Not enabling auto-merge for PR #${draftPr.number}, because GitHub doesn't allow auto-merge on draft pull requests`,
        );
        expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
      } finally {
        info.mockRestore();
      }
    });
  });

  describe("outputs", () => {
    it("outputs: sets was_successful, was_successful_by_target, created_pull_numbers", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
      expect(core.setOutput).toHaveBeenCalledWith(
        "was_successful_by_target",
        expect.stringContaining("main=true"),
      );
      expect(core.setOutput).toHaveBeenCalledWith(
        "created_pull_numbers",
        "100",
      );
    });
  });

  describe("downstream", () => {
    it("downstream repo: calls remoteAdd, uses 'downstream' remote", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig({
        experimental: {
          conflict_resolution: "fail",
          downstream_repo: "downstream-repo",
          downstream_owner: "downstream-owner",
        },
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(git.remoteAdd).toHaveBeenCalledWith(
        "/tmp",
        "downstream",
        "downstream-owner",
        "downstream-repo",
      );
      expect(git.fetch).toHaveBeenCalledWith("main", "/tmp", 1, "downstream");
      expect(git.push).toHaveBeenCalledWith(
        expect.any(String),
        "downstream",
        "/tmp",
      );
    });

    it("downstream repo with skipped commits: backport PR comment names the source PR with its repo", async () => {
      const github = new FakeGithub({ nextPrNumber: 777 });
      const git = createMockGit({
        cherryPick: vi
          .fn()
          .mockResolvedValue({ status: "picked", skippedShas: ["abc123"] }),
      });
      const config = makeConfig({
        experimental: {
          conflict_resolution: "fail",
          downstream_repo: "downstream-repo",
          downstream_owner: "downstream-owner",
        },
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.comments).toContainEqual(
        expect.objectContaining({
          owner: "downstream-owner",
          repo: "downstream-repo",
          issue_number: 777,
          body: expect.stringContaining(
            "Skipped 1 commit from test-owner/test-repo#42 because",
          ),
        }),
      );
    });
  });

  describe("comment_style: legacy (default)", () => {
    it("unmerged pull request: failed error comment does not fail the job", async () => {
      const github = new FakeGithub({ merged: false });
      const error = new Error("comment creation failed");
      github.failOn("createComment", error);
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const backport = new Backport(github, makeConfig(), createMockGit());
        await backport.run();

        expect(logError).toHaveBeenCalledWith(
          "Failed to create comment on original pull request:",
          error,
        );
        expect(core.setFailed).not.toHaveBeenCalled();
        expect(github.createdPRs).toHaveLength(0);
      } finally {
        logError.mockRestore();
      }
    });

    it("merge commits not allowed: failed error comment does not fail the job", async () => {
      const github = new FakeGithub();
      const error = new Error("comment creation failed");
      github.failOn("createComment", error);
      const git = createMockGit({
        findMergeCommits: vi.fn().mockResolvedValue(["abc123"]),
      });
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const backport = new Backport(github, makeConfig(), git);
        await backport.run();

        expect(logError).toHaveBeenCalledWith(
          "Failed to create comment on original pull request:",
          error,
        );
        expect(core.setFailed).not.toHaveBeenCalled();
        expect(github.createdPRs).toHaveLength(0);
      } finally {
        logError.mockRestore();
      }
    });

    it("failed success comment does not fail the job or skip remaining targets", async () => {
      const github = new FakeGithub({
        sourcePr: {
          labels: [{ name: "backport main" }, { name: "backport release" }],
        },
        nextPrNumber: 777,
      });
      const error = new Error("comment creation failed");
      github.failOn("createComment", error);
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const backport = new Backport(github, makeConfig(), createMockGit());
        await backport.run();

        expect(logError).toHaveBeenCalledWith(
          "Failed to create comment on original pull request:",
          error,
        );
        expect(core.setFailed).not.toHaveBeenCalled();
        expect(github.createdPRs).toHaveLength(2);
        expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
        expect(core.setOutput).toHaveBeenCalledWith(
          "was_successful_by_target",
          expect.stringContaining("main=true"),
        );
        expect(core.setOutput).toHaveBeenCalledWith(
          "was_successful_by_target",
          expect.stringContaining("release=true"),
        );
        expect(core.setOutput).toHaveBeenCalledWith(
          "created_pull_numbers",
          "777 778",
        );
      } finally {
        logError.mockRestore();
      }
    });

    it("failed comment on a failed backport does not fail the job", async () => {
      const github = new FakeGithub();
      const error = new Error("comment creation failed");
      github.failOn("createComment", error);
      const git = createMockGit({
        cherryPick: vi.fn().mockRejectedValue(new Error("cherry-pick failed")),
      });
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const backport = new Backport(github, makeConfig(), git);
        await backport.run();

        expect(logError).toHaveBeenCalledWith(
          "Failed to create comment on original pull request:",
          error,
        );
        expect(core.setFailed).not.toHaveBeenCalled();
        expect(core.setOutput).toHaveBeenCalledWith("was_successful", false);
      } finally {
        logError.mockRestore();
      }
    });

    it("failed comment on the backport pull request does not fail the job", async () => {
      const github = new FakeGithub({ nextPrNumber: 777 });
      const error = new Error("comment creation failed");
      github.failOn("createComment", error);
      const git = createMockGit({
        cherryPick: vi
          .fn()
          .mockResolvedValue({ status: "picked", skippedShas: ["abc123"] }),
      });
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const backport = new Backport(github, makeConfig(), git);
        await backport.run();

        expect(logError).toHaveBeenCalledWith(
          "Failed to post comment on the backport pull request:",
          error,
        );
        expect(core.setFailed).not.toHaveBeenCalled();
        expect(github.createdPRs).toHaveLength(1);
        expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
        expect(core.setOutput).toHaveBeenCalledWith(
          "created_pull_numbers",
          "777",
        );
      } finally {
        logError.mockRestore();
      }
    });

    it("failed conflict comment on the draft pull request does not fail the job", async () => {
      const github = new FakeGithub({ nextPrNumber: 777 });
      const error = new Error("comment creation failed");
      github.failOn("createComment", error);
      const git = createMockGit({
        cherryPick: vi.fn().mockResolvedValue({
          status: "conflicts",
          uncommittedShas: ["abc123"],
          skippedShas: [],
        }),
      });
      const config = makeConfig({
        experimental: { conflict_resolution: "draft_commit_conflicts" },
      });
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const backport = new Backport(github, config, git);
        await backport.run();

        expect(logError).toHaveBeenCalledWith(
          "Failed to post comment on the backport pull request:",
          error,
        );
        expect(core.setFailed).not.toHaveBeenCalled();
        expect(github.createdPRs).toHaveLength(1);
        expect(github.createdPRs[0].draft).toBe(true);
        expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
        expect(core.setOutput).toHaveBeenCalledWith(
          "created_pull_numbers",
          "777",
        );
      } finally {
        logError.mockRestore();
      }
    });

    it("single target: posts one comment and never updates", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toContain("Successfully created");
      expect(github.updatedComments).toHaveLength(0);
    });

    it("multiple targets: posts one comment per target and never updates", async () => {
      const github = new FakeGithub({
        sourcePr: {
          labels: [{ name: "backport main" }, { name: "backport release" }],
        },
      });
      const git = createMockGit();
      const config = makeConfig();
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.comments).toHaveLength(2);
      expect(github.comments[0].body).toContain("Successfully created");
      expect(github.comments[1].body).toContain("Successfully created");
      expect(github.updatedComments).toHaveLength(0);
    });
  });

  describe("comment_style: summary", () => {
    it("empty cherry-pick: the summary table marks the target as skipped", async () => {
      const github = new FakeGithub();
      const git = createMockGit({
        cherryPick: vi.fn().mockResolvedValue({ status: "empty" }),
      });
      const config = makeConfig({ comment_style: "summary" });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(0);
      const final = github.updatedComments[github.updatedComments.length - 1];
      expect(final.body).toContain(
        ":heavy_minus_sign: Skipped (target already contains changes)",
      );
    });

    it("creates a single comment up front and updates it after each target", async () => {
      const github = new FakeGithub({
        sourcePr: {
          labels: [{ name: "backport main" }, { name: "backport release" }],
        },
      });
      const git = createMockGit();
      const config = makeConfig({ comment_style: "summary" });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toContain("is backporting");

      // Initial create + targets-known update + 2 per-target updates = 3 updates
      expect(github.updatedComments.length).toBeGreaterThanOrEqual(3);

      // Every update targets the comment that was created
      const id = github.comments[0].id;
      expect(github.updatedComments.every((u) => u.comment_id === id)).toBe(
        true,
      );

      const finalBody =
        github.updatedComments[github.updatedComments.length - 1].body;
      expect(finalBody).toContain("backported");
      expect(finalBody).toContain(":white_check_mark: Created #100");
      expect(finalBody).toContain(":white_check_mark: Created #101");
    });

    it("progressive updates show all-pending, then partial, then all-resolved", async () => {
      const github = new FakeGithub({
        sourcePr: {
          labels: [{ name: "backport main" }, { name: "backport release" }],
        },
      });
      const git = createMockGit();
      const config = makeConfig({ comment_style: "summary" });
      const backport = new Backport(github, config, git);
      await backport.run();

      const countMatches = (body: string, marker: string) =>
        (body.match(new RegExp(marker, "g")) ?? []).length;

      // Targets-known update: both rows pending, no completed rows
      const allPending = github.updatedComments.find(
        (u) =>
          countMatches(u.body, ":hourglass:") === 2 &&
          !u.body.includes(":white_check_mark:"),
      );
      expect(allPending).toBeDefined();

      // Partial update: exactly one completed, exactly one pending
      const partial = github.updatedComments.find(
        (u) =>
          countMatches(u.body, ":white_check_mark:") === 1 &&
          countMatches(u.body, ":hourglass:") === 1,
      );
      expect(partial).toBeDefined();

      // Final update has both completed, no pending rows
      const final = github.updatedComments[github.updatedComments.length - 1];
      expect(final.body).toContain(":white_check_mark: Created #100");
      expect(final.body).toContain(":white_check_mark: Created #101");
      expect(final.body).not.toContain(":hourglass:");
    });

    it("failing target: final comment has details block with recovery instructions", async () => {
      const github = new FakeGithub();
      const git = createMockGit({
        cherryPick: vi.fn().mockRejectedValue(new Error("cherry-pick failed")),
      });
      const config = makeConfig({ comment_style: "summary" });
      const backport = new Backport(github, config, git);
      await backport.run();

      const final =
        github.updatedComments[github.updatedComments.length - 1].body;
      expect(final).toContain(":x: Failed");
      expect(final).toContain("<details>");
      expect(final).toContain("unable to cherry-pick");
    });

    it("skipped commits: comments on the backport PR naming them", async () => {
      const github = new FakeGithub({ nextPrNumber: 777 });
      const git = createMockGit({
        cherryPick: vi
          .fn()
          .mockResolvedValue({ status: "picked", skippedShas: ["abc123"] }),
      });
      const config = makeConfig({ comment_style: "summary" });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.comments).toContainEqual(
        expect.objectContaining({
          issue_number: 777,
          body: expect.stringContaining("abc123"),
        }),
      );
    });

    it("skipped target (PR already exists): summary cell shows skipped", async () => {
      const github = new FakeGithub({
        existingPRBranches: ["backport-42-to-main"],
      });
      const git = createMockGit();
      const config = makeConfig({ comment_style: "summary" });
      const backport = new Backport(github, config, git);
      await backport.run();

      const final =
        github.updatedComments[github.updatedComments.length - 1].body;
      expect(final).toContain(":heavy_minus_sign: Skipped");
      expect(final).toContain("PR already exists");
    });

    it("no targets: comment explains nothing was backported, not success", async () => {
      const github = new FakeGithub({
        sourcePr: { labels: [{ name: "bug" }] },
      });
      const git = createMockGit();
      const config = makeConfig({ comment_style: "summary" });
      const backport = new Backport(github, config, git);
      await backport.run();

      const final =
        github.updatedComments[github.updatedComments.length - 1].body;
      // Must not imply success or failure: the action did not attempt a backport.
      expect(final).not.toContain("backported this pull request");
      expect(final).not.toContain("failed to backport");
      expect(final).toContain(
        "found no target branches to backport this pull request to",
      );
      expect(final).toContain(
        "This can happen when the pull request has no labels matching `label_pattern`, or when no `target_branches` were configured.",
      );
      expect(final).toContain(
        "To avoid unnecessary action runs, update your workflow so this action only runs for PRs that should be backported, such as PRs with a matching backport label or runs with explicit `target_branches`.",
      );
      expect(final).not.toContain("| Target |");
    });

    it("unmerged PR: comment is updated to 'failed to backport' with error", async () => {
      const github = new FakeGithub({ merged: false });
      const git = createMockGit();
      const config = makeConfig({ comment_style: "summary" });
      const backport = new Backport(github, config, git);
      await backport.run();

      const final =
        github.updatedComments[github.updatedComments.length - 1].body;
      expect(final).toContain("failed to backport this pull request");
      expect(final).toContain("Only merged pull requests");
    });

    it("comment creation failure: backport still succeeds", async () => {
      const github = new FakeGithub();
      github.failOn("createComment", new Error("comment creation failed"));
      const git = createMockGit();
      const config = makeConfig({ comment_style: "summary" });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
    });

    it("comment update failure: backport still succeeds", async () => {
      const github = new FakeGithub();
      github.failOn("updateComment", new Error("update failed"));
      const git = createMockGit();
      const config = makeConfig({ comment_style: "summary" });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
    });

    it("conflicts with draft_commit_conflicts: comments on the draft PR with resolve-conflicts instructions", async () => {
      const github = new FakeGithub();
      const git = createMockGit({
        // non-null array signals which SHAs still need to be cherry-picked as there were conflicts encountered
        cherryPick: vi.fn().mockResolvedValue({
          status: "conflicts",
          uncommittedShas: ["abc123"],
          skippedShas: [],
        }),
      });
      const config = makeConfig({
        comment_style: "summary",
        experimental: { conflict_resolution: "draft_commit_conflicts" },
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
      expect(github.createdPRs[0].draft).toBe(true);

      const draftPrComments = github.comments.filter(
        (c) => c.issue_number === 100,
      );
      expect(draftPrComments).toHaveLength(1);
      const body = draftPrComments[0].body;
      expect(body).toContain(
        "Please cherry-pick the changes locally and resolve any conflicts",
      );
      expect(body).toContain("git fetch origin backport-42-to-main");
      expect(body).toContain(
        "git worktree add --checkout .worktree/backport-42-to-main backport-42-to-main",
      );
      expect(body).toContain("cd .worktree/backport-42-to-main");
      expect(body).toContain("git reset --hard HEAD^");
      expect(body).toContain("git cherry-pick -x abc123");
    });

    it("draft-PR comment failure: backport still succeeds in summary mode", async () => {
      const github = new FakeGithub();
      github.failOn("createComment", new Error("create failed"));
      const git = createMockGit({
        // non-null array signals which SHAs still need to be cherry-picked as there were conflicts encountered
        cherryPick: vi.fn().mockResolvedValue({
          status: "conflicts",
          uncommittedShas: ["abc123"],
          skippedShas: [],
        }),
      });
      const config = makeConfig({
        comment_style: "summary",
        experimental: { conflict_resolution: "draft_commit_conflicts" },
      });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(github.createdPRs).toHaveLength(1);
      expect(github.createdPRs[0].draft).toBe(true);
      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
    });

    it("outputs are correct on the success path", async () => {
      const github = new FakeGithub();
      const git = createMockGit();
      const config = makeConfig({ comment_style: "summary" });
      const backport = new Backport(github, config, git);
      await backport.run();

      expect(core.setOutput).toHaveBeenCalledWith("was_successful", true);
      expect(core.setOutput).toHaveBeenCalledWith(
        "was_successful_by_target",
        expect.stringContaining("main=true"),
      );
      expect(core.setOutput).toHaveBeenCalledWith(
        "created_pull_numbers",
        "100",
      );
    });
  });
});
