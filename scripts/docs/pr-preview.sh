#!/usr/bin/env bash
# Publish or remove a docs preview for a pull request on the gh-pages branch,
# and keep one sticky comment on the PR that links to it.
#
#   scripts/docs/pr-preview.sh deploy <pr-number> [source-dir]
#   scripts/docs/pr-preview.sh remove <pr-number>
#
# The preview lives at pr-preview/pr-<N>/ on gh-pages, served at
# https://<owner>.github.io/<repo>/pr-preview/pr-<N>/. Run it from a checkout
# whose `origin` can be pushed to (actions/checkout does this). The PR comment
# is posted with `gh api` when GH_TOKEN and GITHUB_REPOSITORY are set.
#
# Written for this repo to replace rossjrw/pr-preview-action; no code from it.
set -euo pipefail

action=${1:?usage: pr-preview.sh deploy|remove <pr-number> [source-dir]}
pr=${2:?usage: pr-preview.sh deploy|remove <pr-number> [source-dir]}
src=${3:-docs/dist/public}
branch=${PREVIEW_BRANCH:-gh-pages}
dir="pr-preview/pr-$pr"

case "$action" in
  deploy) [ -d "$src" ] || { echo "pr-preview: $src does not exist" >&2; exit 1; } ;;
  remove) ;;
  *) echo "pr-preview: unknown action '$action' (want deploy or remove)" >&2; exit 2 ;;
esac
src=$(cd "$src" 2>/dev/null && pwd || true)

# Work on gh-pages in a throwaway worktree so the PR checkout stays untouched.
work=$(mktemp -d)
trap 'git worktree remove --force "$work" >/dev/null 2>&1 || rm -rf "$work"' EXIT
git fetch --quiet --depth=1 origin "$branch"
git worktree add --quiet --detach "$work" FETCH_HEAD

rm -rf "${work:?}/$dir"
if [ "$action" = deploy ]; then
  mkdir -p "$work/$dir"
  cp -R "$src/." "$work/$dir/"
fi

git -C "$work" add --all .
if git -C "$work" diff --cached --quiet; then
  echo "pr-preview: $dir is already up to date on $branch"
else
  sha=${PR_HEAD_SHA:-$(git rev-parse HEAD)}
  if [ "$action" = deploy ]; then msg="Deploy preview for PR #$pr from ${sha:0:7}"; else msg="Remove preview for PR #$pr"; fi
  git -C "$work" \
    -c user.name="github-actions[bot]" \
    -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
    commit --quiet -m "$msg"

  # The main docs deploy and other PR previews push to the same branch. They
  # touch other folders, so rebasing onto the new tip and retrying is safe.
  for attempt in 1 2 3 4 5; do
    if git -C "$work" push --quiet origin "HEAD:refs/heads/$branch"; then break; fi
    [ "$attempt" = 5 ] && { echo "pr-preview: push to $branch failed" >&2; exit 1; }
    sleep $((attempt * 2))
    git -C "$work" fetch --quiet origin "$branch"
    git -C "$work" rebase --quiet FETCH_HEAD
  done
  echo "pr-preview: $msg"
fi

# Sticky PR comment: find ours by its marker, then edit it or post a new one.
if [ -z "${GH_TOKEN:-}" ] || [ -z "${GITHUB_REPOSITORY:-}" ]; then
  exit 0
fi
owner=${GITHUB_REPOSITORY%%/*}
repo=${GITHUB_REPOSITORY#*/}
url="https://$owner.github.io/$repo/$dir/"
marker='<!-- docs-pr-preview -->'
now=$(date -u '+%Y-%m-%d %H:%M UTC')
if [ "$action" = deploy ]; then
  body="$marker
**Docs preview:** $url

Built from ${PR_HEAD_SHA:-$(git rev-parse HEAD)} at $now. It updates on every push to this PR."
else
  body="$marker
**Docs preview removed** because this PR was closed ($now)."
fi

comment_id=$(gh api "repos/$GITHUB_REPOSITORY/issues/$pr/comments?per_page=100" \
  --jq "[.[] | select(.body | startswith(\"$marker\"))][0].id // empty")
if [ -n "$comment_id" ]; then
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/comments/$comment_id" -f body="$body" >/dev/null
elif [ "$action" = deploy ]; then
  gh api -X POST "repos/$GITHUB_REPOSITORY/issues/$pr/comments" -f body="$body" >/dev/null
fi
