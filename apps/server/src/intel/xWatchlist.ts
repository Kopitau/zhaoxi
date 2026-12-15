import { z } from "zod";

export class XLoginRequired extends Error {}

export function xFilter(target: string) {
  const value = target.trim();
  const list = /^list:(\d{1,22})$/u.exec(value)?.[1];
  if (list) return { path: "lists/" + list + "/tweets" };
  if (value.startsWith("query:")) {
    const query = value.slice(6).trim();
    if (query && query.length <= 512 && !/[\u0000-\u001f]/u.test(query))
      return { path: "tweets/search/recent", query };
    return null;
  }
  const names = value.split(/[\s,，]+/u).filter(Boolean);
  if (!names.length || names.length > 20 || !names.every((n) => /^@[a-z0-9_]{1,15}$/iu.test(n))) return null;
  return {
    path: "tweets/search/recent",
    query: "(" + [...new Set(names)].map((n) => "from:" + n.slice(1)).join(" OR ") + ") -is:retweet",
  };
}

const postSchema = z.object({
  id: z.string().regex(/^\d{1,22}$/u),
  text: z.string().trim().min(1),
  author_id: z.string().optional(),
  created_at: z.string().optional(),
  note_tweet: z.object({ text: z.string() }).optional(),
});
const authorSchema = z.object({ id: z.string(), username: z.string().regex(/^[a-z0-9_]{1,15}$/iu) });

// An API selection can never set the destination host. Bearer credentials
// stay out of feed targets, persisted preferences, model prompts and logs.
export async function recentPosts(
  target: string,
  maxItems: number,
  token: string | undefined,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
) {
  const filter = xFilter(target);
  if (!filter) throw Error("请提供 X 账号、列表编号或搜索词。");
  if (!token?.trim())
    throw new XLoginRequired("X 需要授权，请配置本机 ZHAOXI_X_BEARER_TOKEN，或改用可访问的 RSS。");
  const url = new URL("https://api.x.com/2/" + filter.path);
  if (filter.query) url.searchParams.set("query", filter.query);
  url.searchParams.set("max_results", String(Math.min(100, Math.max(10, maxItems))));
  url.searchParams.set("tweet.fields", "author_id,created_at,note_tweet");
  url.searchParams.set("expansions", "author_id");
  url.searchParams.set("user.fields", "username");
  const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
  const response = await fetcher(url.href, {
    signal: stop,
    redirect: "error",
    headers: { Authorization: "Bearer " + token.trim(), Accept: "application/json" },
  }).catch(() => {
    stop.throwIfAborted();
    throw Error("无法连接 X 官方接口。");
  });
  if (response.status === 401 || response.status === 403)
    throw new XLoginRequired("X 授权无效或权限不足，请检查官方 API 凭据或改用 RSS。");
  if (!response.ok) throw Error("X API HTTP " + response.status);
  const payload: unknown = await response.json().catch(() => null);
  const data = z
    .object({
      data: z.array(z.unknown()).optional(),
      meta: z.object({ result_count: z.number() }).optional(),
      includes: z.object({ users: z.array(z.unknown()).optional() }).optional(),
    })
    .safeParse(payload);
  if (!data.success || (!data.data.data && data.data.meta?.result_count !== 0))
    throw Error("X 未返回有效动态，请检查来源。");
  const authors = new Map<string, string>();
  for (const raw of data.data.includes?.users ?? []) {
    const author = authorSchema.safeParse(raw);
    if (author.success) authors.set(author.data.id, author.data.username);
  }
  const posts = [];
  for (const raw of data.data.data ?? []) {
    const post = postSchema.safeParse(raw);
    if (!post.success) continue;
    const text = (post.data.note_tweet?.text.trim() || post.data.text).slice(0, 8000);
    const name = authors.get(post.data.author_id ?? "");
    posts.push({
      title: text.replace(/\s+/gu, " ").slice(0, 200),
      rawExcerpt: text,
      author: name ? "@" + name : null,
      publishedAt: post.data.created_at ?? null,
      url: "https://x.com/" + (name ?? "i") + "/status/" + post.data.id,
    });
  }
  if (!posts.length && data.data.meta?.result_count !== 0) throw Error("X 动态格式已变化，请检查来源。");
  return posts;
}
