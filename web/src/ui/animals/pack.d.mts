export function createPortraitLoader(
  url: string,
  fetcher?: typeof fetch,
  expectedSha256?: string,
): (index: number) => Promise<string>;
