# Jira Ticket Clarifier Agent — MVP

Read a Jira ticket, generate clarification questions + edge cases + acceptance criteria via OpenAI, and post the result back as a Jira comment.

## Prerequisites

- **Node.js** ≥ 18
- A **Jira Cloud** account with an API token ([create one here](https://id.atlassian.com/manage-profile/security/api-tokens))
- An **OpenAI** API key

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Set environment variables

Copy the example and fill in your values:

```bash
cp .env.example .env
```

Then edit `.env`:

| Variable | Required | Description |
|---|---|---|
| `JIRA_BASE_URL` | ✅ | Your Jira Cloud URL, e.g. `https://crymbo.atlassian.net` |
| `JIRA_EMAIL` | ✅ | Email associated with your Jira account |
| `JIRA_API_TOKEN` | ✅ | Jira API token (not password) |
| `OPENAI_API_KEY` | ✅ | OpenAI API key |
| `OPENAI_MODEL` | ✅ | Model to use, e.g. `gpt-4o` |
| `JIRA_PROJECT_KEY` | ❌ | If set, validates that the issue key starts with this prefix (e.g. `SB`) |
| `AI_COMMENT_MARKER` | ❌ | Marker prefix for the AI comment (default: `[AI Clarify MVP]`) |

> **Tip:** You can also export the variables directly in your shell instead of using a `.env` file.

The script auto-loads `.env` from the repo root (and falls back to `src/.env`), so keep the file next to `package.json` to ensure smooth CLI runs.

## Usage

```bash
npx tsx src/main.ts <ISSUE_KEY>
```

### Example

```bash
npx tsx src/main.ts SB-123
```

### What happens

1. Reads the Jira ticket (title + description).
2. Sends the content to OpenAI to generate clarification questions, edge cases, and acceptance criteria.
3. Posts the output as a new comment on the same Jira ticket.

If an AI comment (starting with `[AI Clarify MVP]`) already exists in the last 20 comments, it skips posting to avoid duplicates.

### Comment formatting

The posted Jira comment is **rich text** (Jira ADF), so it renders nicely with:

- **Headings** for the 3 sections
- **Bullet lists** for questions/edge cases
- **Task checkboxes** for acceptance criteria (`- [ ] ...`)
- **Bold** if the AI output includes `**bold**`

## Project Structure

```
src/
  main.ts       # Single-file MVP script
.env.example    # Template for environment variables
package.json
tsconfig.json
README.md
```

