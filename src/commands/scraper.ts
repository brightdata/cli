import {readFileSync} from 'node:fs';
import {Command} from 'commander';
import {add_examples} from '../utils/help';
import {post, get, type Body_hint, type Retry_config,
    type Retry_event} from '../utils/client';
import {load as load_config} from '../utils/config';
import {ensure_authenticated} from '../utils/auth';
import {start as start_spinner} from '../utils/spinner';
import {parse_timeout, poll_until, type Poll_result} from '../utils/polling';
import {print, success, fail, dim, is_tty} from '../utils/output';
import type {
    Create_template_request,
    Create_template_response,
    Refactor_request,
    Trigger_ai_request,
    Trigger_ai_response,
    Ai_progress_response,
    Scraper_create_opts,
    Create_envelope,
    Heal_envelope,
    Run_request,
    Trigger_immediate_response,
    Scraper_run_opts,
    Batch_trigger_response,
    Scraper_heal_opts,
    Scraper_approve_opts,
} from '../types/scraper';
import {USER_AGENT} from '../utils/user_agent';

// Scraper-studio body-pattern hints. Kept here, not in client.ts, so
// the DCA vocabulary doesn't leak into other commands. First match wins.
const SCRAPER_BODY_HINTS: Body_hint[] = [
    {
        pattern: /collector does not have a template/i,
        hint: 'AI generation has not completed for this collector. '
            +'Re-run `bdata scraper create` (the previous attempt may '
            +'have hit the AI-Flow parallel-job cap), or open '
            +'https://brightdata.com/cp/scrapers to inspect / finish '
            +'the half-built collector in the web UI.',
    },
    {
        pattern: /cannot run more than \d+ jobs in parallel/i,
        hint: 'You hit the AI-Flow concurrent-job cap. Wait for an '
            +'in-flight `scraper create` to finish, or serialise '
            +'your launches.',
    },
];

const CREATE_TEMPLATE_ENDPOINT = '/dca/collector';
const AI_TRIGGER_PATH = 'automate_template';
const AI_PROGRESS_PATH = 'automate_template/progress';
const RUNNING_SENTINEL = '__running__';
const DONE_STATUS = 'done';
const TERMINAL_FAIL_STATUSES = ['failed', 'error', 'cancelled'];
const AWAITING_APPROVAL = '__awaiting_approval__';
const AWAITING_STATUS = 'pending_answer';
const RESUME_JOB_PATH = 'resume_automation_job';
const TRIGGER_IMMEDIATE_ENDPOINT = '/dca/trigger_immediate';
const GET_RESULT_ENDPOINT = '/dca/get_result';
const SYNC_CRAWL_ENDPOINT = '/dca/crawl';
const BATCH_TRIGGER_ENDPOINT = '/dca/trigger';
const BATCH_DATASET_ENDPOINT = '/dca/dataset';
const REFACTOR_TRIGGER_PATH = 'refactor_template';
const REFACTOR_PROGRESS_PATH = 'refactor_template/progress';
const PROMPT_MAX_LEN = 1000;
const SYNC_TIMEOUT_MIN = 25;
const SYNC_TIMEOUT_MAX = 50;
const SYNC_TIMEOUT_DEFAULT = 50;
const READY_SENTINEL = '__ready__';
const PENDING_SENTINEL = '__pending__';
const BATCH_POLL_INTERVAL_MS = 10_000;
const BATCH_TIMEOUT_DEFAULT = 3600;
const REALTIME_LIMIT_MARKER = 'realtime job limit';
const REALTIME_LIMIT_CODE = 'too_many_pages';

const AI_TRIGGER_RETRY_BASE_MS = 30_000;
const AI_TRIGGER_RETRY_MAX_MS = 240_000;
const AI_TRIGGER_DEFAULT_RETRIES = 4;

const parse_max_retries = (raw: string|undefined): number=>{
    if (raw == null) return AI_TRIGGER_DEFAULT_RETRIES;
    const n = +raw;
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n))
        throw new Error(
            `Invalid --max-retries "${raw}". `
            +'Must be a non-negative integer.');
    return n;
};

const validate_heal_prompt = (raw: string): string=>{
    const prompt = raw.trim();
    if (!prompt)
        throw new Error('scraper heal requires a non-empty <prompt> '
            +'describing what to fix.');
    if (prompt.length > PROMPT_MAX_LEN)
        throw new Error(`Heal prompt is ${prompt.length} chars; the API `
            +`limit is ${PROMPT_MAX_LEN}. Shorten it.`);
    return prompt;
};

const build_refactor_request = (prompt: string): Refactor_request=>({
    prompt,
    custom_input: [],
});

const build_next_step = (collector_id: string,
    url: string|undefined): string=>
    `bdata scraper run ${collector_id} ${url ?? '<url>'}`;

// Compact, defensive summary of the refactor diff for the awaiting-approval
// envelope. The full diff (both templates) stays in the web UI at view_url.
const build_diff_summary = (diff: unknown): string=>{
    const generic = 'code change pending approval — see view_url';
    if (!diff || typeof diff != 'object')
        return generic;
    const b = (diff as {template_b?: {steps?: unknown}}).template_b;
    const steps = b && Array.isArray(b.steps) ? b.steps.length : undefined;
    if (steps == undefined)
        return generic;
    return `proposed template has ${steps} step(s) — review at view_url`;
};

const build_approve_next_step = (collector_id: string,
    url: string|undefined): string=>
    `bdata scraper approve ${collector_id}`
    +(url ? ` --url ${url}` : '');

const build_ai_trigger_retry = (
    opts: Pick<Scraper_create_opts, 'maxRetries'|'retry'>
): Retry_config=>{
    if (opts.retry === false)
        return {max_attempts: 0};
    const max_attempts = parse_max_retries(opts.maxRetries);
    return {
        max_attempts,
        base_ms: AI_TRIGGER_RETRY_BASE_MS,
        max_ms: AI_TRIGGER_RETRY_MAX_MS,
        on_retry: (e: Retry_event)=>{
            const seconds = Math.round(e.delay_ms / 1000);
            if (e.status === 429)
            {
                console.error(dim(
                    `Hit AI-Flow concurrent-job cap (429). Waiting `
                    +`${seconds}s before retry ${e.attempt}/`
                    +`${e.max_attempts}...`));
            }
            else
            {
                console.error(dim(
                    `Transient error (status ${e.status || 'network'}). `
                    +`Waiting ${seconds}s before retry ${e.attempt}/`
                    +`${e.max_attempts}...`));
            }
        },
    };
};

const print_stub_recovery_note = (collector_id: string): void=>{
    if (!collector_id) return;
    console.error(dim(
        `Note: a half-built collector was created at ${collector_id}.\n`
        +`Open https://brightdata.com/cp/scrapers/${collector_id} `
        +'to inspect or delete it manually in the web UI.\n'
        +'(Bright Data does not yet expose programmatic deletion.)'
    ));
};

const print_heal_recovery_note = (collector_id: string): void=>{
    if (!collector_id)
        return;
    console.error(dim(
        `Note: the heal did not complete, but scraper ${collector_id} `
        +'is unchanged and still works as it did before.\n'
        +`Open https://brightdata.com/cp/scrapers/${collector_id} `
        +'to inspect it, or re-run `bdata scraper heal` with a sharper '
        +'prompt.'
    ));
};

const build_template_request = (
    opts: Scraper_create_opts
): Create_template_request=>({
    name: opts.name ?? `cli-scraper-${Math.floor(Date.now()/1000)}`,
    deliver: {
        type: 'webhook',
        endpoint: opts.deliverWebhook ?? 'https://example.com/webhook',
        filename: {template: 'data', extension: 'json'},
    },
});

const build_ai_request = (
    url: string,
    description: string
): Trigger_ai_request=>({
    description,
    urls: [url],
});

const extract_progress_status = (
    result: Ai_progress_response
): string|undefined=>{
    if (!result || typeof result != 'object')
        return undefined;
    if (typeof result.status != 'string')
        return undefined;
    // terminal statuses stop polling; non-done ones route to failure.
    if (result.status == DONE_STATUS
        || TERMINAL_FAIL_STATUSES.includes(result.status))
    {
        return result.status;
    }
    // the self-healing flow pauses here awaiting user approval; stop polling.
    if (result.status == AWAITING_STATUS)
        return AWAITING_APPROVAL;
    return RUNNING_SENTINEL;
};

const format_create_summary = (
    collector_id: string,
    name: string,
    progress: Ai_progress_response
): string=>{
    const steps = progress.completed_steps?.length ?? 0;
    const lines = [
        `Scraper created: ${name}`,
        `  Collector ID: ${collector_id}`,
        `  Completed steps: ${steps}`,
        `  View in web UI: https://brightdata.com/cp/scrapers`,
    ];
    return lines.join('\n');
};

const clean_error_message = (msg: string): string=>
    msg.split('\n')[0].replace(/^Error:\s*/, '').trim();

// Error output for the `run` command. When the caller asked for machine
// output (--json / --pretty), a failed run must return a parseable error
// object on stdout, not a plain-text line on stderr, so an agent reading
// stdout still gets something it can JSON.parse. Without those flags the
// behaviour (a red line on stderr) is unchanged.
const format_run_error = (
    msg: string,
    opts: {json?: boolean; pretty?: boolean}
): {json: boolean; text: string}=>{
    if (opts.json || opts.pretty)
    {
        const payload = {error: clean_error_message(msg)};
        return {
            json: true,
            text: opts.pretty
                ? JSON.stringify(payload, null, 2)
                : JSON.stringify(payload),
        };
    }
    return {json: false, text: msg};
};

const run_fail = (
    msg: string,
    opts: {json?: boolean; pretty?: boolean}
): void=>{
    const out = format_run_error(msg, opts);
    if (out.json)
    {
        process.stdout.write(out.text+'\n');
        process.exit(1);
        return;
    }
    // Non-machine output: reuse the shared fail() (red ✗ line on stderr +
    // exit 1), so every run error is formatted consistently.
    fail(out.text);
};

const build_create_envelope = (params: {
    collector_id: string;
    name: string;
    status: string;
    progress?: Ai_progress_response;
    created_at?: string;
    error?: string;
}): Create_envelope=>({
    collector_id: params.collector_id,
    name: params.name,
    status: params.status,
    completed_steps: params.progress?.completed_steps ?? [],
    view_url: `https://brightdata.com/cp/scrapers/${params.collector_id}`,
    ...(params.created_at ? {created_at: params.created_at} : {}),
    ...(params.error ? {error: params.error} : {}),
});

const build_heal_envelope = (params: {
    collector_id: string;
    status: string;
    prompt: string;
    progress?: Ai_progress_response;
    url?: string;
    error?: string;
}): Heal_envelope=>{
    const awaiting = params.status == 'awaiting_approval';
    const next_step = awaiting
        ? build_approve_next_step(params.collector_id, params.url)
        : build_next_step(params.collector_id, params.url);
    return {
        collector_id: params.collector_id,
        status: params.status,
        completed_steps: params.progress?.completed_steps ?? [],
        prompt: params.prompt,
        view_url:
            `https://brightdata.com/cp/scrapers/${params.collector_id}`,
        next_step,
        ...(awaiting && params.progress
            ? {preview_result: params.progress.preview_result,
                diff_summary: build_diff_summary(params.progress.diff),}
            : {}),
        ...(params.error ? {error: params.error} : {}),
    };
};

const wants_machine_output = (
    opts: {json?: boolean; pretty?: boolean; output?: string}
): boolean=>
    !!(opts.json || opts.pretty || opts.output) || !is_tty();

const emit_create_output = (
    envelope: Create_envelope,
    progress: Ai_progress_response|null,
    opts: Scraper_create_opts
): boolean=>{
    if (!wants_machine_output(opts))
        return false;
    const print_opts = {json: opts.json, pretty: opts.pretty,
        output: opts.output};
    const payload = opts.legacyOutput && progress
        ? (progress as unknown) : envelope;
    print(payload, print_opts);
    return true;
};

const handle_create_scraper = async(
    url: string,
    description: string,
    opts: Scraper_create_opts
)=>{
    const api_key = ensure_authenticated(opts.apiKey);
    let timeout = 600;
    try {
        timeout = parse_timeout(opts.timeout);
    } catch(e) {
        fail((e as Error).message);
        return;
    }
    const template_body = build_template_request(opts);
    const create_spinner = start_spinner('Creating scraper template...');
    let collector_id = '';
    let scraper_name = template_body.name;
    let created_at: string|undefined;
    try {
        const template = await post<Create_template_response>(
            api_key,
            CREATE_TEMPLATE_ENDPOINT,
            template_body,
            {timing: opts.timing, hints: SCRAPER_BODY_HINTS}
        );
        create_spinner.stop();
        if (!template.id)
        {
            fail('Failed to create scraper template (missing id).');
            return;
        }
        collector_id = template.id;
        scraper_name = template.name ?? template_body.name;
        created_at = template.created;
        console.error(dim(`Template created: ${collector_id}`));
    } catch(e) {
        create_spinner.stop();
        console.error(
            `Failed to create scraper template: ${(e as Error).message}`);
        process.exit(1);
        return;
    }
    const trigger_spinner = start_spinner('Triggering AI generation...');
    let ai_retry: Retry_config|undefined;
    try {
        ai_retry = build_ai_trigger_retry(opts);
    } catch(e) {
        trigger_spinner.stop();
        fail((e as Error).message);
        return;
    }
    try {
        await post<Trigger_ai_response>(
            api_key,
            `/dca/collectors/${collector_id}/${AI_TRIGGER_PATH}`,
            build_ai_request(url, description),
            {timing: opts.timing, hints: SCRAPER_BODY_HINTS,
                retry: ai_retry}
        );
        trigger_spinner.stop();
    } catch(e) {
        trigger_spinner.stop();
        const msg = (e as Error).message;
        console.error(
            `Failed to start AI generation for collector `
            +`${collector_id}: ${msg}`
        );
        emit_create_output(
            build_create_envelope({
                collector_id,
                name: scraper_name,
                status: 'ai_trigger_failed',
                created_at,
                error: clean_error_message(msg),
            }),
            null,
            opts
        );
        print_stub_recovery_note(collector_id);
        process.exit(1);
        return;
    }
    const poll_spinner = start_spinner('Generating scraper...');
    try {
        const poll_result = await poll_until<Ai_progress_response>({
            timeout_seconds: timeout,
            fetch_once: ()=>get<Ai_progress_response>(
                api_key,
                `/dca/collectors/${collector_id}/${AI_PROGRESS_PATH}`,
                {timing: opts.timing, hints: SCRAPER_BODY_HINTS}
            ),
            get_status: extract_progress_status,
            running_statuses: [RUNNING_SENTINEL],
            timeout_label: `AI generation (collector ${collector_id})`,
            on_running: ({attempt, timeout_seconds, result})=>{
                const step = result.step ?? 'pending';
                console.error(dim(
                    `Step: ${step} — polling `
                    +`(attempt ${attempt}/${timeout_seconds})`
                ));
            },
        });
        poll_spinner.stop();
        console.error(dim(
            `Done in ${poll_result.attempts} poll attempts.`));
        const progress = poll_result.result;
        if (progress.status != DONE_STATUS)
        {
            console.error(
                `AI generation failed (collector ${collector_id}, `
                +`status: ${progress.status}).`
            );
            emit_create_output(
                build_create_envelope({
                    collector_id,
                    name: scraper_name,
                    status: progress.status,
                    progress,
                    created_at,
                    error: `AI generation finished with status `
                        +`"${progress.status}".`,
                }),
                progress,
                opts
            );
            print_stub_recovery_note(collector_id);
            process.exit(1);
            return;
        }
        const emitted = emit_create_output(
            build_create_envelope({
                collector_id,
                name: scraper_name,
                status: progress.status,
                progress,
                created_at,
            }),
            progress,
            opts
        );
        if (emitted)
            return;
        success(format_create_summary(
            collector_id, scraper_name, progress));
    } catch(e) {
        poll_spinner.stop();
        const msg = (e as Error).message;
        const suffix = msg.includes(collector_id)
            ? '' : ` (collector ${collector_id})`;
        console.error(`${msg}${suffix}`);
        emit_create_output(
            build_create_envelope({
                collector_id,
                name: scraper_name,
                status: 'poll_failed',
                created_at,
                error: clean_error_message(msg),
            }),
            null,
            opts
        );
        print_stub_recovery_note(collector_id);
        process.exit(1);
        return;
    }
};

const emit_heal_output = (
    envelope: Heal_envelope,
    progress: Ai_progress_response|null,
    opts: {url?: string; json?: boolean; pretty?: boolean;
        output?: string; legacyOutput?: boolean; timing?: boolean}
): boolean=>{
    if (!wants_machine_output(opts))
        return false;
    const print_opts = {json: opts.json, pretty: opts.pretty,
        output: opts.output};
    const payload = opts.legacyOutput && progress
        ? (progress as unknown) : envelope;
    print(payload, print_opts);
    return true;
};

const format_heal_summary = (
    collector_id: string,
    prompt: string,
    next_step: string,
    progress: Ai_progress_response
): string=>{
    const steps = progress.completed_steps?.length ?? 0;
    const lines = [`Scraper healed: ${collector_id}`];
    if (prompt)
        lines.push(`  Prompt: ${prompt}`);
    lines.push(`  Completed steps: ${steps}`);
    lines.push(`  Next: re-run to verify the fix → ${next_step}`);
    return lines.join('\n');
};

// Resume a self-healing job parked at the approval gate, then poll the
// refactor progress to its next terminal/gate state. Shared by `approve`
// and `heal --auto-approve`. Throws on resume failure or poll timeout.
const resume_and_poll = async(
    api_key: string,
    collector_id: string,
    approve: boolean,
    opts: {timing?: boolean; autoSave?: boolean},
    timeout: number
): Promise<Poll_result<Ai_progress_response>>=>{
    // auto_save only takes effect on approval (message:true); the API
    // ignores it on reject, so we omit it there to keep the body minimal.
    const resume_body = approve && opts.autoSave
        ? {message: approve, auto_save: true}
        : {message: approve};
    await post<unknown>(
        api_key,
        `/dca/collectors/${collector_id}/${RESUME_JOB_PATH}`,
        resume_body,
        {timing: opts.timing, hints: SCRAPER_BODY_HINTS}
    );
    return poll_until<Ai_progress_response>({
        timeout_seconds: timeout,
        fetch_once: ()=>get<Ai_progress_response>(
            api_key,
            `/dca/collectors/${collector_id}/${REFACTOR_PROGRESS_PATH}`,
            {timing: opts.timing, hints: SCRAPER_BODY_HINTS}
        ),
        get_status: extract_progress_status,
        running_statuses: [RUNNING_SENTINEL],
        timeout_label: `self-healing (collector ${collector_id})`,
        on_running: ({attempt, timeout_seconds, result})=>{
            const step = result.step ?? 'pending';
            console.error(dim(`Step: ${step} — polling `
                +`(attempt ${attempt}/${timeout_seconds})`));
        },
    });
};

// Emit the terminal heal result: done → success envelope + run next_step;
// any other (genuine-failure) status → failure envelope + recovery note +
// exit 1. Shared by the default poll path and the --auto-approve path.
const emit_heal_terminal = (
    collector_id: string,
    prompt: string,
    opts: {url?: string; json?: boolean; pretty?: boolean;
        output?: string; legacyOutput?: boolean; timing?: boolean},
    progress: Ai_progress_response
): void=>{
    if (progress.status != DONE_STATUS)
    {
        console.error(`Self-healing failed (collector ${collector_id}, `
            +`status: ${progress.status}).`);
        emit_heal_output(
            build_heal_envelope({
                collector_id,
                status: progress.status,
                prompt,
                progress,
                url: opts.url,
                error: `Self-healing finished with status `
                    +`"${progress.status}".`,
            }),
            progress,
            opts
        );
        print_heal_recovery_note(collector_id);
        process.exit(1);
        return;
    }
    const envelope = build_heal_envelope({
        collector_id,
        status: progress.status,
        prompt,
        progress,
        url: opts.url,
    });
    if (emit_heal_output(envelope, progress, opts))
        return;
    success(format_heal_summary(
        collector_id, prompt, envelope.next_step, progress));
};

const handle_heal_scraper = async(
    collector_id: string,
    raw_prompt: string,
    opts: Scraper_heal_opts
)=>{
    const api_key = ensure_authenticated(opts.apiKey);
    let prompt = '';
    let timeout = 600;
    let ai_retry: Retry_config;
    try {
        prompt = validate_heal_prompt(raw_prompt);
        if (opts.url && !is_valid_url(opts.url))
            throw new Error(`Invalid --url "${opts.url}".`);
        timeout = parse_timeout(opts.timeout);
        ai_retry = build_ai_trigger_retry(opts);
    } catch(e) {
        fail((e as Error).message);
        return;
    }
    const trigger_spinner = start_spinner('Triggering self-healing...');
    try {
        await post<Trigger_ai_response>(
            api_key,
            `/dca/collectors/${collector_id}/${REFACTOR_TRIGGER_PATH}`,
            build_refactor_request(prompt),
            {timing: opts.timing, hints: SCRAPER_BODY_HINTS,
                retry: ai_retry}
        );
        trigger_spinner.stop();
    } catch(e) {
        trigger_spinner.stop();
        const msg = (e as Error).message;
        console.error(`Failed to start self-healing for collector `
            +`${collector_id}: ${msg}`);
        emit_heal_output(
            build_heal_envelope({
                collector_id,
                status: 'heal_trigger_failed',
                prompt,
                url: opts.url,
                error: clean_error_message(msg),
            }),
            null,
            opts
        );
        print_heal_recovery_note(collector_id);
        process.exit(1);
        return;
    }
    const poll_spinner = start_spinner('Healing scraper...');
    try {
        const poll_result = await poll_until<Ai_progress_response>({
            timeout_seconds: timeout,
            fetch_once: ()=>get<Ai_progress_response>(
                api_key,
                `/dca/collectors/${collector_id}/${REFACTOR_PROGRESS_PATH}`,
                {timing: opts.timing, hints: SCRAPER_BODY_HINTS}
            ),
            get_status: extract_progress_status,
            running_statuses: [RUNNING_SENTINEL],
            timeout_label: `self-healing (collector ${collector_id})`,
            on_running: ({attempt, timeout_seconds, result})=>{
                const step = result.step ?? 'pending';
                console.error(dim(`Step: ${step} — polling `
                    +`(attempt ${attempt}/${timeout_seconds})`));
            },
        });
        poll_spinner.stop();
        console.error(dim(
            `Done in ${poll_result.attempts} poll attempts.`));
        const progress = poll_result.result;
        if (progress.status == AWAITING_STATUS && opts.autoApprove)
        {
            let resumed: Poll_result<Ai_progress_response>;
            try {
                resumed = await resume_and_poll(
                    api_key, collector_id, true, opts, timeout);
            } catch(e) {
                const msg = (e as Error).message;
                const status = /Timeout after/i.test(msg)
                    ? 'poll_failed' : 'resume_failed';
                console.error(`Failed to auto-approve self-healing for `
                    +`collector ${collector_id}: ${msg}`);
                emit_heal_output(
                    build_heal_envelope({
                        collector_id,
                        status,
                        prompt,
                        url: opts.url,
                        error: clean_error_message(msg),
                    }),
                    null,
                    opts
                );
                print_heal_recovery_note(collector_id);
                process.exit(1);
                return;
            }
            emit_heal_terminal(
                collector_id, prompt, opts, resumed.result);
            return;
        }
        if (progress.status == AWAITING_STATUS)
        {
            console.error(dim(`Heal ready — awaiting approval `
                +`(collector ${collector_id}).`));
            const envelope = build_heal_envelope({
                collector_id,
                status: 'awaiting_approval',
                prompt,
                progress,
                url: opts.url,
            });
            if (emit_heal_output(envelope, progress, opts))
                return;
            success(format_heal_summary(
                collector_id, prompt, envelope.next_step, progress));
            return;
        }
        emit_heal_terminal(collector_id, prompt, opts, progress);
    } catch(e) {
        poll_spinner.stop();
        const msg = (e as Error).message;
        const suffix = msg.includes(collector_id)
            ? '' : ` (collector ${collector_id})`;
        console.error(`${msg}${suffix}`);
        emit_heal_output(
            build_heal_envelope({
                collector_id,
                status: 'poll_failed',
                prompt,
                url: opts.url,
                error: clean_error_message(msg),
            }),
            null,
            opts
        );
        print_heal_recovery_note(collector_id);
        process.exit(1);
        return;
    }
};

const handle_approve_scraper = async(
    collector_id: string,
    opts: Scraper_approve_opts
)=>{
    const api_key = ensure_authenticated(opts.apiKey);
    let timeout = 600;
    try {
        if (opts.url && !is_valid_url(opts.url))
            throw new Error(`Invalid --url "${opts.url}".`);
        timeout = parse_timeout(opts.timeout);
    } catch(e) {
        fail((e as Error).message);
        return;
    }
    const approve = !opts.reject;
    const verb = approve ? 'Approving' : 'Rejecting';
    const spinner = start_spinner(`${verb} self-healing...`);
    let poll_result: Poll_result<Ai_progress_response>;
    try {
        poll_result = await resume_and_poll(
            api_key, collector_id, approve, opts, timeout);
        spinner.stop();
    } catch(e) {
        spinner.stop();
        const msg = (e as Error).message;
        const is_timeout = /Timeout after/i.test(msg);
        const status = is_timeout ? 'poll_failed' : 'resume_failed';
        console.error(`Failed to ${approve ? 'approve' : 'reject'} `
            +`self-healing for collector ${collector_id}: ${msg}`);
        emit_heal_output(
            build_heal_envelope({
                collector_id,
                status,
                prompt: '',
                url: opts.url,
                error: clean_error_message(msg),
            }),
            null,
            opts
        );
        print_heal_recovery_note(collector_id);
        process.exit(1);
        return;
    }
    const progress = poll_result.result;
    // a resumed job can hit another approval gate (multi-step approval).
    if (progress.status == AWAITING_STATUS)
    {
        const envelope = build_heal_envelope({
            collector_id,
            status: 'awaiting_approval',
            prompt: '',
            progress,
            url: opts.url,
        });
        if (emit_heal_output(envelope, progress, opts))
            return;
        success(format_heal_summary(
            collector_id, '', envelope.next_step, progress));
        return;
    }
    if (!approve && progress.status == DONE_STATUS)
    {
        const envelope = build_heal_envelope({
            collector_id,
            status: 'rejected',
            prompt: '',
            progress,
            url: opts.url,
        });
        if (emit_heal_output(envelope, progress, opts))
            return;
        success(`Heal rejected for ${collector_id}. Re-run `
            +'`bdata scraper heal` with a sharper prompt to try again.');
        return;
    }
    emit_heal_terminal(collector_id, '', opts, progress);
};

const parse_sync_timeout = (raw: string|undefined): number=>{
    const value = raw == null ? SYNC_TIMEOUT_DEFAULT : +raw;
    if (!Number.isFinite(value)
        || value < SYNC_TIMEOUT_MIN || value > SYNC_TIMEOUT_MAX)
    {
        throw new Error(
            `Invalid --sync-timeout "${raw}". `
            +`Must be between ${SYNC_TIMEOUT_MIN} and ${SYNC_TIMEOUT_MAX}.`
        );
    }
    return Math.floor(value);
};

const is_valid_url = (s: string): boolean=>{
    try {
        // eslint-disable-next-line no-new
        new URL(s);
        return true;
    } catch {
        return false;
    }
};

const parse_urls_arg = (raw: string): string[]=>{
    return raw.split(',')
        .map(u=>u.trim())
        .filter(u=>u.length > 0);
};

const read_input_file = (path: string): string[]=>{
    let raw: string;
    try {
        raw = readFileSync(path, 'utf8');
    } catch(e) {
        throw new Error(
            `Cannot read --input-file "${path}": ${(e as Error).message}`);
    }
    const trimmed = raw.trim();
    if (!trimmed)
        return [];
    if (trimmed.startsWith('[') || trimmed.startsWith('{'))
    {
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch(e) {
            throw new Error(
                `--input-file "${path}" looks like JSON but failed to parse: `
                +`${(e as Error).message}`);
        }
        if (!Array.isArray(parsed))
            throw new Error(
                `--input-file "${path}" JSON must be an array of URL `
                +`strings or {url} objects, got ${typeof parsed}.`);
        const urls: string[] = [];
        for (const [i, item] of parsed.entries())
        {
            if (typeof item == 'string')
            {
                urls.push(item);
                continue;
            }
            if (item && typeof item == 'object'
                && typeof (item as {url?: unknown}).url == 'string')
            {
                urls.push((item as {url: string}).url);
                continue;
            }
            throw new Error(
                `--input-file "${path}" entry ${i} must be a string or `
                +'an object with a "url" string field.');
        }
        return urls;
    }
    return trimmed.split(/\r?\n/)
        .map(line=>line.replace(/\s+#.*$/, '').trim())
        .filter(line=>line.length > 0 && !line.startsWith('#'));
};

const resolve_run_inputs = (
    positional: string|undefined,
    opts: Pick<Scraper_run_opts, 'urls'|'inputFile'>
): string[]=>{
    const sources: string[] = [];
    if (positional)
        sources.push('<url>');
    if (opts.urls)
        sources.push('--urls');
    if (opts.inputFile)
        sources.push('--input-file');
    if (sources.length == 0)
        throw new Error(
            'scraper run requires one of: <url> positional, --urls, '
            +'or --input-file.');
    if (sources.length > 1)
        throw new Error(
            `scraper run accepts only one input source; got: `
            +`${sources.join(', ')}. Pick one.`);
    let urls: string[];
    if (positional)
        urls = [positional];
    else if (opts.urls)
        urls = parse_urls_arg(opts.urls);
    else
        urls = read_input_file(opts.inputFile!);
    if (urls.length == 0)
        throw new Error('No URLs to scrape after parsing inputs.');
    const invalid = urls.filter(u=>!is_valid_url(u));
    if (invalid.length > 0)
        throw new Error(
            `Invalid URL(s): ${invalid.slice(0, 3).join(', ')}`
            +(invalid.length > 3 ? ` (+${invalid.length - 3} more)` : ''));
    return urls;
};

const build_run_request = (url: string): Run_request=>({url});

const build_run_query = (
    collector_id: string,
    opts: Pick<Scraper_run_opts, 'name'|'version'>,
    extra?: Record<string, string>
): string=>{
    const params = new URLSearchParams({collector: collector_id});
    if (opts.name)
        params.set('name', opts.name);
    if (opts.version)
        params.set('version', opts.version);
    if (extra)
    {
        for (const k of Object.keys(extra))
            params.set(k, extra[k]);
    }
    return params.toString();
};

const classify_result = (status: number, body: string): string=>{
    if (status < 200 || status >= 300)
        return PENDING_SENTINEL;
    const trimmed = body.trim();
    if (!trimmed || trimmed == 'null')
        return PENDING_SENTINEL;
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed == 'object' && !Array.isArray(parsed)
            && (parsed as {pending?: unknown}).pending === true)
        {
            return PENDING_SENTINEL;
        }
    } catch(_e) {}
    return READY_SENTINEL;
};

const parse_result_body = (body: string): unknown=>{
    const trimmed = body.trim();
    try {
        return JSON.parse(trimmed);
    } catch(_e) {
        return trimmed;
    }
};

type Result_error = {message: string; code?: string};

type Error_line = {error?: unknown; error_code?: unknown; message?: unknown};

// Realtime/batch error results come in two shapes, chosen per collector by
// output_format_ver: v0 `{input, message, error: true, error_code}` and
// v1 `[{input, error: '<message>', error_code}]`. A result counts as an
// error only when every line is an error line.
const is_error_line = (line: unknown): boolean=>{
    if (!line || typeof line != 'object')
        return false;
    const {error, error_code} = line as Error_line;
    if (error === true || typeof error_code == 'string' && !!error)
        return true;
    return typeof error == 'string'
        && error.toLowerCase().includes(REALTIME_LIMIT_MARKER);
};

const extract_result_error = (data: unknown): Result_error|undefined=>{
    const lines = Array.isArray(data) ? data : [data];
    if (!lines.length || !lines.every(is_error_line))
        return undefined;
    const {error, error_code, message} = lines[0] as Error_line;
    const text = typeof error == 'string' ? error
        : typeof message == 'string' ? message : 'unknown error';
    return {message: text,
        code: typeof error_code == 'string' ? error_code : undefined};
};

const is_realtime_page_limit_error = (data: unknown): boolean=>{
    const err = extract_result_error(data);
    return !!err && (err.code == REALTIME_LIMIT_CODE
        || err.message.toLowerCase().includes(REALTIME_LIMIT_MARKER));
};

const classify_dataset = (status: number, body: string): string=>{
    if (status == 202)
        return PENDING_SENTINEL;
    if (status < 200 || status >= 300)
        return PENDING_SENTINEL;
    const trimmed = body.trim();
    if (!trimmed)
        return PENDING_SENTINEL;
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed == 'object' && !Array.isArray(parsed)
            && (parsed as {status?: unknown}).status == 'building')
        {
            return PENDING_SENTINEL;
        }
    } catch(_e) {}
    return READY_SENTINEL;
};

type Raw_response = {
    status: number;
    body: string;
};

const fetch_raw = async(
    api_key: string,
    endpoint: string,
    init: RequestInit
): Promise<Raw_response>=>{
    const config = load_config();
    const base_url = config.api_url ?? 'https://api.brightdata.com';
    const url = endpoint.startsWith('http') ? endpoint :
        `${base_url}${endpoint}`;
    const headers: Record<string, string> = {
        'Authorization': `Bearer ${api_key}`,
        'User-Agent': USER_AGENT,
        ...(init.headers as Record<string, string> ?? {}),
    };
    if (init.body !== undefined)
        headers['Content-Type'] = 'application/json';
    const res = await fetch(url, {...init, headers});
    const body = await res.text();
    return {status: res.status, body};
};

const print_run_result = (data: unknown, collector_id: string,
    opts: Scraper_run_opts)=>{
    const err = extract_result_error(data);
    if (err)
    {
        const code = err.code ? ` [${err.code}]` : '';
        console.error(`Scraper failed (collector ${collector_id}): `
            +`${err.message}${code}`);
        process.exit(1);
        return;
    }
    print(data, {json: opts.json, pretty: opts.pretty,
        output: opts.output});
};

const run_batch = async(
    api_key: string,
    collector_id: string,
    urls: string[],
    opts: Scraper_run_opts,
    reason: 'page_limit_fallback'|'multi_url' = 'page_limit_fallback'
)=>{
    const timeout_raw = opts.timeout ?? String(BATCH_TIMEOUT_DEFAULT);
    let timeout = BATCH_TIMEOUT_DEFAULT;
    try {
        timeout = parse_timeout(timeout_raw);
    } catch(e) {
        run_fail((e as Error).message, opts);
        return;
    }
    if (reason == 'page_limit_fallback')
    {
        console.error(dim(
            'Realtime page limit exceeded — switching to batch mode...'));
    }
    else
    {
        console.error(dim(
            `Running batch for ${urls.length} URLs `
            +'via /dca/trigger...'));
    }
    const trigger_spinner = start_spinner('Submitting batch job...');
    let collection_id = '';
    try {
        const query = build_run_query(collector_id, opts);
        const trigger = await post<Batch_trigger_response>(
            api_key,
            `${BATCH_TRIGGER_ENDPOINT}?${query}`,
            urls.map(build_run_request),
            {timing: opts.timing, hints: SCRAPER_BODY_HINTS}
        );
        trigger_spinner.stop();
        if (!trigger.collection_id)
        {
            run_fail(
                `Failed to submit batch job (collector ${collector_id}): `
                +'missing collection_id.', opts);
            return;
        }
        collection_id = trigger.collection_id;
        const eta = trigger.start_eta
            ? ` (ETA: ${trigger.start_eta})` : '';
        console.error(dim(
            `Batch job: ${collection_id}${eta}`));
    } catch(e) {
        trigger_spinner.stop();
        run_fail(
            `Failed to submit batch job (collector ${collector_id}): `
            +`${(e as Error).message}`, opts);
        return;
    }
    const poll_spinner = start_spinner('Collecting (batch)...');
    try {
        const poll_result = await poll_until<Raw_response>({
            timeout_seconds: timeout,
            interval_ms: BATCH_POLL_INTERVAL_MS,
            fetch_once: ()=>fetch_raw(api_key,
                `${BATCH_DATASET_ENDPOINT}?id=`
                +encodeURIComponent(collection_id),
                {method: 'GET'}),
            get_status: r=>classify_dataset(r.status, r.body),
            running_statuses: [PENDING_SENTINEL],
            timeout_label: `batch results (collection_id ${collection_id})`,
            on_running: ({attempt, timeout_seconds})=>{
                console.error(dim(
                    `Polling batch (attempt ${attempt}/${timeout_seconds})`));
            },
        });
        poll_spinner.stop();
        const data = parse_result_body(poll_result.result.body);
        print_run_result(data, collector_id, opts);
    } catch(e) {
        poll_spinner.stop();
        const msg = (e as Error).message;
        const suffix = msg.includes(collection_id)
            ? '' : ` (collection_id ${collection_id})`;
        run_fail(`${msg}${suffix}`, opts);
        return;
    }
};

const handle_run_scraper = async(
    collector_id: string,
    url: string|undefined,
    opts: Scraper_run_opts
)=>{
    const api_key = ensure_authenticated(opts.apiKey);
    let urls: string[];
    try {
        urls = resolve_run_inputs(url, opts);
    } catch(e) {
        run_fail((e as Error).message, opts);
        return;
    }
    if (urls.length > 1)
    {
        if (opts.sync)
        {
            run_fail(
                '--sync cannot be combined with --urls / --input-file. '
                +'The /dca/crawl endpoint accepts only a single URL. '
                +'Drop --sync to use the batch endpoint (/dca/trigger).',
            opts);
            return;
        }
        await run_batch(api_key, collector_id, urls, opts, 'multi_url');
        return;
    }
    const single_url = urls[0];
    if (opts.sync)
    {
        let sync_timeout = SYNC_TIMEOUT_DEFAULT;
        try {
            sync_timeout = parse_sync_timeout(opts.syncTimeout);
        } catch(e) {
            run_fail((e as Error).message, opts);
            return;
        }
        const query = build_run_query(collector_id, opts,
            {timeout: `${sync_timeout}s`});
        const spinner = start_spinner('Scraping...');
        try {
            const res = await fetch_raw(api_key,
                `${SYNC_CRAWL_ENDPOINT}?${query}`, {
                    method: 'POST',
                    body: JSON.stringify(build_run_request(single_url)),
                });
            spinner.stop();
            if (res.status == 202)
            {
                const parsed = parse_result_body(res.body) as
                    {response_id?: string; message?: string};
                const rid = parsed?.response_id ?? '<unknown>';
                run_fail(
                    `Sync request timed out server-side after `
                    +`${sync_timeout}s (response_id: ${rid}). `
                    +'Re-run without --sync to poll for results.',
                opts);
                return;
            }
            if (res.status < 200 || res.status >= 300)
            {
                run_fail(
                    `Failed to scrape (collector ${collector_id}): `
                    +`HTTP ${res.status} ${res.body.slice(0, 200)}`,
                opts);
                return;
            }
            const data = parse_result_body(res.body);
            if (is_realtime_page_limit_error(data))
            {
                await run_batch(api_key, collector_id, [single_url], opts);
                return;
            }
            print_run_result(data, collector_id, opts);
            return;
        } catch(e) {
            spinner.stop();
            run_fail(
                `Failed to scrape (collector ${collector_id}): `
                +`${(e as Error).message}`, opts);
            return;
        }
    }
    let timeout = 600;
    try {
        timeout = parse_timeout(opts.timeout);
    } catch(e) {
        run_fail((e as Error).message, opts);
        return;
    }
    const trigger_spinner = start_spinner('Triggering scrape...');
    let response_id = '';
    try {
        const trigger_query = build_run_query(collector_id, opts);
        const trigger = await post<Trigger_immediate_response>(
            api_key,
            `${TRIGGER_IMMEDIATE_ENDPOINT}?${trigger_query}`,
            build_run_request(single_url),
            {timing: opts.timing, hints: SCRAPER_BODY_HINTS}
        );
        trigger_spinner.stop();
        if (!trigger.response_id)
        {
            run_fail(
                `Failed to trigger scraper (collector ${collector_id}): `
                +'missing response_id in trigger response.', opts);
            return;
        }
        response_id = trigger.response_id;
        console.error(dim(`Triggered (response_id: ${response_id})`));
    } catch(e) {
        trigger_spinner.stop();
        run_fail(
            `Failed to trigger scraper (collector ${collector_id}): `
            +`${(e as Error).message}`, opts);
        return;
    }
    const poll_spinner = start_spinner('Waiting for results...');
    try {
        const poll_result = await poll_until<Raw_response>({
            timeout_seconds: timeout,
            fetch_once: ()=>fetch_raw(api_key,
                `${GET_RESULT_ENDPOINT}?response_id=`
                +encodeURIComponent(response_id),
                {method: 'GET'}),
            get_status: r=>classify_result(r.status, r.body),
            running_statuses: [PENDING_SENTINEL],
            timeout_label: `results (response_id ${response_id})`,
            on_running: ({attempt, timeout_seconds})=>{
                console.error(dim(
                    `Polling (attempt ${attempt}/${timeout_seconds})`));
            },
        });
        poll_spinner.stop();
        const data = parse_result_body(poll_result.result.body);
        if (is_realtime_page_limit_error(data))
        {
            await run_batch(api_key, collector_id, [single_url], opts);
            return;
        }
        print_run_result(data, collector_id, opts);
    } catch(e) {
        poll_spinner.stop();
        const msg = (e as Error).message;
        const suffix = msg.includes(response_id)
            ? '' : ` (response_id ${response_id})`;
        run_fail(`${msg}${suffix}`, opts);
        return;
    }
};

const create_subcommand = new Command('create')
    .description(
        'Build a scraper from a natural-language description using AI')
    .argument('<url>', 'Target URL to scrape')
    .argument('<description>',
        'Natural-language description of data to extract (max 500 chars)')
    .option('--name <name>',
        'Scraper template name (default: cli-scraper-<timestamp>)')
    .option('--deliver-webhook <url>',
        'Webhook URL for the deliver stub '
        +'(default: https://example.com/webhook)')
    .option('--timeout <seconds>',
        'Polling timeout in seconds (default: 600)')
    .option('--max-retries <n>',
        'Max retries on the AI-Flow concurrent-job cap 429 '
        +`(default: ${AI_TRIGGER_DEFAULT_RETRIES}). Each wait grows `
        +'exponentially with jitter, up to ~4 min between attempts.')
    .option('--no-retry',
        'Fail immediately on 429 instead of waiting through the cap. '
        +'Equivalent to --max-retries 0.')
    .option('-o, --output <path>', 'Write output to file')
    .option('--json', 'Force JSON output')
    .option('--pretty', 'Pretty-print JSON output')
    .option('--legacy-output',
        'Emit the bare AI-progress payload (pre-v0.3 shape) instead '
        +'of the new {collector_id, name, status, ...} envelope. '
        +'For one-version migration only.')
    .option('--timing', 'Show request timing')    .action(handle_create_scraper);

const run_subcommand = new Command('run')
    .description(
        'Run a Bright Data scraper on one or more URLs and return the data')
    .argument('<collector_id>',
        'Collector ID of the scraper (returned by `scraper create`)')
    .argument('[url]',
        'URL to scrape. Omit when using --urls or --input-file.')
    .option('--urls <list>',
        'Comma-separated list of URLs. Mirror of triggerWithUrls / '
        +'trigger_with_urls from the Bright Data Scraper Studio '
        +'reference SDKs. Routes via /dca/trigger as a single batch.')
    .option('--input-file <path>',
        'Path to a file with URLs: one per line (# comments and '
        +'blank lines skipped), OR a JSON array of strings, OR a '
        +'JSON array of {"url": "..."} objects.')
    .option('--sync',
        'Use the synchronous /dca/crawl endpoint (server-side 25-50s cap). '
        +'Single-URL only.')
    .option('--sync-timeout <seconds>',
        `Sync-mode server timeout (${SYNC_TIMEOUT_MIN}-${SYNC_TIMEOUT_MAX}, `
        +`default ${SYNC_TIMEOUT_DEFAULT})`)
    .option('--timeout <seconds>',
        'Polling timeout in async mode (default: 600; batch mode: 3600)')
    .option('--name <name>', 'Human-readable job name')
    .option('--version <version>', 'Scraper version (e.g. "dev")')
    .option('-o, --output <path>', 'Write output to file')
    .option('--json', 'Force JSON output')
    .option('--pretty', 'Pretty-print JSON output')
    .option('--timing', 'Show request timing')    .action(handle_run_scraper);

add_examples(create_subcommand, [
    {
        description: 'Build a scraper for a public page (AI generation '
            +'takes 5 to 10 minutes)',
        command: 'brightdata scraper create https://news.ycombinator.com '
            +'"Extract the top 30 stories: title, url, points, author, '
            +'comment count."',
    },
    {
        description: 'Name the scraper and save the full AI output for '
            +'inspection',
        command: 'brightdata scraper create https://www.ycombinator.com/'
            +'companies?batch=W26 "For each company card, extract name, '
            +'vertical, tagline, link" --name yc-w26 --pretty -o create.json',
    },
    {
        description: 'Custom delivery webhook (default is a stub, set '
            +'this when wiring to your own backend)',
        command: 'brightdata scraper create https://news.ycombinator.com '
            +'"Extract top stories" --deliver-webhook '
            +'https://your-app.test/scraper-callback',
    },
]);

add_examples(run_subcommand, [
    {
        description: 'Run a scraper against a single URL (async, polls '
            +'until done)',
        command: 'brightdata scraper run c_mp3tuab31lswoxvpws '
            +'https://news.ycombinator.com --pretty',
    },
    {
        description: 'Sync mode for small fast pages (server-side 25 to '
            +'50 second cap)',
        command: 'brightdata scraper run c_mp3tuab31lswoxvpws '
            +'https://news.ycombinator.com --sync',
    },
    {
        description: 'Save output as CSV (extension chooses format)',
        command: 'brightdata scraper run c_mp3tuab31lswoxvpws '
            +'https://news.ycombinator.com -o stories.csv',
    },
]);

const heal_subcommand = new Command('heal')
    .description(
        'Fix an existing scraper in place via AI self-healing')
    .argument('<collector_id>',
        'Collector ID of the scraper to fix (from `scraper create`)')
    .argument('<prompt>',
        'What is broken / what to fix (max 1000 chars)')
    .option('--url <url>',
        'Verify target woven into the next-step hint. Not sent to the '
        +'heal call; heal only mutates the scraper.')
    .option('--auto-approve',
        'When the heal hits the approval gate, approve it automatically '
        +'and poll through to done (default: stop and let you review).')
    .option('--auto-save',
        'With --auto-approve, also save the healed template automatically '
        +'once the job completes (sent as auto_save to the resume call).')
    .option('--timeout <seconds>',
        'Polling timeout in seconds (default: 600)')
    .option('--max-retries <n>',
        'Max retries on the AI-Flow concurrent-job cap 429 '
        +`(default: ${AI_TRIGGER_DEFAULT_RETRIES}). Each wait grows `
        +'exponentially with jitter, up to ~4 min between attempts.')
    .option('--no-retry',
        'Fail immediately on 429 instead of waiting through the cap. '
        +'Equivalent to --max-retries 0.')
    .option('-o, --output <path>', 'Write output to file')
    .option('--json', 'Force JSON output')
    .option('--pretty', 'Pretty-print JSON output')
    .option('--legacy-output',
        'Emit the bare AI-progress payload instead of the '
        +'{collector_id, status, prompt, next_step, ...} envelope.')
    .option('--timing', 'Show request timing')    .action(handle_heal_scraper);

add_examples(heal_subcommand, [
    {
        description: 'Fix a scraper whose price selector drifted, then '
            +'get a ready-to-run verify command back',
        command: 'brightdata scraper heal c_mp3tuab31lswoxvpws '
            +'"The price field returns null — the selector moved into a '
            +'span with data-testid. Capture price and currency again." '
            +'--url https://example.com/product/1',
    },
    {
        description: 'Heal and save the result envelope (next_step tells '
            +'you how to verify)',
        command: 'brightdata scraper heal c_mp3tuab31lswoxvpws '
            +'"Reviews stopped extracting after the page redesign" '
            +'--pretty -o heal.json',
    },
]);

const approve_subcommand = new Command('approve')
    .description(
        'Approve (or --reject) a heal that is awaiting approval')
    .argument('<collector_id>',
        'Collector ID of the scraper whose heal is awaiting approval')
    .option('--reject',
        'Reject the proposed fix instead of approving it.')
    .option('--auto-save',
        'Save the approved template automatically once the job completes '
        +'successfully (sent as auto_save to the resume call).')
    .option('--url <url>',
        'Verify target woven into the next-step hint on success.')
    .option('--timeout <seconds>',
        'Polling timeout in seconds (default: 600)')
    .option('-o, --output <path>', 'Write output to file')
    .option('--json', 'Force JSON output')
    .option('--pretty', 'Pretty-print JSON output')
    .option('--legacy-output',
        'Emit the bare AI-progress payload instead of the envelope.')
    .option('--timing', 'Show request timing')    .action(handle_approve_scraper);

add_examples(approve_subcommand, [
    {
        description: 'Approve a heal that stopped at awaiting_approval, '
            +'then verify',
        command: 'brightdata scraper approve c_mp3tuab31lswoxvpws '
            +'--url https://example.com/product/1',
    },
    {
        description: 'Reject a proposed fix and start over with a sharper '
            +'heal prompt',
        command: 'brightdata scraper approve c_mp3tuab31lswoxvpws --reject',
    },
]);

const scraper_command = new Command('scraper')
    .description('Build and manage Bright Data scrapers')
    .addCommand(create_subcommand)
    .addCommand(run_subcommand)
    .addCommand(heal_subcommand)
    .addCommand(approve_subcommand);

export {
    scraper_command,
    handle_create_scraper,
    build_template_request,
    build_ai_request,
    extract_progress_status,
    format_create_summary,
    build_create_envelope,
    emit_create_output,
    handle_run_scraper,
    format_run_error,
    build_run_request,
    build_run_query,
    classify_result,
    parse_result_body,
    parse_sync_timeout,
    is_realtime_page_limit_error,
    extract_result_error,
    classify_dataset,
    SCRAPER_BODY_HINTS,
    parse_max_retries,
    build_ai_trigger_retry,
    print_stub_recovery_note,
    AI_TRIGGER_DEFAULT_RETRIES,
    AI_TRIGGER_RETRY_BASE_MS,
    AI_TRIGGER_RETRY_MAX_MS,
    parse_urls_arg,
    read_input_file,
    resolve_run_inputs,
    is_valid_url,
    validate_heal_prompt,
    build_refactor_request,
    build_next_step,
    build_diff_summary,
    build_approve_next_step,
    build_heal_envelope,
    print_heal_recovery_note,
    handle_heal_scraper,
    format_heal_summary,
    resume_and_poll,
    handle_approve_scraper,
};
