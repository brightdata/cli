import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, it, expect} from 'vitest';
import {setup_e2e} from './harness';

const ZONE = 'unlocker_e2e';
const PAGE = 'https://example.com/';
const PAGE_MD = 'Example Domain\n\nThis domain is for use in documentation '
    +'examples.';
const VERSION = JSON.parse(readFileSync(join(__dirname, '../../..',
    'package.json'), 'utf8')).version;

// Shapes and content types mirror api.brightdata.com responses captured on
// 2026-10-25. The sandbox config sets no default zones on purpose.
const SERP = {
    general: {search_engine: 'google', query: 'bright data cli'},
    organic: [{rank: 1, title: 'CLI - Bright Data Docs',
        link: 'https://docs.brightdata.com/products/cli/overview',
        description: 'Use the Bright Data CLI to scrape sites.'}],
};
// Shape of the Bright Data web search API response.
const WEB_URL = 'https://docs.brightdata.com/cli';
const WEB = {req_id: 'r1', meta: {matched: 1, offset: 0, limit: 100},
    documents: [{bright_id: 'x', snippet: 'Use the CLI.',
        data: {title: 'CLI', url: WEB_URL, domain: 'docs.brightdata.com'}}]};
const request_body = (calls: {body: string}[])=>JSON.parse(calls[0].body);

describe('e2e: other commands (real CLI vs fake API)', ()=>{
    const e2e = setup_e2e();
    const {api} = e2e;

    describe('scrape', ()=>{
        it('markdown by default, page text on stdout, exit 0', async()=>{
            api.set({'POST /request': {type: 'text/html; charset=utf-8',
                body: PAGE_MD}});
            const res = await e2e.run('scrape', PAGE, '--zone', ZONE);
            expect(res.code).toBe(0);
            expect(res.stdout).toContain('Example Domain');
            expect(request_body(api.called('POST', '/request'))).toEqual({
                zone: ZONE, url: PAGE, format: 'raw',
                data_format: 'markdown'});
        });

        it('--format json returns the response envelope', async()=>{
            const envelope = {status_code: 200, headers: {}, body: '<html/>'};
            api.set({'POST /request': {body: envelope}});
            const res = await e2e.run('scrape', PAGE, '--zone', ZONE,
                '--format', 'json');
            expect(res.code).toBe(0);
            expect(JSON.parse(res.stdout)).toEqual(envelope);
            expect(request_body(api.called('POST', '/request')).format)
                .toBe('json');
        });

        it('zone from BRIGHTDATA_UNLOCKER_ZONE', async()=>{
            api.set({'POST /request': {type: 'text/html', body: PAGE_MD}});
            const res = await e2e.run_env(
                {BRIGHTDATA_UNLOCKER_ZONE: 'env_zone'}, 'scrape', PAGE);
            expect(res.code).toBe(0);
            expect(request_body(api.called('POST', '/request')).zone)
                .toBe('env_zone');
        });

        it('unknown zone: exit 1, API message on stderr', async()=>{
            api.set({'POST /request': {status: 400, type: 'text/plain',
                body: 'zone "nope" not found'}});
            const res = await e2e.run('scrape', PAGE, '--zone', 'nope');
            expect(res.code).toBe(1);
            expect(res.stderr).toContain('zone "nope" not found');
        });

        it('no zone configured: exit 1 before any request', async()=>{
            api.set({});
            const res = await e2e.run('scrape', PAGE);
            expect(res.code).toBe(1);
            expect(res.stderr).toContain('No Web Unlocker zone');
            expect(api.calls).toHaveLength(0);
        });
    });

    describe('search', ()=>{
        it('search-engine google --json: parsed SERP, brd_json requested',
            async()=>{
            api.set({'POST /request': {body: SERP}});
            const res = await e2e.run('search-engine', 'bright data cli',
                '--zone', 'serp_e2e', '--json');
            expect(res.code).toBe(0);
            expect(JSON.parse(res.stdout)).toEqual(SERP);
            const body = request_body(api.called('POST', '/request'));
            expect(body.zone).toBe('serp_e2e');
            const url = new URL(body.url);
            expect(url.host).toBe('www.google.com');
            expect(url.searchParams.get('q')).toBe('bright data cli');
            expect(url.searchParams.get('brd_json')).toBe('1');
        });

        it('search-engine -o file.md writes a markdown summary', async()=>{
            api.set({'POST /request': {body: SERP}});
            const out = join(e2e.home, 'serp.md');
            const res = await e2e.run('search-engine', 'bright data cli',
                '--zone', 'serp_e2e', '-o', out);
            expect(res.code).toBe(0);
            const md = readFileSync(out, 'utf8');
            expect(md).toContain('CLI - Bright Data Docs');
            expect(md).toContain(SERP.organic[0].link);
        });

        it('search with a SERP flag: exit 1, no request, names '
            +'search-engine', async()=>{
            api.set({});
            const res = await e2e.run('search', 'bright data cli', '--zone',
                'serp_e2e', '--json');
            expect(res.code).toBe(1);
            expect(res.stderr).toContain('brightdata search-engine '
                +'"bright data cli" --json --zone serp_e2e');
            expect(api.called('POST', '/request')).toHaveLength(0);
            expect(api.called('POST', '/search/web')).toHaveLength(0);
        });

        it('no SERP flag: Bright Data web search, notice on stderr',
            async()=>{
            api.set({'POST /search/web': {body: WEB}});
            const res = await e2e.run('search', 'bright data cli', '--json');
            expect(res.code).toBe(0);
            expect(JSON.parse(res.stdout).organic.map(
                (r: {link: string})=>r.link)).toEqual([WEB_URL]);
            expect(res.stderr).toContain('Bright Data web search');
            expect(request_body(api.called('POST', '/search/web')))
                .toMatchObject({mode: 'ludicrous', limit: 100});
            expect(api.called('POST', '/request')).toHaveLength(0);
        });

        it('web 400: API message on stderr, exit 1, no retry', async()=>{
            api.set({'POST /search/web': {status: 400, body: {error:
                'body: "limit" must be less than or equal to 100'}}});
            const res = await e2e.run('search', 'q', '--limit', '500');
            expect(res.code).toBe(1);
            expect(res.stderr).toContain('less than or equal to 100');
            expect(api.called('POST', '/search/web')).toHaveLength(1);
        });

        it('company 500: one request, no retry, hint', async()=>{
            api.set({'POST /search/company': {status: 500, body: {error:
                'search backend request failed'}}});
            const res = await e2e.run('search', 'acme', '--category',
                'company', '--offset', '100');
            expect(res.code).toBe(1);
            expect(res.stderr).toContain('--mode ludicrous');
            expect(api.called('POST', '/search/company')).toHaveLength(1);
        });

        it('web 500 and 504: one request, web hints', async()=>{
            api.set({'POST /search/web': {status: 500, body: {error:
                'search backend request failed'}}});
            let res = await e2e.run('search', 'q', '--domains', 'a.com,b.com');
            expect(res.stderr).toContain('use fewer filters');
            expect(res.stderr).not.toContain('--mode');
            api.set({'POST /search/web': {status: 504, body: {error:
                'search backend timed out'}}});
            res = await e2e.run('search', 'q');
            expect(res.code).toBe(1);
            expect(res.stderr).toContain('Search timed out.');
            expect(api.called('POST', '/search/web')).toHaveLength(1);
        });

        it('-o x.xlsx: exit 1 before any request', async()=>{
            api.set({});
            for (const cmd of ['search', 'search-engine'])
            {
                const res = await e2e.run(cmd, 'pizza', '-o', 'p.xlsx');
                expect(res.code).toBe(1);
                expect(res.stderr).toContain('XLSX output is not supported');
            }
            expect(api.calls).toHaveLength(0);
        });

        it('-o into a missing folder creates it', async()=>{
            api.set({'POST /search/web': {body: WEB}});
            const out = join(e2e.home, 'new', 'dir', 'web.md');
            const res = await e2e.run('search', 'q', '-o', out);
            expect(res.code).toBe(0);
            expect(readFileSync(out, 'utf8')).toContain(WEB_URL);
        });

        it('piped table keeps whole URLs', async()=>{
            const long = 'https://docs.brightdata.com/'+'a'.repeat(80);
            api.set({'POST /search/web': {body: {...WEB, documents: [{
                ...WEB.documents[0], data: {title: 'T', url: long}}]}}});
            const res = await e2e.run('search', 'q');
            expect(res.code).toBe(0);
            expect(res.stdout).toContain(long);
        });

        it('search-engine -o x.json writes the SERP JSON', async()=>{
            api.set({'POST /request': {body: SERP}});
            const out = join(e2e.home, 'serp.json');
            const res = await e2e.run('search-engine', 'bright data cli',
                '--zone', 'serp_e2e', '-o', out);
            expect(res.code).toBe(0);
            expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(SERP);
        });

        it('company: table on stdout', async()=>{
            api.set({'POST /search/company': {body: {documents: [{data:
                {name: 'Acme', industry: 'Software'}}]}}});
            const res = await e2e.run('search', 'acme', '--category',
                'company');
            expect(res.code).toBe(0);
            expect(res.stdout).toContain('Acme');
        });
    });

    describe('account', ()=>{
        it('zones --json lists active zones', async()=>{
            const zones = [{name: 'serp', type: 'serp'},
                {name: 'residential', type: 'res_rotating'}];
            api.set({'GET /zone/get_active_zones': {body: zones}});
            const res = await e2e.run('zones', '--json');
            expect(res.code).toBe(0);
            expect(JSON.parse(res.stdout)).toEqual(zones);
        });

        it('budget --json shows the balance', async()=>{
            const balance = {balance: 40.92, credit: 0, prepayment: 0,
                pending_costs: 8.09};
            api.set({'GET /customer/balance': {body: balance}});
            const res = await e2e.run('budget', '--json');
            expect(res.code).toBe(0);
            expect(JSON.parse(res.stdout)).toEqual(balance);
        });
    });

    describe('cross-cutting', ()=>{
        it('sends the bearer key and a versioned User-Agent', async()=>{
            api.set({'GET /zone/get_active_zones': {body: []}});
            await e2e.run('zones', '--json');
            const [call] = api.called('GET', '/zone/get_active_zones');
            expect(call.headers.authorization).toBe('Bearer test-key');
            expect(call.headers['user-agent'])
                .toBe(`brightdata-cli/${VERSION}`);
        });

        it('401: exit 1 with the re-login hint', async()=>{
            api.set({'GET /zone/get_active_zones': {status: 401,
                type: 'text/plain', body: 'Unauthorized'}});
            const res = await e2e.run('zones', '--json');
            expect(res.code).toBe(1);
            expect(res.stderr).toContain('brightdata login');
        });

        it('transient 503 is retried, then succeeds', async()=>{
            api.set({'GET /customer/balance': [
                {status: 503, type: 'text/plain', body: 'busy'},
                {body: {balance: 1}}]});
            const res = await e2e.run('budget', '--json');
            expect(res.code).toBe(0);
            expect(api.called('GET', '/customer/balance')).toHaveLength(2);
        });

        it('no API key: exit 1 before any request', async()=>{
            api.set({});
            const res = await e2e.run_env({BRIGHTDATA_API_KEY: undefined},
                'zones', '--json');
            expect(res.code).toBe(1);
            expect(res.stderr).toContain('No API key found');
            expect(api.calls).toHaveLength(0);
        });

        it('--version prints the package version', async()=>{
            const res = await e2e.run('--version');
            expect(res.code).toBe(0);
            expect(res.stdout.trim()).toBe(VERSION);
        });

        it('unknown command exits non-zero', async()=>{
            const res = await e2e.run('no-such-command');
            expect(res.code).not.toBe(0);
        });
    });
});
