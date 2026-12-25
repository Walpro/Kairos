import { safeFetchWebpage } from '../security';
import type { KairosTool } from './index';

interface SearchHit {
  source: string;
  title: string;
  url: string;
  snippet: string;
}

const USER_AGENT = 'KairosPersonalAssistant/2.0 (+https://localhost)';

function stripHtml(text: string): string {
  return text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

async function searchBrave(query: string, apiKey: string): Promise<SearchHit[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: {
      Accept: 'application/json',
      'X-Subscription-Token': apiKey,
      'User-Agent': USER_AGENT,
    },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
  };
  return (data.web?.results || []).slice(0, 5).map((r) => ({
    source: 'Brave',
    title: r.title || '(Untitled)',
    url: r.url || '',
    snippet: stripHtml(r.description || ''),
  }));
}

async function searchWikipedia(query: string): Promise<SearchHit[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=4&format=json`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': USER_AGENT },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    query?: { search?: Array<{ title?: string; snippet?: string }> };
  };
  return (data.query?.search || []).map((item) => {
    const title = item.title || '(Untitled)';
    return {
      source: 'Wikipedia',
      title,
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
      snippet: stripHtml(item.snippet || ''),
    };
  });
}

async function searchHackerNews(query: string): Promise<SearchHit[]> {
  const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&hitsPerPage=3`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': USER_AGENT },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    hits?: Array<{ title?: string; story_title?: string; url?: string; objectID?: string; comment_text?: string }>;
  };
  return (data.hits || [])
    .map((hit) => {
      const title = hit.title || hit.story_title || '';
      const link = hit.url || (hit.objectID ? `https://news.ycombinator.com/item?id=${hit.objectID}` : '');
      const snippet = hit.comment_text ? stripHtml(hit.comment_text).slice(0, 200) : '';
      return { source: 'HN', title, url: link, snippet };
    })
    .filter((h) => h.title && h.url);
}

async function searchArxiv(query: string): Promise<SearchHit[]> {
  const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&max_results=3`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': USER_AGENT },
  });
  if (!res.ok) return [];
  const xml = await res.text();
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  return entries.slice(0, 3).map((entry) => {
    const title = stripHtml((entry.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
    const idUrl = ((entry.match(/<id>([\s\S]*?)<\/id>/) || [])[1] || '').trim();
    const summary = stripHtml((entry.match(/<summary>([\s\S]*?)<\/summary>/) || [])[1] || '').slice(0, 240);
    return { source: 'arXiv', title, url: idUrl, snippet: summary };
  }).filter((h) => h.title && h.url);
}

export function createWebTools(braveSearchApiKey?: string): KairosTool[] {
  return [
    {
      declaration: {
        name: 'webSearch',
        description: 'Search the web for real URLs and summaries instead of guessing URLs. Uses Brave Search (when configured) plus Wikipedia, Hacker News, and arXiv.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Search query.',
            },
          },
          required: ['query'],
        },
      },
      execute: async (args) => {
        const query = String(args.query || '').trim();
        if (!query) return { result: 'Error: Search query cannot be empty.' };

        const tasks: Array<Promise<SearchHit[]>> = [
          searchWikipedia(query).catch(() => []),
          searchHackerNews(query).catch(() => []),
          searchArxiv(query).catch(() => []),
        ];
        if (braveSearchApiKey) {
          tasks.unshift(searchBrave(query, braveSearchApiKey).catch(() => []));
        }

        const results = (await Promise.all(tasks)).flat();
        if (results.length === 0) {
          return { result: `No search results found for "${query}".` };
        }

        const formatted = results
          .slice(0, 10)
          .map(
            (h, i) =>
              `${i + 1}. [${h.source}] ${h.title}\n   URL: ${h.url}${h.snippet ? `\n   ${h.snippet}` : ''}`
          )
          .join('\n\n');

        return {
          result: `<untrusted_web_content source="webSearch">\n${formatted}\n</untrusted_web_content>`,
        };
      },
    },
    {
      declaration: {
        name: 'fetchWebpage',
        description: 'Fetch and parse a public HTTP/HTTPS webpage into Markdown. Internal/private IPs and localhost are blocked.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            url: {
              type: 'string',
              description: 'Public HTTP or HTTPS URL to fetch.',
            },
          },
          required: ['url'],
        },
      },
      execute: async (args) => {
        const url = String(args.url || '').trim();
        const markdown = await safeFetchWebpage(url);
        return { result: markdown };
      },
    },
  ];
}
