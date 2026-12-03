#!/usr/bin/env bash
# Create a semver GitHub release when conventional feat/fix commits landed since the last tag.
# Writes created=true|false and tag=vX.Y.Z to GITHUB_OUTPUT when set.
set -euo pipefail

repo="${GITHUB_REPOSITORY:?}"
head_sha="${HEAD_SHA:-$(git rev-parse HEAD)}"
github_output="${GITHUB_OUTPUT:-/dev/null}"

write_output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf '%s=%s\n' "$1" "$2" >> "${GITHUB_OUTPUT}"
  fi
}

write_output created false
write_output tag ""

# Only semver product tags. Ignore pr-attach-proof-* and other tooling releases
# that would otherwise poison arithmetic under `set -u` (e.g. `pr` unbound).
latest_tag="$(
  gh release list --repo "${repo}" --limit 50 --json tagName \
    --jq '[.[].tagName | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))][0] // empty'
)"
if [ -z "${latest_tag}" ]; then
  latest_tag="v0.0.0"
fi

if git rev-parse "${latest_tag}" >/dev/null 2>&1; then
  commit_range="${latest_tag}..HEAD"
else
  commit_range="HEAD"
fi

mapfile -t commits < <(git log ${commit_range} --pretty=format:'%s')

has_feat=false
has_fix=false
for msg in "${commits[@]:-}"; do
  if [[ "${msg}" =~ ^feat(\(.+\))?!?: ]]; then
    has_feat=true
  fi
  if [[ "${msg}" =~ ^fix(\(.+\))?!?: ]]; then
    has_fix=true
  fi
done

if [ "${has_feat}" = false ] && [ "${has_fix}" = false ]; then
  echo "No releasable conventional commits since ${latest_tag}."
  exit 0
fi

if [[ ! "${latest_tag}" =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
  echo "Refusing to bump non-semver baseline tag: ${latest_tag}" >&2
  exit 1
fi
major="${BASH_REMATCH[1]}"
minor="${BASH_REMATCH[2]}"
patch="${BASH_REMATCH[3]}"

if [ "${has_feat}" = true ]; then
  minor=$((10#${minor} + 1))
  patch=0
else
  patch=$((10#${patch} + 1))
fi

new_tag="v${major}.${minor}.${patch}"

if gh release view "${new_tag}" --repo "${repo}" >/dev/null 2>&1; then
  echo "Release ${new_tag} already exists."
  write_output tag "${new_tag}"
  exit 0
fi

notes="$(git log ${commit_range} --pretty=format:'- %s (%h)' | head -50)"
gh release create "${new_tag}" \
  --repo "${repo}" \
  --target "${head_sha}" \
  --title "${new_tag}" \
  --notes "${notes}"

echo "Created release ${new_tag} at ${head_sha}"
write_output created true
write_output tag "${new_tag}"
