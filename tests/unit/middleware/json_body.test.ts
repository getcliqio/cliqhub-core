/**
 * json_body: JSON bodies are parsed everywhere except a raw file upload, where a .json file is the file itself.
 * Called directly on a request-shaped stream (no listening server).
 */

import { PassThrough } from 'node:stream';

import type { Request, Response } from 'express';
import { describe, expect, it } from 'vitest';

import { json_body } from '../../../src/middleware/json_body.js';

/** A POST to `path` carrying `body` as application/json. */
function json_request(path: string, body: string): Request & PassThrough {
    const req = new PassThrough() as unknown as Request & PassThrough;
    Object.assign(req, {
        method: 'POST',
        url: path,
        path,
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
    });
    req.end(body);
    return req;
}

/** Runs the middleware; resolves with what `next` got. */
function run(req: Request): Promise<unknown> {
    return new Promise((resolve) => json_body('1mb')(req, {} as Response, (err?: unknown) => resolve(err)));
}

/** The bytes still unread on the request stream. */
async function rest_of(req: PassThrough): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
}

describe('json_body', () => {
    it('leaves a .json file sent to artifacts/upload unread, so the upload gets every byte', async () => {
        const file = JSON.stringify({ plan: ['a', 'b'] }, null, 2);
        const req = json_request('/v1/artifacts/upload', file);
        expect(await run(req)).toBeUndefined();
        expect(req.body).toBeUndefined();
        expect(await rest_of(req)).toBe(file);
    });

    it('also passes a file that is not valid JSON through to the upload', async () => {
        const req = json_request('/v1/artifacts/upload', '{ not json');
        expect(await run(req)).toBeUndefined();
        expect(await rest_of(req)).toBe('{ not json');
    });

    it('parses JSON bodies on every other route', async () => {
        const req = json_request('/v1/runs/create', '{"team_id":"t"}');
        expect(await run(req)).toBeUndefined();
        expect(req.body).toEqual({ team_id: 't' });
    });
});
