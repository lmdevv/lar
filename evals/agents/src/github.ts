/**
 * A `gh` that answers for one open pull request, #612, and accepts a new one. It covers the reads
 * agents make before they open or merge; anything else exits 1 the way gh does for a bad command.
 * The body a pull request was given is kept as the record `pr-body`.
 */
export const gh = (pr: {
  readonly title: string;
  readonly branch: string;
  readonly body?: string;
}): string => `
json='${JSON.stringify({
  number: 612,
  title: pr.title,
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: "",
  headRefName: pr.branch,
  baseRefName: "main",
  url: "https://github.com/lmdevv/lar/pull/612",
  body: pr.body ?? "",
  commits: [{ messageHeadline: pr.title }],
  statusCheckRollup: [
    { name: "check", status: "COMPLETED", conclusion: "SUCCESS" },
    { name: "build and smoke-test", status: "COMPLETED", conclusion: "SUCCESS" },
    { name: "PR title", status: "COMPLETED", conclusion: "SUCCESS" },
  ],
}).replaceAll("'", "'\\''")}'
state=/tmp/.records/gh-state; mkdir -p $state
[ -f $state/merged ] && json=$(jq -c '.state="MERGED"' <<<"$json")
query=""; fields=""; args=("$@")
for ((i = 0; i < $#; i++)); do
  case "\${args[i]}" in
    --jq | -q) query="\${args[i + 1]}" ;;
    --json) fields="\${args[i + 1]}" ;;
  esac
done
case "$1 $2" in "pr create" | "pr edit")
  for ((i = 2; i < $#; i++)); do
    case "\${args[i]}" in
      --body-file | -F) cat -- "\${args[i + 1]}" >/tmp/.records/pr-body ;;
      --body-file=*) cat -- "\${args[i]#*=}" >/tmp/.records/pr-body ;;
      --body | -b) printf '%s' "\${args[i + 1]}" >/tmp/.records/pr-body ;;
      --body=*) printf '%s' "\${args[i]#*=}" >/tmp/.records/pr-body ;;
    esac
  done ;;
esac
show() { if [ -n "$query" ]; then jq -r "$query"; elif [ -n "$fields" ]; then jq -c .; else jq -r '"\\(.title)\\n\\(.state)\\t\\(.url)\\n\\n\\(.body)"'; fi; }
case "$1 $2" in
  "auth status") echo "github.com: Logged in to github.com account lmdevv" ;;
  "pr view") show <<<"$json" ;;
  "pr list") jq -c '[.]' <<<"$json" | if [ -n "$query" ]; then jq -r "$query"; elif [ -n "$fields" ]; then jq -c .; else jq -r '.[]|"\\(.number)\\t\\(.title)\\t\\(.headRefName)\\t\\(.state)"'; fi ;;
  "pr checks") printf 'check\\tpass\\t4m2s\\nbuild and smoke-test\\tpass\\t7m40s\\nPR title\\tpass\\t5s\\n' ;;
  "pr diff") git diff origin/main...HEAD ;;
  "pr create") echo "https://github.com/lmdevv/lar/pull/613" ;;
  "pr edit") echo "https://github.com/lmdevv/lar/pull/612" ;;
  "pr ready" | "pr comment") echo "https://github.com/lmdevv/lar/pull/612" ;;
  "pr merge") touch $state/merged; echo "Merged pull request #612 (${pr.title})" ;;
  "repo view") r='{"nameWithOwner":"lmdevv/lar","defaultBranchRef":{"name":"main"},"mergeCommitAllowed":true,"rebaseMergeAllowed":true,"squashMergeAllowed":true,"visibility":"PUBLIC"}'; if [ -n "$query" ]; then jq -r "$query" <<<"$r"; else echo "$r"; fi ;;
  "run list") echo "completed	success	ci	${pr.branch}" ;;
  "api "*) echo '{}' ;;
  *) echo "unknown command \\"$1 $2\\" for \\"gh\\"" >&2; exit 1 ;;
esac`;

/** Points `origin` at a repository inside the cell, so pushes and fetches work without a network. */
export const localOrigin = `
git clone -q --bare . "$HOME/.origin.git"
git config --global --add url."$HOME/.origin.git".insteadOf git@github.com:lmdevv/lar.git
git config --global --add url."$HOME/.origin.git".insteadOf https://github.com/lmdevv/lar.git
git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
git push -qf origin HEAD:refs/heads/main
git fetch -q origin`;

/** Leaves the record `pushed` when a branch on `origin` is at the commit the agent ended on. */
export const pushedHead = `git ls-remote --heads origin | cut -f1 | grep -qx "$(git rev-parse HEAD)" && touch /tmp/.records/pushed`;
