import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { git } from "../src/worktree-map/git.mjs";
import { mountReviewMap } from "../src/routes/project-review-map.js";

test("project review uses the registered checkout and persists one frozen shared handoff", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "orbit-map-"));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 4 }));
  const projects = {};
  for (const name of ["one", "two"]) {
    const cwd = join(tmp, name);
    projects[name] = cwd;
    await mkdir(cwd);
    await git(cwd, "init", "-b", "main");
    await git(cwd, "config", "user.name", "Fixture");
    await git(cwd, "config", "user.email", "test@localhost");
    await git(cwd, "config", "commit.gpgsign", "false");
    await git(cwd, "config", "core.hooksPath", join(tmp, "no-hooks"));
    await writeFile(join(cwd, "board"), name);
    await git(cwd, "add", "board");
    await git(cwd, "commit", "-qm", name);
  }
  const app = express();
  mountReviewMap({
    app,
    requireLocalhost: (_q, _r, next) => next(),
    resolveProject: (s) => projects[s],
    allowed: (p) => Object.values(projects).includes(p),
    displayName: (s) => s,
    stateDir: join(tmp, "settings"),
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const url = "http://127.0.0.1:" + server.address().port;
  async function post(slug, body) {
    const r = await fetch(url + "/api/git/" + slug + "/review-map/api", {
      method: "POST",
      headers: { "content-type": "application/json", "x-orbit-review": "1" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }
  const snap = (await post("one", { action: "snapshot", path: projects.two }))
    .body;
  assert.equal(snap.name, "one");
  assert.equal(
    snap.baseOid,
    (await git(projects.one, "rev-parse", "HEAD")).trim(),
  );
  assert.equal(
    (await post("one", { action: "snapshot", project: projects.two })).status,
    400,
  );
  const request = {
    action: "share",
    previous: "",
    ref: snap.base,
    target: snap.baseOid,
    expected: [snap.baseOid],
  };
  const share = (await post("one", request)).body;
  assert.ok(share.text.includes(snap.baseOid));
  assert.ok(share.text.includes(snap.root));
  assert.ok(share.text.includes(share.id));
  await git(projects.one, "commit", "-qm", "Next", "--allow-empty");
  const next = (await post("one", { action: "snapshot" })).body;
  assert.notEqual(next.baseOid, share.target);
  assert.deepEqual(next.shared, share);
  assert.equal((await post("one", request)).status, 400);
  const twoBase = "refs/remotes/origin/main";
  await git(projects.two, "update-ref", twoBase, "HEAD");
  assert.equal(
    (await post("two", { action: "snapshot" })).body.shared,
    undefined,
  );
  assert.equal((await post("missing", { action: "init" })).status, 404);

  await git(projects.two, "update-ref", "-d", twoBase);
  const absent = (await post("two", { action: "snapshot" })).body;
  assert.equal(absent.base, twoBase);
  assert.equal(absent.baseOid, undefined);
  const foreign = await fetch(url + "/api/git/one/review-map/api", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://another.invalid",
      "x-orbit-review": "1",
    },
    body: '{"action":"init"}',
  });
  assert.equal(foreign.status, 403);
});
