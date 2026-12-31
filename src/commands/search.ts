import path from 'path';
import {Command, InvalidArgumentError, Option} from 'commander';
import {post} from '../utils/client';
import type {Body_hint} from '../utils/client';
import {ensure_authenticated} from '../utils/auth';
import {start as start_spinner} from '../utils/spinner';
import {print, print_table, fail, dim} from '../utils/output';
import {add_examples} from '../utils/help';
import {
    add_serp_options,
    SERP_OPTION_KEYS,
    format_markdown,
    print_google_table,
    link_cell,
} from './search-engine';
import type {
    Bright_category,
    Bright_response,
    Bright_search_opts,
    Search_response,
    Web_result,
} from '../types/search';

const CATEGORIES: Bright_category[] = ['web', 'company', 'people'];
const MODES = ['instant', 'smart', 'ludicrous'];
const VIEWS = ['summary', 'full'];
// The API bills per block of results, and one block is also its largest
// page, so the default page is one full block.
const BLOCK_SIZE: Record<string, number> = {
    ludicrous: 100,
    instant: 100,
    smart: 10,
};
const WEB_EXTRA_FIELDS = ['domain', 'site_name', 'language', 'category',
    'scraped_from_region', 'published_at', 'modified_at'];
// Commander option key -> API filter name
const WEB_FILTERS: Record<string, string> = {
    domains: 'domains',
    excludeDomains: 'exclude_domains',
    regions: 'regions',
    docLanguages: 'doc_languages',
    pageCategories: 'categories',
    publishedAfter: 'published_after',
    publishedBefore: 'published_before',
};
const BUSINESS_KEYS = ['mode', 'view'];
const BRIGHT_KEYS = ['category', 'limit', 'offset',
    ...Object.keys(WEB_FILTERS), ...BUSINESS_KEYS];
const TABLE_FIELDS: Record<string, string[]> = {
    company: ['name', 'industry', 'headquarters_country_code', 'url'],
    people: ['name', 'current_title', 'current_company_name', 'url'],
};
const WEB_NOTICE = 'Results from Bright Data web search. '
    +'For Google, use search-engine.';
// Search answers 500 for queries it can't run and 504 for queries too slow
// to run, so retrying either only adds delay.
const RETRY_STATUSES = [429, 502, 503];
const QUERY_SYNTAX_URL = 'https://docs.brightdata.com/products/'
    +'business-search/query-syntax';
const HINTS: Body_hint[] = [
    {pattern: /Access denied/,
        hint: 'This account cannot use Bright Data search.'},
    {pattern: /search backend timed out/,
        hint: 'Search timed out. Use fewer filters, e.g. fewer --domains.'},
];
const WEB_HINTS: Body_hint[] = [...HINTS,
    {pattern: /search backend request failed/,
        hint: 'Search could not run this query. Rephrase it, or use fewer '
            +'filters or a smaller --offset (up to 1000).'},
];
const BUSINESS_HINTS: Body_hint[] = [...HINTS,
    {pattern: /search backend request failed/,
        hint: 'Search could not run this query. In instant and smart mode, '
            +'offset plus limit must be 100 or less: use --mode ludicrous to '
            +'page further. Else rephrase the query.'},
    {pattern: /invalid planner response/,
        hint: 'Query not understood. Rephrase the query, or use '
            +'--mode ludicrous.'},
];

const parse_int = (value: string): number=>{
    if (!/^\d+$/.test(value))
        throw new InvalidArgumentError('Must be a whole number, 0 or more.');
    return +value;
};

const parse_limit = (value: string): number=>{
    if (!/^\d+$/.test(value) || !+value)
        throw new InvalidArgumentError('Must be a whole number, 1 or more.');
    return +value;
};

const to_flag = (key: string)=>
    '--'+key.replace(/[A-Z]/g, c=>'-'+c.toLowerCase());

const flags = (keys: string[])=>keys.map(to_flag).join(', ');

const split_list = (value: string)=>
    value.split(',').map(s=>s.trim()).filter(Boolean);

// The API matches bare host names only: "www.bbc.com" matches nothing and a
// URL fails validation.
const clean_domain = (value: string): string=>{
    const raw = value.trim().toLowerCase();
    try {
        const url = new URL(raw.includes('://') ? raw : 'http://'+raw);
        return url.hostname.replace(/^www\./, '').replace(/\.$/, '');
    } catch(_e) {
        return raw;
    }
};

const clean_domains = (list: string[])=>
    [...new Set(list.map(clean_domain).filter(Boolean))];

const date_ms = (value: unknown)=>
    typeof value == 'number' ? value*1000 : Date.parse(value as string);

const web_filters = (opts: Bright_search_opts)=>{
    const filters: Record<string, unknown> = {};
    const values = opts as Record<string, unknown>;
    for (const [key, name] of Object.entries(WEB_FILTERS))
    {
        const value = values[key] as string|undefined;
        if (value === undefined)
            continue;
        if (name.startsWith('published_'))
        {
            filters[name] = /^\d{4}$/.test(value) ? `${value}-01-01`
                : /^\d+$/.test(value) ? +value : value;
            continue;
        }
        const list = name.endsWith('domains')
            ? clean_domains(value.split(/[\s,]+/)) : split_list(value);
        if (!list.length)
            fail(`${to_flag(key)} needs at least one value.`);
        const bad = name.endsWith('domains')
            && list.find(d=>!/^[\w-]+(\.[\w-]+)+$/.test(d));
        if (bad)
        {
            fail(`${to_flag(key)}: "${bad}" is not a domain. Use domains like `
                +'bbc.com: wildcards and top-level domains are not supported.');
        }
        filters[name] = list;
    }
    const excluded = filters.exclude_domains as string[]|undefined;
    const both = (filters.domains as string[]|undefined)
        ?.find(d=>excluded?.includes(d));
    if (both)
        fail(`${both} is in both --domains and --exclude-domains.`);
    const after = date_ms(filters.published_after);
    if (after>=date_ms(filters.published_before))
        fail('--published-after must be earlier than --published-before.');
    return filters;
};

const web_body = (query: string, opts: Bright_search_opts, limit: number)=>{
    const body: Record<string, unknown> = {mode: 'ludicrous', query,
        view: 'summary', snippet: true, limit};
    if (opts.offset !== undefined)
        body.offset = opts.offset;
    const filters = web_filters(opts);
    if (Object.keys(filters).length)
        body.filters = filters;
    return body;
};

const as_object = (query: string): Record<string, unknown>|undefined=>{
    try {
        const parsed = JSON.parse(query);
        if (parsed && typeof parsed == 'object' && !Array.isArray(parsed))
            return parsed;
    } catch(_e) {}
};

const business_body = (query: string, opts: Bright_search_opts,
    mode: string, limit: number)=>{
    const json = as_object(query);
    if ((mode == 'ludicrous') != !!json)
    {
        fail(`--mode ${mode}: mode ludicrous takes a JSON object, for `
            +'example \'{"text": {"industry": "software"}}\'; instant and '
            +'smart take plain text. See '+QUERY_SYNTAX_URL);
    }
    const body: Record<string, unknown> = {mode, query: json ?? query,
        view: opts.view ?? 'summary', limit};
    if (opts.offset !== undefined)
        body.offset = opts.offset;
    return body;
};

const to_organic = (res: Bright_response, query: string,
    offset: number): Search_response=>({
    general: {search_engine: 'Bright Data web search', query},
    organic: (res.documents ?? []).map((doc, i)=>{
        const data = doc.data ?? {};
        const result: Web_result = {
            rank: offset+i+1,
            title: String(data.title ?? ''),
            link: String(data.url ?? ''),
            description: (data.description as string) || doc.snippet
                || undefined,
            snippet: doc.snippet,
        };
        for (const field of WEB_EXTRA_FIELDS)
        {
            if (data[field] !== undefined)
                result[field] = data[field];
        }
        return result;
    }),
});

const print_web = (res: Bright_response, query: string,
    opts: Bright_search_opts)=>{
    const data = to_organic(res, query, opts.offset ?? 0);
    const print_opts = {json: opts.json, pretty: opts.pretty,
        output: opts.output};
    const ext = path.extname(opts.output ?? '').toLowerCase();
    if (ext == '.csv' || ext == '.html')
        return void print(data.organic, print_opts);
    if (opts.json || opts.pretty || ext == '.json')
        return void print(data, print_opts);
    if (opts.output)
        return void print(format_markdown(data, query), print_opts);
    print_google_table(data);
};

const print_business = (res: Bright_response, category: string,
    opts: Bright_search_opts)=>{
    const print_opts = {json: opts.json, pretty: opts.pretty,
        output: opts.output};
    const ext = path.extname(opts.output ?? '').toLowerCase();
    const records = (res.documents ?? []).map(doc=>doc.data ?? {});
    if (ext == '.csv' || ext == '.html')
        return void print(records, print_opts);
    if (opts.json || opts.pretty || ext == '.json')
        return void print(res, print_opts);
    if (opts.output)
        return void print(records, print_opts);
    if (!records.length)
        return void console.log(dim('No results found.'));
    const cols = TABLE_FIELDS[category];
    print_table(records.map(r=>Object.fromEntries(
        cols.map(c=>[c, c == 'url' ? link_cell(r[c] as string)
            : String(r[c] ?? '').slice(0, 50)]))), cols);
};

const default_limit = (category: Bright_category, mode: string,
    offset: number)=>{
    if (category == 'web' || mode == 'ludicrous')
        return BLOCK_SIZE.ludicrous;
    // Instant and smart reach only the first 100 matches (offset+limit)
    return Math.max(1, Math.min(BLOCK_SIZE[mode], 100-offset));
};

// Instant and smart reach the first 100 results (offset+limit), the other
// modes an offset of 1000.
const next_page = (category: Bright_category, mode: string, offset: number,
    limit: number)=>{
    if (category == 'web' || mode == 'ludicrous')
        return offset<=1000 && `--offset ${offset}`;
    const left = 100-offset;
    return left>0 && `--offset ${offset}`
        +(left<limit ? ` --limit ${left}` : '');
};

const short = (s: string)=>s.length>60 ? s.slice(0, 57)+'...' : s;

const run_bright_search = async(query: string, opts: Bright_search_opts,
    category: Bright_category)=>{
    const api_key = ensure_authenticated(opts.apiKey);
    const mode = opts.mode ?? 'instant';
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? default_limit(category, mode, offset);
    const body = category == 'web' ? web_body(query, opts, limit)
        : business_body(query, opts, mode, limit);
    const spinner = start_spinner(
        `Searching Bright Data ${category} for "${short(query)}"...`);
    try {
        const res = await post<Bright_response>(api_key,
            `/search/${category}`, body, {timing: opts.timing,
                hints: category == 'web' ? WEB_HINTS : BUSINESS_HINTS,
                retry: {statuses: RETRY_STATUSES}});
        spinner.stop();
        if (category == 'web')
        {
            console.error(dim(WEB_NOTICE));
            print_web(res, query, opts);
        }
        else
            print_business(res, category, opts);
        const count = res.documents?.length ?? 0;
        const next = count && count>=limit
            && next_page(category, mode, offset+count, limit);
        if (next)
            console.error(dim(`More results may exist: add ${next}.`));
    } catch(e) {
        spinner.stop();
        console.error((e as Error).message);
        process.exit(1);
    }
};

// `typed` holds the commander keys of the flags the user typed: a default
// value (--page 0) does not count.
const handle_bright_search = async(query: string, opts: Bright_search_opts,
    typed: string[])=>{
    const serp = typed.filter(k=>SERP_OPTION_KEYS.includes(k));
    if (serp.length)
    {
        return fail(`${flags(serp)} `+(serp.length>1 ? 'are search-engine '
            +'options' : 'is a search-engine option')+'. search now uses '
            +'Bright Data web search. For Google, Bing or Yandex, run:\n  '
            +serp_command(query, opts, typed));
    }
    const category = opts.category ?? 'web';
    const web = category == 'web';
    const misplaced = typed.filter(k=>
        (web ? BUSINESS_KEYS : Object.keys(WEB_FILTERS)).includes(k));
    if (misplaced.length)
    {
        return fail(`${flags(misplaced)} works only with `+(web
            ? '--category company or people.' : 'web search (--category web).'));
    }
    return run_bright_search(query, opts, category);
};

// Double quotes work in bash, PowerShell and the Windows Command Prompt.
// Text that one of them would expand inside double quotes gets single quotes.
const quote = (s: string)=>/^[\w@+=:,./-]+$/.test(s) ? s
    : !/["$`\\!%]/.test(s) ? `"${s}"` : `'${s.replace(/'/g, `'\\''`)}'`;

const serp_command = (query: string, opts: Bright_search_opts,
    typed: string[])=>['brightdata search-engine', quote(query), ...typed
    .filter(k=>k != 'apiKey' && !BRIGHT_KEYS.includes(k))
    .map(k=>{
        const value = (opts as Record<string, unknown>)[k];
        return value === true ? to_flag(k) : `${to_flag(k)} ${quote(
            String(value))}`;
    })].join(' ');

const typed_keys = (cmd: Command): string[]=>cmd.options
    .map(o=>o.attributeName())
    .filter(k=>cmd.getOptionValueSource(k) == 'cli');

const make_search_command = ()=>{
    const cmd = new Command('search')
        .description('Search with Bright Data search: web pages (default), '
            +'companies or people. For Google, Bing or Yandex, use '
            +'search-engine.')
        .argument('<query>', 'Search text. With --mode ludicrous, a JSON '
            +'query object')
        .addOption(new Option('--category <name>',
            'What to search (default: web)').choices(CATEGORIES))
        .addOption(new Option('--limit <n>', 'Results per request '
            +'(default: 100, or 10 with --mode smart)').argParser(parse_limit))
        .addOption(new Option('--offset <n>', 'Results to skip, for the next '
            +'page. Company, people: instant and smart reach only the first '
            +'100 results').argParser(parse_int))
        .option('--domains <list>',
            'Web: only these domains, comma or space separated (e.g. bbc.com)')
        .option('--exclude-domains <list>',
            'Web: not these domains, comma or space separated')
        .option('--regions <list>',
            'Web: capture regions, ISO country codes (e.g. US,GB)')
        .option('--doc-languages <list>',
            'Web: page languages, ISO 639-1 codes (e.g. en,de)')
        .option('--page-categories <list>',
            'Web: page topic categories, comma-separated')
        .option('--published-after <date>',
            'Web: published at or after, ISO date, year or epoch seconds')
        .option('--published-before <date>',
            'Web: published before, ISO date, year or epoch seconds')
        .addOption(new Option('--mode <mode>',
            'Company, people: how the query runs (default: instant)')
            .choices(MODES))
        .addOption(new Option('--view <view>',
            'Company, people: fields per record (default: summary)')
            .choices(VIEWS))
        .option('-o, --output <path>', 'Write output to file')
        .option('--json', 'Force JSON output')
        .option('--pretty', 'Pretty-print JSON output')
        .option('--timing', 'Show request timing');
    add_serp_options(cmd, true);
    cmd.addHelpText('after', '\nSERP flags (--engine, --type, --country, '
        +'--language, --page, --device, --zone) belong to search-engine.\n');
    cmd.action((query: string, opts: Bright_search_opts, command: Command)=>
        handle_bright_search(query, opts, typed_keys(command)));
    return cmd;
};

const search_command = make_search_command();

add_examples(search_command, [
    {
        description: 'Web pages about a topic (Bright Data web search)',
        command: 'brightdata search "how do solar panels work in winter"',
    },
    {
        description: 'Web pages from given domains since a date, as JSON',
        command: 'brightdata search "ai regulation" --domains bbc.com,'
            +'reuters.com --published-after 2026-11-01 --json',
    },
    {
        description: 'Companies by description',
        command: 'brightdata search "fintech startups in Berlin" '
            +'--category company',
    },
    {
        description: 'People with exact conditions (see '+QUERY_SYNTAX_URL+')',
        command: 'brightdata search \'{"text": {"current_title": '
            +'"data engineer"}}\' --category people --mode ludicrous',
    },
    {
        description: 'For Google results (SERP API), use search-engine',
        command: 'brightdata search-engine "best crm for startups" '
            +'--country us',
    },
]);

export {search_command, make_search_command, handle_bright_search,
    typed_keys, clean_domains, to_organic};
