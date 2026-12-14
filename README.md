# mvf

Minimal viable factory. Label a GitHub issue `factory`, and Claude writes the change and opens a pull request for you to review.

```
issue + label -> GitHub Actions -> agent loop -> check command -> pull request
```

## Set up the repository

1. Add your Claude API key as a secret: `gh secret set ANTHROPIC_API_KEY`.
2. Create the label: `gh label create factory`.
3. In **Settings > Actions > General**, turn on **Allow GitHub Actions to create and approve pull requests**.

## Run the factory

1. Open an issue that describes one change and how to tell that it works.
2. Add the `factory` label.
3. Review the pull request from the `factory/issue-<number>` branch.

To retry, edit the issue, remove the label, and add it again. The new run starts from the default branch and overwrites the factory branch, including any commits you pushed to it.

## How it works

`factory/agent.js` is the loop. It sends the conversation to Claude, runs the `bash` commands that Claude asks for, and sends the results back. When Claude says it is done, the loop runs the check command itself. If the check fails, the output goes back to Claude and the loop continues. A run stops after 50 turns or 30 minutes.

Each run also has a spending cap, $5 by default. Before every request, the loop counts the input tokens and lowers the output limit to what the remaining budget can pay for. If too little is left, the run fails without opening a pull request. The log shows the total after each turn.

`factory/main.js` starts a `node:24` Docker container and connects it to the loop. `.github/workflows/factory.yml` runs `main.js` and publishes the result.

An issue can contain hostile instructions, so the code limits what Claude can reach:

- Claude's commands run in the container, which has no API key and no GitHub token. It does have network access, so that `npm ci` works.
- The container can write to a clone of the repository, but not to the clone's `.git` directory.
- Only people who can label issues can start a run. Read the issue before you label it.

The factory never merges. Review each pull request as you would one from a stranger.

## Change the defaults

| Setting | Where | Default |
| --- | --- | --- |
| Spending cap per run, in USD | `MAX_COST_USD` in `factory.yml` | 5 |
| Check command | `CHECK_COMMAND` in `factory.yml` | `npm ci && npm test` |
| Model, prices, and effort | `factory/agent.js` | `claude-opus-5-5`, `high` |
| Turn limit | `maxTurns` in `factory/agent.js` | 50 |
| Container image | `factory/main.js` | `node:24` |

If you change the model, change `PRICE` next to it. The loop calculates the spending cap from those prices.

## Limits

- The spending cap applies to one run, and each time you add the label you start a new run. To limit the total, set a monthly spend limit on the API key's workspace in the Claude Console.
- GitHub holds `pull_request` workflows on the factory's pull requests until someone with write access selects **Approve workflows to run**.
- The factory cannot change `.github/workflows`, because GitHub rejects such a push from the built-in token. Claude sees those files as read-only and puts the change that you need to make in its description. If nothing else changed, the run fails and the description is on the run's summary page.

## Test

Run `npm ci && npm test`. The tests use the real SDK against a local stub API, so they need no key and no Docker.
