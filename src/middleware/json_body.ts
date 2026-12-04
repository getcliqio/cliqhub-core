/**
 * JSON request bodies, for every route except the ones whose body is a raw file stream.
 *
 * `POST /v1/artifacts/upload` streams the file itself (its `Content-Type` is the file's). A `.json` file arrives as
 * `application/json`, and a global `express.json()` read that body first: the controller then spooled 0 bytes and
 * answered 400 "Body was 0 bytes, not the declared N" (Hug attachments such as plan.json failed; plan.md didn't).
 */

import express from 'express';
import type { RequestHandler } from 'express';

/** Routes whose body is a raw stream, never parsed. */
export const RAW_BODY_PATHS: ReadonlySet<string> = new Set(['/v1/artifacts/upload']);

/**
 * `express.json()` that leaves {@link RAW_BODY_PATHS} unread.
 *
 * @param limit - Largest JSON body accepted.
 */
export function json_body(limit = '15mb'): RequestHandler {
    const parse = express.json({ limit });
    return (req, res, next) => (RAW_BODY_PATHS.has(req.path) ? next() : parse(req, res, next));
}
