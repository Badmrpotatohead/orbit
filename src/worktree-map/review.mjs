import { git } from "./git.mjs";

export function validOid(value) {
  return (
    typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
  );
}
async function requireCommit(cwd, oid) {
  if (
    !validOid(oid) ||
    (await git(cwd, "cat-file", "-t", oid)).trim() !== "commit"
  )
    throw new Error("Choose a commit in this repository.");
}
function paths(raw) {
  return new Set(raw.split("\0").filter(Boolean));
}
async function checkChange(cwd, oid, target) {
  await requireCommit(cwd, oid);
  const meta = (await git(cwd, "show", "-s", "--format=%P%x00%s", oid))
    .trimEnd()
    .split("\0");
  const parents = meta[0].split(" ").filter(Boolean);
  let reachable = true;
  try {
    await git(cwd, "merge-base", "--is-ancestor", oid, target);
  } catch (e) {
    if (e.exitCode !== 1) throw e;
    reachable = false;
  }
  const row = { oid, subject: meta[1] || oid, reachable };
  if (oid === target)
    return {
      ...row,
      status: "Included",
      reason: "This is the selected target commit.",
    };
  if (parents.length > 1)
    return {
      ...row,
      status: "Needs verification",
      reason:
        "A merge has multiple parents. Select its individual changes to check their files.",
    };
  const changed = paths(
    await git(
      cwd,
      "diff-tree",
      "--root",
      "--no-commit-id",
      "--name-only",
      "--no-renames",
      "--ignore-submodules=none",
      "--no-textconv",
      "-r",
      "-z",
      oid,
      "--",
    ),
  );
  const different = async (a, b) =>
    paths(
      await git(
        cwd,
        "diff",
        "--no-ext-diff",
        "--ignore-submodules=none",
        "--no-textconv",
        "--no-renames",
        "--name-only",
        "-z",
        a,
        b,
        "--",
      ),
    );
  const overlaps = (set) => [...changed].some((p) => set.has(p));
  if (!changed.size)
    return {
      ...row,
      status: reachable ? "Included" : "Needs verification",
      reason: "This commit has no file changes.",
    };
  if (!overlaps(await different(oid, target)))
    return {
      ...row,
      status: "Included",
      reason: reachable
        ? "Its changed files match the target."
        : "Its changed files match exactly under different history.",
    };
  if (parents.length && !overlaps(await different(parents[0], target)))
    return {
      ...row,
      status: "Missing",
      reason: "The target has the pre-change versions of all affected files.",
    };
  return {
    ...row,
    status: "Needs verification",
    reason:
      "The affected files differ. Inspect the changes or test the feature.",
  };
}
export async function prepareReview(cwd, target, expected, previous) {
  await requireCommit(cwd, target);
  if (
    !Array.isArray(expected) ||
    expected.length > 24 ||
    expected.some((id) => !validOid(id))
  )
    throw new Error("Select up to 24 expected changes.");
  const checks = [];
  for (const oid of new Set(expected))
    checks.push(await checkChange(cwd, oid, target));
  let since = null;
  if (previous) {
    try {
      await requireCommit(cwd, previous);
      const [counts, log] = await Promise.all([
        git(
          cwd,
          "rev-list",
          "--left-right",
          "--count",
          previous + "..." + target,
        ),
        git(
          cwd,
          "log",
          "-30",
          "--format=%H%x00%s",
          "-z",
          previous + ".." + target,
          "--",
        ),
      ]);
      const [previousOnly, added] = counts.trim().split(/\s+/).map(Number);
      const fields = log.split("\0");
      const commits = [];
      for (let i = 0; i + 1 < fields.length; i += 2)
        commits.push({ oid: fields[i], subject: fields[i + 1] });
      since = { previous, previousOnly, added, commits };
    } catch {
      since = { previous, unavailable: true };
    }
  }
  return { target, checks, since };
}
