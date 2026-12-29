type Search_engine = 'google'|'bing'|'yandex';

type Search_type = 'web'|'news'|'images'|'shopping';

type Search_device = 'desktop'|'mobile';

type Organic_result = {
    rank: number;
    global_rank?: number;
    title: string;
    link: string;
    description?: string;
};

type News_result = {
    link: string;
    title: string;
    source?: string;
    source_logo?: string;
    date?: string;
    image?: string;
    global_rank?: number;
};

type Image_result = {
    link: string;
    title: string;
    source?: string;
    original_image?: string;
    image?: string;
};

type Shopping_result = {
    title: string;
    link: string;
    price?: string;
    shop?: string;
    rating?: number;
    reviews_cnt?: number;
    rank?: number;
    global_rank?: number;
};

type Search_general = {
    search_engine: string;
    query: string;
    results_cnt?: number;
    language?: string;
    device?: string;
};

type Search_response = {
    general?: Search_general;
    organic?: Organic_result[];
    paid?: unknown[];
    product_listing_ads?: unknown[];
    knowledge_graph?: unknown;
    people_also_ask?: unknown[];
    related_searches?: unknown[];
    maps?: unknown[];
    news?: News_result[];
    images?: Image_result[];
    shopping?: Shopping_result[];
    videos?: unknown[];
    recipes?: unknown[];
    perspectives?: unknown[];
};

type Search_opts = {
    engine?: string;
    country?: string;
    language?: string;
    page?: string;
    type?: string;
    zone?: string;
    device?: string;
    output?: string;
    json?: boolean;
    pretty?: boolean;
    timing?: boolean;
    apiKey?: string;
};

type Bright_category = 'web'|'company'|'people';

type Bright_document = {
    bright_id?: string;
    data?: Record<string, unknown>;
    snippet?: string;
};

type Bright_response = {
    req_id?: string;
    source?: string;
    meta?: {
        matched?: number;
        coverage_percent?: number;
        offset?: number;
        limit?: number;
    };
    documents?: Bright_document[];
};

type Web_result = Organic_result & {
    snippet?: string;
    [key: string]: unknown;
};

type Bright_search_opts = Search_opts & {
    category?: Bright_category;
    limit?: number;
    offset?: number;
    mode?: string;
    view?: string;
    domains?: string;
    excludeDomains?: string;
    regions?: string;
    docLanguages?: string;
    pageCategories?: string;
    publishedAfter?: string;
    publishedBefore?: string;
};

export type {
    Bright_category,
    Bright_document,
    Bright_response,
    Web_result,
    Bright_search_opts,
    Search_engine,
    Search_type,
    Search_device,
    Organic_result,
    News_result,
    Search_general,
    Search_response,
    Search_opts,
};
