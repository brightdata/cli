import {Command, Option} from 'commander';
import {post} from '../utils/client';
import {ensure_authenticated} from '../utils/auth';
import {resolve} from '../utils/config';
import {start as start_spinner} from '../utils/spinner';
import {print, print_table, fail, dim} from '../utils/output';
import {add_examples} from '../utils/help';
import type {
    Search_engine,
    Search_type,
    Search_response,
    Search_opts,
} from '../types/search';

const ENDPOINT = '/request';

const ENGINE_URLS: Record<Search_engine, string> = {
    google: 'https://www.google.com/search',
    bing:   'https://www.bing.com/search',
    yandex: 'https://www.yandex.com/search',
};

const SEARCH_TYPE_PARAMS: Record<string, string> = {
    news:     'tbm=nws',
    images:   'tbm=isch',
    shopping: 'udm=28',
};

const build_url = (
    query: string,
    engine: Search_engine,
    opts: Search_opts,
    parsed_json: boolean
): string=>{
    const base = ENGINE_URLS[engine];
    const params = new URLSearchParams();
    params.set('q', query);
    if (parsed_json)
        params.set('brd_json', '1');
    if (opts.country)
    {
        if (engine == 'google')
            params.set('gl', opts.country);
        else if (engine == 'bing')
            params.set('cc', opts.country);
    }
    if (opts.language)
    {
        if (engine == 'google')
            params.set('hl', opts.language);
        else if (engine == 'bing')
            params.set('setLang', opts.language);
    }
    if (opts.page)
    {
        const page_num = +opts.page;
        if (engine == 'google')
            params.set('start', String(page_num * 10));
        else if (engine == 'bing')
            params.set('first', String(page_num * 10 + 1));
    }
    if (opts.device == 'mobile')
        params.set('brd_mobile', '1');
    const search_type = opts.type as Search_type;
    if (search_type && search_type != 'web')
    {
        const type_param = SEARCH_TYPE_PARAMS[search_type];
        if (type_param)
        {
            const [key, val] = type_param.split('=');
            params.set(key, val);
        }
    }
    return `${base}?${params.toString()}`;
};

const format_markdown = (data: Search_response, query: string): string=>{
    const lines: string[] = [];
    const engine = data.general?.search_engine ?? 'search';
    const cnt = data.general?.results_cnt;
    lines.push(`# ${engine} results for "${query}"`);
    if (cnt)
        lines.push(`_About ${cnt.toLocaleString()} results_`);
    lines.push('');
    if (data.organic?.length)
    {
        lines.push('## Organic Results');
        lines.push('');
        for (let i=0; i<data.organic.length; i++)
        {
            const r = data.organic[i];
            lines.push(`**${r.rank ?? i+1}. [${r.title}](${r.link})**`);
            if (r.description)
                lines.push(r.description);
            lines.push(`<${r.link}>`);
            lines.push('');
        }
    }
    if (data.people_also_ask?.length)
    {
        lines.push('## People Also Ask');
        lines.push('');
        for (const item of data.people_also_ask as Array<{question?: string}>)
        {
            if (item.question)
                lines.push(`- ${item.question}`);
        }
        lines.push('');
    }
    if (data.related_searches?.length)
    {
        lines.push('## Related Searches');
        lines.push('');
        for (const item of data.related_searches as Array<{query?: string}>)
        {
            if (item.query)
                lines.push(`- ${item.query}`);
        }
        lines.push('');
    }
    return lines.join('\n');
};

// Piped output keeps whole URLs, so scripts can use them.
const link_cell = (link?: string)=>
    process.stdout.isTTY ? (link ?? '').slice(0, 60) : link ?? '';

const print_news_table = (data: Search_response)=>{
    const news = data.news ?? [];
    if (!news.length)
    {
        console.log(dim('No news results found.'));
        return;
    }
    const rows = news.map(r=>({
        rank:   String(r.global_rank ?? ''),
        title:  (r.title ?? '').slice(0, 50),
        source: (r.source ?? '').slice(0, 20),
        date:   (r.date ?? '').slice(0, 20),
        url:    link_cell(r.link),
    }));
    print_table(rows, ['rank', 'title', 'source', 'date', 'url']);
};

const print_shopping_table = (data: Search_response)=>{
    const shopping = data.shopping ?? [];
    if (!shopping.length)
    {
        console.log(dim('No shopping results found.'));
        return;
    }
    const rows = shopping.map(r=>({
        rank:   String(r.rank ?? ''),
        title:  (r.title ?? '').slice(0, 40),
        price:  (r.price ?? ''),
        shop:   (r.shop ?? '').slice(0, 20),
        rating: r.rating ? String(r.rating) : '',
        url:    link_cell(r.link),
    }));
    print_table(rows, ['rank', 'title', 'price', 'shop', 'rating', 'url']);
};

const print_images_table = (data: Search_response)=>{
    const images = data.images ?? [];
    if (!images.length)
    {
        console.log(dim('No image results found.'));
        return;
    }
    const rows = images.map((r, i)=>({
        '#':     String(i+1),
        title:   (r.title ?? '').slice(0, 40),
        source:  (r.source ?? '').slice(0, 20),
        image:   link_cell(r.original_image),
    }));
    print_table(rows, ['#', 'title', 'source', 'image']);
};

const print_google_table = (data: Search_response)=>{
    const organic = data.organic ?? [];
    if (!organic.length)
    {
        console.log(dim('No organic results found.'));
        return;
    }
    const rows = organic.map(r=>({
        rank:        String(r.rank ?? ''),
        title:       (r.title ?? '').slice(0, 50),
        url:         link_cell(r.link),
        description: (r.description ?? '').slice(0, 80),
    }));
    print_table(rows, ['rank', 'title', 'url', 'description']);
};

const handle_search = async(query: string, opts: Search_opts)=>{
    const api_key = ensure_authenticated(opts.apiKey);
    const zone = resolve(opts.zone, 'BRIGHTDATA_SERP_ZONE', 
            'default_zone_serp')
        ?? resolve(opts.zone, 'BRIGHTDATA_UNLOCKER_ZONE', 
            'default_zone_unlocker');
    if (!zone)
    {
        fail(
            'No zone specified.\n'
            +'  Use --zone <name>, set BRIGHTDATA_SERP_ZONE '
            +'or BRIGHTDATA_UNLOCKER_ZONE env variable.\n'
            +'  Run \'brightdata config set default_zone_serp <name>\' '
            +'or \'brightdata config set default_zone_unlocker <name>\' '
            +'to set a default.'
        );
        return;
    }
    const engine = (opts.engine ?? 'google') as Search_engine;
    if (engine == 'google' && opts.output?.toLowerCase().endsWith('.json'))
        opts = {...opts, json: true};
    // google default: parsed JSON (table/json output); others: raw markdown
    const google_json = engine == 'google' && !opts.json && !opts.pretty;
    const search_url = build_url(query, engine, opts, google_json ||
         !!opts.json || !!opts.pretty);
    const body = {zone, url: search_url, format: 'raw'};
    const spinner = start_spinner(`Searching ${engine} for "${query}"...`);
    try {
        const result = await post<Search_response|string>(
            api_key,
            ENDPOINT,
            body,
            {timing: opts.timing}
        );
        spinner.stop();
        const print_opts = {json: opts.json, pretty: opts.pretty, 
            output: opts.output};
        if (engine != 'google')
        {
            if (opts.json || opts.pretty)
            {
                print(result, print_opts);
                return;
            }
            print(result as string, print_opts);
            return;
        }
        if (opts.output && !opts.json && !opts.pretty)
        {
            print(format_markdown(result as Search_response, query), 
                print_opts);
            return;
        }
        if (opts.json || opts.pretty)
        {
            print(result, print_opts);
            return;
        }
        if (opts.type == 'news')
            print_news_table(result as Search_response);
        else if (opts.type == 'images')
            print_images_table(result as Search_response);
        else if (opts.type == 'shopping')
            print_shopping_table(result as Search_response);
        else
            print_google_table(result as Search_response);
    } catch(e) {
        spinner.stop();
        console.error((e as Error).message);
        process.exit(1);
    }
};

// Commander keys of the SERP-only flags. `search` fails with a pointer to
// search-engine when the user types one of them.
const SERP_OPTION_KEYS = ['engine', 'country', 'language', 'page', 'type',
    'zone', 'device'];

const add_serp_options = (cmd: Command, hidden = false): Command=>{
    const opts = [
        new Option('--engine <name>',
            'Search engine: google, bing, yandex (default: google)'),
        new Option('--country <code>',
            'Country code for localized results (e.g. us, de)'),
        new Option('--language <code>', 'Language code (e.g. en, fr)'),
        new Option('--page <n>',
            'Results page number, 0-indexed (default: 0)').default('0'),
        new Option('--type <type>',
            'Search type: web, news, images, shopping (default: web)'),
        new Option('--zone <name>', 'SERP zone name'),
        new Option('--device <type>', 'Device type: desktop, mobile'),
    ];
    for (const opt of opts)
        cmd.addOption(hidden ? opt.hideHelp() : opt);
    return cmd;
};

const search_engine_command = add_serp_options(new Command('search-engine')
    .description('Search Google, Bing or Yandex using the SERP API')
    .argument('<query>', 'Search query'))
    .option('-o, --output <path>', 'Write output to file')
    .option('--json', 'Force JSON output')
    .option('--pretty', 'Pretty-print JSON output')
    .option('--timing', 'Show request timing')
    .action(handle_search);

add_examples(search_engine_command, [
    {
        description: 'Web search via Google (default engine)',
        command: 'brightdata search-engine "web scraping best practices"',
    },
    {
        description: 'News search localized to a country',
        command: 'brightdata search-engine "AI agent funding" '
            +'--type news --country us --pretty',
    },
    {
        description: 'Bing image search, mobile device profile',
        command: 'brightdata search-engine "san francisco skyline" '
            +'--engine bing --type images --device mobile',
    },
]);

export {search_engine_command, handle_search, add_serp_options,
    SERP_OPTION_KEYS, format_markdown, print_google_table, link_cell};
