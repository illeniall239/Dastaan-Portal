// PostgREST returns at most 1000 rows per request, so read every page.
// The query must have a stable order (e.g. .order("id")) for paging to be reliable.
export async function fetchAll<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>): Promise<T[]> {
  const size = 1000;
  const out: T[] = [];
  for (let from = 0; ; from += size) {
    const { data, error } = await page(from, from + size - 1);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < size) return out;
  }
}

// A long .in() id list overflows the request URL (~375 uuids fails), so read the ids in chunks.
// Each chunk is paged with fetchAll; `page` gets the chunk plus the range and must keep a stable order.
export async function fetchIn<T>(ids: string[], page: (chunk: string[], from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>, size = 200): Promise<T[]> {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size));
  return (await Promise.all(chunks.map((chunk) => fetchAll<T>((from, to) => page(chunk, from, to))))).flat();
}
