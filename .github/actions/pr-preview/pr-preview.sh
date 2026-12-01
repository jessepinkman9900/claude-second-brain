#!/usr/bin/env bash
# Implementation of the pr-preview action (see action.yml next to this file).
# Publishes SOURCE_DIR to PREVIEW_BRANCH under UMBRELLA_DIR/pr-<N>/, or removes
# that folder, then keeps one sticky PR comment linking to the preview.
#
# Inputs come from the environment (action.yml sets them):
#   ACTION          deploy | remove | auto (auto: remove when the PR is closed)
#   PR_NUMBER       pull request number
#   SOURCE_DIR      built site to publish (deploy only)
#   PREVIEW_BRANCH  branch GitHub Pages serves from, e.g. gh-pages
#   UMBRELLA_DIR    folder that holds all previews, e.g. pr-preview
#   COMMENT         true to post/update the PR comment
#   PR_HEAD_SHA, EVENT_ACTION, GH_TOKEN, GITHUB_REPOSITORY, GITHUB_OUTPUT
#
# Run it from a checkout whose `origin` can be pushed to (actions/checkout
# does this). Written for this repo to replace rossjrw/pr-preview-action;
# no code is copied from it.
set -euo pipefail

action=${ACTION:-auto}
pr=${PR_NUMBER:?PR_NUMBER is required}
src=${SOURCE_DIR:-}
branch=${PREVIEW_BRANCH:-gh-pages}
umbrella=${UMBRELLA_DIR:-pr-preview}
umbrella=${umbrella%/}
dir="$umbrella/pr-$pr"
sha=${PR_HEAD_SHA:-$(git rev-parse HEAD)}

if [ "$action" = auto ]; then
  if [ "${EVENT_ACTION:-}" = closed ]; then action=remove; else action=deploy; fi
fi
case "$action" in
  deploy)
    [ -n "$src" ] && [ -d "$src" ] || { echo "pr-preview: source-dir '$src' does not exist" >&2; exit 1; }
    src=$(cd "$src" && pwd) ;;
  remove) ;;
  *) echo "pr-preview: unknown action '$action' (want deploy, remove or auto)" >&2; exit 2 ;;
esac

repo_full=${GITHUB_REPOSITORY:-owner/repo}
owner=${repo_full%%/*}
repo=${repo_full#*/}
url="https://$owner.github.io/$repo/$dir/"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  { echo "deployment-action=$action"; echo "preview-url=$url"; } >> "$GITHUB_OUTPUT"
fi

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
if [ "${COMMENT:-true}" != true ] || [ -z "${GH_TOKEN:-}" ] || [ -z "${GITHUB_REPOSITORY:-}" ]; then
  exit 0
fi
marker="<!-- pr-preview:$umbrella -->"
now=$(date -u '+%Y-%m-%d %H:%M UTC')
if [ "$action" = deploy ]; then
  body="$marker
**Preview:** $url

Built from $sha at $now. It updates on every push to this PR."
else
  body="$marker
**Preview removed** because this PR was closed ($now)."
fi
comment_id=$(gh api "repos/$GITHUB_REPOSITORY/issues/$pr/comments?per_page=100" \
  --jq "[.[] | select(.body | startswith(\"$marker\"))][0].id // empty")
if [ -n "$comment_id" ]; then
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/comments/$comment_id" -f body="$body" >/dev/null
elif [ "$action" = deploy ]; then
  gh api -X POST "repos/$GITHUB_REPOSITORY/issues/$pr/comments" -f body="$body" >/dev/null
fi
