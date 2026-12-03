/**
 * Money travels as text so no amount ever becomes a JS float (CLAUDE.md §5):
 * a bigint is sent as "$bigint:12000" and turned back into 12000n on the other side.
 * The apps use the same two functions (lib/api/http.ts).
 */
const PREFIX = '$bigint:';
const BIG = /^\$bigint:-?\d+$/;

export const replacer = (_key: string, value: unknown) => (typeof value === 'bigint' ? `${PREFIX}${value}` : value);
export const reviver = (_key: string, value: unknown) => (typeof value === 'string' && BIG.test(value) ? BigInt(value.slice(PREFIX.length)) : value);
