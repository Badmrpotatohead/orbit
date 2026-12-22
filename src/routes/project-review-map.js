import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  git,
  snapshot,
  recentCommits,
  detail,
  commitPatch,
} from "../worktree-map/git.mjs";
import { prepareReview, validOid } from "../worktree-map/review.mjs";

const publicDir = fileURLToPath(
  new URL("../worktree-map/public/", import.meta.url),
);
const assets = new Set([
  "index.html",
  "app.js",
  "review.js",
  "style.css",
  "favicon.svg",
]);

export function mountReviewMap({
  app,
  requireLocalhost,
  resolveProject,
  allowed,
  displayName,
  stateDir,
}) {
  const sessions = new Map();
  function resolveScope(req, res, next) {
    const configured = resolveProject(req.params.project);
    if (!configured)
      return res.status(404).json({ error: "Unknown Orbit project." });
    try {
      const cwd = realpathSync(configured);
      if (!allowed(configured))
        return res
          .status(403)
          .json({ error: "Project checkout is unavailable." });
      res.locals.reviewRoot = cwd;
      res.set("Cache-Control", "no-store");
      next();
    } catch {
      res
        .status(404)
        .json({ error: "The configured checkout is unavailable." });
    }
  }
  function session(cwd) {
    if (sessions.has(cwd)) return sessions.get(cwd);
    const file = join(
      stateDir,
      createHash("sha256").update(cwd).digest("hex") + ".json",
    );
    let prefs = {};
    try {
      prefs = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    const s = { prefs, file };
    sessions.set(cwd, s);
    return s;
  }
  function save(s, update) {
    const next = { ...s.prefs, ...update },
      tmp = s.file + "." + randomUUID() + ".tmp";
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    renameSync(tmp, s.file);
    s.prefs = next;
  }
  app.get(
    "/api/git/:project/review-map/:asset",
    requireLocalhost,
    resolveScope,
    (req, res) => {
      if (!assets.has(req.params.asset)) return res.sendStatus(404);
      res.set(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'",
      );
      res.sendFile(join(publicDir, req.params.asset), { dotfiles: "allow" });
    },
  );
  app.post(
    "/api/git/:project/review-map/api",
    requireLocalhost,
    resolveScope,
    express.json({ limit: "32kb" }),
    async (req, res) => {
      try {
        if (
          req.get("x-orbit-review") !== "1" ||
          (req.get("origin") &&
            new URL(req.get("origin")).host !== req.get("host"))
        )
          return res.sendStatus(403);
        const cwd = res.locals.reviewRoot,
          s = session(cwd),
          b = req.body || {},
          slug = req.params.project;
        if (b.project && b.project !== cwd)
          throw Error("Project checkout changed. Reopen Map & review.");
        const top = (await git(cwd, "rev-parse", "--show-toplevel")).trimEnd();
        if (realpathSync(top) !== cwd)
          throw Error(
            "This project folder is inside another checkout. Configure its repository root in Orbit.",
          );
        async function load() {
          s.pending ||= snapshot(cwd, s.prefs.base || "").finally(() => {
            s.pending = null;
          });
          const raw = await s.pending;
          if (!s.prefs.base && raw.base) save(s, { base: raw.base });
          s.last = raw;
          return {
            ...raw,
            common: cwd,
            root: cwd,
            name: displayName(slug),
            lastReview: s.prefs.lastReview,
            shared: s.prefs.shared,
            lanes: raw.lanes.map((l) => ({
              ...l,
              title: s.prefs.titles?.[l.ref || l.id] || l.name,
              pinned: s.prefs.pins?.includes(l.ref || l.id),
              muted: s.prefs.mutes?.includes(l.ref || l.id),
            })),
          };
        }
        if (b.action === "init") return res.json({ project: cwd });
        if (b.action === "snapshot") return res.json(await load());
        if (!s.last) await load();
        switch (b.action) {
          case "history":
            return res.json(await recentCommits(cwd, s.last, b.ref));
          case "commit":
            return res.json({ text: await commitPatch(cwd, b.oid) });
          case "detail": {
            const lane = s.last.lanes.find((l) => l.id === b.id);
            if (
              b.oid !== undefined &&
              (b.oid !== lane?.oid || b.base !== (s.last.baseOid || ""))
            )
              throw Error("Revision changed. Reopen branch details.");
            return res.json({ text: await detail(cwd, s.last, b.id, b.type) });
          }
          case "review":
            return res.json(
              await prepareReview(
                cwd,
                b.target,
                b.expected,
                s.prefs.lastReview?.target,
              ),
            );
          case "recordReview": {
            const previous = s.prefs.lastReview;
            if (
              (previous?.target || "") !== b.previous ||
              (b.build && b.build !== b.target)
            )
              throw Error("Review target or baseline changed.");
            const r = await prepareReview(
              cwd,
              b.target,
              b.expected,
              previous?.target,
            );
            if (s.prefs.lastReview !== previous)
              throw Error("Another review was recorded.");
            const receipt = {
              target: r.target,
              expected: r.checks.map((c) => c.oid),
              build: b.build || "",
            };
            save(s, { lastReview: receipt });
            return res.json(receipt);
          }
          case "share": {
            const prior = s.prefs.shared;
            if ((prior?.id || "") !== b.previous)
              throw Error(
                "The shared handoff changed. Reopen the review before replacing it.",
              );
            if (b.build && !validOid(b.build))
              throw Error(
                "Enter the complete build commit ID or leave it blank.",
              );
            const r = await prepareReview(cwd, b.target, b.expected);
            if (s.prefs.shared !== prior)
              throw Error("Another handoff was saved. Reopen the review.");
            const id = randomUUID();
            const text = [
              "Orbit review " + id,
              "Project: " + displayName(slug),
              "Registered checkout: " + cwd,
              "Review a clean checkout of this exact commit: " + r.target,
              ...r.checks.map(
                (c) => "Expected commit " + c.oid + " (" + c.status + ")",
              ),
              "Build-reported commit: " +
                (b.build || "unverified") +
                (b.build
                  ? b.build === r.target
                    ? " (matches)"
                    : " (differs)"
                  : ""),
              "Both reviewers: confirm the repository and full HEAD. Before a live critique, verify that the running build reports the same commit. Report any mismatch before proceeding.",
            ].join("\n");
            const shared = {
              id,
              target: r.target,
              ref: s.last.refTips[b.ref] ? b.ref : "",
              text,
            };
            save(s, { shared });
            return res.json(shared);
          }
          case "base":
            if (!s.last.refs.includes(b.ref))
              throw Error("Choose an available ref.");
            save(s, { base: b.ref });
            break;
          case "title":
          case "pin":
          case "mute": {
            if (!s.last.lanes.some((l) => (l.ref || l.id) === b.key))
              throw Error("Branch no longer exists.");
            if (b.action === "title") {
              if (typeof b.value !== "string" || b.value.length > 160)
                throw Error("Invalid title.");
              save(s, { titles: { ...s.prefs.titles, [b.key]: b.value } });
              break;
            }
            if (typeof b.value !== "boolean")
              throw Error("Invalid preference.");
            const key = b.action === "pin" ? "pins" : "mutes",
              other = key === "pins" ? "mutes" : "pins";
            const values = new Set(s.prefs[key] || []);
            if (b.value) values.add(b.key);
            else values.delete(b.key);
            save(s, {
              [key]: [...values],
              ...(b.value
                ? { [other]: (s.prefs[other] || []).filter((k) => k !== b.key) }
                : {}),
            });
            break;
          }
          default:
            throw Error("Unsupported project review action.");
        }
        res.json(await load());
      } catch (e) {
        res.status(400).json({ error: e.message });
      }
    },
  );
}
