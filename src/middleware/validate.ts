import type { Request } from 'express';
import type { z } from 'zod';

/** Zod at the API edge (CLAUDE.md §6): every body and query is checked before a service runs. */
export const body = <T extends z.ZodType>(req: Request, schema: T): z.infer<T> => schema.parse(req.body ?? {});
export const query = <T extends z.ZodType>(req: Request, schema: T): z.infer<T> => schema.parse(req.query ?? {});

export const idempotencyKey = (req: Request) => req.get('idempotency-key') ?? undefined;
