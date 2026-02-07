import { config as loadEnv, DotenvConfigOutput } from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
// NOTE: Jira comment ADF is picky; we avoid taskList/taskItem nodes to prevent INVALID_INPUT.
import OpenAI from "openai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
let loadedEnvPath: string | null = null;
for (const envPath of [
  path.join(rootDir, ".env"),
  path.join(rootDir, "src", ".env"),
]) {
  const result: DotenvConfigOutput = loadEnv({ path: envPath });
  if (result.parsed && Object.keys(result.parsed).length > 0) {
    loadedEnvPath = envPath;
    break;
  }
}

// ─── Config ────────────────────────────────────────────────────────────────────

function loadConfig() {
  const jiraBaseUrl = requireEnv("JIRA_BASE_URL");
  const jiraEmail = requireEnv("JIRA_EMAIL");
  const jiraApiToken = requireEnv("JIRA_API_TOKEN");
  const openaiApiKey = requireEnv("OPENAI_API_KEY");
  const openaiModel = requireEnv("OPENAI_MODEL");
  const projectKey = process.env.JIRA_PROJECT_KEY ?? ""; // optional
  const aiCommentMarker = process.env.AI_COMMENT_MARKER ?? "[AI Clarify MVP]";

  return {
    jiraBaseUrl: jiraBaseUrl.replace(/\/+$/, ""), // trim trailing slash
    jiraEmail,
    jiraApiToken,
    openaiApiKey,
    openaiModel,
    projectKey,
    aiCommentMarker,
  };
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`❌ Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

// ─── Jira helpers ──────────────────────────────────────────────────────────────

interface JiraIssue {
  title: string;
  description: string;
}

function jiraAuthHeaders(email: string, token: string): Record<string, string> {
  return {
    Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`,
    Accept: "application/json",
  };
}

async function verifyJiraAuth(
  baseUrl: string,
  email: string,
  token: string
): Promise<void> {
  const url = `${baseUrl}/rest/api/3/myself`;
  const res = await fetch(url, { headers: jiraAuthHeaders(email, token) });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(
      `Jira auth check failed (${res.status}). Check JIRA_BASE_URL/JIRA_EMAIL/JIRA_API_TOKEN. Response: ${body}`
    );
  }

  const me = (await res.json()) as {
    displayName?: string;
    accountId?: string;
  };
  console.log(
    `   Jira user: ${me.displayName ?? "unknown"} (accountId: ${me.accountId ?? "unknown"})`
  );
}

async function fetchJiraIssue(
  issueKey: string,
  baseUrl: string,
  email: string,
  token: string
): Promise<JiraIssue> {
  const url = `${baseUrl}/rest/api/3/issue/${issueKey}?fields=summary,description`;
  const res = await fetch(url, {
    headers: jiraAuthHeaders(email, token),
  });

  if (!res.ok) {
    const body = await res.text();
    if (res.status === 404) {
      throw new Error(
        [
          `Failed to fetch issue ${issueKey} (404). Jira returns 404 when the issue key does not exist OR you don't have permission to view it.`,
          `- Confirm the issue exists by opening it in the browser: ${baseUrl}/browse/${issueKey}`,
          `- Confirm JIRA_BASE_URL matches the Jira site that contains this issue`,
          `- Confirm your Jira user has permission to browse that project/issue`,
          `Raw response: ${body}`,
        ].join("\n")
      );
    }
    throw new Error(`Failed to fetch issue ${issueKey} (${res.status}): ${body}`);
  }

  const data = await res.json();
  const title: string = data.fields?.summary ?? "(no title)";
  const description = adfToPlainText(data.fields?.description) || "(no description)";
  return { title, description };
}

/**
 * Convert Jira's Atlassian Document Format (ADF) to plain text.
 * This is intentionally simple — we just extract text nodes recursively.
 */
function adfToPlainText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const n = node as Record<string, unknown>;

  // text node
  if (n.type === "text" && typeof n.text === "string") {
    return n.text;
  }

  // recurse into content array
  if (Array.isArray(n.content)) {
    const parts = (n.content as unknown[]).map(adfToPlainText);
    // Add newlines between block-level nodes
    const blockTypes = new Set([
      "paragraph",
      "heading",
      "bulletList",
      "orderedList",
      "listItem",
      "blockquote",
      "codeBlock",
      "table",
      "tableRow",
      "tableCell",
      "tableHeader",
      "rule",
    ]);
    if (typeof n.type === "string" && blockTypes.has(n.type)) {
      return parts.join("") + "\n";
    }
    return parts.join("");
  }

  return "";
}

// ─── Comments helpers ──────────────────────────────────────────────────────────

async function fetchRecentComments(
  issueKey: string,
  baseUrl: string,
  email: string,
  token: string,
  maxResults = 20
): Promise<string[]> {
  const url = `${baseUrl}/rest/api/3/issue/${issueKey}/comment?maxResults=${maxResults}&orderBy=-created`;
  const res = await fetch(url, {
    headers: jiraAuthHeaders(email, token),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to fetch comments for ${issueKey} (${res.status}): ${body}`);
  }

  const data = await res.json();
  const comments: string[] = (data.comments ?? []).map((c: unknown) =>
    adfToPlainText((c as Record<string, unknown>).body)
  );
  return comments;
}

async function postComment(
  issueKey: string,
  commentText: string,
  baseUrl: string,
  email: string,
  token: string
): Promise<void> {
  // Use Jira REST API **v2** so we can send wiki-markup (plain text) instead of ADF.
  // Wiki markup is universally supported and renders headings, bullets, bold, etc.
  const url = `${baseUrl}/rest/api/2/issue/${issueKey}/comment`;

  const wikiBody = markdownToWiki(commentText);

  const res = await fetch(url, {
    method: "POST",
    headers: {
      ...jiraAuthHeaders(email, token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ body: wikiBody }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to post comment to ${issueKey} (${res.status}): ${body}`);
  }
}

/**
 * Convert AI output (markdown-ish) to Jira wiki markup.
 * Jira wiki supports: h3. Heading, * bullet, *bold*, etc.
 * This is used with Jira REST API v2 which accepts plain wiki markup
 * (much more reliable than ADF with v3).
 */
function markdownToWiki(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];

  const sectionHeadings = new Set([
    "Ticket quality score",
    "Clarification questions (max 8)",
    "Missing edge cases (max 8)",
    "Suggested acceptance criteria (max 10 checkboxes)",
  ]);

  for (const line of lines) {
    const trimmed = line.trim();

    // Empty line → keep as separator
    if (!trimmed) {
      out.push("");
      continue;
    }

    // Markdown heading ## or ### → Jira h3.
    const mdHeading = trimmed.match(/^(#{1,3})\s+(.*)$/);
    if (mdHeading) {
      const level = mdHeading[1].length; // 1–3
      out.push(`h${level}. ${convertInline(mdHeading[2])}`);
      continue;
    }

    // Exact section heading (plain text, no ##) → Jira h3.
    if (sectionHeadings.has(trimmed)) {
      out.push(`h3. ${trimmed}`);
      continue;
    }

    // Checkbox line: - [ ] text or - [x] text → Jira bullet with (/) or (x)
    const cbMatch = trimmed.match(/^-\s*\[([ xX])\]\s+(.*)$/);
    if (cbMatch) {
      const icon = cbMatch[1].toLowerCase() === "x" ? "(/)" : "(!)";
      out.push(`* ${icon} ${convertInline(cbMatch[2])}`);
      continue;
    }

    // Bullet line: - text → Jira bullet
    if (trimmed.startsWith("- ")) {
      const itemText = trimmed.replace(/^-+\s*/, "").trim();
      out.push(`* ${convertInline(itemText)}`);
      continue;
    }

    // Numbered line: 1. text → Jira ordered list
    const numMatch = trimmed.match(/^\d+\.\s+(.*)$/);
    if (numMatch) {
      out.push(`# ${convertInline(numMatch[1])}`);
      continue;
    }

    // Default: plain paragraph
    out.push(convertInline(trimmed));
  }

  return out.join("\n");
}

/**
 * Convert inline markdown to Jira wiki inline formatting.
 * **bold** → *bold*
 */
function convertInline(text: string): string {
  // Convert **bold** to Jira *bold*
  return text.replace(/\*\*(.+?)\*\*/g, "*$1*");
}

// ─── OpenAI helper ─────────────────────────────────────────────────────────────

const SYSTEM_MESSAGE = `You are a Requirement Consistency Agent for Jira tickets.

Read the ticket and output ONLY these 4 sections, with the exact headings:

Ticket quality score
- Rate the ticket on 3 dimensions: **Clarity**, **Completeness**, **Testability** — each on a scale of 1–10.
- Format each as: "**Dimension**: X/10 — one-sentence reason."
- After the 3 ratings, add 1–3 short bullet suggestions for the ticket author to improve the weakest area(s). Start each with "Suggestion:".

Clarification questions (max 8)
- Ask only the most important questions needed to implement correctly.
- Focus on inputs/outputs, permissions/roles, success behavior, error behavior, and limits.

Missing edge cases (max 8)
- List realistic "things that can go wrong" or special scenarios.
- Consider: auth/permissions, validation, empty states, error states, retries/timeouts, concurrency/duplicates, and boundaries/limits (when relevant).

Suggested acceptance criteria (max 10 checkboxes)
- Write clear, testable checkboxes.
- Include at least 2 negative/error cases when relevant.

Keep it short. Use simple English. No extra text.`;

function buildUserMessage(issue: JiraIssue): string {
  return `Here is the Jira ticket:\nTitle: ${issue.title}\nDescription: ${issue.description}`;
}

async function callOpenAI(
  apiKey: string,
  model: string,
  systemMessage: string,
  userMessage: string
): Promise<string> {
  const client = new OpenAI({ apiKey });
  try {
    const response = await client.chat.completions.create({
      model,
      messages: [
        { role: "system", content: systemMessage },
        { role: "user", content: userMessage },
      ],
      temperature: 0.3,
      max_tokens: 1000,
    });

    const content = response.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("OpenAI returned an empty response.");
    }
    return content.trim();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);

    // Some users set OPENAI_MODEL to a non-chat completion model. If so, fall back to /v1/completions.
    if (msg.includes("This is not a chat model") || msg.includes("v1/chat/completions")) {
      const prompt = `${systemMessage}\n\n${userMessage}`;
      try {
        const response = await client.completions.create({
          model,
          prompt,
          temperature: 0.3,
          max_tokens: 1000,
        });
        const text = response.choices?.[0]?.text;
        if (!text) throw new Error("OpenAI returned an empty response.");
        return text.trim();
      } catch (err2) {
        const msg2 = err2 instanceof Error ? err2.message : String(err2);
        if (
          msg2.includes("not supported in the v1/completions endpoint") ||
          msg2.includes("not supported in the v1/chat/completions endpoint")
        ) {
          throw new Error(
            [
              `OpenAI model "${model}" is not a text-generation model (or is not enabled for this endpoint).`,
              `Fix: set OPENAI_MODEL to a chat model like "gpt-4o-mini" or "gpt-4o", then rerun.`,
            ].join("\n")
          );
        }
        throw err2;
      }
    }

    if (
      msg.includes("not supported in the v1/completions endpoint") ||
      msg.includes("not supported in the v1/chat/completions endpoint")
    ) {
      throw new Error(
        [
          `OpenAI model "${model}" is not a text-generation model (or is not enabled for this endpoint).`,
          `Fix: set OPENAI_MODEL to a chat model like "gpt-4o-mini" or "gpt-4o", then rerun.`,
        ].join("\n")
      );
    }

    throw err;
  }
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  // 1. Parse CLI arg
  const issueKey = process.argv[2];
  if (!issueKey) {
    console.error("Usage: npx tsx src/main.ts <ISSUE_KEY>  (e.g. SB-123)");
    process.exit(1);
  }

  // 2. Load config
  const config = loadConfig();
  console.log(`🧩 Loaded env file: ${loadedEnvPath ?? "(none found — using process env only)"}`);
  console.log(`   Jira base URL: ${config.jiraBaseUrl}`);
  console.log(`   Jira email: ${config.jiraEmail}`);
  console.log(`   OpenAI model: ${config.openaiModel}`);
  if (!config.jiraApiToken.startsWith("ATATT")) {
    console.log(
      `   Note: JIRA_API_TOKEN usually starts with "ATATT" for Jira Cloud API tokens. If yours doesn't, double-check you're using an Atlassian API token (not a password / PAT).`
    );
  }

  // 3. Validate issue key against project key (if set)
  if (config.projectKey) {
    const prefix = `${config.projectKey}-`;
    if (!issueKey.startsWith(prefix)) {
      console.error(`❌ Issue key "${issueKey}" does not match project "${config.projectKey}". Expected format: ${prefix}###`);
      process.exit(1);
    }
  }

  // 3.5 Verify Jira credentials early (helps debug 404 vs auth)
  console.log(`🔐 Verifying Jira credentials…`);
  await verifyJiraAuth(config.jiraBaseUrl, config.jiraEmail, config.jiraApiToken);

  // 4. Read issue
  console.log(`📖 Reading issue ${issueKey}…`);
  const issue = await fetchJiraIssue(
    issueKey,
    config.jiraBaseUrl,
    config.jiraEmail,
    config.jiraApiToken
  );
  console.log(`   Title: ${issue.title}`);

  // 5. Dedup check — look at recent comments
  console.log(`🔍 Checking for existing AI comment…`);
  const recentComments = await fetchRecentComments(
    issueKey,
    config.jiraBaseUrl,
    config.jiraEmail,
    config.jiraApiToken
  );
  const alreadyCommented = recentComments.some((c) =>
    c.trimStart().startsWith(config.aiCommentMarker)
  );
  if (alreadyCommented) {
    console.log(`⚠️  Already commented with "${config.aiCommentMarker}" — skipping.`);
    process.exit(0);
  }

  // 6. Call OpenAI
  console.log(`🤖 Calling AI…`);
  const aiOutput = await callOpenAI(
    config.openaiApiKey,
    config.openaiModel,
    SYSTEM_MESSAGE,
    buildUserMessage(issue)
  );

  // 7. Build comment text with marker
  const commentText = `${config.aiCommentMarker}\n\n${aiOutput}`;

  // 8. Post comment
  console.log(`💬 Posting comment…`);
  await postComment(
    issueKey,
    commentText,
    config.jiraBaseUrl,
    config.jiraEmail,
    config.jiraApiToken
  );

  console.log(`✅ Done.`);
}

main().catch((err) => {
  console.error("❌ Error:", err instanceof Error ? err.message : err);
  process.exit(1);
});

