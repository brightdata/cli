import {describe, it, expect, beforeEach, afterEach, vi} from 'vitest';

const mocks = vi.hoisted(()=>({
    post: vi.fn(),
    ensure_authenticated: vi.fn(),
    resolve: vi.fn(),
    stop: vi.fn(),
    start: vi.fn(),
    print: vi.fn(),
    print_table: vi.fn(),
    fail: vi.fn((msg: string)=>{ throw new Error(`fail:${msg}`); }),
    dim: vi.fn((msg: string)=>msg),
}));

vi.mock('../../utils/client', ()=>({post: mocks.post}));
vi.mock('../../utils/auth', ()=>({
    ensure_authenticated: mocks.ensure_authenticated,
}));
vi.mock('../../utils/config', ()=>({resolve: mocks.resolve}));
vi.mock('../../utils/spinner', ()=>({start: mocks.start}));
vi.mock('../../utils/output', ()=>({
    print: mocks.print,
    print_table: mocks.print_table,
    fail: mocks.fail,
    dim: mocks.dim,
}));

import {handle_bright_search, make_search_command, clean_domains}
    from '../../commands/search';

const WEB = {
    req_id: 'r1',
    meta: {matched: 2, offset: 0, limit: 100},
    documents: [
        {bright_id: 'a', snippet: 'Snippet A',
            data: {title: 'A', url: 'https://a.com/x', description: 'Desc A',
                domain: 'a.com', language: 'en'}},
        {bright_id: 'b', snippet: 'Snippet B',
            data: {title: 'B', url: 'https://b.com/y'}},
    ],
};
const sent = ()=>mocks.post.mock.calls[0];
const sent_body = ()=>sent()[2];
const run = (args: string[])=>
    make_search_command().parseAsync(args, {from: 'user'});

describe('commands/search', ()=>{
    let err: ReturnType<typeof vi.spyOn>;
    let log: ReturnType<typeof vi.spyOn>;
    let exit: ReturnType<typeof vi.spyOn>;

    beforeEach(()=>{
        vi.clearAllMocks();
        mocks.ensure_authenticated.mockReturnValue('api_key');
        mocks.resolve.mockReturnValue('cli_serp');
        mocks.start.mockReturnValue({stop: mocks.stop});
        mocks.post.mockResolvedValue(WEB);
        err = vi.spyOn(console, 'error').mockImplementation(()=>{});
        log = vi.spyOn(console, 'log').mockImplementation(()=>{});
        exit = vi.spyOn(process, 'exit')
            .mockImplementation((()=>undefined) as never);
    });

    afterEach(()=>{
        err.mockRestore();
        log.mockRestore();
        exit.mockRestore();
    });

    describe('routing', ()=>{
        it('no flags: web search, one block, snippets', async()=>{
            await run(['solar panels']);
            expect(sent()[1]).toBe('/search/web');
            expect(sent_body()).toEqual({mode: 'ludicrous',
                query: 'solar panels', view: 'summary', snippet: true,
                limit: 100});
        });

        it('--page default does not route to SERP', async()=>{
            await run(['q', '--json']);
            expect(sent()[1]).toBe('/search/web');
        });

        it.each([
            [['--engine', 'google']],
            [['--zone', 'my_zone']],
            [['--page', '0']],
            [['--type', 'web']],
            [['--country', 'us']],
        ])('typed SERP flag %j runs SERP', async(args)=>{
            mocks.post.mockResolvedValue({organic: []});
            await run(['q', ...args]);
            expect(sent()[1]).toBe('/request');
        });

        it('SERP flag with --category: error, no request', async()=>{
            await expect(run(['q', '--engine', 'bing', '--category', 'web']))
                .rejects.toThrow('fail:--engine cannot be used with '
                    +'--category');
            expect(mocks.post).not.toHaveBeenCalled();
        });

        it('SERP flag with a web filter: error', async()=>{
            await expect(run(['q', '--country', 'us', '--domains', 'a.com']))
                .rejects.toThrow('--country cannot be used with --domains');
        });

        it('web filter with --category people: error', async()=>{
            await expect(run(['q', '--category', 'people', '--domains',
                'a.com'])).rejects.toThrow('fail:--domains works only with '
                    +'web search (--category web).');
        });

        it('--mode with web: error', async()=>{
            await expect(run(['q', '--mode', 'smart']))
                .rejects.toThrow('fail:--mode works only with --category '
                    +'company or people.');
        });

        it('SERP route: notice on stderr names the flag', async()=>{
            mocks.post.mockResolvedValue({organic: []});
            await run(['q', '--language', 'de']);
            expect(err).toHaveBeenCalledWith(expect.stringContaining(
                '--language: running search-engine'));
        });
    });

    describe('web', ()=>{
        it('--json: organic[] with rank, link, extra fields', async()=>{
            await handle_bright_search('q', {json: true}, ['json']);
            const [data] = mocks.print.mock.calls[0];
            expect(data.organic.map((r: {link: string})=>r.link))
                .toEqual(['https://a.com/x', 'https://b.com/y']);
            expect(data.organic[0]).toEqual({rank: 1, title: 'A',
                link: 'https://a.com/x', description: 'Desc A',
                snippet: 'Snippet A', domain: 'a.com', language: 'en'});
        });

        it('no description: the snippet is the description', async()=>{
            await handle_bright_search('q', {json: true}, ['json']);
            const [data] = mocks.print.mock.calls[0];
            expect(data.organic[1].description).toBe('Snippet B');
        });

        it('notice on stderr only', async()=>{
            await handle_bright_search('q', {json: true}, ['json']);
            expect(err).toHaveBeenCalledWith(
                expect.stringContaining('Bright Data web search'));
            expect(log).not.toHaveBeenCalled();
        });

        it('no results: table helper prints the empty text', async()=>{
            mocks.post.mockResolvedValue({documents: []});
            await handle_bright_search('q', {}, []);
            expect(log).toHaveBeenCalledWith('No organic results found.');
            expect(mocks.print_table).not.toHaveBeenCalled();
        });

        it('-o without --json writes markdown', async()=>{
            await handle_bright_search('q', {output: 'out.md'}, ['output']);
            const [md] = mocks.print.mock.calls[0];
            expect(md).toContain('# Bright Data web search results for "q"');
            expect(md).toContain('**1. [A](https://a.com/x)**');
        });

        it('--limit and --offset go as typed, ranks follow offset',
            async()=>{
            await run(['q', '--limit', '500', '--offset', '100', '--json']);
            expect(sent_body()).toMatchObject({limit: 500, offset: 100});
            const [data] = mocks.print.mock.calls[0];
            expect(data.organic[0].rank).toBe(101);
        });

        it('filters: lists, cleaned domains, epoch and ISO dates', async()=>{
            await run(['q', '--domains', 'https://www.BBC.com/news, '
                +'www.bbc.com,reuters.com', '--doc-languages', 'en,de',
                '--page-categories', 'news', '--published-after',
                '1730419200', '--published-before', '2026-12-01']);
            expect(sent_body().filters).toEqual({
                domains: ['bbc.com', 'reuters.com'],
                doc_languages: ['en', 'de'],
                categories: ['news'],
                published_after: 1730419200,
                published_before: '2026-12-01',
            });
        });

        it('Japanese and 1025-character queries are sent unchanged',
            async()=>{
            await run(['太陽光パネル 冬']);
            expect(sent_body().query).toBe('太陽光パネル 冬');
            const long = 'a'.repeat(1025);
            mocks.post.mockClear();
            await run([long]);
            expect(sent_body().query).toBe(long);
        });

        it('API error: message on stderr, exit 1', async()=>{
            mocks.post.mockRejectedValue(new Error('Error: {"error":"body: '
                +'\\"query\\" length must be less than or equal to 1024"}'));
            await run(['q']);
            expect(err).toHaveBeenCalledWith(expect.stringContaining('1024'));
            expect(exit).toHaveBeenCalledWith(1);
        });

        it('-o file.json writes the organic JSON, not markdown', async()=>{
            await handle_bright_search('q', {output: 'o.json'}, ['output']);
            expect(mocks.print.mock.calls[0][0].organic).toHaveLength(2);
        });

        it('empty list after cleaning: error, no request', async()=>{
            await expect(run(['q', '--exclude-domains', 'www.,,']))
                .rejects.toThrow('fail:--exclude-domains needs at least '
                    +'one value.');
            expect(mocks.post).not.toHaveBeenCalled();
        });

        it('full page: hint with the next offset', async()=>{
            await run(['q', '--limit', '2', '--offset', '4']);
            expect(err).toHaveBeenCalledWith(
                'More results may exist: add --offset 6.');
        });

        it('sends search hints to the client', async()=>{
            await run(['q']);
            expect(sent()[3].hints.length).toBeGreaterThan(0);
        });
    });

    describe('company and people', ()=>{
        const BIZ = {meta: {matched: 1}, documents: [{bright_id: 'c',
            data: {name: 'Acme', industry: 'Software', url: 'https://l/c'}}]};

        beforeEach(()=>mocks.post.mockResolvedValue(BIZ));

        it('company: instant, summary, one block', async()=>{
            await run(['fintech in Berlin', '--category', 'company']);
            expect(sent()[1]).toBe('/search/company');
            expect(sent_body()).toEqual({mode: 'instant',
                query: 'fintech in Berlin', view: 'summary', limit: 100});
            expect(mocks.print_table).toHaveBeenCalledTimes(1);
        });

        it('smart: default limit 10', async()=>{
            await run(['q', '--category', 'people', '--mode', 'smart']);
            expect(sent_body().limit).toBe(10);
        });

        it('ludicrous: JSON query parsed', async()=>{
            await run(['{"text": {"name": "acme"}}', '--category', 'company',
                '--mode', 'ludicrous']);
            expect(sent_body().query).toEqual({text: {name: 'acme'}});
        });

        it('ludicrous: plain text query fails before the request',
            async()=>{
            await expect(run(['acme', '--category', 'company', '--mode',
                'ludicrous'])).rejects.toThrow('fail:--mode ludicrous: mode '
                    +'ludicrous takes a JSON object');
            expect(mocks.post).not.toHaveBeenCalled();
        });

        it('instant: JSON query fails before the request', async()=>{
            await expect(run(['{"text": {"name": "acme"}}', '--category',
                'company'])).rejects.toThrow('instant and smart take plain');
            expect(mocks.post).not.toHaveBeenCalled();
        });

        it('ludicrous: a "constructor" key is a valid query', async()=>{
            await run(['{"constructor": {"x": 1}}', '--category', 'company',
                '--mode', 'ludicrous']);
            expect(sent_body().query).toEqual({constructor: {x: 1}});
        });

        it.each([
            ['q', ['--offset', '10'], 90],
            ['q', ['--offset', '95', '--mode', 'smart'], 5],
            ['{}', ['--offset', '200', '--mode', 'ludicrous'], 100],
        ])('default limit keeps instant/smart within 100: %s %j',
            async(query, args, limit)=>{
            await run([query, '--category', 'company', ...args]);
            expect(sent_body().limit).toBe(limit);
        });

        it('--json prints the API answer as it is', async()=>{
            await run(['q', '--category', 'company', '--json']);
            expect(mocks.print.mock.calls[0][0]).toEqual(BIZ);
            expect(err).not.toHaveBeenCalled();
        });

        it('no results: plain text', async()=>{
            mocks.post.mockResolvedValue({documents: []});
            await run(['q', '--category', 'people']);
            expect(log).toHaveBeenCalledWith('No results found.');
        });
    });

    describe('clean_domains', ()=>{
        it('removes scheme, www., path, port and duplicates', ()=>{
            expect(clean_domains(['https://www.a.com/x?y', 'WWW.A.COM',
                'b.com:8080', 'www2.c.com'])).toEqual(['a.com', 'b.com',
                'www2.c.com']);
        });

        it('same result with or without a scheme', ()=>{
            expect(clean_domains(['user:pw@d.com', 'bücher.de',
                'https://bücher.de', 'www.'])).toEqual(['d.com',
                'xn--bcher-kva.de']);
        });
    });
});
