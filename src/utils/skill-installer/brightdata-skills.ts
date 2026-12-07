type BrightDataSkill = {
    name: string;
    description: string;
    skillMdUrl: string;
    githubPath: string;
    repoPath: string;
}

const BRIGHTDATA_SKILLS: BrightDataSkill[] = [
    {
        name: 'agent-onboarding',
        description: 'Start here: install the CLI, log in, set the API key '
            +'and pick the right skill',
        skillMdUrl: 'https://raw.githubusercontent.com/brightdata/skills/'
            +'main/skills/agent-onboarding/SKILL.md',
        githubPath: 'brightdata/skills/agent-onboarding',
        repoPath: 'skills/agent-onboarding',
    },
    {
        name: 'search',
        description: 'Search engine results from Google, Bing, Yandex and '
            +'more as structured JSON',
        skillMdUrl: 'https://raw.githubusercontent.com/brightdata/skills/'
            +'main/skills/search/SKILL.md',
        githubPath: 'brightdata/skills/search',
        repoPath: 'skills/search',
    },
    {
        name: 'fetch',
        description: 'One URL as markdown, HTML or a screenshot, even when '
            +'the page blocks plain requests',
        skillMdUrl: 'https://raw.githubusercontent.com/brightdata/skills/'
            +'main/skills/fetch/SKILL.md',
        githubPath: 'brightdata/skills/fetch',
        repoPath: 'skills/fetch',
    },
    {
        name: 'scrape',
        description: 'Structured records from any site: profiles, posts, '
            +'products, reviews and listings',
        skillMdUrl: 'https://raw.githubusercontent.com/brightdata/skills/'
            +'main/skills/scrape/SKILL.md',
        githubPath: 'brightdata/skills/scrape',
        repoPath: 'skills/scrape',
    },
    {
        name: 'browser',
        description: 'Run Playwright, Puppeteer or Selenium on Bright Data '
            +'cloud browsers',
        skillMdUrl: 'https://raw.githubusercontent.com/brightdata/skills/'
            +'main/skills/browser/SKILL.md',
        githubPath: 'brightdata/skills/browser',
        repoPath: 'skills/browser',
    },
    {
        name: 'datasets',
        description: 'Ready-made datasets to download instead of scraping',
        skillMdUrl: 'https://raw.githubusercontent.com/brightdata/skills/'
            +'main/skills/datasets/SKILL.md',
        githubPath: 'brightdata/skills/datasets',
        repoPath: 'skills/datasets',
    },
    {
        name: 'billing',
        description: 'Balance, spend and cost per zone or product (read-only)',
        skillMdUrl: 'https://raw.githubusercontent.com/brightdata/skills/'
            +'main/skills/billing/SKILL.md',
        githubPath: 'brightdata/skills/billing',
        repoPath: 'skills/billing',
    },
    {
        name: 'instagram',
        description: 'Instagram profiles, posts, reels and comments as JSON',
        skillMdUrl: 'https://raw.githubusercontent.com/brightdata/skills/'
            +'main/skills/instagram/SKILL.md',
        githubPath: 'brightdata/skills/instagram',
        repoPath: 'skills/instagram',
    },
    {
        name: 'brightdata-cli',
        description: 'Run Bright Data jobs from the terminal with the bdata '
            +'CLI',
        skillMdUrl: 'https://raw.githubusercontent.com/brightdata/skills/'
            +'main/skills/brightdata-cli/SKILL.md',
        githubPath: 'brightdata/skills/brightdata-cli',
        repoPath: 'skills/brightdata-cli',
    },
    {
        name: 'brightdata-sdk',
        description: 'Call Bright Data from Python or Node.js application '
            +'code',
        skillMdUrl: 'https://raw.githubusercontent.com/brightdata/skills/'
            +'main/skills/brightdata-sdk/SKILL.md',
        githubPath: 'brightdata/skills/brightdata-sdk',
        repoPath: 'skills/brightdata-sdk',
    },
    {
        name: 'brightdata-mcp',
        description: 'Wire the Bright Data MCP server into an AI app or agent',
        skillMdUrl: 'https://raw.githubusercontent.com/brightdata/skills/'
            +'main/skills/brightdata-mcp/SKILL.md',
        githubPath: 'brightdata/skills/brightdata-mcp',
        repoPath: 'skills/brightdata-mcp',
    },
]

export {BRIGHTDATA_SKILLS}
export type {BrightDataSkill}
