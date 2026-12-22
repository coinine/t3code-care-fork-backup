const fs = require("node:fs");
const path = require("node:path");
const { replaceAssets, verifyChecksum } = require("./care-release.cjs");

const NIGHTLY_TAG = "nightly";
const NIGHTLY_BRANCH = "nightly";
const CONFLICT_LABEL = "nightly-conflict";
const CONFLICT_TITLE = "Nightly 自动合并上游 Release 冲突（pingdotgg/t3code）";
const UPSTREAM_OWNER = "pingdotgg";
const UPSTREAM_NAME = "t3code";
const UPSTREAM_REPO = `${UPSTREAM_OWNER}/${UPSTREAM_NAME}`;
const CARE_UPSTREAM_OWNER = "As-Care";
const CARE_UPSTREAM_NAME = "t3code-care";
const CARE_UPSTREAM_REPO = `${CARE_UPSTREAM_OWNER}/${CARE_UPSTREAM_NAME}`;

const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const SEMVER_PATTERN = /^(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?$/u;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const TAG_PATTERN = /^[0-9A-Za-z._-]+$/u;
const META_PATTERN =
  /<!--\s*care-nightly-meta\s+custom=([a-f0-9]{40})\s+upstream=([a-f0-9]{40})\s+merged=([a-f0-9]{40})(?:\s+release=([0-9A-Za-z._-]+))?\s*-->/u;

function assertSha(value, label) {
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    throw new Error(`Invalid ${label} SHA: ${String(value)}`);
  }
  return value;
}

function assertTag(value, label = "release tag") {
  if (typeof value !== "string" || !TAG_PATTERN.test(value.trim())) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  return value.trim();
}

function normalizeBaseVersion(raw) {
  const match = typeof raw === "string" ? SEMVER_PATTERN.exec(raw.trim()) : null;
  if (!match) throw new Error(`Invalid base version: ${String(raw)}`);
  return match[1];
}

function formatNightlyMeta({ customSha, upstreamSha, mergedSha, upstreamTag }) {
  assertSha(customSha, "custom");
  assertSha(upstreamSha, "upstream");
  assertSha(mergedSha, "merged");
  const releasePart = upstreamTag ? ` release=${assertTag(upstreamTag, "upstream release tag")}` : "";
  return `<!-- care-nightly-meta custom=${customSha} upstream=${upstreamSha} merged=${mergedSha}${releasePart} -->`;
}

function parseNightlyMeta(body) {
  if (typeof body !== "string") return null;
  const match = META_PATTERN.exec(body);
  if (!match) return null;
  return {
    customSha: match[1],
    upstreamSha: match[2],
    mergedSha: match[3],
    ...(match[4] ? { upstreamTag: match[4] } : {}),
  };
}

function shouldSkipBuild({ force, customSha, upstreamSha, previousMeta }) {
  if (force === true || force === "true") return false;
  if (!previousMeta) return false;
  return previousMeta.customSha === customSha && previousMeta.upstreamSha === upstreamSha;
}

async function resolveLatestUpstreamRelease({ github, core }) {
  const { data } = await github.rest.repos.getLatestRelease({
    owner: UPSTREAM_OWNER,
    repo: UPSTREAM_NAME,
  });
  const tag = assertTag(data.tag_name, "upstream latest release tag");
  core.setOutput("upstream_tag", tag);
  core.setOutput("upstream_release_url", data.html_url || `https://github.com/${UPSTREAM_REPO}/releases/tag/${tag}`);
  return {
    tag,
    name: data.name || tag,
    htmlUrl: data.html_url || `https://github.com/${UPSTREAM_REPO}/releases/tag/${tag}`,
  };
}

async function getPreviousNightlyMeta({ github, context, tag = NIGHTLY_TAG }) {
  try {
    const { data } = await github.rest.repos.getReleaseByTag({ ...context.repo, tag });
    return parseNightlyMeta(data.body);
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function checkSkip({ github, context, core, force, customSha, upstreamSha, upstreamTag }) {
  assertSha(customSha, "custom");
  assertSha(upstreamSha, "upstream");
  const previousMeta = await getPreviousNightlyMeta({ github, context });
  const skip = shouldSkipBuild({ force, customSha, upstreamSha, previousMeta });
  core.setOutput("skip", skip ? "true" : "false");
  if (skip) {
    core.notice(
      `Nightly is already up to date (custom=${customSha.slice(0, 8)}, upstream=${upstreamTag || upstreamSha.slice(0, 8)}). Skipping build.`,
    );
  }
  return { skip, previousMeta };
}

function buildConflictIssueBody({ repo, customSha, upstreamSha, upstreamTag, conflicts, runUrl }) {
  const list = conflicts.filter(Boolean);
  const shown = list.slice(0, 50);
  const extra = list.length - shown.length;
  const tagLabel = upstreamTag ? `\`${upstreamTag}\` (\`${upstreamSha.slice(0, 8)}\`)` : `\`${upstreamSha.slice(0, 8)}\``;
  const compareUrl = `https://github.com/${CARE_UPSTREAM_REPO}/compare/${customSha.slice(0, 12)}...${UPSTREAM_OWNER}:${UPSTREAM_NAME}:${upstreamTag || upstreamSha.slice(0, 12)}`;
  const lines = [
    `定时任务尝试自动合并上游 [\`${UPSTREAM_REPO}\`](https://github.com/${UPSTREAM_REPO}) 最新官方 Release（${tagLabel}）到 \`${CARE_UPSTREAM_REPO}:custom\` 基线时发生合并冲突，本次 Nightly 构建已自动跳过。`,
    "",
    `- **Care 基线（\`${CARE_UPSTREAM_REPO}:custom\`）**：[\`${customSha.slice(0, 8)}\`](https://github.com/${CARE_UPSTREAM_REPO}/commit/${customSha})`,
    `- **上游 Release**：${upstreamTag ? `[\`${upstreamTag}\`](https://github.com/${UPSTREAM_REPO}/releases/tag/${upstreamTag}) · ` : ""}[\`${upstreamSha.slice(0, 8)}\`](https://github.com/${UPSTREAM_REPO}/commit/${upstreamSha})`,
    `- **差异对比**：${compareUrl}`,
    ...(runUrl ? [`- **Actions 运行日志**：${runUrl}`] : []),
    "",
    `### 冲突文件（共 ${list.length} 个）`,
    "",
    ...shown.map((file) => `- \`${file}\``),
    ...(extra > 0 ? [`- ... 其余 ${extra} 个文件已省略`] : []),
    "",
    "### 手动解决步骤",
    "",
    "```bash",
    `git fetch https://github.com/${CARE_UPSTREAM_REPO}.git custom`,
    `git fetch https://github.com/${UPSTREAM_REPO}.git ${upstreamTag ? `refs/tags/${upstreamTag}` : upstreamSha}`,
    "git checkout -B custom FETCH_HEAD",
    `git merge ${upstreamSha}`,
    `# 解决冲突并测试通过后提交 PR 到 ${CARE_UPSTREAM_REPO}:custom，下一次 Nightly 将自动恢复并关闭此 Issue`,
    "```",
  ];
  return lines.join("\n");
}

async function ensureConflictLabel({ github, repo }) {
  try {
    await github.rest.issues.createLabel({
      ...repo,
      name: CONFLICT_LABEL,
      color: "d93f0b",
      description: "Nightly upstream release merge conflict",
    });
  } catch (error) {
    if (error.status !== 422) throw error;
  }
}

async function reportConflict({ github, context, customSha, upstreamSha, upstreamTag, conflicts, runUrl }) {
  assertSha(customSha, "custom");
  assertSha(upstreamSha, "upstream");
  const repo = context.repo;
  await ensureConflictLabel({ github, repo });
  const body = buildConflictIssueBody({ repo, customSha, upstreamSha, upstreamTag, conflicts, runUrl });
  const { data: openIssues } = await github.rest.issues.listForRepo({
    ...repo,
    state: "open",
    labels: CONFLICT_LABEL,
    per_page: 10,
  });
  const existing = openIssues.find((issue) => !issue.pull_request);
  if (existing) {
    await github.rest.issues.update({
      ...repo,
      issue_number: existing.number,
      title: CONFLICT_TITLE,
      body,
    });
    return { action: "updated", number: existing.number };
  }
  const { data: created } = await github.rest.issues.create({
    ...repo,
    title: CONFLICT_TITLE,
    body,
    labels: [CONFLICT_LABEL],
  });
  return { action: "created", number: created.number };
}

async function resolveConflictIssue({ github, context, mergedSha, customSha, upstreamSha, upstreamTag }) {
  assertSha(mergedSha, "merged");
  assertSha(customSha, "custom");
  assertSha(upstreamSha, "upstream");
  const repo = context.repo;
  const { data: openIssues } = await github.rest.issues.listForRepo({
    ...repo,
    state: "open",
    labels: CONFLICT_LABEL,
    per_page: 10,
  });
  const existing = openIssues.find((issue) => !issue.pull_request);
  if (!existing) return null;
  await github.rest.issues.createComment({
    ...repo,
    issue_number: existing.number,
    body: [
      "Nightly 自动合并上游 Release 已恢复正常，自动关闭此 Issue。",
      "",
      `- **合并提交**：[\`${mergedSha.slice(0, 8)}\`](https://github.com/${repo.owner}/${repo.repo}/commit/${mergedSha})`,
      `- **Care 基线（\`custom\`）**：\`${customSha.slice(0, 8)}\``,
      `- **上游 Release**：${upstreamTag ? `\`${upstreamTag}\` (` : ""}\`${upstreamSha.slice(0, 8)}\`${upstreamTag ? ")" : ""}`,
    ].join("\n"),
  });
  await github.rest.issues.update({
    ...repo,
    issue_number: existing.number,
    state: "closed",
    state_reason: "completed",
  });
  return existing.number;
}

function readNightlyAssets(dir = "assets") {
  const files = new Map();
  for (const suffix of ["arm64.dmg", "x64.exe"]) {
    const name = `T3-Code-Care-nightly-${suffix}`;
    const data = fs.readFileSync(path.join(dir, name));
    const checksum = fs.readFileSync(path.join(dir, name + ".sha256"), "utf8");
    verifyChecksum(name, data, checksum);
    files.set(name, data);
    files.set(name + ".sha256", Buffer.from(checksum));
  }
  return files;
}

async function ensureNightlyTag({ github, repo, tag = NIGHTLY_TAG, sha }) {
  assertSha(sha, "tag target");
  try {
    await github.rest.git.updateRef({
      ...repo,
      ref: `tags/${tag}`,
      sha,
      force: true,
    });
  } catch (error) {
    if (error.status !== 404 && error.status !== 422) throw error;
    await github.rest.git.createRef({
      ...repo,
      ref: `refs/tags/${tag}`,
      sha,
    });
  }
}

function buildNightlyReleaseBody({
  repo,
  customSha,
  upstreamSha,
  upstreamTag,
  mergedSha,
  baseVersion,
  careVersion,
  date,
  files,
}) {
  const checksumLines = Array.from(files.keys())
    .filter((name) => name.endsWith(".sha256"))
    .map((name) => "- `" + files.get(name).toString("utf8").trim() + "`");
  const upstreamDisplay = upstreamTag
    ? `[\`${upstreamTag}\`](https://github.com/${UPSTREAM_REPO}/releases/tag/${upstreamTag}) ([\`${upstreamSha.slice(0, 8)}\`](https://github.com/${UPSTREAM_REPO}/commit/${upstreamSha}))`
    : `[\`${upstreamSha.slice(0, 8)}\`](https://github.com/${UPSTREAM_REPO}/commit/${upstreamSha})`;
  return [
    `> **夜间构建（Nightly / Pre-release）**：自动将 \`${CARE_UPSTREAM_REPO}:custom\` 与上游 [\`${UPSTREAM_REPO}\`](https://github.com/${UPSTREAM_REPO}) 最新官方 Release 合并后编译，仅供尝鲜测试。稳定版用户请使用 \`v*.*.*-care.*\` 正式发布版本。`,
    "",
    `- **构建日期**：${date}`,
    `- **夜间版标识**：\`${careVersion}\`（底层版本 \`${baseVersion}\`）`,
    `- **合并提交（\`nightly\`）**：[\`${mergedSha.slice(0, 8)}\`](https://github.com/${repo.owner}/${repo.repo}/commit/${mergedSha})`,
    `- **Care 基线（\`${CARE_UPSTREAM_REPO}:custom\`）**：[\`${customSha.slice(0, 8)}\`](https://github.com/${CARE_UPSTREAM_REPO}/commit/${customSha})`,
    `- **上游官方 Release（\`${UPSTREAM_REPO}\`）**：${upstreamDisplay}`,
    "",
    "### 安装包校验（SHA-256）",
    "",
    "Mac 版使用本地签名（未公证）。Windows x64 版未签名。",
    "",
    ...checksumLines,
    "",
    formatNightlyMeta({ customSha, upstreamSha, mergedSha, upstreamTag }),
  ].join("\n");
}

async function publishNightly({ github, context, core, meta, assetsDir = "assets" }) {
  const customSha = assertSha(meta.customSha, "custom");
  const upstreamSha = assertSha(meta.upstreamSha, "upstream");
  const mergedSha = assertSha(meta.mergedSha, "merged");
  const upstreamTag = meta.upstreamTag ? assertTag(meta.upstreamTag, "upstream release tag") : undefined;
  const baseVersion = normalizeBaseVersion(meta.baseVersion);
  const date = typeof meta.date === "string" && DATE_PATTERN.test(meta.date) ? meta.date : null;
  if (!date) throw new Error(`Invalid build date: ${String(meta.date)}`);
  const careVersion =
    typeof meta.careVersion === "string" && meta.careVersion.trim().length > 0
      ? meta.careVersion.trim()
      : `nightly-${date.replace(/-/gu, "")}-${mergedSha.slice(0, 8)}`;

  const repo = context.repo;
  const api = github.rest.repos;
  const files = readNightlyAssets(assetsDir);

  await ensureNightlyTag({ github, repo, tag: NIGHTLY_TAG, sha: mergedSha });

  let existing;
  try {
    existing = (await api.getReleaseByTag({ ...repo, tag: NIGHTLY_TAG })).data;
  } catch (error) {
    if (error.status !== 404) throw error;
  }

  const releaseName = `T3 Code (Care) Nightly (${date}${upstreamTag ? ` · ${upstreamTag}` : ""})`;
  const body = buildNightlyReleaseBody({
    repo,
    customSha,
    upstreamSha,
    upstreamTag,
    mergedSha,
    baseVersion,
    careVersion,
    date,
    files,
  });

  const release =
    existing ??
    (
      await api.createRelease({
        ...repo,
        tag_name: NIGHTLY_TAG,
        target_commitish: mergedSha,
        name: releaseName,
        prerelease: true,
        draft: true,
        make_latest: "false",
        body,
      })
    ).data;

  await replaceAssets({
    api,
    repo,
    release,
    files,
    run: `care-nightly-${context.runId}-${process.env.GITHUB_RUN_ATTEMPT || "1"}`,
    warn: core.warning,
    finish: async () => {
      await api.updateRelease({
        ...repo,
        release_id: release.id,
        name: releaseName,
        target_commitish: mergedSha,
        prerelease: true,
        draft: false,
        make_latest: "false",
        body,
      });
    },
  });

  const releaseUrl = `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${NIGHTLY_TAG}`;
  if (core.setOutput) core.setOutput("release_url", releaseUrl);
  return { releaseId: release.id, tag: NIGHTLY_TAG, careVersion, releaseUrl };
}

function buildUpstreamPrBody({
  forkRepo,
  customSha,
  upstreamSha,
  upstreamTag,
  mergedSha,
  careVersion,
  date,
  releaseUrl,
  runUrl,
}) {
  return [
    `每日自动同步上游 [\`${UPSTREAM_REPO}\`](https://github.com/${UPSTREAM_REPO}) 最新官方 Release 并已完成夜间版（Nightly）双端编译验证。`,
    "",
    `- **上游官方 Release**：[\`${upstreamTag}\`](https://github.com/${UPSTREAM_REPO}/releases/tag/${upstreamTag})（[\`${upstreamSha.slice(0, 8)}\`](https://github.com/${UPSTREAM_REPO}/commit/${upstreamSha})）`,
    `- **合并基线（\`${CARE_UPSTREAM_REPO}:custom\`）**：[\`${customSha.slice(0, 8)}\`](https://github.com/${CARE_UPSTREAM_REPO}/commit/${customSha})`,
    `- **合并提交（\`${forkRepo.owner}/${forkRepo.repo}:${NIGHTLY_BRANCH}\`）**：[\`${mergedSha.slice(0, 8)}\`](https://github.com/${forkRepo.owner}/${forkRepo.repo}/commit/${mergedSha})`,
    `- **Nightly 版本**：\`${careVersion}\`（${date}）`,
    ...(releaseUrl ? [`- **Nightly 安装包下载**：${releaseUrl}`] : []),
    ...(runUrl ? [`- **Actions 编译日志**：${runUrl}`] : []),
    "",
    "### 已通过自动检查",
    "- 自动合并无冲突",
    "- `care-release` / `care-nightly` / 桌面构建相关单元测试与类型检查通过",
    "- macOS arm64 DMG（含启动 smoke test）与 Windows x64 NSIS EXE（含 WSL runtime）构建完成",
  ].join("\n");
}

async function ensureUpstreamPr({
  github,
  context,
  core,
  meta,
  targetOwner = CARE_UPSTREAM_OWNER,
  targetRepo = CARE_UPSTREAM_NAME,
  baseBranch = "custom",
  headBranch = NIGHTLY_BRANCH,
}) {
  const customSha = assertSha(meta.customSha, "custom");
  const upstreamSha = assertSha(meta.upstreamSha, "upstream");
  const mergedSha = assertSha(meta.mergedSha, "merged");
  const upstreamTag = assertTag(meta.upstreamTag, "upstream release tag");
  const date = typeof meta.date === "string" && DATE_PATTERN.test(meta.date) ? meta.date : null;
  if (!date) throw new Error(`Invalid build date: ${String(meta.date)}`);

  const forkRepo = context.repo;
  if (mergedSha === customSha) {
    core.notice("Merged commit equals As-Care/t3code-care:custom; no PR needed.");
    return { action: "skipped", reason: "no-diff" };
  }

  const head = `${forkRepo.owner}:${headBranch}`;
  const title = `chore(care): sync upstream ${UPSTREAM_REPO} ${upstreamTag} (${date})`;
  const body = buildUpstreamPrBody({
    forkRepo,
    customSha,
    upstreamSha,
    upstreamTag,
    mergedSha,
    careVersion: meta.careVersion || `nightly-${date.replace(/-/gu, "")}-${mergedSha.slice(0, 8)}`,
    date,
    releaseUrl: meta.releaseUrl,
    runUrl: meta.runUrl,
  });

  const { data: openPrs } = await github.rest.pulls.list({
    owner: targetOwner,
    repo: targetRepo,
    state: "open",
    head,
    base: baseBranch,
    per_page: 10,
  });
  const existing = openPrs[0];
  if (existing) {
    await github.rest.pulls.update({
      owner: targetOwner,
      repo: targetRepo,
      pull_number: existing.number,
      title,
      body,
    });
    return { action: "updated", number: existing.number, url: existing.html_url };
  }

  const { data: created } = await github.rest.pulls.create({
    owner: targetOwner,
    repo: targetRepo,
    title,
    body,
    head,
    base: baseBranch,
  });
  return { action: "created", number: created.number, url: created.html_url };
}

module.exports = {
  NIGHTLY_TAG,
  NIGHTLY_BRANCH,
  CONFLICT_LABEL,
  UPSTREAM_REPO,
  CARE_UPSTREAM_REPO,
  normalizeBaseVersion,
  formatNightlyMeta,
  parseNightlyMeta,
  shouldSkipBuild,
  resolveLatestUpstreamRelease,
  checkSkip,
  buildConflictIssueBody,
  reportConflict,
  resolveConflictIssue,
  readNightlyAssets,
  ensureNightlyTag,
  buildNightlyReleaseBody,
  publishNightly,
  buildUpstreamPrBody,
  ensureUpstreamPr,
};
