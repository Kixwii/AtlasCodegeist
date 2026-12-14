import api, { route } from '@forge/api';

const MAX_BODY_CHARS = 12000; // keeps the agent's input (and cost) bounded

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Jira descriptions are Atlassian Document Format (ADF); flatten to plain text
const adfToText = (node) => {
  if (!node) return '';
  if (node.type === 'text') return node.text ?? '';
  const inner = (node.content ?? []).map(adfToText).join('');
  return ['paragraph', 'heading', 'listItem', 'codeBlock'].includes(node.type)
    ? inner + '\n'
    : inner;
};

// Confluence storage format (XHTML) to plain text, keeping headings and list items
const storageToText = (html = '') =>
  html
    .replace(/<h([1-6])[^>]*>/gi, (_, n) => '\n' + '#'.repeat(Number(n)) + ' ')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|h[1-6]|li|tr|div)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();

// Lines removed from and added to a page between two versions
const diffLines = (before, after) => {
  const lines = (t) => t.split('\n').map((l) => l.trim()).filter(Boolean);
  const b = lines(before);
  const a = lines(after);
  const bs = new Set(b);
  const as = new Set(a);
  return {
    removed: b.filter((l) => !as.has(l)),
    added: a.filter((l) => !bs.has(l)),
  };
};

// Page ID from a Jira remote link that points at a Confluence page
const pageIdFromLink = (link) =>
  (link.globalId ?? '').match(/pageId=(\d+)/)?.[1] ??
  (link.object?.url ?? '').match(/pageId=(\d+)/)?.[1] ??
  (link.object?.url ?? '').match(/\/pages\/(\d+)/)?.[1] ??
  null;

// ---------------------------------------------------------------------------
// Action: get-issues (project analysis for the Magellan agent)
// ---------------------------------------------------------------------------

export const getIssues = async (payload) => {
  const projectKey = payload?.context?.jira?.projectKey;
  const label = payload?.label || null;

  if (!projectKey) {
    return { error: 'No project key in context. Ask the user for one.' };
  }

  // Quote values so unusual characters cannot break the JQL
  const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
  const jql = label
    ? `project = ${q(projectKey)} AND labels = ${q(label)}`
    : `project = ${q(projectKey)}`;

  const response = await api.asApp().requestJira(
    route`/rest/api/3/search/jql?jql=${jql}&fields=key,summary,status,issuetype&maxResults=50`
  );

  if (!response.ok) {
    console.error(`Jira search failed: ${response.status} ${await response.text()}`);
    return { error: `Jira search failed with status ${response.status}` };
  }

  const data = await response.json();
  return (data.issues ?? []).map((issue) => ({
    key: issue.key,
    summary: issue.fields?.summary ?? '(no summary)',
    status: issue.fields?.status?.name,
    type: issue.fields?.issuetype?.name,
  }));
};

// ---------------------------------------------------------------------------
// Action: get-spec-context (spec drift check for the Ngei agent)
// ---------------------------------------------------------------------------

export const getSpecContext = async (payload) => {
  const issueKey = payload?.issueKey || payload?.context?.jira?.issueKey;
  if (!issueKey) {
    return { error: 'No issue key was provided. Ask the user which Jira issue to check.' };
  }

  // 1. The issue
  const issueRes = await api.asApp().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=summary,description,status,created,resolutiondate`
  );
  if (!issueRes.ok) {
    return { error: `Could not read ${issueKey} (status ${issueRes.status}).` };
  }
  const f = (await issueRes.json()).fields;
  const created = new Date(f.created);
  const resolved = f.resolutiondate ? new Date(f.resolutiondate) : null;

  // 2. Linked Confluence pages (remote issue links)
  const linksRes = await api.asApp().requestJira(
    route`/rest/api/3/issue/${issueKey}/remotelink`
  );
  if (!linksRes.ok) {
    const detail = await linksRes.text();
    console.error(`remotelink ${linksRes.status}: ${detail}`);
    return {
      error: `Could not read remote links on ${issueKey} (status ${linksRes.status}).`,
      detail,
    };
  }
  const links = await linksRes.json();
  const linkSummary = links.map((l) => ({
    application: l.application?.type,
    globalId: l.globalId,
    url: l.object?.url,
    title: l.object?.title,
  }));

  const pageIds = [...new Set(links.map(pageIdFromLink).filter(Boolean))];
  if (pageIds.length === 0) {
    return {
      issue: { key: issueKey, summary: f.summary },
      specs: [],
      diagnostics: { remoteLinkCount: links.length, links: linkSummary },
    };
  }

  // 3. Each page: body, version history, and what changed since the ticket was created
  const headers = { Accept: 'application/json' };
  const specs = [];
  for (const pageId of pageIds) {
    const [pageRes, verRes] = await Promise.all([
      api.asUser().requestConfluence(route`/wiki/api/v2/pages/${pageId}?body-format=storage`, { headers }),
      api.asUser().requestConfluence(route`/wiki/api/v2/pages/${pageId}/versions?limit=50`, { headers }),
    ]);

    if (!pageRes.ok) {
      specs.push({ pageId, error: `Could not read page: ${pageRes.status}` });
      continue;
    }

    const page = await pageRes.json();
    const versions = (verRes.ok ? ((await verRes.json()).results ?? []) : [])
      .sort((a, b) => a.number - b.number);
    const text = storageToText(page.body?.storage?.value);

    const sinceCreated = versions
      .filter((v) => new Date(v.createdAt) > created)
      .map((v) => ({ version: v.number, at: v.createdAt, message: v.message }));

    // The version that was current when the ticket was created
    const baseline = versions.filter((v) => new Date(v.createdAt) <= created).pop();
    let changes = null; // null means "could not determine"
    if (!baseline) {
      changes = { note: 'The page was created after the ticket.' };
    } else if (sinceCreated.length === 0) {
      changes = { removed: [], added: [] };
    } else {
      const oldRes = await api.asUser().requestConfluence(
        route`/wiki/api/v2/pages/${pageId}?version=${baseline.number}&body-format=storage`,
        { headers }
      );
      if (oldRes.ok) {
        const oldText = storageToText((await oldRes.json()).body?.storage?.value);
        if (oldText) changes = diffLines(oldText, text);
      } else {
        console.error(`Baseline fetch ${oldRes.status} for page ${pageId} v${baseline.number}`);
      }
    }

    specs.push({
      pageId,
      title: page.title,
      currentVersion: page.version?.number,
      lastEditedAt: page.version?.createdAt,
      editedAfterTicketCreated: sinceCreated.length > 0,
      editedAfterTicketResolved: resolved
        ? sinceCreated.some((v) => new Date(v.at) > resolved)
        : null,
      versionsSinceTicketCreated: sinceCreated,
      changesSinceTicketCreated: changes,
      truncated: text.length > MAX_BODY_CHARS,
      bodyText: text.slice(0, MAX_BODY_CHARS),
    });
  }

  return {
    issue: {
      key: issueKey,
      summary: f.summary,
      status: f.status?.name,
      created: created.toISOString(),
      resolved: resolved ? resolved.toISOString() : null,
      description: adfToText(f.description).trim(),
    },
    specs,
  };
};