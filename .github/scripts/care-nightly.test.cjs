const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  NIGHTLY_TAG,
  CONFLICT_LABEL,
  normalizeBaseVersion,
  formatNightlyMeta,
  parseNightlyMeta,
  shouldSkipBuild,
  resolveLatestUpstreamRelease,
  checkSkip,
  reportConflict,
  resolveConflictIssue,
  ensureNightlyTag,
  publishNightly,
  ensureUpstreamPr,
} = require("./care-nightly.cjs");

const CUSTOM_SHA = "a".repeat(40);
const UPSTREAM_SHA = "b".repeat(40);
const MERGED_SHA = "c".repeat(40);
const OTHER_SHA = "d".repeat(40);
const UPSTREAM_TAG = "v0.1.17";

test("normalizes SemVer base versions and rejects invalid strings", () => {
  assert.equal(normalizeBaseVersion("0.1.17"), "0.1.17");
  assert.equal(normalizeBaseVersion("0.1.17-nightly.20261222"), "0.1.17");
  assert.throws(() => normalizeBaseVersion("v0.1.17"));
  assert.throws(() => normalizeBaseVersion(""));
});

test("formats and parses nightly metadata markers including release tag", () => {
  const marker = formatNightlyMeta({
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    mergedSha: MERGED_SHA,
    upstreamTag: UPSTREAM_TAG,
  });
  assert.deepEqual(parseNightlyMeta(`Notes\n\n${marker}\n`), {
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    mergedSha: MERGED_SHA,
    upstreamTag: UPSTREAM_TAG,
  });
  assert.equal(parseNightlyMeta("no marker here"), null);
});

test("resolves latest official upstream release tag", async () => {
  const outputs = {};
  const result = await resolveLatestUpstreamRelease({
    github: {
      rest: {
        repos: {
          getLatestRelease: async ({ owner, repo }) => {
            assert.equal(owner, "pingdotgg");
            assert.equal(repo, "t3code");
            return {
              data: {
                tag_name: UPSTREAM_TAG,
                name: "T3 Code v0.1.17",
                html_url: "https://github.com/pingdotgg/t3code/releases/tag/v0.1.17",
              },
            };
          },
        },
      },
    },
    core: { setOutput: (k, v) => (outputs[k] = v) },
  });
  assert.equal(result.tag, UPSTREAM_TAG);
  assert.equal(outputs.upstream_tag, UPSTREAM_TAG);
});

test("skips build only when both custom and upstream SHAs match and force is false", async () => {
  const prev = {
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    mergedSha: MERGED_SHA,
    upstreamTag: UPSTREAM_TAG,
  };
  assert.equal(
    shouldSkipBuild({ force: false, customSha: CUSTOM_SHA, upstreamSha: UPSTREAM_SHA, previousMeta: prev }),
    true,
  );
  assert.equal(
    shouldSkipBuild({ force: "true", customSha: CUSTOM_SHA, upstreamSha: UPSTREAM_SHA, previousMeta: prev }),
    false,
  );
  assert.equal(
    shouldSkipBuild({ force: false, customSha: OTHER_SHA, upstreamSha: UPSTREAM_SHA, previousMeta: prev }),
    false,
  );
  assert.equal(
    shouldSkipBuild({ force: false, customSha: CUSTOM_SHA, upstreamSha: UPSTREAM_SHA, previousMeta: null }),
    false,
  );

  const outputs = {};
  const notices = [];
  const github = {
    rest: {
      repos: {
        getReleaseByTag: async () => ({
          data: {
            body: formatNightlyMeta(prev),
          },
        }),
      },
    },
  };
  await checkSkip({
    github,
    context: { repo: { owner: "feaio", repo: "t3code-care" } },
    core: {
      setOutput: (k, v) => (outputs[k] = v),
      notice: (msg) => notices.push(msg),
    },
    force: "false",
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    upstreamTag: UPSTREAM_TAG,
  });
  assert.equal(outputs.skip, "true");
  assert.equal(notices.length, 1);
});

test("reportConflict creates a single deduplicated issue, updates it on repeat, and resolveConflictIssue closes it", async () => {
  const issues = [];
  const comments = [];
  let labelCreated = 0;
  const github = {
    rest: {
      issues: {
        createLabel: async () => {
          labelCreated += 1;
          if (labelCreated > 1) throw Object.assign(new Error("exists"), { status: 422 });
        },
        listForRepo: async () => ({
          data: issues.filter((item) => item.state === "open"),
        }),
        create: async ({ title, body, labels }) => {
          const issue = { number: issues.length + 1, title, body, labels, state: "open" };
          issues.push(issue);
          return { data: issue };
        },
        update: async ({ issue_number, title, body, state }) => {
          const target = issues.find((item) => item.number === issue_number);
          if (title) target.title = title;
          if (body) target.body = body;
          if (state) target.state = state;
          return { data: target };
        },
        createComment: async ({ issue_number, body }) => {
          comments.push({ issue_number, body });
        },
      },
    },
  };
  const context = { repo: { owner: "feaio", repo: "t3code-care" } };

  const first = await reportConflict({
    github,
    context,
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    upstreamTag: UPSTREAM_TAG,
    conflicts: ["apps/web/src/App.tsx", "package.json"],
    runUrl: "https://github.com/feaio/t3code-care/actions/runs/1",
  });
  assert.deepEqual(first, { action: "created", number: 1 });
  assert.deepEqual(issues[0].labels, [CONFLICT_LABEL]);
  assert.match(issues[0].body, /v0\.1\.17/);

  const second = await reportConflict({
    github,
    context,
    customSha: CUSTOM_SHA,
    upstreamSha: OTHER_SHA,
    upstreamTag: "v0.1.18",
    conflicts: ["package.json"],
    runUrl: "https://github.com/feaio/t3code-care/actions/runs/2",
  });
  assert.deepEqual(second, { action: "updated", number: 1 });
  assert.equal(issues.length, 1);
  assert.match(issues[0].body, /v0\.1\.18/);

  const closed = await resolveConflictIssue({
    github,
    context,
    mergedSha: MERGED_SHA,
    customSha: CUSTOM_SHA,
    upstreamSha: OTHER_SHA,
    upstreamTag: "v0.1.18",
  });
  assert.equal(closed, 1);
  assert.equal(issues[0].state, "closed");
  assert.equal(comments.length, 1);
});

test("ensureNightlyTag creates tag when missing and force-updates when existing", async () => {
  const calls = [];
  const github = {
    rest: {
      git: {
        updateRef: async (params) => {
          calls.push(["updateRef", params]);
          if (calls.length === 1) throw Object.assign(new Error("not found"), { status: 422 });
        },
        createRef: async (params) => {
          calls.push(["createRef", params]);
        },
      },
    },
  };
  const repo = { owner: "feaio", repo: "t3code-care" };
  await ensureNightlyTag({ github, repo, sha: MERGED_SHA });
  await ensureNightlyTag({ github, repo, sha: OTHER_SHA });
  assert.deepEqual(
    calls.map(([name]) => name),
    ["updateRef", "createRef", "updateRef"],
  );
  assert.equal(calls[1][1].ref, `refs/tags/${NIGHTLY_TAG}`);
  assert.equal(calls[2][1].force, true);
});

test("publishNightly verifies assets, updates tag, and publishes rolling prerelease", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "care-nightly-test-"));
  try {
    const dmg = Buffer.from("fake-dmg-payload");
    const exe = Buffer.from("fake-exe-payload");
    const dmgHash = createHash("sha256").update(dmg).digest("hex");
    const exeHash = createHash("sha256").update(exe).digest("hex");
    fs.writeFileSync(path.join(tmpDir, "T3-Code-Care-nightly-arm64.dmg"), dmg);
    fs.writeFileSync(
      path.join(tmpDir, "T3-Code-Care-nightly-arm64.dmg.sha256"),
      `${dmgHash}  T3-Code-Care-nightly-arm64.dmg\n`,
    );
    fs.writeFileSync(path.join(tmpDir, "T3-Code-Care-nightly-x64.exe"), exe);
    fs.writeFileSync(
      path.join(tmpDir, "T3-Code-Care-nightly-x64.exe.sha256"),
      `${exeHash} *T3-Code-Care-nightly-x64.exe\r\n`,
    );

    const assets = new Map();
    const outputs = {};
    let nextId = 10;
    let updatedRelease = null;
    const github = {
      rest: {
        git: {
          updateRef: async () => {},
          createRef: async () => {},
        },
        repos: {
          getReleaseByTag: async () => {
            throw Object.assign(new Error("not found"), { status: 404 });
          },
          createRelease: async (params) => ({
            data: { id: 99, assets: [], ...params },
          }),
          uploadReleaseAsset: async ({ name, data }) => {
            const id = nextId++;
            assets.set(id, name);
            return {
              data: {
                id,
                state: "uploaded",
                size: data.length,
                digest: "sha256:" + createHash("sha256").update(data).digest("hex"),
              },
            };
          },
          updateReleaseAsset: async ({ asset_id, name }) => {
            assets.set(asset_id, name);
          },
          deleteReleaseAsset: async ({ asset_id }) => {
            assets.delete(asset_id);
          },
          updateRelease: async (params) => {
            updatedRelease = params;
            return { data: params };
          },
        },
      },
    };

    const result = await publishNightly({
      github,
      context: { repo: { owner: "feaio", repo: "t3code-care" }, runId: 777 },
      core: { warning: assert.fail, setOutput: (k, v) => (outputs[k] = v) },
      assetsDir: tmpDir,
      meta: {
        customSha: CUSTOM_SHA,
        upstreamSha: UPSTREAM_SHA,
        upstreamTag: UPSTREAM_TAG,
        mergedSha: MERGED_SHA,
        baseVersion: "0.1.17",
        careVersion: "nightly-20261222-cccccccc",
        date: "2026-12-22",
      },
    });

    assert.equal(result.tag, NIGHTLY_TAG);
    assert.equal(outputs.release_url, "https://github.com/feaio/t3code-care/releases/tag/nightly");
    assert.equal(updatedRelease.prerelease, true);
    assert.equal(updatedRelease.draft, false);
    assert.equal(updatedRelease.make_latest, "false");
    assert.deepEqual(parseNightlyMeta(updatedRelease.body), {
      customSha: CUSTOM_SHA,
      upstreamSha: UPSTREAM_SHA,
      mergedSha: MERGED_SHA,
      upstreamTag: UPSTREAM_TAG,
    });
    assert.deepEqual([...assets.values()].sort(), [
      "T3-Code-Care-nightly-arm64.dmg",
      "T3-Code-Care-nightly-arm64.dmg.sha256",
      "T3-Code-Care-nightly-x64.exe",
      "T3-Code-Care-nightly-x64.exe.sha256",
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ensureUpstreamPr creates a PR to As-Care/t3code-care and updates it on subsequent runs", async () => {
  const prs = [];
  const github = {
    rest: {
      pulls: {
        list: async ({ owner, repo, head, base }) => {
          assert.equal(owner, "As-Care");
          assert.equal(repo, "t3code-care");
          assert.equal(head, "feaio:nightly");
          assert.equal(base, "custom");
          return { data: prs };
        },
        create: async ({ title, body, head, base }) => {
          const pr = {
            number: 42,
            title,
            body,
            head,
            base,
            html_url: "https://github.com/As-Care/t3code-care/pull/42",
          };
          prs.push(pr);
          return { data: pr };
        },
        update: async ({ pull_number, title, body }) => {
          const pr = prs.find((p) => p.number === pull_number);
          pr.title = title;
          pr.body = body;
          return { data: pr };
        },
      },
    },
  };
  const context = { repo: { owner: "feaio", repo: "t3code-care" } };
  const core = { notice: () => {} };

  const created = await ensureUpstreamPr({
    github,
    context,
    core,
    meta: {
      customSha: CUSTOM_SHA,
      upstreamSha: UPSTREAM_SHA,
      upstreamTag: UPSTREAM_TAG,
      mergedSha: MERGED_SHA,
      careVersion: "nightly-20261222-cccccccc",
      date: "2026-12-22",
      releaseUrl: "https://github.com/feaio/t3code-care/releases/tag/nightly",
    },
  });
  assert.equal(created.action, "created");
  assert.equal(created.number, 42);

  const updated = await ensureUpstreamPr({
    github,
    context,
    core,
    meta: {
      customSha: CUSTOM_SHA,
      upstreamSha: OTHER_SHA,
      upstreamTag: "v0.1.18",
      mergedSha: OTHER_SHA,
      careVersion: "nightly-20261223-dddddddd",
      date: "2026-12-23",
      releaseUrl: "https://github.com/feaio/t3code-care/releases/tag/nightly",
    },
  });
  assert.equal(updated.action, "updated");
  assert.equal(prs.length, 1);
  assert.match(prs[0].title, /v0\.1\.18/);

  const skipped = await ensureUpstreamPr({
    github,
    context,
    core,
    meta: {
      customSha: CUSTOM_SHA,
      upstreamSha: UPSTREAM_SHA,
      upstreamTag: UPSTREAM_TAG,
      mergedSha: CUSTOM_SHA,
      date: "2026-12-23",
    },
  });
  assert.equal(skipped.action, "skipped");
});
