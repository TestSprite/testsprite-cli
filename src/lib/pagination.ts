import type * as v from 'valibot';
import type { HttpClient } from './http.js';
import { ApiError, localValidationError } from './errors.js';

/**
 * Page shape returned by every list endpoint per
 * the CLI OpenAPI spec §components.schemas.ProjectList /
 * TestList / TestStepList.
 */
export interface Page<T> {
  items: T[];
  nextToken: string | null;
}

export interface PaginationFlags {
  /** Service page-size hint. Per OpenAPI: 1–100, default 25. */
  pageSize?: number;
  /** Opaque cursor from a previous response. */
  startingToken?: string;
  /** Client-side cap on total items returned across pages. */
  maxItems?: number;
}

const HARD_PAGE_SIZE_CAP = 100;
const DEFAULT_PAGE_SIZE = 25;
export const MAX_AUTO_PAGES = 1000;

/** A paging flag as typed, as a number; `validatePaginationFlags` then says whether it is in range. */
export function parsePagingNumber(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw ApiError.fromEnvelope({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request.',
        nextAction: `Flag \`--${flagName}\` is invalid: must be an integer.`,
        requestId: 'local',
        details: { field: flagName, reason: 'must be an integer' },
      },
    });
  }
  return n;
}

/**
 * Validates and normalizes pagination flags. Per the CLI OpenAPI spec
 * §components.parameters.PageSize the hard cap is 100. Values above the
 * cap are now rejected with exit 5 rather than silently clamped, giving
 * callers fast feedback that their flag value is out of range. Fractional,
 * sub-1, and NaN values also throw. `maxItems` is validated but not capped
 * (it is a client-side cursor, not a server parameter).
 */
export function validatePaginationFlags(flags: PaginationFlags): PaginationFlags {
  const out: PaginationFlags = { ...flags };
  if (out.pageSize !== undefined) {
    if (!Number.isFinite(out.pageSize) || !Number.isInteger(out.pageSize) || out.pageSize < 1) {
      throw localValidationError(
        'page-size',
        `must be a positive integer between 1 and ${HARD_PAGE_SIZE_CAP}`,
      );
    }
    if (out.pageSize > HARD_PAGE_SIZE_CAP) {
      throw localValidationError(
        'page-size',
        `must be between 1 and ${HARD_PAGE_SIZE_CAP} (got ${out.pageSize})`,
      );
    }
  }
  if (out.maxItems !== undefined) {
    if (!Number.isFinite(out.maxItems) || !Number.isInteger(out.maxItems) || out.maxItems < 1) {
      throw localValidationError('maxItems', 'must be a positive integer');
    }
  }
  return out;
}

export interface FetchPageArgs {
  pageSize: number;
  cursor: string | undefined;
}

export type FetchPage<T> = (args: FetchPageArgs) => Promise<Page<T>>;

/**
 * Calls `fetchPage` repeatedly, honoring `--max-items` and
 * `--starting-token`. Behavior matches AWS CLI auto-paging:
 *
 *   - If neither `pageSize` nor `maxItems` is set, follows pages until
 *     `nextToken` is null. Default service page size (25) is used.
 *   - If `pageSize` is set, uses it as the per-call hint.
 *   - If `maxItems` is set, stops once the total exceeds it.
 *   - The returned `nextToken` is whatever the server said on the
 *     last page consumed — not necessarily `null`. Callers that paged
 *     out via `--max-items` see a non-null token they can pass back
 *     in `--starting-token` to resume.
 */
export async function paginate<T>(
  fetchPage: FetchPage<T>,
  flags: PaginationFlags = {},
): Promise<Page<T>> {
  validatePaginationFlags(flags);

  const pageSize = flags.pageSize ?? DEFAULT_PAGE_SIZE;
  const maxItems = flags.maxItems;

  const items: T[] = [];
  let cursor: string | undefined = flags.startingToken;
  let lastNextToken: string | null = null;
  let pagesFetched = 0;
  const seenNextTokens = new Set<string>();
  if (cursor !== undefined) seenNextTokens.add(cursor);

  while (true) {
    const remaining = maxItems !== undefined ? maxItems - items.length : Infinity;
    if (remaining <= 0) break;
    if (pagesFetched >= MAX_AUTO_PAGES) {
      throw paginationSafetyError('max_pages_exceeded', {
        maxPages: MAX_AUTO_PAGES,
        lastCursor: cursor ?? null,
      });
    }

    const callPageSize = Number.isFinite(remaining) ? Math.min(pageSize, remaining) : pageSize;

    const page = await fetchPage({ pageSize: callPageSize, cursor });
    pagesFetched += 1;
    lastNextToken = page.nextToken;

    for (const item of page.items) {
      if (maxItems !== undefined && items.length >= maxItems) break;
      items.push(item);
    }

    if (page.nextToken === null) break;
    if (seenNextTokens.has(page.nextToken)) {
      throw paginationSafetyError('repeated_next_token', {
        cursor: page.nextToken,
        pagesFetched,
      });
    }
    seenNextTokens.add(page.nextToken);
    cursor = page.nextToken;
  }

  return { items, nextToken: lastNextToken };
}

function paginationSafetyError(reason: string, details: Record<string, unknown>): ApiError {
  return ApiError.fromEnvelope({
    code: 'UNAVAILABLE',
    message: 'Pagination did not make progress safely.',
    nextAction:
      'Retry later. If the problem continues, contact TestSprite support with the cursor details.',
    requestId: 'local',
    details: { reason, ...details },
  });
}

/**
 * Drop-in helper for commands that take a single page and surface
 * the cursor verbatim (no auto-follow). Used when the caller passed
 * an explicit `--page-size` and didn't ask for `--max-items`.
 */
export async function fetchSinglePage<T>(
  client: HttpClient,
  path: string,
  pageSize: number,
  cursor: string | undefined,
  extraQuery: Record<string, string | number | boolean | undefined> = {},
  schema?: v.GenericSchema<unknown, Page<T>>,
): Promise<Page<T>> {
  return client.get<Page<T>>(path, {
    query: { ...extraQuery, pageSize, cursor },
    ...(schema !== undefined ? { schema } : {}),
  });
}
