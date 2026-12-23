import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import './helpers';
import { captureEnv, fetchApp, loginAs, WEB } from './auth-helpers';
import type { Env } from '../src/env';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 1, 2, 3, 4, 5]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const EXE = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 3, 0, 0, 0, 4, 0, 0, 0]);

async function reset() {
  for (const t of ['documents', 'applications', 'audit_logs', 'rounds', 'programs']) await env.DB.prepare(`DELETE FROM ${t}`).run();
  for (const o of (await env.FILES.list()).objects) await env.FILES.delete(o.key);
  await env.DB.prepare(`INSERT INTO programs (id,faculty,name,fee_satang,seats,active) VALUES ('prog-cs','f','n',50000,10,1)`).run();
  await env.DB.prepare(
    `INSERT INTO rounds (id,name,opens_at,closes_at,announce_at,confirm_deadline,phase) VALUES ('r1','r','2026-01-01','2026-02-01','2026-03-01','2026-04-01','OPEN')`,
  ).run();
}

async function mkApp(e: Env, cookie: string): Promise<string> {
  const res = await fetchApp(e, '/api/applications', {
    method: 'POST',
    headers: { cookie, origin: WEB, 'content-type': 'application/json' },
    body: JSON.stringify({ firstName: 'a', lastName: 'b', nationalId: '1101700230708', phone: '0812345678', programId: 'prog-cs' }),
  });
  return ((await res.json()) as Json).id;
}

function put(e: Env, cookie: string, id: string, kind: string, body: Uint8Array, opts: { type?: string; length?: string | null; stream?: boolean } = {}) {
  const headers: Record<string, string> = { cookie, origin: WEB, 'content-type': opts.type ?? 'application/octet-stream' };
  if (opts.length !== null) headers['content-length'] = opts.length ?? String(body.length);
  if (opts.stream) {
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(body); c.close(); } });
    // @ts-expect-error duplex is required for stream bodies
    return fetchApp(e, `/api/applications/${id}/documents/${kind}`, { method: 'PUT', headers, body: stream, duplex: 'half' });
  }
  return fetchApp(e, `/api/applications/${id}/documents/${kind}`, { method: 'PUT', headers, body });
}

describe('documents', () => {
  beforeEach(reset);

  it('uploads a PDF as TRANSCRIPT, stores under applications/{id}/{uuid}, audits, and downloads it', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    const id = await mkApp(e, cookie);
    const res = await put(e, cookie, id, 'TRANSCRIPT', PDF);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: 'TRANSCRIPT', mime: 'application/pdf', size: PDF.length });
    const objs = (await env.FILES.list()).objects;
    expect(objs).toHaveLength(1);
    expect(objs[0]!.key).toMatch(new RegExp(`^applications/${id}/[0-9a-f-]{36}$`));
    const audit = await env.DB.prepare(`SELECT after FROM audit_logs WHERE action='DOCUMENT_UPLOADED'`).first<Json>();
    expect(JSON.parse(audit!.after)).toEqual({ kind: 'TRANSCRIPT', mime: 'application/pdf', size: PDF.length });
    const dl = await fetchApp(e, `/api/applications/${id}/documents/TRANSCRIPT`, { headers: { cookie } });
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-type')).toBe('application/pdf');
    expect(dl.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(PDF);
    const mine = (await (await fetchApp(e, '/api/applications/mine', { headers: { cookie } })).json()) as Json;
    expect(mine.documents).toEqual([{ kind: 'TRANSCRIPT', mime: 'application/pdf', size: PDF.length }]);
  });

  it('accepts JPEG and PNG as PHOTO; replacing deletes the old object', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    const id = await mkApp(e, cookie);
    expect((await put(e, cookie, id, 'PHOTO', JPG)).status).toBe(200);
    const first = (await env.FILES.list()).objects[0]!.key;
    const res = await put(e, cookie, id, 'PHOTO', PNG);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Json).mime).toBe('image/png');
    const objs = (await env.FILES.list()).objects;
    expect(objs).toHaveLength(1);
    expect(objs[0]!.key).not.toBe(first);
  });

  it('exe renamed .pdf → 415 and nothing in R2', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    const id = await mkApp(e, cookie);
    const res = await put(e, cookie, id, 'TRANSCRIPT', EXE, { type: 'application/pdf' });
    expect(res.status).toBe(415);
    expect(((await res.json()) as Json).error.code).toBe('UNSUPPORTED_TYPE');
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });

  it('PDF as PHOTO → 415; unknown kind → 404', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    const id = await mkApp(e, cookie);
    expect((await put(e, cookie, id, 'PHOTO', PDF)).status).toBe(415);
    expect((await put(e, cookie, id, 'OTHER', PDF)).status).toBe(404);
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });

  it('6 MB → 413 FILE_TOO_LARGE; missing Content-Length → 413; nothing in R2', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    const id = await mkApp(e, cookie);
    const big = new Uint8Array(6 * 1024 * 1024);
    big.set(PDF);
    const res = await put(e, cookie, id, 'TRANSCRIPT', big);
    expect(res.status).toBe(413);
    expect(((await res.json()) as Json).error.code).toBe('FILE_TOO_LARGE');
    const headers = { cookie, origin: WEB };
    const noLen = await fetchApp(e, `/api/applications/${id}/documents/TRANSCRIPT`, {
      method: 'PUT',
      headers,
      body: new ReadableStream({ start(c) { c.enqueue(PDF); c.close(); } }),
      // @ts-expect-error duplex is required for stream bodies
      duplex: 'half',
    });
    expect(noLen.status).toBe(413);
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });

  it('body longer or shorter than declared Content-Length is rejected and leaves no document or object', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    const id = await mkApp(e, cookie);
    for (const delta of [-5, 5]) {
      const res = await put(e, cookie, id, 'TRANSCRIPT', PDF, { length: String(PDF.length + delta), stream: true });
      expect(res.status).toBe(400);
      expect(((await res.json()) as Json).error.code).toBe('UPLOAD_FAILED');
    }
    expect((await env.FILES.list()).objects).toHaveLength(0);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM documents').first<Json>();
    expect(n!.n).toBe(0);
  });

  it('body that errors while sniffing → 400 UPLOAD_FAILED (not 500), no object', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    const id = await mkApp(e, cookie);
    const body = new ReadableStream<Uint8Array>({ pull(c) { c.error(new Error('boom')); } });
    const res = await fetchApp(e, `/api/applications/${id}/documents/TRANSCRIPT`, {
      method: 'PUT', headers: { cookie, origin: WEB, 'content-length': '100' }, body,
      // @ts-expect-error duplex is required for stream bodies
      duplex: 'half',
    });
    expect(res.status).toBe(400);
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });

  it('application submitted while the body is streaming → 409 NOT_EDITABLE, no new object, old doc untouched', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    const id = await mkApp(e, cookie);
    expect((await put(e, cookie, id, 'TRANSCRIPT', PDF)).status).toBe(200);
    const before = (await env.FILES.list()).objects.map((o) => o.key);
    const rest = new Uint8Array([9, 9, 9, 9]);
    let step = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (step++ === 0) return c.enqueue(PDF);
        // The status flips after the head was sniffed, before the DB upsert.
        await env.DB.prepare(`UPDATE applications SET status='PENDING_PAYMENT' WHERE id=?`).bind(id).run();
        c.enqueue(rest);
        c.close();
      },
    });
    const res = await fetchApp(e, `/api/applications/${id}/documents/TRANSCRIPT`, {
      method: 'PUT',
      headers: { cookie, origin: WEB, 'content-length': String(PDF.length + rest.length) },
      body,
      // @ts-expect-error duplex is required for stream bodies
      duplex: 'half',
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Json).error.code).toBe('NOT_EDITABLE');
    expect((await env.FILES.list()).objects.map((o) => o.key)).toEqual(before);
    const d = await env.DB.prepare('SELECT r2_key FROM documents WHERE application_id=?').bind(id).first<Json>();
    expect(d!.r2_key).toBe(before[0]);
  });

  it("another applicant's application → 404; after submit → 409 NOT_EDITABLE", async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const b = await loginAs(e, sent);
    const id = await mkApp(e, a.cookie);
    expect((await put(e, b.cookie, id, 'TRANSCRIPT', PDF)).status).toBe(404);
    await env.DB.prepare(`UPDATE applications SET status='PENDING_PAYMENT' WHERE id=?`).bind(id).run();
    const res = await put(e, a.cookie, id, 'TRANSCRIPT', PDF);
    expect(res.status).toBe(409);
    expect(((await res.json()) as Json).error.code).toBe('NOT_EDITABLE');
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });

  it('download missing document → 404', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const id = await mkApp(e, a.cookie);
    expect((await fetchApp(e, `/api/applications/${id}/documents/PHOTO`, { headers: { cookie: a.cookie } })).status).toBe(404);
  });
});
