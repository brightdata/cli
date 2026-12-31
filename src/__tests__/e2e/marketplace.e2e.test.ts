import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, it, expect} from 'vitest';
import {setup_e2e} from './harness';

// Shapes and content types mirror api.brightdata.com responses captured on
// 2026-12-29.
const DATASET = 'gd_l1vijqt9jfj7olije';
const SNAP = 'snap_e2e';
const FILTER = '{"name":"country_code","operator":"=","value":"DE"}';
const CATALOG = [
    {id: DATASET, name: 'Crunchbase companies information', size: 2300000},
    {id: 'gd_lfqkr8wm13ixtbd8f5', name: 'Zillow properties'},
];
const RECORDS = [{name: 'Wipemart', country_code: 'DE'}];
const CREATE = 'POST /datasets/filter';
const STATUS = `GET /datasets/snapshots/${SNAP}`;
const DOWNLOAD = `GET /datasets/snapshots/${SNAP}/download`;
const READY = {body: {id: SNAP, status: 'ready', dataset_size: 1, cost: 0}};
const BUILDING = {body: {id: SNAP, status: 'building', cost: 0}};
const NO_MATCH = {body: {id: SNAP, status: 'failed',
    warning_code: 'no_records_found'}};
const run_filter = ['marketplace', 'filter', '--dataset-id', DATASET,
    '--filter', FILTER, '--records-limit', '5'];

describe('e2e: marketplace (real CLI vs fake API)', ()=>{
    const e2e = setup_e2e();
    const {api} = e2e;

    it('list --search: JSON on stdout when piped, [] when none match',
        async()=>{
        api.set({'GET /datasets/list': {body: CATALOG}});
        const hit = await e2e.run('marketplace', 'list', '--search', 'zillow');
        expect(JSON.parse(hit.stdout)).toEqual([CATALOG[1]]);
        const miss = await e2e.run('marketplace', 'list', '--search', 'nope');
        expect(miss.code).toBe(0);
        expect(JSON.parse(miss.stdout)).toEqual([]);
    });

    it('fields: metadata as JSON', async()=>{
        const meta = {id: DATASET, fields: {name: {type: 'text'}}};
        api.set({[`GET /datasets/${DATASET}/metadata`]: {body: meta}});
        const res = await e2e.run('marketplace', 'fields',
            'crunchbase_companies');
        expect(JSON.parse(res.stdout)).toEqual(meta);
    });

    it('filter: waits, then prints only the records on stdout', async()=>{
        api.set({[CREATE]: {body: {snapshot_id: SNAP}},
            [STATUS]: [BUILDING, READY], [DOWNLOAD]: {body: RECORDS}});
        const res = await e2e.run(...run_filter);
        expect(res.code).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual(RECORDS);
        expect(JSON.parse(api.called('POST', '/datasets/filter')[0].body))
            .toEqual({dataset_id: DATASET, filter: JSON.parse(FILTER),
                records_limit: 5});
        expect(res.stderr).toContain(`download ${SNAP} --wait`);
    });

    it('filter: a server error is not retried, so it cannot bill twice',
        async()=>{
        api.set({[CREATE]: {status: 502, type: 'text/plain', body: 'bad'}});
        const res = await e2e.run(...run_filter);
        expect(res.code).toBe(1);
        expect(api.called('POST', '/datasets/filter')).toHaveLength(1);
    });

    it('filter: no --records-limit, exit 1 before any request', async()=>{
        api.set({});
        const res = await e2e.run(...run_filter.slice(0, -2));
        expect(res.code).toBe(1);
        expect(res.stderr).toContain('--records-limit is required');
        expect(api.calls).toHaveLength(0);
    });

    it('filter --async: snapshot ID as JSON on stdout', async()=>{
        api.set({[CREATE]: {body: {snapshot_id: SNAP}}});
        const res = await e2e.run(...run_filter, '--async');
        expect(JSON.parse(res.stdout)).toEqual({snapshot_id: SNAP});
        expect(api.calls).toHaveLength(1);
    });

    it('filter: no match is [] and exit 0', async()=>{
        api.set({[CREATE]: {body: {snapshot_id: SNAP}}, [STATUS]: NO_MATCH});
        const res = await e2e.run(...run_filter);
        expect(res.code).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual([]);
        expect(res.stderr).toContain('matched no records');
    });

    it('download: exit 3 while building, without --wait', async()=>{
        api.set({[STATUS]: BUILDING});
        const res = await e2e.run('marketplace', 'download', SNAP);
        expect(res.code).toBe(3);
        expect(res.stdout).toBe('');
    });

    it('download: a file still being prepared (202) is not data', async()=>{
        const preparing = {status: 202, body: {status: 'building'}};
        api.set({[STATUS]: READY, [DOWNLOAD]: preparing});
        const res = await e2e.run('marketplace', 'download', SNAP);
        expect(res.code).toBe(3);
        expect(res.stdout).toBe('');
        api.set({[STATUS]: READY, [DOWNLOAD]: [preparing, {body: RECORDS}]});
        const waited = await e2e.run('marketplace', 'download', SNAP,
            '--wait');
        expect(waited.code).toBe(0);
        expect(JSON.parse(waited.stdout)).toEqual(RECORDS);
    }, 20_000);

    it('download --format csv: formula cells are neutralized', async()=>{
        api.set({[STATUS]: READY, [DOWNLOAD]: {type: 'text/csv; charset=utf-8',
            body: '"name","n"\n"=HYPERLINK(1)","5"\n'}});
        const file = join(e2e.home, 'out.csv');
        const res = await e2e.run('marketplace', 'download', SNAP,
            '--format', 'csv', '-o', file);
        expect(res.code).toBe(0);
        expect(readFileSync(file, 'utf8')).toBe('name,n\n\'=HYPERLINK(1),5\n');
    });

    it('download --format jsonl: bytes as sent', async()=>{
        const body = '{"a":1}\n{"a":2}';
        api.set({[STATUS]: READY, [DOWNLOAD]: {
            type: 'application/jsonl; charset=utf-8', body}});
        const res = await e2e.run('marketplace', 'download', SNAP,
            '--format', 'jsonl');
        expect(res.stdout).toBe(`${body}\n`);
    });

    it('download: a failed query exits 1 with the API reason', async()=>{
        api.set({[STATUS]: {body: {id: SNAP, status: 'failed',
            error: 'Build snapshot timeout'}}});
        const res = await e2e.run('marketplace', 'download', SNAP);
        expect(res.code).toBe(1);
        expect(res.stderr).toContain('Build snapshot timeout');
    });
});
