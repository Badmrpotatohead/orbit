import { execFile } from "../managed-child-process.js";
import { access, realpath, stat, lstat } from "node:fs/promises";
import path from "node:path";

let active = 0;
const queue = [];
export function git(cwd, ...args) {
  return runGit(cwd, args);
}
async function runGit(cwd, args, input) {
  if (active >= 6) await new Promise((resolve) => queue.push(resolve));
  else active++;
  try {
    const output = await new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        [
          "--no-pager",
          "--no-optional-locks",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "color.ui=false",
          "-C",
          cwd,
          ...args,
        ],
        {
          windowsHide: true,
          timeout: 30000,
          maxBuffer: 16 * 1024 * 1024,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" },
        },
        (error, stdout, stderr) => {
          if (error) {
            error.stderr = stderr;
            reject(error);
          } else resolve(stdout);
        },
      );
      if (input !== undefined) {
        child.stdin.on("error", () => {}); // The command's own exit error is reported below.
        child.stdin.end(input);
      }
    });
    return output;
  } catch (e) {
    throw Object.assign(new Error(e.stderr?.trim() || e.message), {
      exitCode: e.code,
    });
  } finally {
    const next = queue.shift();
    if (next) next();
    else active--;
  }
}
async function optional(cwd, ...args) {
  try {
    return (await git(cwd, ...args)).trim();
  } catch {
    return "";
  }
}
export async function identify(cwd) {
  const common = (
    await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
  ).trimEnd();
  return realpath(common);
}
function trees(raw) {
  return raw
    .split("\0\0")
    .filter(Boolean)
    .map((record) =>
      Object.fromEntries(
        record
          .split("\0")
          .filter(Boolean)
          .map((field) => {
            const at = field.indexOf(" ");
            return at < 0
              ? [field, true]
              : [field.slice(0, at), field.slice(at + 1)];
          }),
      ),
    );
}
export function filesFromStatus(raw) {
  const parts = raw.split("\0");
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    const xy = parts[i].slice(0, 2);
    const file = { xy, path: parts[i].slice(3) };
    if (/[RC]/.test(xy)) file.from = parts[++i];
    files.push(file);
  }
  return files;
}
async function working(folder, common) {
  if (!folder) return null;
  const location = folder.worktree;
  try {
    await access(location);
    if ((await identify(location)) !== common)
      throw new Error("Folder belongs to another repository.");
    const state = await git(
      location,
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    );
    const dir = (
      await git(location, "rev-parse", "--absolute-git-dir")
    ).trimEnd();
    let operation = "";
    for (const [name, label] of [
      ["rebase-merge", "Rebase"],
      ["rebase-apply", "Rebase"],
      ["MERGE_HEAD", "Merge"],
    ]) {
      if (await stat(path.join(dir, name)).catch(() => null)) {
        operation = label;
        break;
      }
    }
    const files = filesFromStatus(state);
    const edits = files.filter((file) => file.xy !== "??");
    const modified = await mapLimit(edits, async (file) => {
      const entry = await lstat(path.join(location, file.path)).catch(
        () => null,
      );
      return entry?.mtimeMs || 0;
    });
    return {
      path: location,
      files,
      editedAt: modified.reduce((latest, value) => Math.max(latest, value), 0),
      editAgeUnknown: modified.some(
        (value, index) => !value || edits[index].xy[0] !== " ",
      ),
      operation,
      locked: !!folder.locked,
    };
  } catch (e) {
    return { path: location, error: e.message, files: [] };
  }
}
async function mapLimit(items, fn) {
  const result = new Array(items.length);
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (index < items.length) {
        const i = index++;
        result[i] = await fn(items[i]);
      }
    }),
  );
  return result;
}
async function refs(cwd) {
  const out = await git(
    cwd,
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(upstream)%00%(symref)",
    "refs/heads",
    "refs/remotes",
  );
  return out
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((s) => s.replace(/\r$/, "").split("\0"))
    .filter((r) => !r[3]);
}
export function short(ref = "") {
  return ref.replace(/^refs\/(heads|remotes)\//, "");
}
function chooseBase(rows, preferred, head, remoteHead) {
  const names = rows.map((r) => r[0]);
  if (preferred) return preferred;
  return (
    [
      remoteHead,
      "refs/remotes/origin/main",
      "refs/heads/main",
      "refs/remotes/origin/master",
      "refs/heads/master",
    ].find((r) => names.includes(r)) || ""
  );
}
async function stashes(cwd) {
  if (!(await optional(cwd, "rev-parse", "--verify", "refs/stash"))) return "";
  return git(cwd, "reflog", "show", "--format=%H%x00%gd%x00%gs", "refs/stash");
}
export async function snapshot(cwd, preferred = "", retry = true) {
  const [rows, treeRaw, head, remoteHead, stashRaw, common] = await Promise.all(
    [
      refs(cwd),
      git(cwd, "worktree", "list", "--porcelain", "-z"),
      optional(cwd, "symbolic-ref", "HEAD"),
      optional(cwd, "symbolic-ref", "refs/remotes/origin/HEAD"),
      stashes(cwd),
      identify(cwd),
    ],
  );
  const folders = trees(treeRaw).filter((t) => !t.bare);
  const refMap = new Map(rows.map((r) => [r[0], r[1]]));
  const base = chooseBase(rows, preferred, head, remoteHead);
  const baseOid = refMap.get(base);
  const entries = [];
  for (const [ref, oid, upstream] of rows.filter((r) =>
    r[0].startsWith("refs/heads/"),
  )) {
    const matches = folders.filter((t) => t.branch === ref);
    for (const folder of matches.length ? matches : [null])
      entries.push({ ref, oid, upstream, folder });
  }
  for (const folder of folders.filter((t) => !refMap.has(t.branch)))
    entries.push({
      ref: folder.branch || "",
      oid: /^0+$/.test(folder.HEAD || "") ? "" : folder.HEAD,
      folder,
    });
  const comparisons = new Map();
  function compare(a, b) {
    if (!a || !b) return null;
    if (a === b) return { ahead: 0, behind: 0, fork: a };
    const key = a + " " + b;
    if (!comparisons.has(key))
      comparisons.set(
        key,
        (async () => {
          const counts = (
            await git(cwd, "rev-list", "--left-right", "--count", a + "..." + b)
          )
            .trim()
            .split(/\s+/)
            .map(Number);
          let fork = "";
          try {
            fork = (await git(cwd, "merge-base", a, b)).trim();
          } catch (e) {
            if (e.exitCode !== 1) throw e;
          }
          return { ahead: counts[0], behind: counts[1], fork };
        })(),
      );
    return comparisons.get(key);
  }
  const primary = folders[0]?.worktree || cwd;
  const baseLocal = base.startsWith("refs/heads/")
    ? base
    : rows.find(
        (r) => r[2] === base && base.endsWith("/" + short(r[0])),
      )?.[0] ||
      rows.find((r) => r[2] === base && r[0] === head)?.[0] ||
      rows.find((r) => r[2] === base)?.[0] ||
      "refs/heads/" + short(base).split("/").slice(1).join("/");
  const lanes = await mapLimit(
    entries,
    async ({ ref, oid, upstream = "", folder }) => ({
      id: ref + (folder ? "@" + folder.worktree : ""),
      ref,
      name: short(ref) || path.basename(folder.worktree),
      oid,
      upstream,
      primary: ref === baseLocal,
      comparison: await compare(oid, baseOid),
      sync: await compare(oid, refMap.get(upstream)),
      work: await working(folder, common),
    }),
  );
  if (
    JSON.stringify(rows) !== JSON.stringify(await refs(cwd)) ||
    treeRaw !== (await git(cwd, "worktree", "list", "--porcelain", "-z"))
  ) {
    if (retry) return snapshot(cwd, preferred, false);
    throw new Error("Branches are moving. Retrying on the next refresh.");
  }
  const fetchFile = await stat(path.join(common, "FETCH_HEAD")).catch(
    () => null,
  );
  const objects = new Set(
    [
      baseOid,
      ...lanes.flatMap((lane) => [lane.oid, lane.comparison?.fork]),
    ].filter(Boolean),
  );
  const dates = objects.size
    ? await runGit(
        cwd,
        ["log", "--no-walk=unsorted", "--format=%H %ct", "--stdin"],
        [...objects].join("\n") + "\n",
      )
    : "";
  const commitTimes = Object.fromEntries(
    dates
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [oid, seconds] = line.trim().split(" ");
        return [oid, Number(seconds)];
      }),
  );
  return {
    commitTimes,
    name: path.basename(primary),
    root: primary,
    common,
    base,
    baseOid,
    refs: rows.map((r) => r[0]),
    refTips: Object.fromEntries(rows.map(([name, oid]) => [name, oid])),
    lanes,
    fetched: fetchFile?.mtimeMs || null,
    stashes: stashRaw
      .trimEnd()
      .split("\n")
      .filter(Boolean)
      .map((s) => {
        const [oid, ref, message] = s.split("\0");
        return { oid, ref, message };
      }),
  };
}
export async function detail(cwd, snap, id, type) {
  if (type === "stash") {
    const item = snap.stashes.find((s) => s.oid === id);
    if (!item) throw new Error("Stash changed. Refresh the map.");
    return git(
      snap.root,
      "stash",
      "show",
      "--include-untracked",
      "--name-status",
      item.oid,
    );
  }
  const lane = snap.lanes.find((l) => l.id === id);
  if (!lane) throw new Error("Branch changed. Refresh the map.");
  const flags = ["--no-ext-diff", "--no-textconv", "--no-color"];
  let value;
  if (type === "staged" || type === "unstaged") {
    if (!lane.work || lane.work.error) throw new Error("Worktree unavailable.");
    value = await git(
      lane.work.path,
      "diff",
      ...flags,
      ...(type === "staged" ? ["--cached"] : []),
      "--",
    );
  } else if (type === "commits") {
    value = lane.oid
      ? await git(
          cwd,
          "log",
          "-30",
          "--format=%h  %s",
          lane.oid,
          ...(snap.baseOid ? ["--not", snap.baseOid] : []),
          "--",
        )
      : "";
  } else {
    value =
      lane.oid && lane.comparison?.fork
        ? await git(cwd, "diff", ...flags, lane.comparison.fork, lane.oid, "--")
        : "";
  }
  return value.length > 120000
    ? value.slice(0, 120000) + "\n… preview truncated"
    : value;
}

export async function recentCommits(cwd, snap, filter = "") {
  if (filter && !Object.hasOwn(snap.refTips, filter))
    throw new Error("Branch is unavailable.");
  const detached = snap.lanes.filter((l) => !l.ref && l.oid).map((l) => l.oid);
  if (!snap.refs.length && !detached.length) return [];
  const revisions = filter
    ? [snap.refTips[filter]]
    : [...new Set([...Object.values(snap.refTips), ...detached])];
  const raw = await runGit(
    cwd,
    [
      "log",
      "--date-order",
      "-100",
      "--no-color",
      "--no-show-signature",
      "-z",
      "--format=%H%x00%an%x00%ct%x00%s%x00%P",
      "--stdin",
      "--",
    ],
    revisions.join("\n") + "\n",
  );
  const fields = raw.split("\0"),
    commits = [];
  const tips = new Map();
  for (const [name, id] of Object.entries(snap.refTips)) {
    if (!tips.has(id)) tips.set(id, []);
    tips.get(id).push(short(name));
  }
  for (let i = 0; i + 4 < fields.length; i += 5) {
    commits.push({
      oid: fields[i],
      author: fields[i + 1],
      epoch: Number(fields[i + 2]),
      subject: fields[i + 3],
      merge: fields[i + 4].includes(" "),
      refs: tips.get(fields[i]) || [],
    });
  }
  return commits;
}
export async function commitPatch(cwd, oid) {
  if (typeof oid !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))
    throw new Error("Invalid commit ID.");
  const value = await git(
    cwd,
    "show",
    "--format=",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-show-signature",
    "--diff-merges=first-parent",
    "--root",
    oid + "^{commit}",
    "--",
  );
  return value.length > 120000
    ? value.slice(0, 120000) + "\n… preview truncated"
    : value;
}
